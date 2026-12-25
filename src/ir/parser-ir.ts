// ── parser-ir ──
//
// The target-agnostic emitter (issue #6). `emitParser(grammar, target)` (see emit.ts) derives
// a COMPLETE, self-contained parser in the target's language from the same Grammar the
// TS engine uses. It is the agnosticism proof: ONE analysis → ONE intermediate form (IR)
// → N language renderings that accept/reject the same inputs as the interpreter (see
// test/portable-harness.ts and test/portable-cases.ts: accept/reject parity plus a rule-skeleton guard on tiny inputs).
//
// SHARED + target-agnostic (here): the grammar ANALYSIS (reused from grammar-analysis.ts),
// the LEXER specs (derived from token-pattern.ts's structural recognizers — char runs,
// quote-delimited strings, line/block comments — so NO regex engine is needed and the
// emitted Go/Rust compile offline), and `buildIR` — the parse plan as plain data
// (recursive-descent rules as alternative step-lists; the Pratt rule as NUD atoms/brackets/
// prefix + binary tables + mixfix LEDs). PER-TARGET (a Target): `render(ir)` — the
// language's lexer + CST runtime + the rendering of each IR node. Adding a language is
// implementing one Target.
//
// SCOPE: char-run / quote-string / line+block-comment tokens; recursive descent with
// backtracking alternation, `*`/`?` quantifiers, `sep`, and inline literal-alternation;
// and a Pratt expression engine with operator precedence/associativity, prefix unary,
// bracket NUDs (grouping, array), and mixfix LEDs (call / member / index) tried before
// operators. buildIR THROWS on a construct outside this set rather than emit a wrong
// parser. This is enough to derive a real JavaScript-subset parser (test/fixtures/minijs.ts).
import { type CallTo, planKeptCalls } from './kept-calls.ts';
import { attributeAssignOf, attributeValueTexts, codeRegionOf, inertPlanOf, innerTagTokenPlan, innerTagTokensOf, rootRawTextOf, type CodeElementRegion } from '../grammar/markup-view.ts';
import type { ElementRegion, Grammar, IdentifierClasses, RuleExpr, TokenDecl, TokenPattern } from '../grammar/types.ts';
import { identifierClassesOf } from '../grammar/uni-ident.ts';
import { planAssignTargets, type ArmForm } from './assign-targets.ts';
import { exactPlace, typeParameterLists, KIND, kindKey, kindOfKey, type MarkupContainer, type SlashForms, analyzeGrammar, closeSlash, reenteredSites, entryDerivesEmpty, markupContainerOf, concreteFirst, directivesOf, findEntryRule, ledConnector, slashFormsOf, tagBlankOf, tagOpenInTag, tagOpenOnlyOpensTags, textStopInRun } from '../grammar/grammar-analysis.ts';
import { nameRule, syntaxKey, type RuleNames } from '../grammar/grammar-names.ts';
import { collectLiterals, ctxAll, ctxEquation, goalOnlyMask, goalWords, gtComposites, isKeywordLiteral, literalsOf, notCtxWords, notStaticBody, punctNotBeforeOf, reachedRules, tokenGates, type TokenGate, whenTest, writtenLiterals } from '../grammar/grammar-utils.ts';
import { tokenBlockPatternFirstCharSet, tokenPatternCharLoop, tokenPatternFirstCharSet } from '../grammar/token-pattern.ts';
import { type TextUnits, firstUnit, oneUnit, unitLen } from '../grammar/text-units.ts';
import { scannedTokens, templateLiterals, tokenLiterals } from './lex-family.ts';
import { leftBySites } from './leaves.ts';
import { readsOf, type Body, type Reads } from './reads.ts';
import { callOf, checkKept, keeper, keptAs, KEPT, unheld, type Keep, type Kept, type KeptBody } from './kept.ts';
import { lookRefusals, tokenPaths, type PathNode } from './token-paths.ts';
import { info, oneChar } from '../grammar/lex-match-plan.ts';
import type { CodeRange } from './algo-ir.ts';

// ── Intermediate representation (plain data; every Target renders THIS) ──

export type CharRange = [number, number];   // inclusive char-code range
export type LexTok =
  | { kind: 'run'; name: string; first: CharRange[]; cont: CharRange[]; skip: boolean }   // ident/number char run
  // Char-run with bail stops (e.g. Ident with `\u…` escapes): ASCII tight loop when safe,
  // else fall back to the general pattern matcher from the token start. `bail` governs where
  // the cont run may STOP; `headBail` are ENTRY chars claimed by a complex head alternative
  // (e.g. an escape-led first char) that must route straight to the general matcher.
  | { kind: 'runBail'; name: string; first: CharRange[]; cont: CharRange[];
      bail: number[]; bailNonAscii: boolean;
      headBail: number[]; headBailNonAscii: boolean;
      pattern: TokenPattern; skip: boolean }
  | { kind: 'string'; name: string; delim: string; skip: boolean }                        // delim..delim, `\` escapes next
  // prefix, then every character up to the first stop (the class's excluded characters) or the end
  | { kind: 'line'; name: string; prefix: string; stops: number[]; skip: boolean }
  // open..the first close after it; `guard`: zero-width tests right after the opener.
  | { kind: 'block'; name: string; open: string; close: string; guard: TokenPattern | null; skip: boolean }
  // The general case: the raw token-pattern AST, compiled to a backtracking-free matcher
  // by the target (no regex engine). Subsumes the fast paths above; used for the token
  // shapes they don't cleanly recognise (escaped identifiers, the number family, …).
  | { kind: 'pattern'; name: string; pattern: TokenPattern; skip: boolean };

export type Lit = { value: string; ttype: '$keyword' | '$punct' };
// A FIRST signature: the literal texts and token kinds a branch can begin with, used to emit a
// predictive switch instead of backtracking. `null` = UNPREDICTABLE (the branch leads with a
// zero-width guard, a nullable quantifier, or a reference to an unpredictable/Pratt rule) — keep
// backtracking for it. Computed conservatively in buildIR; targets only render a predictive
// dispatch when every branch in an alt-list is non-null AND the signatures are pairwise disjoint.
export type FirstSig = { lits: string[]; toks: string[] } | null;
// Cap on FIRST-set size for partial pre-filter guards on non-predictive INLINE alts (ordered
// choice). Larger sets skip the guard (|| chains can exceed a failed attempt). Tunable; see P4b/P5c.
// A rule's longest-match candidates are guarded by their Guard instead (below), whatever its size.
export const FIRST_GUARD_K = 4;
/** toks-only sigs may use a larger K (kid compares cheaper than long lid || chains). 0 = off. */
export const FIRST_GUARD_K_TOK = 0;
/** When a non-predictive rule has ≥ this many alts, allow FIRST_GUARD_K_BIG. 0 = off. */
export const FIRST_GUARD_BIG_NALTS = 10;
export const FIRST_GUARD_K_BIG = 8;

/** Whether a FirstSig is small enough to pre-filter before a backtracking attempt. */
export function isFirstGuardable(f: FirstSig, nAlts?: number): f is NonNullable<FirstSig> {
  if (f === null) return false;
  const n = f.lits.length + f.toks.length;
  if (n === 0) return false;
  if (n <= FIRST_GUARD_K) return true;
  if (FIRST_GUARD_K_TOK > 0 && f.lits.length === 0 && f.toks.length <= FIRST_GUARD_K_TOK) return true;
  if (
    FIRST_GUARD_BIG_NALTS > 0 &&
    nAlts != null &&
    nAlts >= FIRST_GUARD_BIG_NALTS &&
    n <= FIRST_GUARD_K_BIG
  ) return true;
  return false;
}

/** Group items by key, preserving first-seen key order and within-group original order. */
export type Grouped<T> = { key: string | number; members: Array<{ item: T; index: number }> };
export function groupByPreserveOrder<T>(
  items: readonly T[],
  keyOf: (item: T, index: number) => string | number,
): Grouped<T>[] {
  const map = new Map<string | number, Array<{ item: T; index: number }>>();
  const order: Array<string | number> = [];
  for (let i = 0; i < items.length; i++) {
    const key = keyOf(items[i]!, i);
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); order.push(key); }
    arr.push({ item: items[i]!, index: i });
  }
  return order.map((key) => ({ key, members: map.get(key)! }));
}
// NAMES (src/grammar/grammar-names.ts nameRule: the author-written `arm` / `field`, else the derived
// name) are data the IR carries for a consumer that finds a child or an arm by name (a shape);
// no parse path reads them, and every key under which the IR dedupes or compares steps
// (stepKey, syntaxKey) leaves them out, so a name never changes a parser. A step lowered from a
// named grammar node carries `field` (not `name`: `rule` / `tok` steps already use `name` for
// what they call); an inline alternation carries `branchNames`, parallel to `branches`. A
// shared step (ParserIR.shared) is its first occurrence: each occurrence in a rule body keeps
// its own names.
// `src`: the grammar node the step was lowered from (NAMES data, like `field`). `tag` / `mark`: set
// only on a shape plan's copy of the steps (src/shape/shape-plan.ts): the slot tag a building step gives
// the child it leaves, and the iteration marker a repetition's body inserts before its children.
// `inh` / `threadInit` / `thread` (shape plans only): the inherited context a rule call sets (each
// attribute k to a constant or a copy of attribute `copy`, restored after the call), the state a
// threaded repetition starts from, and the function giving the next state after each iteration.
// `rec` (shape plans only, a step of an arm's own sequence): the child stack's length right after
// the step is record `rec` of the arm (shape-plan.ts: computed positions).
// `won` (shape plans only, the last step of an arm of an AltShare group): the arm that matched, noted for the
// accept site, which builds that arm's node (shapeShares).
export type ShapeInhVal = { c: string | number | boolean | null } | { copy: number };
export type Step = StepOp & {
  field?: string; src?: RuleExpr; tag?: number; mark?: number; rec?: number; won?: number;
  none?: true;   // an item of a repetition that can match no token
  fmemo?: Kept<number>;   // a star's / opt's / sep's attempts, or an interpolated template, are this failure-memo site (planFailMemo)
  inh?: { k: number; v: ShapeInhVal }[]; threadInit?: { k: number; v: ShapeInhVal }; thread?: { k: number; next: string };
};
type StepOp =
  | { t: 'lit'; value: string; ttype: '$keyword' | '$punct'; accSep?: true }   // match a literal by text; accSep: a container's ',' after which no `last` child may stand (assign-targets.ts)
  | { t: 'tok'; name: string; hole?: string; tpl?: number; lv?: true }        // lv: a counted call site of the nesting limit (DepthPlan: the hole calls, one level for the template); match a token kind; a template kind (TplCfg) carries the rule that parses its `${…}` holes and also matches an interpolated template
  | { t: 'rule'; name: string; acc?: number; dfix?: string; site?: Kept<number>; lv?: true }    // lv: a counted call site of the nesting limit (DepthPlan); call a rule, append its node; site: a reuse site (SitePlan), the callee's row id; acc: a container's child (assign-targets.ts): the pass bits its form must have; dfix: in a demand twin, the Pratt rule whose form the call's form is read as (DemandIR)
  | { t: 'ruleBp'; name: string; bp: number; acc?: number; dfix?: string; lv?: true } // lv: as rule's; call a Pratt rule at a given binding power (chain-rhs led trailing operand)
  | { t: 'star'; step: Step; guard?: number; clean?: true; leaves?: true; share?: number; empty?: true }     // repeat inner 0+; empty: inner can match no token, and an iteration that takes none ends the repetition (StepLowering.moved)
  | { t: 'opt'; steps: Step[]; guard?: number; clean?: true; leaves?: true; share?: number }                 // optional sub-sequence
  | { t: 'sep'; elem: Step; delim: string; guard?: number; clean?: true; leaves?: true; share?: number; accSep?: true }   // accSep: as a lit step's, for each delimiter (assign-targets.ts)     // elem (delim elem)*
  | { t: 'altlit'; opts: Lit[] }                                // inline alternation of literals (fast path)
  | { t: 'alt'; branches: Step[][]; branchNames?: string[]; firsts?: FirstSig[]; predictive?: boolean; clean?: boolean[]; lead?: number; or?: (number | null)[]; share?: number; fmemos?: (Kept<number> | null)[] }            // fmemos: parallel to branches, each one's failure-memo site (planFailMemo). inline alternation of sub-sequences (backtracking unless predictive); clean: parallel to branches, the branch fails clean (Step.clean) so its frame takes no mark; lead: the branch tried first, unguarded (Step-level comment at choiceLead); or: the choice is a disjunction, per branch its guard's token set or null (comment at disjunctionOf)
  | { t: 'look'; id: number; is: boolean; pair?: { first: number; second: number } }   // zero-width: whether ParserIR.lookaheads[id] matches here (is) or does not (!is); pair: it does not where the next token is in tokenSets[first] and the one after it in tokenSets[second] (token-paths.ts lookRefusals)
  | { t: 'ahead'; set: number; is: boolean }                    // zero-width: whether the next token is (is) or is not (!is) in ParserIR.tokenSets[set]
  | { t: 'aheadCtx'; set: number; is: boolean }                 // zero-width: the `ahead` test of tokenSets[set] plus the operator words of the context in force (ParserIR.ctxWords)
  | { t: 'seq'; steps: Step[]; share?: number; some?: true }    // some: an `x x*` whose x can match no token (plusOf): after an x that took none, no x* is tried. A grouped sub-sequence (e.g. a star body `(',' Expr)`)
  | { t: 'adjacent' }                                                     // zero-width: the next token begins where the token before it ends (no trivia between; RuleExpr 'adjacent')
  | { t: 'sameLine'; flag?: 2 | 4 }                                           // zero-width: the next token is on the same line (no preceding newline); with `flag` (an indent grammar, IndentPlan): the next token does not carry that flag (2: a comment before it, 4: a multi-line flow closed before it)
  | { t: 'assignTarget'; ctx: string; mask?: number; since?: number }   // since: the literals of its list between the node and the check (exactPlace); zero-width: the node just returned passes target context ctx (its pass bit: mask; assign-targets.ts)
  | { t: 'ctx'; keep: number; set: number; steps: Step[]; share?: number }   // parse the body in the word `(word & keep) | set` (ctxWord), then put back the one in force
  | { t: 'when'; mask: number; val: number; goal?: true }      // zero-width: the context word in force passes `(word & mask) === val` (api.ts `when`); goal: the GOAL word does ("The goal word")
  | { t: 'mk'; steps: Step[]; close?: number }                                  // a markup container's steps (ContainerPlan): run with the element-name register saved, and put back after
  | { t: 'mkTest'; op: MkOp }                                  // zero-width, inside a `mk`: a test of the element-name register (MkOp)
  | { t: 'follow'; open: string; close: string; set: number }   // zero-width, before an `open` step: the token after its closing bracket is in tokenSets[set] (BRACKET CHECK)
  | { t: 'recode'; text: string; open: string; close: string }  // zero-width, always true, after a type-parameter list's tagClose: where the region's text token follows and can begin a signature, the lexer read an element at the list's tagOpen: code is demanded there (trail.algo.ts recode)
  | { t: 'retag'; open: string; sig: string }                   // zero-width, always true, after an element's start tag: where the signature's bracket `sig` follows the tag `<Name>`, the lexer read a type-parameter list there: an element is demanded at its tagOpen (trail.algo.ts retag)
  | { t: 'passed' }                                              // zero-width, always true: here ends the start this led shares with the next (PrattRule.ledAlike; candmemo.algo.ts cfmPassed)
  | { t: 'cut'; test: Step; ahead: Step[] };                   // zero-width, always true: a COMMIT POINT (RuleExpr.cutAhead) of the arm it stands in; where `test` (the positive `ahead` / `look` step of `ahead`, the point's items: not run) holds, it marks the arm committed (the engine's cut flag, which the arm's cut candidate reads: prattShell)
// The tests of a markup container (ContainerPlan; the interpreter's matchMarkupContainer is the oracle).
// open: the token just matched is the element's name, or its last token (the register is its index); always true.
// more: the next two tokens are not a start tag that ends the element (a trigger of its optional end).
// same: the token just matched spells the element's name (in any case under ContainerPlan.ignoreCase).
// optional: the element's end tag may be absent (its name has an optional end).
export type MkOp = 'open' | 'more' | 'same' | 'optional';
export type Alt = Step[];
/** A `when` group (api.ts `when`) as steps: the word test, then the items (none: the test alone). */
// Two `when` tests that must both pass, as one: a led's own gate and its LedPrec gate. Two that no
// word passes would make a led that never matches: refused.
const andWhen = (a: { mask: number; val: number } | null, b: { mask: number; val: number } | null, rule: string): { mask: number; val: number } | null => {
  if (a === null || b === null) return a ?? b;
  if ((a.mask & b.mask & (a.val ^ b.val)) !== 0) throw new Error(`portable: rule ${rule} has a led whose context tests contradict each other`);
  return { mask: a.mask | b.mask, val: a.val | b.val };
};
const whenOf = (test: WhenTest, steps: Step[]): Step => {
  const ws: Step[] = [...(test.mask !== 0 || test.goal === undefined ? [{ t: 'when' as const, mask: test.mask, val: test.val }] : []), ...(test.goal !== undefined ? [{ t: 'when' as const, ...test.goal, goal: true as const }] : [])];
  return steps.length === 0 && ws.length === 1 ? ws[0]! : { t: 'seq', steps: [...ws, ...steps] };
};
// A `when` condition's test: on the context word, and on the goal word where it names a goal-only parameter.
type WhenTest = { mask: number; val: number; goal?: { mask: number; val: number } };
/** The word a `ctx` step's body runs in, as an expression over the word `cur` in force: a
 *  constant where the equations fix every parameter (a function body's), else the kept bits of
 *  `cur` with the set ones. One spelling for every printer (`&`, `|` and parentheses read alike
 *  in TS, Go and Rust). */
export const ctxWord = (keep: number, set: number, cur: string): string => (keep === 0 ? String(set) : set === 0 ? `(${cur} & ${keep})` : `((${cur} & ${keep}) | ${set})`);
/** A step's (or step list's) structure as a string, without its names: the key under which two
 *  equal structures are one computation (a lookahead body, a shared step). */
export function stepKey(s: Step | readonly Step[]): string {
  return JSON.stringify(s, (k, v) => (k === 'field' || k === 'branchNames' || k === 'src' || k === 'none' || k === 'fmemo' || k === 'fmemos' ? undefined : v));
}
// The grammar's context parameters (Grammar.params; ECMAScript's [Await], [Yield], [In]): the
// context a body is parsed in, as one word a parser holds (bit k set: parameter k differs from its
// entry value, so the entry word is 0). A `ctx` step (api.ts `ctx`) parses its body in the word
// its equations make (ctxWord) and restores the word it found on success and on failure alike, so
// the word in force is always that of the innermost enclosing body. A `when` step tests the word:
// an item or an arm exists only where its condition holds (`yield`'s operator arm: +yield), a
// gated prefix operator (`await`: PrattRule.prefix's `when`) and a gated led (`in`:
// PrattRule.ledWhen) only there. An identifier's reserved-word guard refuses some words only in a
// context (its `when` items: grammar-utils.ts notCtxWords), so it is an `aheadCtx` test: its
// words' set, or a word of ParserIR.ctxWords whose bit the word has. Every other step reads the
// parser's state as it always did, so a parse is the same function of (position, state) with the
// context one more part of the state: a step or a lookahead that two contexts share is one
// computation, and nothing keyed on rule and position is kept that the context would have to join
// (the portable parsers keep no memo; a Doc reuses only the entry rule's top-level entries, which
// are parsed in the entry word, 0).
// One token, tested without consuming it: a member is a literal text (the token's lid) or a token
// kind (its kid). A lookahead whose body reads exactly one token — `not(alt('(', '=', …))`, or
// `not(not(alt(Ident, String, '[')))` — is this test, so buildIR lowers it to an `ahead` step over
// one shared set instead of a body every target prints at every site. Members are sorted; each
// distinct set appears once in ParserIR.tokenSets.
export type TokenSet = { lits: string[]; toks: string[] };
// A lookahead over more than one token — `not(['[', alt(...), ...])` — runs its body and then
// undoes everything the body did: the position, the children it appended and the nodes it built.
// What it decides is a function of the body and the parser's state alone, so two lookaheads with
// the same body are one computation, wherever they stand and in whichever [Await]/[Yield] context
// (the context is part of the parser's state the body reads). buildIR keeps
// each distinct body once in ParserIR.lookaheads and a `look` step names it; every target prints
// one function per body (per parse mode it emits), called from each site.

// ── How a rule chooses among its alternatives: LONGEST MATCH ──
// A rule's alternatives (an rd rule's `alts`, a Pratt rule's NUD arms) are all candidates at a
// position: the one that advances FARTHEST wins, the EARLIEST-declared one on a tie, and an
// alternative that advances nothing cannot win (docs/GRAMMAR.md "Adding a language"; interpreter.ts
// parseNonRec / the NUD loop of prattCore). So the IR hands every target the alternatives in
// the grammar's DECLARATION order — `RdRule.alts`, `PrattRule.nudOrder` — and a target tries
// them in that order, keeping an alternative only when it ends strictly past the best so far
// (or tries them in another order and compares the declaration index on a tie: the winner is
// the same). A target never stops at the first alternative that matches; the one exception is
// a list flagged `predictive`, where the FIRST signatures prove that at most one alternative
// can match at any token, so dispatching to it IS the longest match.
// A candidate is TRIED only where its `Guard` admits the lookahead (see Guard): a candidate the
// guard refuses provably cannot match non-empty there, so it cannot win, and skipping it changes
// no parse. Every target prints the guard as given — it is not a target's choice.
// A target reaches the candidates a token admits through the list's `Dispatch`: a switch on the
// token's literal and one on its kind, then the candidates keyed on neither, so a candidate whose
// key the token does not have costs nothing. That tries candidates out of declaration order, so a
// target keeps a later-tried candidate on a tie only when it was declared earlier.
// (An inline `alt` step is the other construct: ordered choice, the first branch that matches.)
export type RdRule = {
  kind: 'rd'; name: string; alts: Alt[];
  altNames: string[];       // parallel to alts: each one's arm name (see Step, NAMES)
  altFirst: FirstSig[];     // parallel to alts: each one's Step-level FIRST signature — the `predictive` switch's keys
  // The entry rule of several alternatives, one of which matches nothing: the interpreter's rule for
  // zero tokens (interpreter.ts "Entry"), an entry node with no children, is this alternative taken
  // alone (ruleShell); with tokens, an alternative must advance. Absent on every other rule.
  emptyAlt?: number;
  predictive: boolean;
  altGuard: Guard[];        // parallel to alts: when each one is a candidate at all
  altDispatch: Dispatch;    // how a target reaches the alts a token admits (unused when predictive / one alt)
  altCommit?: Commit;       // the keys at which one alternative is left (see Commit); absent: none
  shares?: AltGroup[];      // the groups of alternatives that share a prefix (AltShare); absent: none
  altForm?: ArmForm[];      // parallel to alts: each one's form, present iff the rule is in the target closure (assign-targets.ts)
  twinOf?: string;          // a demand twin (DemandIR.rd): `name` is its function's, twinOf the rule whose node it builds
  clean: boolean;           // every alternative fails clean (Step.clean): the PREDICTIVE / SINGLE form's entry takes no builder checkpoint and its failure undoes nothing
  pick?: PickPair[];        // the LONGEST form recognizes its candidates, then builds the winner, where one of these pairs is live (see markPicks); absent: never
  pickArms?: number[];      // with pick: the candidates it recognizes: all that can begin at a token some pair is live at
};
// The candidates of a longest-match list, by what the first token must be, as sections a target
// prints in order: a `lid` section switches on the token's literal and a `kid` section on its
// kind — each group holds the candidates keyed on exactly that one literal / kind, in declaration
// order — and a `rest` section holds the others (several keys, no guard, or an arm whose test is
// not a set: the prefix arm, a template), in declaration order. Members are indices into the list
// (RdRule.alts, PrattRule.nudOrder); each candidate is in one place. Sections come in the order of
// their earliest-declared member, so a tie a declaration-order loop would settle by order rarely
// has to replace a node already built.
// `ranked`: the candidates that can tie one tried BEFORE them but declared AFTER them — a later
// section's candidate whose key a token can share with that one's (a literal and a kind, or a
// `rest` candidate: two different literals or two different kinds never admit one token). Only
// those compare declaration indices on a tie; every other candidate wins only by ending past the
// best so far, as in a declaration-order loop. Empty: no candidate needs the index.
// `marked`: the candidates whose index a ranked candidate tried after them may compare (the best's
// index is recorded only by these); `final`: the candidates after which no candidate is tried on
// any path (two candidates of one section's different groups are never both tried), so a winner
// there leaves nothing a later candidate reads (Rust: no builder checkpoint past it).
export type DispatchGroup = { key: string; arms: number[] };
export type DispatchSection = { by: 'lid' | 'kid'; groups: DispatchGroup[] } | { by: 'rest'; arms: number[] };
export type Dispatch = { sections: DispatchSection[]; ranked: number[]; marked: number[]; final: number[] };
const NO_DISPATCH: Dispatch = { sections: [], ranked: [], marked: [], final: [] };
/** The Dispatch of a candidate list from each candidate's key (null: in `rest`). */
export function dispatchOf(keys: ReadonlyArray<TokenSet | null>): Dispatch {
  const byLid = new Map<string, number[]>(), byKid = new Map<string, number[]>(), rest: number[] = [];
  const add = (m: Map<string, number[]>, k: string, i: number) => { const a = m.get(k); if (a) a.push(i); else m.set(k, [i]); };
  keys.forEach((k, i) => {
    if (k !== null && k.lits.length === 1 && k.toks.length === 0) add(byLid, k.lits[0]!, i);
    else if (k !== null && k.toks.length === 1 && k.lits.length === 0) add(byKid, k.toks[0]!, i);
    else rest.push(i);
  });
  const groups = (m: Map<string, number[]>) => [...m].map(([key, arms]) => ({ key, arms }));
  const first = (sec: DispatchSection) => Math.min(...(sec.by === 'rest' ? sec.arms : sec.groups.map((g) => g.arms[0]!)));
  const sections: DispatchSection[] = [];
  if (byLid.size) sections.push({ by: 'lid', groups: groups(byLid) });
  if (byKid.size) sections.push({ by: 'kid', groups: groups(byKid) });
  if (rest.length) sections.push({ by: 'rest', arms: rest });
  sections.sort((x, y) => first(x) - first(y));
  return dispatchFrom(sections);
}
/** The Dispatch of sections tried in their order: its ranked, marked and final candidates. */
function dispatchFrom(sections: DispatchSection[]): Dispatch {
  // Each candidate in trying order, with the section kind and key it is reached by.
  type Tried = { i: number; by: DispatchSection['by']; key: string };
  const tried: Tried[] = sections.flatMap((sec): Tried[] => sec.by === 'rest'
    ? sec.arms.map((i) => ({ i, by: sec.by, key: '' }))
    : sec.groups.flatMap((g) => g.arms.map((i) => ({ i, by: sec.by, key: g.key }))));
  // Whether one token can reach both (and so both are tried, in their order).
  const mayShare = (x: Tried, y: Tried) => x.by === 'rest' || y.by === 'rest' || x.by !== y.by || x.key === y.key;
  const rankedT = tried.filter((x, n) => tried.slice(0, n).some((y) => y.i > x.i && mayShare(x, y)));
  const after = (n: number) => tried.slice(n + 1).filter((z) => mayShare(tried[n]!, z));
  const sorted = (xs: Tried[]) => xs.map((x) => x.i).sort((a, b) => a - b);
  return {
    sections,
    ranked: sorted(rankedT),
    marked: sorted(tried.filter((_, n) => after(n).some((z) => rankedT.includes(z)))),
    final: sorted(tried.filter((_, n) => after(n).length === 0)),
  };
}
// The tokens outside which a candidate only repeats an earlier candidate of its list (null: it
// never does, as far as this can tell). A candidate that opens with optional steps (`?` / `*`)
// and continues exactly as an earlier candidate is written — `[many(Decorator), 'export', X]`
// after `['export', X]` — runs that candidate's own steps from the same token wherever none of
// its optional steps can begin: each of them matches nothing there, so it ends where the earlier
// one ends, and the tie goes to the earlier one. It can therefore win only at a token that begins
// one of those optional steps, and that set is the result. Without this the two candidates each
// parse the whole construct, and a construct nested in itself costs 2^depth parses.
// `earlier` are the candidates declared before `e` that are tried wherever they can match; a
// step's FIRST comes from `first` (null: not known, so nothing is concluded).
export function sameAsEarlierOutside(e: RuleExpr, earlier: readonly RuleExpr[], first: (e: RuleExpr) => ReadonlySet<string> | null): ReadonlySet<string> | null {
  const itemsOf = (x: RuleExpr): RuleExpr[] => (x.type === 'seq' ? x.items : [x]);
  const written = new Set(earlier.map((x) => syntaxKey(itemsOf(x))));
  const items = itemsOf(e);
  const lead = new Set<string>();
  for (let k = 0; k < items.length - 1; k++) {
    const opt = items[k]!;
    if (opt.type !== 'quantifier' || opt.kind === '+') return null;
    const f = first(opt);
    if (f === null) return null;
    for (const key of f) lead.add(key);
    if (written.has(syntaxKey(items.slice(k + 1)))) return lead;
  }
  return null;
}
// When a longest-match candidate is tried: only when the token at the candidate's start is in
// ParserIR.tokenSets[first] and, if `second` is set, the token after it is in tokenSets[second]
// (no token there refuses). `null` = always tried. From the grammar's own facts — the FIRST and
// SECOND sets of grammar-analysis.ts (exprFirst / exprSecond), the sets the interpreter prunes its
// candidates with — so a refused candidate cannot match non-empty at that token, and an empty match
// never wins a longest match. Each set is one table test in every target, whatever its size.
// `first` is narrower than FIRST for a candidate that repeats an earlier one of its list behind
// optional steps (see sameAsEarlierOutside): where none of those steps can begin, it would run the
// earlier candidate's steps again, end where that one ends and lose the tie, so it is refused
// there. A token so refused is one the earlier candidate's guard admits: the union of a list's
// `first` sets is still every token a match of the list can begin with.
// `lead`: the candidate's own leading one-token tests, taken over by the guard (see leadOf): its
// first `skip` steps are `ahead` / `aheadCtx` tests of the token at the candidate's start, and the
// guard runs them on the token a target has already buffered, before the candidate's frame, so a
// refusal costs no frame and the candidate's statement runs only its steps after them
// (`steps.slice(skip)`). Adjacent negative tests are one test of the union of their sets. A guard
// with lead tests and no FIRST set has `first` null: it refuses only by its lead tests.
// `pairs`: SECOND by first token (grammar-analysis.ts exprSecondBy): where the token at the start is
// in `when` (literals), the token after it must be in `second` (no token there refuses). Absent: none.
// `paths`: the tokens after the second (token-paths.ts): where the token at the start is one of `when`
// (literals; null: known to be, in a commit's tests), the tokens after it must be a string of `path`'s tree. Absent: none.
export type Guard = { first: GuardSet | null; second: GuardSet | null; lead: LeadTest[]; skip: number; pairs?: Pair[]; paths?: Path[] } | null;
export type Pair = { when: GuardSet; second: GuardSet };
export type Path = { when: GuardSet | null; path: PathNode<GuardSet> };
/** The token sets a path tests. */
export const pathSets = (n: PathNode<GuardSet>): GuardSet[] => [...(n.accept === null ? [] : [n.accept]), ...n.deep.flatMap((d) => [...(d.when === null ? [] : [d.when]), ...pathSets(d.then)])];
const pathWithin = (n: PathNode<GuardSet>, s: GuardSet | null): boolean => s !== null && n.at === 1
  && [...(n.accept === null ? [] : [n.accept]), ...n.deep.map((d) => d.when)].every((q) => q !== null && q.lits.every((l) => s.lits.includes(l)) && q.toks.every((k) => s.toks.includes(k)));
/** One test of the buffered token: whether it is in ParserIR.tokenSets[set] — or, with `ctx`, a
 *  word the context in force reserves (ParserIR.ctxWords) — compared with `is`. */
export type LeadTest = { set: number; is: boolean; ctx: number };   // ctx: an `aheadCtx` test, the word bits its context words read (ctxWordBits; 0: an `ahead` test)
/** The steps a candidate runs inside its frame: those after the tests its guard took over. */
export const guardedSteps = (g: Guard, steps: Step[]): Step[] => (g === null || g.skip === 0 ? steps : steps.slice(g.skip));
/** A member of ParserIR.tokenSets, by its index and its members. */
export type GuardSet = TokenSet & { id: number };

// ── COMMITTED CHOICE: a longest-match list that has one candidate left at a token ──
// A longest-match list (an rd rule's alternatives, a Pratt rule's NUD arms) runs every candidate a
// token admits in a CANDIDATE frame: a checkpoint at the list's start, the best match so far and
// its end compared with each candidate's, a checkpoint after each new best. All of it exists to
// choose among candidates, so where the token leaves ONE candidate there is nothing to choose: the
// candidate's match is the list's match, its failure the list's failure. Which candidates a token
// can admit is the plan's own data — each candidate's Guard (its FIRST set and lead tests, and for
// a NUD arm the literal or kind it is keyed on) — so it is decided here, per dispatch key, once:
// - A key no candidate admits: the list fails there without its frame (`act` null).
// - A key at which exactly one candidate's admission is certain (its first set and lead tests hold
//   for every token with that key, and it has no test that only the run can decide: a SECOND set,
//   a capped arm's binding power) and the others can be admitted only by such run-time tests
//   (`unless`): when none of those admits the token, the certain one is COMMITTED: run without
//   the frame. When one does, the token goes to the frame as before. A key with no certain
//   candidate commits, under the same `unless`, to its earliest-declared one that is no commit point
//   (CommitCand.cut; none: the frame), whose own run-time tests then decide (refused: the list fails,
//   as the frame would with nothing tried).
// - Every other key: the frame (`'frame'`).
// A committed candidate runs as the SINGLE form runs its alternative: a checkpoint only when its
// steps can fail DIRTY (CommitAct.clean false: Step.clean's definition, the one a repetition reads:
// a candidate that fails clean leaves the state as it found it, so its failure needs no undo), and
// a match of no tokens is no match (CommitAct.nullable: such a match cannot win a longest match).
// Sound because the frame would have run exactly that candidate: every other one is refused by
// its guard, so the frame's best is the committed candidate's match or none. guard-refused attempts
// every other candidate at each committed site on real inputs and requires that none would win.
// A token's literal (lid) decides first: `lid` cases name the literals some candidate's test reads
// (its first set, its lead sets, the context's words), each with its action, where it differs from
// its kind's ('frame' included, so that its kind's case does not apply); every other token is
// decided by its kind (`kid`), and a kind no case names goes to the frame. Keys are texts / kind
// names, as Dispatch's are. Absent: no key commits or fails.
// What a run still tests of a candidate at a key (CommitTest): its first-token test unless every
// token of the key passes it (`first`), and those of its lead tests (indices into Guard.lead) that
// some token of the key fails or that read the context; a SECOND set and a capped arm's binding
// power are always tested.
export type CommitTest = { arm: number; first: boolean; lead: number[]; pairs?: number[]; paths?: number[] };
// arms: the group of alternatives it runs as one (RdRule.shares; `arm` its first). or: the other
// units of a list whose candidates no two tokens admit together, each run alone where its own tests hold.
export type CommitAct = CommitTest & { nullable: boolean; clean: boolean; unless: CommitTest[]; arms?: number[]; or?: CommitAct[] };
export type CommitCase = { keys: string[]; act: CommitAct | null | 'frame' };
export type Commit = { lid: CommitCase[]; kid: CommitCase[] };
/** What the commit analysis reads of one candidate: its first-token set (null: any token), its lead
 *  tests, whether it has a test only the run decides, whether its steps can match nothing / fail
 *  clean, and the kinds at which it has no commit form (an interpolated template arm). */
export type CommitCand = { first: TokenSet | null; lead: LeadTest[]; runtime: boolean; nullable: boolean; clean: boolean; frameAt?: string[]; pairs?: TokenSet[]; paths?: TokenSet[]; cut?: boolean; second?: TokenSet | null };
// Candidates that no two tokens admit together (`shares`: RdRule.shares; `apart`: two second sets share no
// token): each unit of them (a candidate, or a group that shares a prefix) runs alone where its own tests hold.
// slashLits: the slash literals (slashFormsOf; none: []). A token carrying one is a slash whose form its
// reader demands, so no commit act decides it: the frame does, where each candidate reads it itself.
type CommitTables = { kinds: string[]; puncts: string[]; kindsOf: (text: string) => ReadonlySet<string>; tokenSets: TokenSet[]; ctxWords: string[]; slashLits: readonly string[]; shares?: readonly AltGroup[]; apart?: (a: TokenSet, b: TokenSet) => boolean };
/** The frame's Dispatch once a Commit decides some keys: a `lid` / `kid` group whose every token the
 *  commit switch returns at (it fails there, or commits with no `unless`) is never reached by the
 *  frame, so it is dropped (and `ranked` recomputed over the candidates left). Where the switch
 *  returns at every token (every literal it names and every kind a parser can buffer, `kinds`, and
 *  punctuation), the frame is never reached at all: it has no candidate left. */
export function frameDispatch(d: Dispatch, c: Commit, kindsOf: (text: string) => ReadonlySet<string>, kinds: readonly string[]): Dispatch {
  const decided = (a: CommitCase['act']) => a === null || (a !== 'frame' && a.unless.length === 0);
  const lidAct = (l: string) => c.lid.find((x) => x.keys.includes(l))?.act;
  const kidAct = (k: string): CommitCase['act'] => { const x = c.kid.find((y) => y.keys.includes(k)); return x === undefined ? 'frame' : x.act; };
  const lidDead = (l: string) => { const a = lidAct(l); return a !== undefined ? decided(a) : [...kindsOf(l)].every((k) => decided(kidAct(k))); };
  const kidDead = (k: string) => decided(kidAct(k)) && c.lid.every((x) => decided(x.act) || !x.keys.some((l) => kindsOf(l).has(k)));
  if (c.lid.every((x) => decided(x.act)) && ['', ...kinds].every((k) => decided(kidAct(k)))) return NO_DISPATCH;
  let pruned = false;
  const sections = d.sections.flatMap((sec): DispatchSection[] => {
    if (sec.by === 'rest') return [sec];
    const groups = sec.groups.filter((g) => !(sec.by === 'lid' ? lidDead(g.key) : kidDead(g.key)));
    if (groups.length < sec.groups.length) pruned = true;
    return groups.length ? [{ by: sec.by, groups }] : [];
  });
  return pruned ? dispatchFrom(sections) : d;
}
export function commitOf(cands: CommitCand[], P: CommitTables): Commit | undefined {
  // A token class: a literal the tests read (or none of them: null) and a kind.
  type Cls = { lit: string | null; kind: string };
  const inSet = (s: TokenSet, c: Cls) => (c.lit !== null && s.lits.includes(c.lit)) || s.toks.includes(c.kind);
  const firstHolds = (j: number, c: Cls) => cands[j]!.first === null || inSet(cands[j]!.first!, c);
  // One lead test on the class: 'yes' / 'no', or 'maybe' (a context word: the context in force decides).
  const leadAt = (l: LeadTest, c: Cls): 'yes' | 'no' | 'maybe' => {
    const x = inSet(P.tokenSets[l.set]!, c);
    if (!x && l.ctx && c.lit !== null && P.ctxWords.includes(c.lit)) return 'maybe';
    return x === l.is ? 'yes' : 'no';
  };
  const lead = (j: number, c: Cls) => { const r = cands[j]!.lead.map((l) => leadAt(l, c)); return r.includes('no') ? 'no' : r.includes('maybe') ? 'maybe' : 'yes'; };
  const viable = (j: number, c: Cls) => firstHolds(j, c) && lead(j, c) !== 'no';
  // A pair test (Guard.pairs) or a path (Guard.paths) reads the tokens after the first: only the run
  // decides it, at the literals of its `when`.
  const whenAt = (ws: TokenSet[] | undefined, cs: Cls[]): number[] => (ws ?? []).flatMap((w, k) => (cs.some((c) => c.lit !== null && w.lits.includes(c.lit)) ? [k] : []));
  const pairAt = (j: number, c: Cls) => whenAt(cands[j]!.pairs, [c]).length > 0 || whenAt(cands[j]!.paths, [c]).length > 0;
  const certain = (j: number, c: Cls) => firstHolds(j, c) && lead(j, c) === 'yes' && !cands[j]!.runtime && !pairAt(j, c);
  const testAt = (j: number, cs: Cls[]): CommitTest => {
    const pairs = whenAt(cands[j]!.pairs, cs), paths = whenAt(cands[j]!.paths, cs);
    return {
      arm: j,
      first: !cs.every((c) => firstHolds(j, c)),
      lead: cands[j]!.lead.flatMap((l, k) => (cs.every((c) => leadAt(l, c) === 'yes') ? [] : [k])),
      ...(pairs.length ? { pairs } : {}), ...(paths.length ? { paths } : {}),
    };
  };
  // The viable candidates as units no two of which the second token admits, or null (see CommitTables.apart).
  const apartUnits = (V: number[]): number[][] | null => {
    if (P.apart === undefined || V.length < 2 || V.some((j) => cands[j]!.nullable || cands[j]!.cut || cands[j]!.frameAt !== undefined)) return null;
    const units: number[][] = [];
    for (const j of V) {
      const g = P.shares?.find((x) => x.arms.includes(j));
      if (g !== undefined && !g.arms.every((i) => V.includes(i))) return null;
      if (g === undefined || g.arms[0] === j) units.push(g?.arms ?? [j]);
    }
    const sec = units.map((u) => cands[u[0]!]!.second ?? null);
    if (units.length > 1 && sec.some((a, i) => a === null || sec.some((b, k) => k > i && (b === null || !P.apart!(a, b))))) return null;
    return units;
  };
  const actAt = (cs: Cls[]): CommitAct | null | 'frame' => {
    const V = cands.map((_, j) => j).filter((j) => cs.some((c) => viable(j, c)));
    if (V.length === 0) return null;
    // (a slash literal: its candidates read the token in the form each demands; a commit act would take
    // it as the guessed form, as the first-token test it skips would)
    if (cs.some((c) => c.lit !== null && P.slashLits.includes(c.lit))) return 'frame';
    if (V.some((j) => cs.some((c) => viable(j, c) && cands[j]!.frameAt?.includes(c.kind)))) return 'frame';
    const units = apartUnits(V);
    if (units !== null) {
      const [a, ...or] = units.map((u): CommitAct => ({ ...testAt(u[0]!, cs), ...(u.length > 1 ? { arms: u } : {}), nullable: false, clean: u.every((j) => cands[j]!.clean), unless: [] }));
      return { ...a!, ...(or.length ? { or } : {}) };
    }
    const sure = V.filter((j) => cs.every((c) => certain(j, c)));
    if (sure.length > 1) return 'frame';
    // (with no certain candidate, the earliest-declared one that is no commit point: a commit point runs
    // only as its cut candidate, in the frame (cutsFirst); with none, the frame)
    const i = sure[0] ?? V.find((j) => !cands[j]!.cut);
    if (i === undefined) return 'frame';
    return { ...testAt(i, cs), nullable: cands[i]!.nullable, clean: cands[i]!.clean, unless: V.filter((j) => j !== i).map((j) => testAt(j, cs)) };
  };
  const same = (x: CommitCase['act'], y: CommitCase['act']) => JSON.stringify(x) === JSON.stringify(y);
  const group = (keyed: Array<[string, CommitCase['act']]>): CommitCase[] => {
    const out: CommitCase[] = [];
    for (const [k, act] of keyed) { const g = out.find((c) => same(c.act, act)); if (g) g.keys.push(k); else out.push({ keys: [k], act }); }
    return out;
  };
  const lits = new Set<string>();
  for (const c of cands) {
    for (const l of c.first?.lits ?? []) lits.add(l);
    for (const t of c.lead) { for (const l of P.tokenSets[t.set]!.lits) lits.add(l); if (t.ctx) for (const w of P.ctxWords) lits.add(w); }
  }
  const kidActs = new Map<string, CommitCase['act']>(P.kinds.map((k) => [k, actAt([{ lit: null, kind: k }])] as const));
  // A punctuation token always carries its literal, so the punctuation kind ('') has no token of
  // its own to decide: its case is the action most punctuation literals take (each literal is
  // decided by itself, read by a test or not), and only the literals that act otherwise are listed.
  const punctAct = new Map(P.puncts.filter((p) => P.kindsOf(p).has('')).map((p) => [p, actAt([...P.kindsOf(p)].map((kind) => ({ lit: p, kind })))] as const));
  {
    const n = new Map<string, { act: CommitCase['act']; n: number }>();
    for (const [p, act] of punctAct) if (P.kindsOf(p).size === 1) { const k = JSON.stringify(act); const e = n.get(k); if (e) e.n++; else n.set(k, { act, n: 1 }); }
    const most = [...n.values()].reduce<{ act: CommitCase['act']; n: number } | null>((m, e) => (m === null || e.n > m.n ? e : m), null);
    if (most !== null) kidActs.set('', most.act);
  }
  const lidKeys: Array<[string, CommitCase['act']]> = [];
  for (const l of [...new Set([...lits, ...punctAct.keys()])].sort()) {
    const ks = [...P.kindsOf(l)];
    if (ks.length === 0) continue;   // no token carries it
    const act = punctAct.get(l) ?? actAt(ks.map((kind) => ({ lit: l, kind })));
    if (ks.length === 1 && same(act, kidActs.has(ks[0]!) ? kidActs.get(ks[0]!) as CommitCase['act'] : 'frame')) continue;   // its kind's case decides it alike
    lidKeys.push([l, act]);
  }
  const kidKeys = [...kidActs].filter(([, act]) => act !== 'frame');
  const lid = group(lidKeys), kid = group(kidKeys);
  if (![...lid, ...kid].some((c) => c.act !== 'frame')) return undefined;
  return { lid: lid.filter((c) => !(c.act === 'frame' && kid.length === 0)), kid };
}
// One NUD arm of a Pratt rule, by the bucket that holds its plan and its index there.
export type NudRef =
  | { kind: 'tok'; index: number }       // nudToks[index]
  | { kind: 'bracket'; index: number }   // nudBrackets[index]
  | { kind: 'seq'; index: number; capBp?: number }   // nudSeqs[index]; capBp: a capped prefix operator's arm (`op $` at its rbp), a candidate only when minBp < capBp
  | { kind: 'capped'; index: number }    // nudCapped[index] — a candidate only when minBp < capBp
  | { kind: 'prefix' };                  // the prefix-operator arm (`prefix $`), every op of `prefix`
export type Bracket = { first: string; steps: Step[] };          // a literal-led sequence (grouping/array; LED call/index)
export type PrattRule = {
  kind: 'pratt';
  name: string;       // the rule name: the parse fn names and the CST node label
  nudToks: string[];                                  // NUD: a bare token wrapped in a node
  nudBrackets: Bracket[];                             // NUD: '(' … ')' / '[' … ']'
  nudSeqs: Step[][];                                  // NUD: a general sequence (guarded ident, class expr), tried with backtracking
  nudSeqGuard: Guard[];                               // parallel to nudSeqs: when each seq is a candidate (see Guard)
  // Tail closure is decided by the construct that builds a node: only a NUD that does not end in
  // a fresh operand, or an access-tail LED, leaves a node that access tails (and postfix ops) may
  // extend. Prefix and binary nodes always close the tail.
  nudBracketClosesTail: boolean[];                    // parallel to nudBrackets: ends in a fresh operand (`... $`)
  nudSeqClosesTail: boolean[];                        // parallel to nudSeqs: ends in a fresh operand
  // PREFIX-SHAPED NUDs: an arm ending in an operand of this rule read at an operator's level (a
  // ruleBp step: `atLevel(op, $)`, a capped prefix's `op $`) builds a node of the prefix-unary form
  // (FORM_UNARY: not a target, no noUnaryLhs left operand) and closes the tail, as a prefix
  // operator's does: TypeScript's type assertion `<T>e`. Every other bracket / sequence arm: FORM_TARGET.
  nudBracketForm: AssignForm[];                       // parallel to nudBrackets
  nudSeqForm: AssignForm[];                           // parallel to nudSeqs
  // CAP PROPAGATION through a trailing operand: a node whose rightmost child is a self operand
  // parsed as a full expression (bp 0) takes that operand's cap, so `...() => {}` and
  // `a ? b : () => {}` are capped and a trailing `|| x` / `? :` stays unconsumed (the binary
  // operator's right operand does the same: PrattLowering.binary). False throughout in a rule with
  // no capped arm, which never returns capped; a chain-rhs operand (at its level's bp, above every
  // cap) is never capped either.
  nudBracketCapsFromTail: boolean[];                  // parallel to nudBrackets
  // parallel to nudBrackets: the closing literal of a BOUNDED arm, else null: one that is exactly
  // `open B close` with B closed for the pair (BRACKET CHECK), so a match of it ends one past the
  // token closeAt finds. It is tried after every other candidate of the list (its Dispatch puts
  // it last), and not at all where the best so far already ends past that token: it cannot win.
  nudBracketClose: Array<string | null>;
  nudSeqCapsFromTail: boolean[];                      // parallel to nudSeqs
  nudSeqPredictive: boolean;                          // all nudSeqs non-null & pairwise disjoint → render a switch
  nudCapped: Array<{ steps: Step[]; capBp: number }>; // NUD: an assignment-level capped sequence (arrow function) — parsed only when minBp < capBp, admits no led
  nudOrder: NudRef[];                                 // every NUD arm above and the prefix arm, in declaration order: the longest-match candidates
  nudNames: string[];                                 // parallel to nudOrder: each arm's name (the prefix arm: opNames.prefix); see Step, NAMES
  nudDispatch: Dispatch;                              // how a target reaches the nudOrder arms a token admits
  nudCommit?: Commit;                                 // the keys at which one NUD arm is left (see Commit); absent: none
  // COMMIT POINTS (RuleExpr.cut; docs/GRAMMAR.md "Commit points"), in declaration order: NUD arm `arm`
  // (an index into nudOrder: a bracket, seq or capped arm) has `cut` steps in its steps. It is tried
  // FIRST at each of its keys (the literals it begins with: cutsFirst puts it first in their cases of
  // the frame's first literal switch, and nowhere else), as its CUT CANDIDATE: the engine's cut flag
  // cleared, the arm run, the flag read (and the outer one put back). Set: the arm is the choice (its
  // match the NUD's, returned at once; its failure the NUD's failure, and not kept by the candidate
  // memo: cfmEndCut). Clear: an ordinary candidate (ranked by declaration order: Dispatch.ranked).
  // run: with more than one key, the arm's steps as one step, shared (printed once per key), so
  // each key's case calls it (Go's big-function line); absent in a shape form, which prints in place.
  nudCut?: Array<{ arm: number; keys?: string[]; run?: Extract<Step, { t: 'seq' }> }>;
  nudCappedGuard: Guard[];                            // parallel to nudCapped: when each capped seq is a candidate (see Guard)
  // requireAssignTarget: the operand (prefix) / left operand (binary, postfix) must have FORM_TARGET,
  // else the whole Pratt call fails; noUnaryLhs: the left operand must not have FORM_UNARY;
  // operandsAt: neither operand may have FORM_SKIP, the form of a node a `skipped` operator builds
  // (grammar-analysis.ts Ladder.operandsAtOps / skipOps).
  prefix: Array<{ op: string; rbp: number; requireAssignTarget: boolean; form: AssignForm; when?: { mask: number; val: number }; cap?: number }>;   // when: a gated operator (an operator only where the word passes); cap: its level cap (grammar-analysis levelCaps: an operand only while minBp < cap)  // NUD: prefix op then operand at rbp; form = the node's
  binary: Array<{ op: string; lbp: number; rbp: number; requireAssignTarget: boolean; noUnaryLhs: boolean; operandsAt?: true; skipped?: true; assignTargetCtx?: true; needCtx?: number; accLeft?: number }>;   // assignTargetCtx: a assignTargetOps operator (it can fail the call after the NUD, as requireAssignTarget does)   // needCtx: assignTargetOps: the pass bit the left operand must have; accLeft: the pass bits the node takes from its left operand (assign-targets.ts)  // LED: infix op, bind iff lbp > minBp, rhs at rbp
  leds: Bracket[];                                    // LED: mixfix continuation (call/member/index), tried before operators
  ledNames: string[];                                 // parallel to leds: each arm's name
  ledLeftNames: string[];                             // parallel to leds: the name of its left operand (the self `$`; derived: `left`)
  ledAccessTail: boolean[];                           // parallel to leds: a "closed punct-connector" tail (member/call/index) — disabled once a postfix binds
  ledLbp: Array<number | null>;                       // parallel to leds: precedence gate (ternary/in/instanceof) — bind only when lbp > minBp; null = bind maximally tight
  ledSameLine: boolean[];                             // parallel to leds: a leading `sameLine` guard (TS type tails) — the connector must be on the operand's line
  ledNotLeftLeaf: Array<string[] | null>;             // parallel to leds: skip this led when the left node's head-leaf text is in this set (`void.x` etc.)
  ledWhen: Array<{ mask: number; val: number } | null>;   // parallel to leds: a gated led (LedPrec.when: `in` under [~In]) is tried only where the word passes (word & mask) === val
  ledForm: number[];                                  // parallel to leds: the built node's form (a binary-connector led, `a < T >`/`a as T`, is not a target; with target contexts, plus its leaf bits)
  // Present iff the grammar declares target contexts (assign-targets.ts): each NUD arm's form
  // (parallel to nudOrder), a postfix token arm's, the binary node's (its leaf bits; accLeft: the
  // pass bits it takes from its left operand), the postfix operator node's, a prefix node's leaf bits.
  nudForm?: ArmForm[];
  postfixTokForm?: number[];
  binForm?: { leaf: number; accLeft: number };   // accLeft: what every operator's node takes (PrattRule.binary accLeft: each one's)
  postForm?: number;
  preLeaf?: number;
  ledClosesTail: boolean[];                           // parallel to leds: not an access tail, or ends in a negative lookahead (`Foo<T>` then nothing)
  ledCapsFromTail: boolean[];                         // parallel to leds: its trailing self operand's cap is the node's (see nudSeqCapsFromTail): the ternary's `: $`
  // parallel to leds: the MIXFIX OPERAND RE-BIND (the interpreter's matchMixfixLed). A led
  // `<L1> $ <L2> …` (its connector, then this rule, then a literal) whose greedy operand took the L2
  // it needs fails; the re-bind then retries the operand CAPPED at each depth-0 L2 token inside what
  // the greedy operand took (brackets `( [ {` counted), in order, and takes the first where the
  // operand ends exactly at that token and L2 and the rest match. The cap is the token stream ending
  // there: a capped parse is a parse of a shorter input. The re-bind runs on the led's failure path
  // only, and undoes itself when it fails. The L2 text when the led has the shape and L2 is
  // punctuation (a word L2 is no punctuation token, so it has no candidate), else null.
  ledRebind: Array<Kept<string> | null>;
  // parallel to leds: how many of its first steps are the ones the led before it (of the same first literal) begins with too,
  // where they hold a rule call: the START the two share (ledStarts); 0: none.
  ledAlike?: (Kept<number> | 0)[];
  ledClean: boolean[];                                // parallel to leds: its steps after the connector fail clean (Step.clean), so a failed attempt has built no node: its block undoes the position and the scratch list only, with no builder checkpoint
  postfixToks: string[];                              // LED: a postfix token `$ X` (e.g. a tagged template), tried like a mixfix led (also an access tail)
  postfixTokNames: string[];                          // parallel to postfixToks: each arm's name
  // The names of the synthesized operator forms (a prefix / binary / postfix node); null when the
  // rule declares no operators. An operator itself is named by its text (`prefix[i].op` ...).
  opNames: { binary: string; prefix: string; postfix: string } | null;
  postfix: Array<{ op: string; lbp: number; requireAssignTarget: boolean }>;  // LED: a postfix operator `$ ++` — binds iff lbp > minBp + !tailClosed, no rhs, closes the tail
  postfixSameLine: boolean;                           // the postfix arm is `$ sameLine ++` (a restricted production): the operator binds only on its operand's line
  // Present iff the template token is in nudToks / postfixToks: the rule that parses the
  // `${…}` holes of a template matched there — the one that reference declares (RuleExpr ref.hole).
  nudTplHole?: string;
  postfixTplHole?: string;
  // Present iff the NUD template reference is `cooked` (RuleExpr ref.cooked): every piece of a
  // template matched there must have a cooked value; 'substituted': only an interpolated one's.
  nudTplCooked?: 'all' | 'substituted';
  // The implicit calls that are counted sites of the nesting limit (DepthPlan): the prefix
  // operator's operand, the binary operator's right side (binary: of the operators binRhsCounted
  // takes, PrattOpTables' lv), the NUD / postfix template's holes.
  lv?: { prefix?: true; binary?: true; nudTpl?: true; postfixTpl?: true };
  // Present iff the NUD template reference stands in a `ctx` group (`ctx(eqs, withHoles(T, R))`): the
  // word the arm is matched in, `(word & keep) | set` (ctxWord), so its holes are read in it (the
  // token's own holeCtx applies on top, as at every reference).
  nudTplCtx?: { keep: number; set: number };
};
// The assignment-target form of a Pratt node (the interpreter's notAssignTarget), decided by the
// construct that builds it: an operator node is not a target, a prefix-unary one (`-x`, not
// `++x`) is also refused as a noUnaryLhs left operand; every other node is a target.
export const FORM_TARGET = 0, FORM_NOT_TARGET = 1, FORM_UNARY = 2;
// The fourth low value: a node a skipped operator built (PrattRule.binary `skipped`; api.ts
// operandsAt): not a target, not unary, and neither operand of an operandsAt operator. Only a rule
// with an operandsAt operator writes or reads it (prattForms `opAt`).
export const FORM_SKIP = 3;
export type AssignForm = typeof FORM_TARGET | typeof FORM_NOT_TARGET | typeof FORM_UNARY;
// A grammar that declares target contexts (Grammar.assignTargets; assign-targets.ts) widens the form
// to a BITMASK, one byte in every target: FORM_LOW masks today's meaning above; context i has a
// PASS bit (its node passes the context) and a LAST bit (its node is a `last` arm of it). A grammar
// without contexts never sets a bit above FORM_LOW, and its printed parser tests the form as before.
export const FORM_LOW = 3, FORM_MAX_CONTEXTS = 3;
export const formPass = (i: number): number => 4 << (2 * i);
export const formLast = (i: number): number => 8 << (2 * i);
export type RuleIR = RdRule | PrattRule;

// Stateful regex-vs-division disambiguation (the JS `/` problem): a `/` starts a regex
// literal in expression context but is division after a value. The lexer threads the
// previous token + a control-head paren stack to decide; the predicate sets are baked
// from the grammar's `regexContext`. Mirrors lexer.ts's prevIsValue exactly (VALUE_FN: the rule, lex-family.ts valueFn).
export const VALUE_FN = 'lexIsValue';
// Called where a name with an escape was read (ParserIR.noteEscapes; every such name goes through IDENT_ESC): the target prints it.
export const ESC_NOTE = 'lexEscNote';
export type RegexCtx = {
  regexToken: string;          // the token flagged `regex`, gated on expression context
  identToken: string;          // identifier token kind (for the keyword-vs-value test)
  divisionTypes: string[];     // prev TOKEN KINDS after which `/` is division
  divisionTexts: string[];     // prev TEXTS after which `/` is division
  regexTexts: string[];        // expression-start keywords (a `/` after them is a regex)
  parenHeadKw: string[];       // keywords whose `(` is a control head (regex after its `)`)
  memberAccess: string[];      // accessors that make a following keyword a member name, not a head
  postfixAfterValue: string[]; // ambiguous postfix/prefix ops (e.g. `!`): value only in postfix
};

// Template literals with `${…}` interpolation: a STATEFUL lexer split. A `` ` `` opens a
// span scanned to the next `${` (→ $templateHead) or closing `` ` `` (→ the whole token,
// no substitution); a `}` that closes a hole resumes the span (→ $templateMiddle / Tail).
// A `templateStack` of brace-depths tracks which `}` closes the hole vs. a nested `{…}`.
// The parser assembles head·hole·(middle·hole)*·tail into a synthetic `$template` node; the rule
// that parses a hole is the matching reference's (PrattRule.nudTplHole / postfixTplHole).
export type TplCfg = {
  token: string;        // the token flagged `template`; its NoSubstitution form is a plain leaf
  open: string;         // `` ` ``
  interpOpen: string;   // `${`
  interpClose: string;  // `}`
  braceOpen: string;    // `{` — a nested one deepens the hole, so its `}` is not the closer
  // One well-formed escape (the token's `escapeValid`): an untagged template's opening span
  // rejects a `\` that does not begin one. Null when the token declares none.
  escapeValid: TokenPattern | null;
  // The word each hole is parsed in, `(word & keep) | set` (ctxWord; TemplateDelimiters.holeCtx);
  // null: the word in force. Every template matcher sets it around each hole and puts it back.
  holeCtx: { keep: number; set: number } | null;
};

/** Whether a Pratt rule of `ir` has a `cooked` template reference (PrattRule.nudTplCooked): the
 *  engine then checks pieces and records the farthest piece it refused. */
export const tplCookedUsed = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.nudTplCooked !== undefined);
/** The hole rules of the `cooked` template references (a target that specializes its template
 *  matcher per hole rule prints a checking variant for each). */
export const tplCookedHoles = (ir: Pick<ParserIR, 'rules'>): string[] => [...new Set(ir.rules.flatMap((r) => (r.kind === 'pratt' && r.nudTplCooked !== undefined && r.nudTplHole !== undefined ? [r.nudTplHole] : [])))];
/** The kids a recovery engine's walk over a `cooked` template reads (recovery-family.ts TplCooked):
 *  the template token, head, middle and tail; null without a `cooked` reference. */
export const tplCookedKids = (ir: Pick<ParserIR, 'rules' | 'tpl'>, ids: LexIdPlan): { tok: number; head: number; middle: number; tail: number } | null =>
  (tplCookedUsed(ir) && ir.tpl ? { tok: kidOf(ids, ir.tpl.token), head: kidOf(ids, '$templateHead'), middle: kidOf(ids, '$templateMiddle'), tail: kidOf(ids, '$templateTail') } : null);
/** Every rule that parses template holes in `ir` (a Pratt rule's template arms, a template `tok`
 *  step's hole), in first-use order: a target whose template matcher cannot take the hole rule as
 *  an argument emits one matcher per entry. */
// lenient: only the references that match a template without checking its pieces (all but the
// `cooked` NUD arms): the holes whose unchecked matcher the engine calls (a recovery engine calls
// it for every hole: its repair matches a refused cooked template unchecked, recovery-family.ts riTpl).
export function tplHoleRules(ir: ParserIR, lenient = false): string[] {
  const out = new Set<string>();
  const visit = (st: Step): void => { if (st.t === 'tok' && st.hole !== undefined) out.add(st.hole); stepKids(st).forEach(visit); };
  for (const r of ir.rules) {
    if (r.kind === 'pratt') {
      if (r.nudTplHole !== undefined && !(lenient && r.nudTplCooked !== undefined)) out.add(r.nudTplHole);
      if (r.postfixTplHole !== undefined) out.add(r.postfixTplHole);
    }
    for (const body of ruleBodies(r)) body.forEach(visit);
  }
  for (const body of ir.lookaheads) body.forEach(visit);
  return [...out];
}

// Newline-only mode (lexer.ts): an engine-emitted NEWLINE token spanning every line break
// outside flowOpen/flowClose.
export type NewlineCfg = {
  token: string;
  flowOpen: string[];
  flowClose: string[];
};

// Indent mode (IndentConfig, src/grammar/types.ts): the lexer of an indent grammar is the shared
// family's (src/ir/indent-family.ts), which reads this plan; names are token names and literal texts.
export type IndentPlan = {
  indentToken: string; dedentToken: string; newlineToken: string;
  flowOpen: string[]; flowClose: string[];
  comment: string | null; commentExcept: string | null;
  keyValueSep: string;
  flowSepAfter: string[];     // IndentConfig.flowSeparatorAfterTokens
  foldTokens: string[];
  blockScalar: { introducers: string[]; token: string; documentMarkers: string[] } | null;
  rawBlock: string | null;   // the token of `indent.rawBlock` with its default signature (`:mode` at the end of a line)
  compactIndicators: string[];
  tagScope: { tagToken: string; directiveTokens: string[]; activateTokens: string[]; resetTokens: string[]; builtinHandles: string[]; handle: TokenPattern; directiveLead: TokenPattern } | null;
  // Per scanned token that has one: its pattern outside flow delimiters (TokenDecl.blockPattern),
  // whether it is matched only there (blockOnly), whether it is a quoted scalar (string).
  variants: Record<string, { blockPattern?: TokenPattern; blockOnly?: true; string?: true }>;
  // The key indicator's look-ahead, read off the token patterns (keyLookahead): `keyKinds`, the
  // kinds whose pattern ends in a look-ahead that requires the indicator (a plain or quoted scalar
  // in key position); `keyBefore`, the kinds declared after one of them that can start where it
  // starts (their first characters meet): a token of such a kind becomes the key kind when the
  // indicator follows it.
  keyKinds: string[]; keyBefore: string[];
};

// ── REUSE SITES: nested subtree reuse for the incremental document ──
// A SITE is a call of an rd rule from a repetition's body (a `rule` step under a `star`, through
// `seq` / `alt`; and every other call of a rule that is such a callee) whose callee's parse is a function of the tokens from its start alone: it reads no
// state it inherits from its caller. A node made at a site gets a ROW (reuse-family.ts: its tokens,
// the tokens its parse read, its slot's span, its handle), and at a site an edit adopts the old row
// that starts at the same token instead of parsing. `planSites` proves the condition per callee
// from the grammar and marks the steps (Step.site: the callee's row id, 1-based index into
// SitePlan.rules); a callee it cannot prove is REFUSED with the reason (SitePlan.refused), never
// skipped silently. What a callee may not do:
// - be a Pratt rule, or reach one (a Pratt frame leaves form / tail / capped for its caller and
//   rebinds slots: not proven for rows), be a demand twin, carry a target form, a pick or the
//   entry's empty alternative;
// - read the context word it inherits (`when` / `aheadCtx` outside a `ctx` body whose word is a
//   constant, itself or through a call);
// - read the element-name register it inherits (`mkTest` outside a `mk` body that ran `open`
//   first, itself or through a call).
// A leading `adjacent` is allowed: the gap before a node's first token is the same in the old and
// the new stream wherever a node is adopted (before the edit both tokens are unchanged; after it
// the alignment keeps each suffix token's gap: reuse-family.ts `glued`).
// - take a step of a kind reads.ts does not name: what such a step reads of its caller is not known.
// What a callee reads is computed (reads.ts readsOf), lookaheads and Pratt rules included; what a row holds of it is kept.ts's table.
// An indent grammar is judged by these conditions like any other: its indent stack is the lexer's, and the parser reads the
// Indent, Dedent and Newline TOKENS it made (reads.ts: no step reads the stack itself).
// Nor does a measure memo (markPicks): a kept end lives in the frame that found it and brings back what its run read, so a row's ext is the
// same with it.
// Grammar-level: no nested site in a grammar with a multi-slot entry group.
//
// ENTRY GROUP (SitePlan.entry, entryGroupOf): a grammar whose entry rule is one repetition of rule
// calls (plan A: `star(rule)` / `star(alt(rule, ...))`), or an optional head rule and a repetition of
// token-led segments (plan B: `[opt(headRule)] star(seq(loopTok, opt(loopRule)))`), has ONE site
// instead (with plan B's head, two), the body of that repetition: each iteration that consumed makes a row (so the rows partition the token stream, in
// order, and none nests), its ext the tokens read by every branch the iteration tried.
// THE UNIT, one rule for both kinds of group: the largest part of an iteration whose result does
// not read state of the frame around it. In the entry group that is the whole iteration: the
// context word at the entry is the constant 0 and the entry rule's frame holds nothing the body
// reads. In a nested group it is the callee's call: the steps before it in its iteration may read
// the frame around them (html's `mkTest more` reads the parent's element name: whether this start
// tag ends the parent) and must run before the lookup; adopting before them gives a wrong tree
// (test/portable-edits.ts, html: `<dd>` renamed `<p>` over a `<div>` child).
// So in the entry group the callee conditions above do not apply (a Pratt rule, a template are
// all fine), the callees run in their PLAIN form (nothing below makes a row, so no frame below has
// to put the table back), and only the entry rule has a recording form. The row at a token is found
// by a binary search on token end (reuse-family.ts siteSeek): no per-token index is built.
// No step is marked for it (a mark would change which steps are shared): the entry rule's single
// alternative is the repetition, and a target prints that rule's recording form through a
// StepLowering with `iter`.
// What a parse without a document pays for the sites: nothing. The rules that can make a row
// (Forms.siteRules, formsOf) have a second, RECORDING form, which only a document's parse runs: a
// site step adopts or records there, and each of its frames that undoes puts the table's length
// back to what it was when the frame opened (a local of the frame: no checkpoint carries it). The
// plain form of every rule, and the checkpoint, are those of a grammar without sites.
// STATEMENT-LEVEL SITES (every target): the conditions on a callee are that it is an rd rule and
// nothing else. "Reaches a Pratt rule" is no refusal: an operator rule on the way to a site has a
// recording form of its own, entered in an edit's parse only (planSites, THE RECORDED RULES); a
// template's frame, a lookahead and a re-bind call the plain forms, so rows stop there. The frames
// that must put the table back are those of both kinds of rule (cleanRules says which do). "Reads the
// inherited context word" is no refusal: the word is part of a row's key (SitePlan.word; key =
// row id | word << SITE_WORD_SHIFT), so a node is reused only under the word it was parsed under.
// A grammar with an entry group then has nested sites below it (javascript: statements in a
// block, class members, switch cases), their ids after the group's (SitePlan.base), and the same
// in-repetition calls in Pratt rules' bodies carry the mark too (inert in the plain forms: a mark makes a step
// "another step" to shareSteps, and without it one shared plain function would be printed twice).
// An entry group: `gid` the row id of the repetition's iterations (ENTRY_GID); `rules` the rules an
// iteration is one call of (plan A), empty when an iteration is a token-led segment (plan B); `head`
// the row id of plan B's head (`opt(headRule)` before the repetition: a site outside a repetition,
// allowed for the entry rule only; ENTRY_HEAD_GID), null without one; `multi`: an iteration can leave
// other than one slot (plan B: the loop token's leaf when the builder keeps it, the loop rule's node
// when it follows), so its row can be a HEAD row (kind 3) after its slot rows (reuse-family.ts).
export type EntryGroup = { gid: Kept<number>; rules: string[]; head: Kept<number> | null; multi: boolean };
export const ENTRY_GID = 1, ENTRY_HEAD_GID = 2;
export type SitePlan = { records: ReadonlySet<string>; rules: Kept<string>[]; refused: { rule: string; why: string }[]; entry: EntryGroup | null; base: number; word: boolean };
/** A row's key (its rid cell): the row id plus, in a plan whose rows are keyed by the context word (SitePlan.word), the word shifted by this. */
export const SITE_WORD_SHIFT = 8;
const subSteps = (s: Step): Step[][] => {
  switch (s.t) {
    case 'star': return [[s.step]];
    case 'sep': return [[s.elem]];
    case 'opt': case 'seq': case 'ctx': case 'mk': return [s.steps];
    case 'alt': return s.branches;
    default: return [];
  }
};
const callsNamed = (steps: Step[], name: string): boolean => steps.some((s) => ((s.t === 'rule' || s.t === 'ruleBp') && s.name === name) || (s.t === 'tok' && s.hole === name) || subSteps(s).some((b) => callsNamed(b, name)));
// The entry group of the entry rule `entryName`, read off its shape (see ENTRY GROUP above), or null:
// any other entry shape has none (and no reuse but nested sites). Nor has an entry rule a rule calls (`{ Program }`): its
// iterations are then not all top-level ones, and a run of entry rows (to the edit, or to the end) would go on over the `}`.
function entryGroupOf(rules: RuleIR[], entryName: string, keep: Keep): EntryGroup | null {
  const entry = rules.find((r) => r.name === entryName);
  if (!entry || entry.kind !== 'rd' || entry.alts.length !== 1) return null;
  if (rules.some((r) => ruleBodies(r).some((b) => callsNamed(b, entryName)))) return null;
  const alt = entry.alts[0]!;
  const last = alt.at(-1);
  if (last?.t !== 'star' || alt.length > 2) return null;
  // Plan B's iteration: the loop token, then the loop rule when it follows.
  const seg = (st: Step): Step | null => (st.t === 'seq' && st.steps.length === 2 && st.steps[0]!.t === 'tok' && st.steps[1]!.t === 'opt' && st.steps[1]!.steps.length === 1 && st.steps[1]!.steps[0]!.t === 'rule' ? st.steps[1]!.steps[0]! : null);
  let calls: Step[], group: EntryGroup;
  const gid = (): Kept<number> => keep('entry', ENTRY_GID, { name: `an iteration of ${entryName}`, steps: [last.step] });
  if (alt.length === 1 && (last.step.t === 'rule' || (last.step.t === 'alt' && last.step.branches.every((br) => br.length === 1 && br[0]!.t === 'rule')))) {
    calls = last.step.t === 'alt' ? last.step.branches.map((br) => br[0]!) : [last.step];
    group = { gid: gid(), rules: calls.map((c) => (c as Step & { t: 'rule' }).name), head: null, multi: false };
  } else {
    const loop = seg(last.step);
    if (loop === null) return null;
    const head = alt.length === 2 ? alt[0]! : null;
    if (head !== null && (head.t !== 'opt' || head.steps.length !== 1 || head.steps[0]!.t !== 'rule')) return null;
    calls = [loop, ...(head !== null ? (head as Step & { t: 'opt' }).steps : [])];
    group = { gid: gid(), rules: [], head: head !== null ? keep('entry', ENTRY_HEAD_GID, { name: `the head of ${entryName}`, steps: [head] }) : null, multi: true };
  }
  // A target-context child or a demand twin's call reads what the call before it left: not proven for a row.
  for (const c of calls) if (c.t === 'rule' && (c.acc !== undefined || c.dfix !== undefined)) throw new Error(`reuse sites: the entry rule ${entryName} calls ${c.name} as a target-context child or a demand twin`);
  return group;
}
export function planSites(rules: RuleIR[], off: string | null, entry: EntryGroup | null, entryName: string, reads: ReadonlyMap<string, Reads>, keep: Keep, lookaheads: Alt[] = [], left: ReadonlyMap<string, string> = new Map()): SitePlan | null {
  // Nested row ids follow the entry group's (ENTRY_GID, ENTRY_HEAD_GID).
  const base = entry !== null ? ENTRY_HEAD_GID : 0;
  // (a multi-slot entry group's iterations are its only sites)
  if (off !== null) return entry !== null ? { records: new Set(), rules: [], refused: [], entry, base, word: false } : null;
  const byName = new Map(rules.map((r) => [r.name, r]));
  const rds = rules.filter((r): r is RdRule => r.kind === 'rd');
  // The rules a rule calls (a template token's hole rule included).
  const calls = new Map<string, Set<string>>();
  const collect = (steps: Step[], out: Set<string>): void => { for (const s of steps) { if (s.t === 'rule' || s.t === 'ruleBp') out.add(s.name); if (s.t === 'tok' && s.hole !== undefined) out.add(s.hole); for (const b of subSteps(s)) collect(b, out); } };
  for (const r of rds) { const out = new Set<string>(); for (const a of r.alts) collect(a, out); calls.set(r.name, out); }
  const why = (name: string): string | null => {
    const r = byName.get(name);
    if (!r || r.kind !== 'rd') return 'a Pratt rule';
    if (r.twinOf !== undefined) return 'a demand twin';
    if (r.altForm !== undefined) return 'carries an assignment-target form';
    if (r.pick !== undefined) return 'a pick rule';
    if (r.emptyAlt !== undefined) return 'has the entry\'s empty alternative';
    if (left.has(name)) return left.get(name)!;
    const no = unheld(KEPT.rows, reads.get(name)!);
    return no === null ? null : `reads ${no.what}, which a row does not hold (kept.ts)`;
  };
  // THE RECORDED RULES (SitePlan.records): those that may have a recording form, the only ones that record. Reached from the entry rule,
  // through operator rules too: a block in a function that is an operand (`(function () { … })()`, `it('…', () => { … })`) is the block
  // it is in a function's declaration. A call leads on when it stands in a repetition (an argument, an element, a member), or when its callee
  // is a plain rule that leads to a site without an operator rule. A rule called once inside an operand (a loop's head, the class after
  // `extends`) is parsed in its plain form: a form costs its rule's whole text, and hardly a block stands there. Nor is a
  // demand twin recorded, nor a call whose form is read again (dfix: its operand is parsed twice).
  type Cand = { step: Step & { t: 'rule' }; inRule: string };
  type Edges = Map<string, Set<string>>;
  const refusedBy = new Map<string, string>();
  const refuse = (rule: string, w: string): void => { if (!refusedBy.has(rule)) refusedBy.set(rule, w); };
  // The candidates: each rule step in a repetition's body, with the rule whose body holds it.
  const find = (steps: Step[], inStar: boolean, inRule: string, out: Cand[]): void => {
    for (const s of steps) {
      if (s.t === 'rule' && inStar && s.acc === undefined && s.dfix === undefined) {
        const w = why(s.name);
        if (w === null) out.push({ step: s, inRule }); else refuse(s.name, w);
      }
      if (s.t === 'star') find([s.step], true, inRule, out);
      else if (s.t === 'seq' || s.t === 'alt') for (const b of subSteps(s)) find(b, inStar, inRule, out);
      else for (const b of subSteps(s)) find(b, false, inRule, out);
    }
  };
  // Granularity: a row is kept for a CONTAINER only, a callee whose own parse can reach a site (the
  // reuse tree's inner nodes: an element, not an attribute). A callee that holds none is re-parsed
  // with the node around it, reading only its own tokens; a row per such node would cost every
  // parse and save none of it. (Over the recorded calls: a template's hole runs the plain form, so a list in one records nothing.)
  const reach = (name: string, by: Edges = calls, seen = new Set<string>()): Set<string> => { if (!seen.has(name)) { seen.add(name); for (const c of by.get(name) ?? []) reach(c, by, seen); } return seen; };
  const sitesOf = (edges: Edges): { cands: Cand[]; kept: Set<string>; holders: Set<string> } => {
    const cands: Cand[] = [];
    // (the entry group's repetition is one site per iteration already: its calls are not sites of their own)
    for (const r of rds) if (edges.has(r.name) && (entry === null || r.name !== entryName)) for (const a of r.alts) find(a, false, r.name, cands);
    for (let kept = new Set(cands.map((c) => c.step.name));;) {
      const holders = new Set(cands.filter((c) => kept.has(c.step.name)).map((c) => c.inRule));
      const next = new Set([...kept].filter((n) => [...reach(n, edges)].some((r) => holders.has(r))));
      if (next.size === kept.size) return { cands, kept, holders };
      kept = next;
    }
  };
  // The calls of a recorded rule that may run a recording form: each with whether it stands in a repetition.
  const callsOf = (name: string, on: (callee: RuleIR, rep: boolean) => void): void => {
    const walk = (s: Step, rep: boolean): void => {
      const c = (s.t === 'rule' || s.t === 'ruleBp') && s.dfix === undefined ? byName.get(s.name) : undefined;
      if (c !== undefined && !(c.kind === 'rd' && c.twinOf !== undefined)) on(c, rep);
      stepKids(s).forEach((k) => walk(k, rep || s.t === 'star' || s.t === 'sep'));
    };
    for (const a of ruleBodies(byName.get(name)!)) a.forEach((s) => walk(s, false));
  };
  // The rules reached from the entry over the calls `leadsOn` admits, each with the reached ones it calls, wherever the call stands.
  const edgesOver = (leadsOn: (callee: RuleIR, rep: boolean) => boolean): Edges => {
    const names = new Set<string>();
    const enter = (name: string): void => { if (!names.has(name)) { names.add(name); callsOf(name, (c, rep) => { if (leadsOn(c, rep)) enter(c.name); }); } };
    enter(entryName);
    return new Map([...names].map((n) => { const out = new Set<string>(); callsOf(n, (c) => { if (names.has(c.name)) out.add(c.name); }); return [n, out]; }));
  };
  const plainly = sitesOf(edgesOver((c) => c.kind === 'rd'));
  const plainCalls: Edges = new Map(rds.map((r) => [r.name, new Set([...calls.get(r.name)!].filter((c) => byName.get(c)?.kind === 'rd'))]));
  const edges = edgesOver((c, rep) => rep || (c.kind === 'rd' && [...reach(c.name, plainCalls)].some((x) => plainly.holders.has(x))));
  // Rows are kept for the rules that are containers without an operator rule between. One that is a container only by what stands below an
  // operator rule (a declarator, a parameter) gets none: counted, its rows made the first edit in a statement dearer and no later one cheaper.
  const { cands } = sitesOf(edges), kept = plainly.kept;
  const plan: SitePlan = { records: new Set(edges.keys()), rules: [], refused: [], entry, base, word: false };
  for (const c of cands) {
    if (!kept.has(c.step.name)) { refuse(c.step.name, 'holds no site itself (not a container)'); continue; }
    if (rowIdOf(plan, c.step.name) === null) plan.rules.push(keep('rows', c.step.name, callOf(c.step.name)));
    c.step.site = rowIdOf(plan, c.step.name)!;
  }
  // The same call in a Pratt rule's repetition carries the mark too, also where that rule has no recording
  // form: a marked step is another step to shareSteps, and the plain forms of a grammar must not depend on
  // which of its repetitions record.
  const markOnly = (steps: Step[], inStar: boolean): void => {
    for (const s of steps) {
      if (s.t === 'rule' && inStar && s.acc === undefined && s.dfix === undefined && rowIdOf(plan, s.name) !== null) s.site = rowIdOf(plan, s.name)!;
      if (s.t === 'star') markOnly([s.step], true);
      else if (s.t === 'seq' || s.t === 'alt') for (const b of subSteps(s)) markOnly(b, inStar);
      else for (const b of subSteps(s)) markOnly(b, false);
    }
  };
  for (const r of rules) if (r.kind !== 'rd') for (const body of ruleBodies(r)) markOnly(body, false);
  // A call of a site callee OUTSIDE a repetition is a site too (not a candidate: it adds no callee, so
  // the plan's rules are the repetitions'). A row stands for the callee's parse at its token under its
  // key, whoever calls it, so such a call adopts the row a repetition's iteration made, and the other
  // way round: a node that changes level between two parses (vuetpl / html: an element at the top
  // level and the same element as a `Node` child; a statement that is a body of its own) is reused
  // where the callee is the same.
  const cross = (steps: Step[]): void => {
    for (const s of steps) {
      if (s.t === 'rule' && s.site === undefined && s.acc === undefined && s.dfix === undefined && rowIdOf(plan, s.name) !== null) s.site = rowIdOf(plan, s.name)!;
      for (const b of subSteps(s)) cross(b);
    }
  };
  for (const r of rules) if (entry === null || r.name !== entryName) for (const body of ruleBodies(r)) cross(body);
  // A callee that leaves something its caller reads behind it (leaves.ts) gets no rows: planned again without it.
  const more = leftBySites(rules, lookaheads, (r, i) => { const a = r.nudOrder[i]!; return a.kind === 'bracket' || a.kind === 'seq' || a.kind === 'capped' ? nudBody(r, a) : null; });
  if (more.size > 0) {
    const unmark = (s: Step): void => { if (s.t === 'rule') delete s.site; stepKids(s).forEach(unmark); };
    for (const r of rules) for (const body of ruleBodies(r)) body.forEach(unmark);
    return planSites(rules, off, entry, entryName, reads, keep, lookaheads, new Map([...left, ...more]));
  }
  // The whole word, not the bits the row's rule reads (Reads.word): masking it was counted on 3,421 edits of TypeScript and TSX and saved
  // no token, since every site there reads all its parameters but one that never changes alone. To count again: a grammar in which a
  // parameter some sites do not read changes without the rest.
  // (a site that reaches a Pratt rule has the word in its key also where nothing reads it: more than it needs, a constant 0 in a grammar without parameters)
  plan.refused = [...refusedBy].map(([rule, w]) => ({ rule, why: w }));
  plan.word = plan.rules.some((n) => reads.get(n)!.word !== 0 || [...reach(n)].some((x) => byName.get(x)?.kind === 'pratt'));
  const last = base + plan.rules.length;
  if ((plan.word || entry !== null) && last >= 1 << SITE_WORD_SHIFT) throw new Error(`portable: ${last} kinds of nodes that a document keeps for reuse: a key holds ${(1 << SITE_WORD_SHIFT) - 1} (rules called in a repetition that hold such calls themselves: ${plan.rules.slice(0, 3).join(', ')}, ...)`);
  return plan.rules.length > 0 || plan.refused.length > 0 || entry !== null ? plan : null;
}
/** The row id of a rule's calls (Step.site), or null: a rule the plan keeps no rows for. */
export const rowIdOf = (sites: SitePlan, rule: string): Kept<number> | null => { const i = sites.rules.findIndex((x) => x === rule); return i < 0 ? null : keptAs(sites.rules[i]!, sites.base + i + 1); };
/** The ints of one row of the site table (reuse-family.ts lays them out; a target's engine sizes its table by it): SPAN_ROW_W with the
 * node's byte positions, for a target whose parser reads them there (Lowering.rowSpans), else SITE_W. */
export const SITE_W = 6, SPAN_ROW_W = 10;
/** Whether the grammar has reuse sites (SitePlan with at least one rule). */
export const hasSites = (ir: ParserIR): boolean => ir.sites !== null && ir.sites.rules.length > 0;
/** Whether the grammar has an entry group (SitePlan.entry): its reuse sites are the iterations of the entry repetition. */
export const hasEntrySites = (ir: ParserIR): boolean => ir.sites !== null && ir.sites.entry !== null;

export type ParserIR = {
  grammarName: string;
  entry: string;
  /** The other rules a parse can begin at (EmitOptions.entries). Absent: none, and no entry point takes one.
   *  A document and total parsing begin at `entry`. */
  entries?: string[];
  tokens: LexTok[];      // for the char scanner, tried in declaration order
  puncts: string[];      // punctuation literals the lexer scans, longest-first (maximal munch)
  spareLits: string[];   // the literals of a grammar with a rule no parse reaches (reachedRules): the lexer knows them all, `rules` not
  /** A punctuation literal's declared lookahead (Grammar.punctNotBefore, punctNotBeforeOf): the ASCII
   *  units after which the lexer does not form it (it goes on to the shorter literals). */
  punctNotBefore: Record<string, [number, number][]>;
  /** `>`-led operators composed from single-character tokens where an operator or lookahead
   *  literal is read (gtComposites), longest first; never lexed, so absent from `puncts`. */
  gtComps: string[];
  rules: RuleIR[];
  tokenSets: TokenSet[];       // the sets `ahead` steps test, indexed by Step.set
  /** The grammar's goals (Grammar.goals; docs/GRAMMAR.md "Goals"), in declaration order: each a name and the
   *  word its equations make (grammar-utils.ts goalWords), which a parse keeps as its GOAL word: the context
   *  word begins as its goalCtx bits, and a `when` on a goal-only parameter (goalWhen: one exists) tests the
   *  goal word, whose other bits it does not read. A parse that names none: the word 0. Absent: the grammar
   *  declares none, and its entries take none. */
  goals?: { name: string; word: number }[];
  goalCtx?: number;
  goalWhen?: boolean;
  /** The skip tokens the lexer reads in some goals or at a line's start only (grammar-utils.ts tokenGates). Absent: it has
   *  none, and no lexer takes a goal word. */
  gates?: Record<string, TokenGate>;
  ctxWords: string[];          // the operator word each context bit reserves in an `aheadCtx` test (ctxWords[i] for bit 1 << i); empty when no step tests one
  lookaheads: Alt[];           // the bodies `look` steps run, indexed by Step.id; a body names only lower ids
  shared: Step[];              // the steps printed once and called from each site, indexed by Step.share (see shareSteps)
  forms: Forms;                // which rules and shared steps are printed in building and in recognize form (see Forms)
  sites: SitePlan | null;      // the reuse sites: an entry group or nested ones (see SitePlan); null: none looked for or found
  /** The tokens that can begin a top-level entry of a reuse plan A (FIRST over concrete symbols of
   *  its rules), where total parsing's fallback resumes; null: none known. */
  entrySync: FirstSig;
  /** The display names of rules that declare one (RuleDecl.label), by rule name: what a missing
   *  rule's `expected …` diagnostic names (total parsing); a rule without one is named by its name. */
  ruleLabels: Record<string, string>;
  /** The display names of tokens that declare one (TokenDecl.label), by token name: what a missing
   *  token's `expected …` diagnostic names (total parsing); a token without one is named by its name. */
  tokenLabels: Record<string, string>;
  regexCtx: RegexCtx | null;   // null unless the grammar has a regex token with context
  /** The slash forms (grammar-analysis.ts slashFormsOf: the regex token and the punctuation literals
   *  that begin as it does): a token of one is read in the form its reader demands; absent: none. */
  slash?: SlashForms;
  tpl: TplCfg | null;          // null unless the grammar has a template token
  elements: ElementPlan | null;  // null unless the grammar declares an element region
  container: ContainerPlan | null;  // null unless the grammar has a markup container arm (optional end tags)
  newlineCfg: NewlineCfg | null;  // null unless the grammar declares `newline`
  indent?: IndentPlan;            // an indent grammar's lexer plan (absent otherwise)
  /** Token flagged `identifier` (Unicode ID_Start/ID_Continue fallback target); null if none. */
  identToken: string | null;
  /** Identifier-like tokens (bare identifier + identifierPrefix tokens): an adjacent
   *  ID_Continue-only char run extends the previous token of one of these kinds. */
  identLike: string[];
  /** Each identLike token's identifierPrefix ('' for the bare identifier): the text before the
   *  IdentifierName an escape check reads. */
  identPrefix: Record<string, string>;
  /** The lexer notes that it read a name with an escape (lex-family.ts ESC_NOTE): a shape-building parser
   *  that takes a name's text for its value tests a name for one only then. Absent: it does not. */
  noteEscapes?: boolean;
  /** The Unicode identifier characters of the identifier token (uni-ident.ts identifierClassesOf). */
  identClasses: IdentifierClasses;
  /** The declared target contexts (assign-targets.ts); absent when the grammar declares none. */
  assignTargets?: AssignTargetsIR;
  /** The rules whose recognize form keeps its end per position within one outermost live
   *  recognize-then-build frame (see markPicks); absent when no rule has RdRule.pick. */
  memo?: Kept<string>[];
  /** What a parse of this plan keeps, with the steps each stands for: one entry for each place of the plan that holds a `Kept` (kept.ts, which checks them). */
  kept: KeptBody[];
  /** The failure memo's sites ("The failure memo", planFailMemo). */
  failMemo: FailMemoPlan;
  /** A node without a token can be a child: a rule other than the entry matches nothing, or the entry does and a rule
   *  names it. Where it cannot, every node but an empty document's begins and ends with a token. */
  voids: boolean;
  /** The rules whose counted calls are kept (kept-calls.ts); absent: no call is. */
  calls?: Kept<string>[];
  /** The nesting limit (DepthPlan): which rules count a level, and how many levels a parse may hold. */
  depth: DepthPlan;
  /** Set where the generated parsers name the exact place of an error (grammar-analysis.ts exactPlace, place.algo.ts): the token sets that
   *  test the token BEHIND the next one. Absent: they name where the parse stopped. */
  guards?: number[];
  /** How many tokens after its first the farthest-reading of them reads, where that is more than one (Guard.paths). */
  guardReach?: number;
};

// ── THE NESTING LIMIT ──
// A parse is a recursion of rule functions on the native stack, as deep as the input nests, so
// deep enough input overflows it (TS throws a RangeError, Rust aborts the process, Go dies near a
// gigabyte). Every target counts the same levels and refuses past the same limit, so the verdict
// and its diagnostic are one in every target, build and engine (native or interpreted): a LEVEL is
// one active call made at a COUNTED CALL SITE, and a parse holds at most `limit` of them at once.
// The counted sites are chosen here, once, for every printer and the recovery interpreter: a rule
// or binding-power call step (Step.lv), a template step's hole calls (Step.lv on the `tok` step:
// the whole template is one level), and a Pratt rule's implicit calls (PrattRule.lv: the prefix
// operator's operand, the binary operator's right side, the NUD / postfix template's holes). Each
// printer wraps a counted call in its StepLowering.level; the interpreter counts at the same sites
// (the recovery records' flag). Past the limit the parse fails as a whole (no attempt that went
// past it matches: the sticky state, each printer's slow path), with the diagnostic DK_DEEP at the
// token where the first call past the limit began.
// The sites form a FEEDBACK ARC SET of the call graph (depthPlan): every cycle of calls passes a
// counted site, so the native stack holds at most `limit` levels, each a bounded run of frames.
// The calls that run most (a statement list's element, a call's argument) are left uncounted where
// another site on each of their cycles can count instead (a bracket's inside, an `if` body).
export type DepthPlan = { limit: number; sites: number };
/** The levels a parse may hold. Chosen from the stack, measured (the landing of
 *  land/engine-depth-limit): every target must refuse before its stack ends, and the smallest stack
 *  is TS on node's default stack, not yet optimised (cold), where the recovery interpreter also runs
 *  RI_LEVELS interpreted frames (recovery-family.ts) above the native levels. With RI_LEVELS = 125
 *  the shallowest shape overflowed at 243 levels (typescript, a ladder of binary operators); 0.6 x
 *  that = 145 keeps a margin for the frame-size spread between engine versions. Real text stays far
 *  below: the deepest file accepted in test262 reaches 96 levels, in TypeScript's own repository
 *  99, in real node_modules files 52. */
export const DEPTH_LIMIT = 145;
/** A target's sticky offset: added to the budget's deficit past the limit, so that every entry after it fails (far above any depth). */
export const DEPTH_STICKY = 1 << 24;
/** A row's bound on the levels its call reached is kept in units of this many levels (reuse-family.ts: the row's flags). */
export const DEPTH_QUANT = 32;
/** A row's bound as its flags hold it (bits 2-6: hq << 2), and the shift that brings the levels left to
 *  the same scale: hq * DEPTH_QUANT > R exactly when (flags & DEPTH_ROW_MASK) > R >> DEPTH_ROW_SHIFT
 *  (an adoption's test, one mask and one compare per row: the printers' site adoption). */
export const DEPTH_ROW_MASK = 31 << 2;
export const DEPTH_ROW_SHIFT = Math.log2(DEPTH_QUANT) - 2;
// The call graph: a node per rule (all of its functions) and per shared step and lookahead body
// (each a function of its own in every target); an arc per call a body makes. A call site of a rule
// (a `rule` / `ruleBp` step, a template step's hole rule, a demand twin's re-parse of a `dfix` rule,
// a Pratt rule's implicit calls) is a SITE, which can count; a call of a shared step or a lookahead
// body cannot. The choice, static (no input is read): every site on a cycle starts counted; then,
// most frequent first, a site is left uncounted when the graph of uncounted calls stays acyclic. A
// site's FREQUENCY is estimated from its place: inside each repetition (star, sep, and a Pratt rule's
// led loop: its leds, the right side of a binary operator, a postfix template) x8, the first call of
// a body before it consumed a token (a statement's expression, a declaration's binding) x4, a call
// after a token (a bracket's inside, an `if` body) x1. (A led weighed as a single call made the
// TypeScript plan count `as T`, `satisfies T`, `<T>x` instead of a method body inside an object type.)
// Whether a body enters a level before it consumed a token (its first step that can consume is a counted call): whether it
// is attempted then decides what the parse counts, so every target attempts it at the same tokens.
const countsFirst = (steps: Step[]): boolean => {
  for (const s of steps.flatMap((x) => (x.t === 'seq' || x.t === 'ctx' || x.t === 'mk' ? x.steps : [x]))) {
    if (s.t === 'alt' ? s.branches.some(countsFirst) : 'lv' in s ? s.lv === true : countsFirst(stepKids(s))) return true;
    if (s.t === 'lit' || s.t === 'altlit' || s.t === 'tok' || s.t === 'rule' || s.t === 'ruleBp' || s.t === 'alt' && s.branches.every((b) => b.length > 0)) return false;
  }
  return false;
};
type DepthSite = { arcs: [string, string][]; w: number; mark: () => void; self: boolean };
export function depthPlan(rules: RuleIR[], lookaheads: Alt[], shared: Step[], demand?: DemandIR): DepthPlan {
  const fixed: [string, string][] = [];
  const sites: DepthSite[] = [];
  const bySite = new Map<object, DepthSite>();
  const nodes = new Set<string>();
  const site = (key: object, from: string, to: string[], w: number, mark: () => void): void => {
    let x = bySite.get(key);
    if (x === undefined) { bySite.set(key, (x = { arcs: [], w: 0, mark, self: false })); sites.push(x); }
    for (const t of to) { x.arcs.push([from, t]); if (t === from) x.self = true; }
    x.w = Math.max(x.w, w);
  };
  // walk: the steps of one body (node `from`), at repetition weight `rep`, `fresh` while no token
  // was consumed yet; returns whether the steps consume (so that what follows is not fresh)
  const walk = (from: string, steps: Step[], rep: number, fresh: boolean, top = false): boolean => {
    for (const s of steps) {
      if (!top && 'share' in s && s.share !== undefined) { fixed.push([from, `share:${s.share}`]); fresh = false; continue; }
      top = false;
      const w = rep * (fresh ? 4 : 1);
      switch (s.t) {
        case 'rule': case 'ruleBp':
          site(s, from, [`rule:${s.name}`, ...(s.t === 'rule' && s.dfix !== undefined ? [`rule:${s.dfix}`] : [])], w, () => { (s as { lv?: true }).lv = true; });
          fresh = false; break;
        case 'tok':
          if (s.hole !== undefined) site(s, from, [`rule:${s.hole}`], w, () => { s.lv = true; });
          fresh = false; break;
        case 'lit': case 'altlit': fresh = false; break;
        case 'look': fixed.push([from, `look:${s.id}`]); break;
        case 'star': walk(from, [s.step], rep * 8, fresh); break;
        case 'sep': walk(from, [s.elem], rep * 8, fresh); fresh = false; break;
        case 'opt': walk(from, s.steps, rep, fresh); break;
        case 'seq': case 'ctx': case 'mk': if (walk(from, s.steps, rep, fresh)) fresh = false; break;
        case 'alt': { let all = true; for (const b of s.branches) if (!walk(from, b, rep, fresh)) all = false; if (all) fresh = false; break; }
        default: break;
      }
    }
    return !fresh;
  };
  const all: RuleIR[] = [...rules, ...(demand?.rd ?? [])];
  for (const r of all) {
    const k = `rule:${r.name}`;
    nodes.add(k);
    if (r.kind === 'rd') { for (const a of r.alts) walk(k, a, 1, true); continue; }
    for (const b of r.nudBrackets) walk(k, b.steps, 1, false);
    for (const b of r.nudSeqs) walk(k, b, 1, true);
    for (const c of r.nudCapped) walk(k, c.steps, 1, true);
    for (const b of r.leds) walk(k, b.steps, 8, false);
    for (const c of r.nudCut ?? []) if (c.run !== undefined) walk(k, [c.run], 1, true);
    const lv = (r.lv ??= {});
    // a prefix operator's operand and a binary operator's right side are the rule itself (always a
    // cycle). Not a site: the right side of an operator whose rbp >= lbp (left-associative,
    // binRhsCounted): the led loop takes an operator only above the call's minBp and calls its right
    // side at rbp, so a run of such calls nested in one another has strictly increasing minBp: at
    // most as deep as the rule has distinct rbp values (13 in javascript), a bounded run of frames
    // inside one level, which the limit's stack margin holds (the measured shape `binop-ladder`).
    if (r.prefix.length > 0) site({ lv, k: 'prefix' }, k, [k], 1, () => { lv.prefix = true; });
    if (r.binary.some((b) => b.rbp < b.lbp)) site({ lv, k: 'binary' }, k, [k], 8, () => { lv.binary = true; });
    if (r.nudTplHole !== undefined) site({ lv, k: 'nudTpl' }, k, [`rule:${r.nudTplHole}`], 1, () => { lv.nudTpl = true; });
    if (r.postfixTplHole !== undefined) site({ lv, k: 'postfixTpl' }, k, [`rule:${r.postfixTplHole}`], 8, () => { lv.postfixTpl = true; });
  }
  for (const t of demand?.twins ?? []) walk(`rule:${t.rule}`, t.steps, 1, true);
  lookaheads.forEach((b, id) => { nodes.add(`look:${id}`); walk(`look:${id}`, b, 1, true); });
  shared.forEach((s, id) => { nodes.add(`share:${id}`); walk(`share:${id}`, [s], 1, true, true); });
  // the uncounted graph, grown arc by arc; an arc u -> v closes a cycle when v already reaches u
  const adj = new Map<string, string[]>();
  const add = (u: string, v: string): void => { let a = adj.get(u); if (a === undefined) adj.set(u, (a = [])); a.push(v); };
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>([from]), work = [from];
    while (work.length > 0) { const u = work.pop()!; if (u === to) return true; for (const v of adj.get(u) ?? []) if (!seen.has(v)) { seen.add(v); work.push(v); } }
    return false;
  };
  for (const [u, v] of fixed) {
    if (u === v || reaches(v, u)) throw new Error(`depth limit: ${u} -> ${v} closes a cycle of calls through no rule call site, so no level counts its recursion`);
    add(u, v);
  }
  const order = sites.map((s, i) => ({ s, i })).sort((a, b) => b.s.w - a.s.w || a.i - b.i);
  let counted = 0;
  for (const { s } of order) {
    let ok = !s.self;
    const added: [string, string][] = [];
    if (ok) for (const [u, v] of s.arcs) { if (reaches(v, u)) { ok = false; break; } add(u, v); added.push([u, v]); }
    if (ok) continue;
    for (const [u] of added.reverse()) adj.get(u)!.pop();
    s.mark(); counted++;
  }
  // A shared body's counted calls are marked in every place the body stands in too, for a printer that writes the steps
  // in place (the typed parser; shareSteps: a reader that does not know Step.share still reads the step it marks).
  type Marked = Step & { lv?: true; share?: number };
  const mirror = (from: Marked, to: Marked): void => { if (from.lv) to.lv = true; const ks = stepKids(to); stepKids(from).forEach((k, i) => mirror(k, ks[i]!)); };
  const settle = (s: Marked): void => { const b = s.share === undefined ? s : shared[s.share]!; if (b !== s) mirror(b, s); stepKids(s).forEach(settle); };
  for (const b of [...all.flatMap(ruleBodies), ...(demand?.twins ?? []).map((t) => t.steps), ...lookaheads, ...shared.map((x) => [x])]) b.forEach(settle);
  // The check, independent of the choice: the uncounted calls form no cycle (a depth-first search).
  const uncounted = new Map<string, string[]>();
  for (const [u, vs] of adj) uncounted.set(u, [...vs]);
  const state = new Map<string, 1 | 2>();
  for (const root of uncounted.keys()) {
    if (state.has(root)) continue;
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }];
    state.set(root, 1);
    while (work.length > 0) {
      const top = work[work.length - 1]!;
      const ch = uncounted.get(top.v) ?? [];
      if (top.i >= ch.length) { state.set(top.v, 2); work.pop(); continue; }
      const w = ch[top.i++]!;
      if (state.get(w) === 1) throw new Error(`depth limit: ${[...work.map((x) => x.v), w].join(' -> ')} is a cycle through no counted call site`);
      if (!state.has(w)) { state.set(w, 1); work.push({ v: w, i: 0 }); }
    }
  }
  return { limit: DEPTH_LIMIT, sites: counted };
}
// passes: every context's pass bit; lastCtx: the pass bits of the contexts that have `last` arms.
export type AssignTargetsIR = { names: string[]; passes: number; lastCtx: number; demand?: DemandIR };
// The ON-DEMAND form of a target context (assign-targets.ts planDemand; AssignTargetContext.when):
// nothing is computed in the normal parse. A container arm's form is its low bits and its twin's
// number k + 1 at DEFER_SHIFT (a constant, `defer`); a demand operator's node carries ASSIGNED.
// At a demand operator whose left operand passes the shallow check, a form with a twin number
// goes to the rule's cold `<rule>_demand` function: the left operand is parsed again by twin k
// (reparseFrom: from its mark to the operator), the eager plan's accumulating steps, and its
// pass bit decides. In a twin a call of a Pratt rule at a container child reads its form (dfix):
// ASSIGNED passes; a twin number is parsed again by that twin; a capped node fails; a node with
// the shallow check's target low bits passes.
export type DemandTwin = { k: number; rule: string; arm: string; steps: Step[]; form: ArmForm & { k: 'acc' } };
export type DemandIR = {
  pass: number; assigned: number; defer: number;   // defer: the mask of the twin number's bits
  twins: DemandTwin[];
  rd: RdRule[];                                     // the twins of the rd rules a twin calls (twinOf)
  fix: string[];                                    // the Pratt rules a twin reads the form of (dfix)
  ops: Array<{ rule: string; op: string }>;         // the demand operators (each requireAssignTarget)
};
export const DEFER_SHIFT = 4, DEMAND_ASSIGNED = 128, DEMAND_MAX_TWINS = 7;

// The target-agnostic parse plan for a grammar, the IR each portable Target (ts/go/rust) renders.
// The [Await]/[Yield] context is a word the parser holds (see Ctx), not a copy of each rule per
// context. The `Target` contract itself lives in emit.ts.
// `facts`: what a target's compiler makes a step cost, where the plan's choice depends on it (each
// printer states its facts with the measurement behind them). Omitted: every step the analysis
// proves, the plan the soundness gates check.
// The context word's bits, one per parameter: Go and Rust hold it in 8. TypeScript would hold 31, and refuses the same grammars.
export const CTX_PARAMS = 8;
export function portableIR(grammar: Grammar, facts: PortableFacts = { calleeFirstGuards: true }, entries: readonly string[] = []): ParserIR {
  if (grammar.whitespace) throw new Error("portable: `whitespace: 'token'` is out of scope (the portable lexers skip whitespace between tokens)");
  const params = Object.keys(grammar.params ?? {});
  if (params.length > CTX_PARAMS) throw new Error(`portable: ${params.length} context parameters (params: ${params.join(', ')}): a generated parser holds ${CTX_PARAMS}`);
  const ir = buildIR(grammar, facts, entries);
  const slash = slashFormsOf(grammar);
  // (each slash form a parse demands is lexed again in a window, and the lexer has none here: relex-family.ts relexMode)
  if (slash !== null && grammar.newline) throw new Error(`portable: a generated parser cannot have both \`newline\` (line ends are tokens) and a regular expression token, ${slash.regex}, that begins like an operator (${slash.lits.join(' ')}). The interpreter reads such a grammar (createParser of monogram/interpreter). For a generated parser, leave out \`newline\` and put \`sameLine\` in the rules where a line end matters, or have no operator that begins like ${slash.regex}`);
  if (slash !== null) slashCheck(ir, slash);
  checkKept(ir);
  return ir;
}
// ── SLASH FORMS: what makes the parser's reading of a slash one answer in every engine ──
// Every engine re-lexes a slash in the form its reader demands (grammar-analysis.ts slashFormsOf:
// the regex token, `/`, `/=`; tsc's reScanSlashToken). Where two candidates of one longest match
// read a slash in two forms, the one tried second fails the parse at it (a conflict), so the
// engines agree only where they try the same candidates in the same order at a slash and read
// nothing else of its form. These facts of the plan make that so; a grammar that breaks one is
// refused here (slashCheck), by name:
// (1) No token-set test reads a slash's form: every set of ParserIR.tokenSets and every predictive
//     switch's keys holds every slash form or none (buildIR's closedSet makes the FIRST-like sets
//     so; a set the grammar writes itself, a `not` over one slash form, reads that form and has no
//     place in a test).
// (2) No recognize form reaches a read of a slash form: a recognize rule, a lookahead body and a
//     pick frame keep no node, and a conflict is found through the nodes the building parse keeps.
//     A read is a literal step of a slash literal (a delimiter too), a step of the regex token, or a
//     call of a Pratt rule that reads one (its NUD takes the regex token or a slash prefix operator,
//     its LED loop a slash operator or postfix, a template hole's rule reads one, or an arm does).
// (3), (4) Every reader of a slash demands its form: only a Pratt rule's NUD and LED read one, each
//     where slashDemands puts the demand.
// (5) No candidate tests the token after a possible slash (a SECOND set, a pair).
// With them, an engine that keeps a demand the reference undid (a committed arm's, a failed
// sub-attempt's) reads the same forms and reaches the same verdicts: the last demand at an offset
// decides, every read demands anew, and no test reads a form it did not demand.
// A type-parameter list that may demand code at its tagOpen (Step 'recode') is a reader too.
// Which rules and lookaheads reach a read of a slash form (a least fixed point over the calls): a
// literal, separator or token step of one, or a Pratt rule whose NUD takes the regex token or a slash
// prefix operator, whose LED loop a slash operator or postfix, or whose template holes run a reader.
// A rule outside it parses no slash, and neither does a candidate (`arm`: an rd rule's alternative, a
// Pratt rule's NUD arm) whose steps reach none: it demands nothing (no trail hooks).
// A fact of a whole IR, found once (by its rule list) and kept.
const perIR = <K, T>(find: (ir: K & { rules: RuleIR[] }) => T): ((ir: K & { rules: RuleIR[] }) => T) => {
  const kept = new WeakMap<object, { v: T }>();
  return (ir) => { let x = kept.get(ir.rules); if (x === undefined) kept.set(ir.rules, (x = { v: find(ir) })); return x.v; };
};
type SlashReaders = { rules: Set<string>; looks: boolean[]; reads: (st: Step) => boolean; arm: (r: RdRule | PrattRule, i: number) => boolean };
export const slashReaders: (ir: ArmFacts) => SlashReaders | null = perIR((ir: ArmFacts) => (ir.slash === undefined ? null : findSlashReaders(ir, ir.slash)));
type ArmFacts = Pick<ParserIR, 'rules' | 'lookaheads' | 'slash' | 'failMemo'>;
function findSlashReaders(ir: ArmFacts, slash: SlashForms): SlashReaders {
  const isLit = (v: string): boolean => slash.lits.includes(v);
  const ruleReads = new Set<string>(), lookReads = new Array<boolean>(ir.lookaheads.length).fill(false);
  const reads = (st: Step): boolean => (st.t === 'lit' && isLit(st.value)) || (st.t === 'altlit' && st.opts.some((o) => isLit(o.value))) || (st.t === 'sep' && isLit(st.delim))
    || (st.t === 'tok' && (st.name === slash.regex || (st.hole !== undefined && ruleReads.has(st.hole))))
    || ((st.t === 'rule' || st.t === 'ruleBp') && ruleReads.has(st.name)) || (st.t === 'look' && lookReads[st.id]!)
    || st.t === 'recode' || st.t === 'retag' || (st.t === 'cut' && reads(st.test)) || stepKids(st).some(reads);
  const prattReads = (r: PrattRule): boolean => r.nudToks.includes(slash.regex) || r.postfixToks.includes(slash.regex)
    || r.prefix.some((p) => isLit(p.op)) || r.binary.some((b) => isLit(b.op)) || r.postfix.some((p) => isLit(p.op))
    || [r.nudTplHole, r.postfixTplHole].some((h) => h !== undefined && ruleReads.has(h));
  for (let changed = true; changed;) {
    changed = false;
    for (const r of ir.rules) {
      if (ruleReads.has(r.name)) continue;
      if ((r.kind === 'pratt' && prattReads(r)) || ruleBodies(r).some((b) => b.some(reads))) { ruleReads.add(r.name); changed = true; }
    }
    ir.lookaheads.forEach((b, id) => { if (!lookReads[id] && b.some(reads)) { lookReads[id] = true; changed = true; } });
  }
  const arm = (r: RdRule | PrattRule, i: number): boolean => {
    if (!ruleReads.has(r.name)) return false;
    if (r.kind === 'rd') return r.alts[i]!.some(reads);
    const a = r.nudOrder[i]!;
    switch (a.kind) {
      case 'tok': return r.nudTplHole !== undefined && ruleReads.has(r.nudTplHole);
      case 'bracket': return r.nudBrackets[a.index]!.steps.some(reads);
      case 'seq': return r.nudSeqs[a.index]!.some(reads);
      case 'capped': return r.nudCapped[a.index]!.steps.some(reads);
      case 'prefix': return true;
    }
  };
  return { rules: ruleReads, looks: lookReads, reads, arm };
}
// Where a Pratt rule DEMANDS a slash's form, in every engine (the trail's demand sites,
// src/ir/trail.algo.ts): its NUD at a slash literal where the regex token is a NUD leaf (the regex),
// its LED loop at the regex token where a binary operator is a slash literal (division). slashCheck's
// (4) refuses every other read of a slash form, so every reader of a slash demands its form.
export const slashDemands = (r: PrattRule, slash: SlashForms): { nud: boolean; led: boolean } =>
  ({ nud: r.nudToks.includes(slash.regex), led: r.binary.some((b) => slash.lits.includes(b.op)) });
export function slashCheck(ir: ParserIR, slash: SlashForms): void {
  const isLit = (v: string): boolean => slash.lits.includes(v);
  const forms = (m: TokenSet): string[] => [...m.toks.filter((k) => k === slash.regex), ...m.lits.filter(isLit)];
  const partial = (m: TokenSet): boolean => { const n = forms(m).length; return n > 0 && n < slash.lits.length + 1; };
  const show = (m: TokenSet): string => `{${[...m.lits, ...m.toks].join(' ')}}`;
  // (1) the sets, each named by a rule that tests it
  const users = new Map<number, string>();
  const use = (id: number | undefined, who: string) => { if (id !== undefined && !users.has(id)) users.set(id, who); };
  const useGuard = (g: Guard, who: string) => { if (g === null) return; use(g.first?.id, who); use(g.second?.id, who); g.lead.forEach((l) => use(l.set, who)); g.pairs?.forEach((x) => { use(x.when.id, who); use(x.second.id, who); }); g.paths?.forEach((x) => { use(x.when?.id, who); pathSets(x.path).forEach((k) => use(k.id, who)); }); };
  const useSteps = (steps: readonly Step[], who: string) => steps.forEach(function walk(st: Step) {
    if (st.t === 'ahead' || st.t === 'aheadCtx' || st.t === 'follow') use(st.set, who);
    if ((st.t === 'star' || st.t === 'opt' || st.t === 'sep') && st.guard !== undefined) use(st.guard, who);
    if (st.t === 'cut') walk(st.test);
    stepKids(st).forEach(walk);
  });
  for (const r of ir.rules) {
    if (r.kind === 'rd') r.altGuard.forEach((g, i) => useGuard(g, `rule ${r.name} alternative ${r.altNames[i]}`));
    else { r.nudSeqGuard.forEach((g) => useGuard(g, `rule ${r.name}`)); r.nudCappedGuard.forEach((g) => useGuard(g, `rule ${r.name}`)); }
    ruleBodies(r).forEach((b) => useSteps(b, `rule ${r.name}`));
  }
  ir.lookaheads.forEach((b, id) => useSteps(b, `lookahead #${id}`));
  ir.tokenSets.forEach((m, id) => {
    if (partial(m)) throw new Error(`slash forms: token set #${id} ${show(m)} holds ${forms(m).join(' ')} but not every slash form (${[slash.regex, ...slash.lits].join(' ')}): a test of it reads which form the lexer guessed (${users.get(id) ?? 'no rule names it'})`);
  });
  const sigs = (fs: readonly FirstSig[] | undefined, who: string) => fs?.forEach((f) => { if (f !== null && partial(f)) throw new Error(`slash forms: ${who} switches on ${show(f)}, which holds ${forms(f).join(' ')} but not every slash form`); });
  for (const r of ir.rules) {
    if (r.kind === 'rd' && r.predictive) sigs(r.altFirst, `rule ${r.name}`);
    for (const b of ruleBodies(r)) b.forEach(function walk(st: Step) { if (st.t === 'alt' && st.predictive) sigs(st.firsts, `a choice in rule ${r.name}`); stepKids(st).forEach(walk); });
  }
  // (1) also keeps a token's candidates one list whatever its form: a Dispatch keys a group on one
  // literal or token only, and a key that holds a slash form holds them all. A commit point's arm is
  // tried first at its keys and ends the list when it commits: keyed on a slash form, the candidates
  // a slash reaches would depend on the form the lexer guessed.
  for (const r of ir.rules) {
    for (const sec of (r.kind === 'rd' ? r.altDispatch : r.nudDispatch).sections) {
      const g = sec.by === 'rest' ? undefined : sec.groups.find((x) => x.key === slash.regex || isLit(x.key));
      if (g) throw new Error(`slash forms: rule ${r.name} reaches candidates ${g.arms.join(' ')} by the ${sec.by} ${g.key} alone, not by every slash form`);
    }
    if (r.kind === 'pratt') for (const c of r.nudCut ?? []) {
      const k = c.keys?.find(isLit);
      if (k !== undefined) throw new Error(`slash forms: rule ${r.name}'s commit point (arm ${r.nudNames[c.arm]}) is keyed on ${k}: it is tried first, and ends the candidates, at one slash form only`);
    }
  }
  // (2) which rules and lookaheads reach a read (a least fixed point over the calls)
  const byName = new Map(ir.rules.map((r) => [r.name, r] as const));
  const { rules: ruleReads, looks: lookReads, reads } = findSlashReaders(ir, slash);
  // (3) the parser demands a slash's form only where a Pratt rule reads one: its NUD at a slash (the
  // regex token is a NUD leaf) and its LED loop at the regex token (a slash operator). A literal, a
  // separator or a token step of a slash form would read it as the lexer guessed.
  const direct = (st: Step): boolean => (st.t === 'lit' && isLit(st.value)) || (st.t === 'altlit' && st.opts.some((o) => isLit(o.value))) || (st.t === 'sep' && isLit(st.delim)) || (st.t === 'tok' && st.name === slash.regex);
  const directIn = (steps: readonly Step[]): boolean => steps.some(function walk(st: Step): boolean { return direct(st) || (st.t === 'cut' && walk(st.test)) || stepKids(st).some(walk); });
  for (const r of ir.rules) if (ruleBodies(r).some(directIn)) throw new Error(`slash forms: rule ${r.name} reads a slash form in a step (a literal, separator or token of ${[slash.regex, ...slash.lits].join(' ')}): the parser demands a slash's form only in a Pratt rule's NUD and LED`);
  ir.lookaheads.forEach((b, id) => { if (directIn(b)) throw new Error(`slash forms: lookahead #${id} reads a slash form in a step`); });
  const why = (steps: readonly Step[]): string => {
    const found: string[] = [];
    steps.forEach(function walk(st: Step) {
      if (found.length) return;
      if ((st.t === 'rule' || st.t === 'ruleBp') && ruleReads.has(st.name)) found.push(`it calls ${st.name}`);
      else if (st.t === 'look' && lookReads[st.id]) found.push(`it runs lookahead #${st.id}`);
      else if (st.t === 'tok' && st.hole !== undefined && ruleReads.has(st.hole)) found.push(`its template's holes run ${st.hole}`);
      else if (reads(st) && stepKids(st).length === 0) found.push(`it reads ${st.t === 'tok' ? st.name : st.t === 'sep' ? st.delim : st.t === 'lit' ? st.value : 'a slash literal'}`);
      else stepKids(st).forEach(walk);
    });
    return found[0] ?? 'it reads one';
  };
  for (const name of ir.forms.recognizeRules) if (ruleReads.has(name)) throw new Error(`slash forms: rule ${name} is parsed in recognize form and reaches a read of a slash form (${why(ruleBodies(byName.get(name)!).flat())}): a demand there could not be checked against the candidates competing for the slash`);
  ir.lookaheads.forEach((b, id) => { if (lookReads[id]) throw new Error(`slash forms: lookahead #${id} reaches a read of a slash form (${why(b)}): a demand there could not be checked against the candidates competing for the slash`); });
  for (const r of ir.rules) if (r.kind === 'rd' && r.pick && r.alts.some((alt) => alt.some(reads))) throw new Error(`slash forms: rule ${r.name} recognizes its candidates before it builds one (a pick), and a candidate reaches a read of a slash form (${why(r.alts.flat())})`);
  // (4) every reader of a slash demands its form. (3) leaves the Pratt rules' NUD and LED; a NUD
  // arm keyed on a slash form alone (a slash prefix operator, a bracket led by one) is refused by
  // (1)'s dispatch keys, an LED bracket's leading literal is a step of (3). What is left is the LED
  // loop's operators and tokens, where a slash is read only at slashDemands' binary operators: a
  // slash postfix operator, or the regex token as a postfix token, would read the lexer's guess.
  for (const r of ir.rules) {
    if (r.kind !== 'pratt') continue;
    const at = [...r.postfix.filter((p) => isLit(p.op)).map((p) => `the postfix operator ${p.op}`), ...(r.postfixToks.includes(slash.regex) ? [`the postfix token ${slash.regex}`] : [])];
    if (at.length) throw new Error(`slash forms: rule ${r.name}'s LED loop reads a slash form at ${at.join(', ')}, where no engine demands one (slashDemands: a slash binary operator)`);
  }
  // (5) no candidate tests the token after a slash: which token follows a slash depends on its form
  // (a regex runs to its closing slash), and the test runs before any reader demands one. So no
  // SECOND set and no pair is tested where the first token may be a slash (the interpreter skips the
  // test there: slashLead; a printed engine has none to skip).
  const mayLead = (m: TokenSet | null): boolean => m === null || forms(m).length > 0;
  const second = (g: Guard, who: string) => {
    if (g === null) return;
    if (g.second !== null && mayLead(g.first)) throw new Error(`slash forms: ${who} tests the token after its first (${show(g.second)}), and its first may be a slash`);
    for (const x of g.pairs ?? []) if (mayLead(x.when)) throw new Error(`slash forms: ${who} tests the token after ${show(x.when)}, which holds a slash`);
    const over = (n: PathNode<GuardSet>): void => n.deep.forEach((d) => { if (d.when !== null && mayLead(d.when)) throw new Error(`slash forms: ${who} tests the token after ${show(d.when)}, which holds a slash`); over(d.then); });
    for (const x of g.paths ?? []) { if (mayLead(x.when)) throw new Error(`slash forms: ${who} tests the tokens after a token that may be a slash`); over(x.path); }
  };
  for (const r of ir.rules) {
    if (r.kind === 'rd') r.altGuard.forEach((g, i) => second(g, `rule ${r.name} alternative ${r.altNames[i]}`));
    else [...r.nudSeqGuard, ...r.nudCappedGuard].forEach((g) => second(g, `rule ${r.name}`));
  }
}
/**
 * calleeFirstGuards: whether a star / opt / sep body that is one rd rule's call, with no FIRST of
 * its own, is guarded by the called rule's FIRST (buildIR, ruleGuard). The guard is tested on every
 * iteration to save the one call that refuses at the loop's exit, so it pays only where a refused
 * call costs more than that test: a target whose function entry runs before the callee's dispatch.
 */
export type PortableFacts = { calleeFirstGuards: boolean };

// An element region (ElementRegion, docs/REGIONS.md) as the portable lexers read it: the frame
// stack's delimiters, its region tokens (scanned only inside the region, never by the ordinary
// scan: scannedTokens leaves them out), how code enters it, and TypeScript's type-parameter
// vetoes as patterns. The frame encoding and every decision are the shared lexer family's
// (lex-family.ts elementFns); the interpreter's lexer (lexer.ts) is the oracle.
export type ElementPlan = {
  tagOpen: string; tagClose: string; closeMarker: string;
  holeOpen: string; holeClose: string;   // '' in a root region without holes (no hole is lexed)
  text: string | null;        // the children text run's token; null: children are lexed as code
  closeTag: string; selfClose: string;   // '' in a root region without them (a close tag is two literals; no self-close token)
  tagOpenInTag: boolean;      // a tagOpen can stand in a tag (grammar-analysis.ts tagOpenInTag): code there
  tagTokens: string[];        // tried in a tag (outside type arguments) before the ordinary scan
  tagAfterEq: string[];       // of tagTokens: tried only right after the attribute assign `=` (ElementRegion.tagTokens `after`)
  // of tagTokens: tried only right after the unit `after` when it stands inside a name: the token before it touches it
  // and is none of the literals `notAfter` and none of the tokens `values` (ElementRegion.tagTokens `inner`,
  // markup-view.ts innerTagTokenPlan); the frame step reads that as `inName` (elementInnerName)
  tagInner: { token: string; after: number; notAfter: string[]; values: string[] }[];
  textItems: string[];        // the text tokens that are no skip token: children items, never the ordinary scan's
  tagKw: string[];            // of tagTokens: a token that carries the literal id of the keyword its text is (its first units hold a keyword's)
  // A tag's whitespace when its own tokens take some of the engine's (grammar-analysis.ts tagBlankOf);
  // null: the engine's, skipped by the ordinary scan as in code.
  tagBlank: CodeRange[] | null;
  textStopInRun: boolean;     // a text token can start inside a text run (grammar-analysis textStopInRun)
  // A root region (ElementRegion.entry 'root'): the file is the children of a frame that never pops.
  // `tagName`: the token lexed at a tag's name position (right after tagOpen; a closeMarker there keeps
  // the position), by its own pattern alone (a region token: never the ordinary scan's); `voids`: an open tag's name of this set (ASCII case folded, as toLowerCase folds a tag
  // name: U+212A is k) is of the `token` kind; `noSelf`: the lowercased raw-text names whose open tag
  // ignores a self-close (the closeMarker before its tagClose is no token). null: entered from code.
  // `raw`: the root's own raw list (ElementRegion.root.rawText; null: none): the root frame then
  // counts the open elements (above EL_NAME_AT, step EL_ROOT_STEP) and an open tag at count 0 is
  // decided by these entries, in order (`tags` null: every name); `unless`: the attribute condition.
  root: { tagName: string; voids: { tags: string[]; token: string; ignoreCase: boolean } | null; noSelf: string[];
    raw: { tags: string[] | null; token: string; unless: { name: string; values: (string | null)[]; texts: string[]; assign: string } | null }[] | null;
    // The root's inert elements (ElementRegion.inert, markup-view.ts inertPlanOf; null: none). `name`: the pattern
    // an attribute's name matches whole; `tagTokens`: what a tag of an inert element is lexed with, in order, before
    // the region's own (`afterEq`: only right after the attribute assign); `only`: of those, the tokens no other tag
    // lexes (region tokens); `textTokens`: the region's text tokens that stay ones inside an inert element; `assign`
    // and `quotes` (units): how the start tag is read as text for the attribute; `prefix`: what every name the
    // pattern matches begins with ('' none): a tag with no occurrence at or after its name is not read.
    inert: { name: TokenPattern; tagTokens: { token: string; afterEq: boolean }[]; only: string[]; textTokens: string[]; assign: string; quotes: number[]; prefix: string } | null } | null;
  // An open tag whose name is one of `tags` (ASCII case folded under `ignoreCase`) has a raw body:
  // one `token` up to tagOpen + closeMarker + name (or the end), lexed in a raw frame (kind 3).
  // `unless`: a pattern tested at the body's first unit; when it matches the body is ordinary
  // children (no raw frame). Exact-case declarations come first (the interpreter's lookup order).
  rawText: { tags: string[]; token: string; ignoreCase: boolean; unless: TokenPattern | null }[];
  // A tagOpen opens a tag (from code, in the children, after `=` in a tag) only when the unit
  // after it is in these ranges (ASCII); null: always.
  tagStart: CodeRange[] | null;
  // Tried in the children, in order, before the text run (each a scanned token; a skip token is
  // skipped); a run stops before one that matches, inside a run only right after a unit of its
  // `after` class (ASCII) when it has one.
  textTokens: { token: string; after: CodeRange[] | null }[];
  // The derived directives (grammar-analysis.ts directivesOf), as the interpreter's tables: the
  // openers then the code-block openers (`block`: an element hole, no head), the continuations;
  // a literal is a word when its last unit is an identifier unit (`idCont`: it must not run on into
  // one); `ws`: JavaScript's whitespace run (trivia is that and the scanned skip tokens). null: none.
  directives: {
    open: ElDirRow[]; cont: ElDirRow[]; idCont: CodeRange[];
  } | null;
  // 'always': every tagOpen in code outside a tag opens an element (tagOpenOnlyOpensTags);
  // 'operand': only one where an operand may start, unless a veto below says otherwise.
  // "Where an operand may start" is ONE predicate every lexer spells over its own state: not
  // after a value (prevIsValue) and not after a member accessor (regexContext.memberAccessTexts,
  // the _mem / LX_MEMBER table: `a?.<T>(x)` opens no element). It is lxOperandStarts in
  // src/interpreter/lexer.ts, operandStarts in target-ts.ts and target-go.ts, operand_starts in
  // target-rust.ts; a new target writes it beside its prevIsValue.
  entry: 'always' | 'operand' | 'root';
  head: TokenPattern | null;  // after tagOpen: a type-parameter list, never an element
  doubled: boolean;           // two adjacent tagOpens are an operator the parser composes (gtComposites): the second opens no element
  // `tagOpen Name tagClose (`: decided by lexing the group as code; kept when its closer is
  // followed by one of `then`.
  signature: { open: string; close: string; then: string[]; begin: TokenPattern; certain: TokenPattern; unclosed: TokenPattern } | null;   // a type-parameter list's signature (ElementRegion.typeParameters), which the lexer guesses at (lex-family.ts EL_GUESS_FN) and the parser demands (Step 'recode')
};

// A root region's frame (kind 2, children, no count: it never pops); bit 4 of it marks a tag's name
// position (the next token is the tag's name; a closeMarker there keeps it).
export const EL_ROOT_FRAME = 2, EL_NAME_AT = 16;
// With inert elements (ElementPlan.root.inert) the root frame holds one bit, EL_INERT (the interpreter's too), while a start
// tag that carries the attribute is lexed and in the inert subtree. There its count is the subtree's own open elements, and
// the root word outside it waits in the lexer's `inertRoot` (-1: none, also in that start tag). Both counts have the bits
// between EL_ROOT_STEP and EL_INERT, 25: an open element is three tokens or more, and a tree names 2^25 tokens.
export const EL_INERT = 1 << 30;
// With the root's own raw list (ElementPlan.root.raw) the root frame counts the open elements in
// the bits above EL_NAME_AT: one element is this step. A raw body from that list is lexed in frame
// EL_ROOT_RAW (a raw frame, kind 3, marked apart from the region's).
export const EL_ROOT_STEP = 32, EL_ROOT_RAW = 7;
// Whether the lexers keep each element frame's current tag (its tagOpen token's index): a raw-text
// test reads the tag's name (and the root's attribute condition its tokens), and the end of a tag of an
// inert element its name token and the token before its tagClose.
export const elementTagAt = (e: ElementPlan): boolean => e.rawText.length > 0 || !!e.root?.raw || !!e.root?.inert;
// The lexer keeps where the inert attribute's prefix next occurs (lexer state `inertAt`: lex-family.ts's frame function
// reads a tag only when it occurs at or after the tag's name; relex-family.ts relexInertStart checks that at relex time).
export const elementInertAt = (e: ElementPlan): boolean => !!e.root?.inert?.prefix;

export type ElDirRow = { lit: string; word: boolean; block: boolean; nexts: { lit: string; word: boolean }[][] };


// A one-unit class as ASCII ranges: a unit beyond ASCII is more than one unit in a UTF-8 target,
// so a class holding one has no one-unit test there (refused, not narrowed).
function unitClassOf(p: TokenPattern, role: string): CodeRange[] {
  if (!oneChar(p)) throw new Error(`portable: ${role}: must be a one-unit class`);
  const rs = info(p).first;
  if (rs.some(([, hi]) => hi > 127)) throw new Error(`portable: ${role}: a class beyond ASCII is out of scope (no one-unit test in a UTF-8 target)`);
  return rs.map(([lo, hi]): CodeRange => [lo, hi]);
}

function elementPlanOf(grammar: Grammar, region: ElementRegion, identToken: string | null): ElementPlan {
  const isRoot = region.entry === 'root';
  // a region entered from code: its required fields checked, its root-only fields refused (codeRegionOf)
  const el: CodeElementRegion = isRoot ? { ...region, closeTag: region.closeTag ?? '', selfClose: region.selfClose ?? '', hole: region.hole ?? { open: '', close: '' }, tagTokens: (region.tagTokens ?? []).map((t) => (typeof t === 'string' ? t : t.token)) } : codeRegionOf(grammar)!;
  const tok = (name: string, role: string): string => {
    if (!grammar.tokens.some((t) => t.name === name)) throw new Error(`portable: elements.${role}: no token named '${name}'`);
    return name;
  };
  if (grammar.newline) throw new Error('portable: elements with newline mode are out of scope');
  if (isRoot && (region.typeParameters || region.hole || region.closeTag !== undefined || region.selfClose !== undefined)) throw new Error('portable: a root region with type parameters, holes, a close-tag or a self-close token is out of scope');
  const always = !isRoot && tagOpenOnlyOpensTags(grammar, el);
  const tp = el.typeParameters;
  if (always && tp) throw new Error(`portable: elements.typeParameters: this grammar uses '${el.tagOpen}' only to open tags`);
  // Not built in the portable lexers yet: refused, not lexed without them (docs/REGIONS.md, Owed).
  const dir = isRoot ? null : directivesOf(grammar, el);
  let directives: ElementPlan['directives'] = null;
  if (dir && (dir.openers.length || dir.continuations.length || dir.blocks.length)) {
    if (dir.refused.length) throw new Error(`portable: element directives refused: ${dir.refused.map((r) => `${r.arm} (${r.reason})`).join('; ')}`);
    // The paren-head stack (the regex context's) gives a head's depth.
    if (!grammar.tokens.some((t) => t.regexContext)) throw new Error('portable: element directives need the regex context (its paren-head stack is a head\'s depth)');
    if (tp?.signature) throw new Error('portable: element directives with typeParameters.signature are out of scope');
    const ident = grammar.tokens.find((t) => t.name === identToken);
    const idc = ident ? info(ident.pattern).chars.filter(([, hi]) => hi >= 0) : [];
    if (idc.some(([, hi]) => hi > 127)) throw new Error('portable: element directives: an identifier beyond ASCII is out of scope (the word test is one unit)');
    const word = (l: string) => { const u = l.charCodeAt(l.length - 1); return idc.some(([a, b]) => u >= a && u <= b); };
    const row = (d: { lit: string; nexts: string[][] }, block: boolean): ElDirRow => {
      if (d.lit.charCodeAt(0) > 127) throw new Error(`portable: element directives: ${JSON.stringify(d.lit)} begins beyond ASCII`);
      return { lit: d.lit, word: !block && word(d.lit), block, nexts: d.nexts.map((n) => n.map((l) => ({ lit: l, word: word(l) }))) };
    };
    directives = {
      open: [...dir.openers.map((d) => row(d, false)), ...dir.blocks.map((b) => row({ lit: b, nexts: [[]] }, true))],
      cont: dir.continuations.map((d) => row(d, false)),
      idCont: idc.map(([a, b]): CodeRange => [a, b]),
    };
  }
  let signature: ElementPlan['signature'] = null;
  if (tp?.signature) signature = tp.signature;
  const ascii = (x: string) => [...x].every((c) => c.charCodeAt(0) < 128);
  let root: ElementPlan['root'] = null;
  const afterEq: string[] = [];
  // an inner tag token: the unit before it (the frame step reads the source) and the token before that (inName)
  const tagInner: ElementPlan['tagInner'] = innerTagTokensOf(region).map((t) => ({ token: t.token, ...innerTagTokenPlan(region, grammar.tokens, t) }));
  if (isRoot) {
    if (region.tagName === undefined) throw new Error('portable: a root region needs elements.tagName (its tag-name position)');
    const rootRaw = rootRawTextOf(grammar);
    for (const t of region.tagTokens ?? []) if (typeof t !== 'string') {
      if (t.inner) continue;
      // the frame step reads `=` before a tag token (the printers' test of the last token's literal)
      if (t.after !== '=') throw new Error(`portable: elements.tagTokens '${t.token}'.after: only the attribute assign '=' is carried`);
      afterEq.push(t.token);
    }
    const v = region.voidTags;
    if (v && !v.tags.every(ascii)) throw new Error('portable: elements.voidTags: only ASCII names are carried');
    if (region.rawText?.some((r) => r.ignoreSelfClose && !r.ignoreCase)) throw new Error('portable: elements.rawText: ignoreSelfClose on an exact-case declaration is not carried');
    // Every lexer extends an identifier over the units beyond ASCII after it in its own match, but not in a root region:
    // its ordinary scan runs in tags only, where the frame tries the tag tokens first, so a tag token that may begin
    // with every unit beyond ASCII takes them all. The interpreter extends one there only where no token matched; the
    // portable lexers extend none (identLike scanners), which is the same only with such a tag token.
    if (grammar.tokens.some((t) => t.identifier || t.identifierPrefix)) {
      const wide = (region.tagTokens ?? []).filter((t): t is string => typeof t === 'string')
        .some((n) => { const f = info(grammar.tokens.find((t) => t.name === n)!.pattern).first; return f.some(([a, b]) => a <= 128 && b >= 0xffff); });
      if (!wide) throw new Error('portable: a root region with an identifier token needs a tag token that may begin with every unit beyond ASCII (the interpreter extends an identifier only where none matched)');
    }
    // the root's inert elements: the one derivation (inertPlanOf); the start tag is read as text unit by unit
    const ip = inertPlanOf(grammar);
    let inert: NonNullable<ElementPlan['root']>['inert'] = null;
    if (ip) {
      const assign = attributeAssignOf(region)!;
      const quotes = region.attributeQuotes ?? [];
      if (quotes.some((q) => q.length !== 1 || q.charCodeAt(0) > 127)) throw new Error('portable: elements.inert: an attribute quote must be one ASCII unit');
      for (const t of ip.tagTokens) if (t.after !== undefined && t.after !== assign) throw new Error(`portable: elements.inert: tag token '${t.token}' is tried after '${t.after}': only the attribute assign is carried`);
      inert = { name: ip.attributeName, tagTokens: ip.tagTokens.map((t) => ({ token: tok(t.token, 'inert'), afterEq: t.after !== undefined })), only: [...ip.only], textTokens: [...ip.textTokens], assign, quotes: quotes.map((q) => q.charCodeAt(0)), prefix: ip.prefix };
    }
    root = {
      inert,
      tagName: tok(region.tagName, 'tagName'),
      voids: v ? { tags: v.tags.map((t) => (v.ignoreCase ? t.toLowerCase() : t)), token: tok(v.token, 'voidTags.token'), ignoreCase: !!v.ignoreCase } : null,
      noSelf: (region.rawText ?? []).filter((r) => r.ignoreSelfClose).flatMap((r) => r.tags.map((t) => t.toLowerCase())),
      raw: rootRaw.length ? rootRaw.map((r) => ({ tags: r.tags === '*' ? null : [...r.tags], token: r.token, unless: r.unlessAttribute ? { ...r.unlessAttribute, texts: attributeValueTexts(region, r.unlessAttribute.values), assign: attributeAssignOf(region)! } : null })) : null,
    };
  }
  const tagTokens = (el.tagTokens ?? []).map((n) => tok(n, 'tagTokens'));
  // a tag token whose first units hold a keyword's first carries the keyword's literal id (as the
  // interpreter's lexKwT): the keywords of the grammar's rules
  const kwFirst = new Set(literalsOf(grammar).filter(isKeywordLiteral).map((k) => k.charCodeAt(0)));
  const tagKw = tagTokens.filter((n) => info(grammar.tokens.find((t) => t.name === n)!.pattern).first.some(([a, b]) => [...kwFirst].some((c) => c >= a && c <= b)));
  return {
    tagOpen: el.tagOpen, tagClose: el.tagClose, closeMarker: el.closeMarker,
    holeOpen: el.hole.open, holeClose: el.hole.close,
    text: el.text === undefined ? null : tok(el.text, 'text'),
    closeTag: isRoot ? '' : tok(el.closeTag, 'closeTag'), selfClose: isRoot ? '' : tok(el.selfClose, 'selfClose'),
    tagOpenInTag: tagOpenInTag(grammar, region),
    tagTokens, tagAfterEq: afterEq, tagInner, tagKw,
    textItems: (el.textTokens ?? []).filter((t) => !grammar.tokens.find((x) => x.name === t.token)?.flags.includes('skip')).map((t) => t.token),
    tagBlank: tagBlankOf(grammar, region),
    textStopInRun: textStopInRun(grammar, region),
    root,
    rawText: [...(el.rawText ?? [])].sort((a, b) => Number(!!a.ignoreCase) - Number(!!b.ignoreCase))
      .map((r) => ({ tags: [...r.tags], token: tok(r.token, 'rawText.token'), ignoreCase: !!r.ignoreCase, unless: r.unlessBodyStarts ?? null })),
    tagStart: el.tagStart === undefined ? null : unitClassOf(el.tagStart, 'elements.tagStart'),
    directives,
    textTokens: (el.textTokens ?? []).map((t) => {
      if (el.text === undefined) throw new Error('portable: elements.textTokens: needs a text token (elements.text)');
      return { token: tok(t.token, 'textTokens'), after: t.after === undefined ? null : unitClassOf(t.after, `elements.textTokens '${t.token}'.after`) };
    }),
    entry: isRoot ? 'root' : always ? 'always' : 'operand',
    head: tp?.head ?? null, doubled: gtComposites(grammar).includes(el.tagOpen + el.tagOpen),
    signature,
  };
}

// Whether a text token of the region is a skip token (the frame step then returns EL_SKIP for it:
// the printers skip its span, recording a line terminator in it).
// Whether the frame step reads that the last token is the attribute assign `=` (a nested element
// after it, a tag token tried only after it).
export const elementReadsEq = (e: ElementPlan): boolean => e.tagOpenInTag || e.tagAfterEq.length > 0;
/** Whether the region's inner tag tokens are lexed in the dispatch arm of their first units (lex-family.ts EL_INNER_FN) and not by
 *  the frame step: a region entered from code, where the ordinary scan lexes a tag's names (lex-family.ts tagUnits). Only a
 *  token that begins as one of them then pays for the test. A root region's frame step lexes everything in a tag. */
export const innerInArm = (e: ElementPlan): boolean => !e.root && e.tagInner.length > 0;
/** The `inName` test (ElementPlan.tagInner), an argument of the frame step or the arm's condition: whether the token before the last one touches it and is a
 *  name's piece, as one boolean expression over the token list; `tok(i, field)` spells field `off` / `end` / `kid` /
 *  `lid` of the i-th token from the end (1: the last), `count` the list's length. null: the region has no inner tag
 *  token (no argument). One expression for every inner entry: they share the region's notAfter and values. */
export function elementInnerName(e: ElementPlan, ids: LexIdPlan, count: string, tok: (i: number, field: 'off' | 'end' | 'kid' | 'lid') => string): string | null {
  if (!e.tagInner.length) return null;
  const { notAfter, values } = e.tagInner[0]!;
  if (e.tagInner.some((t) => t.notAfter.join() !== notAfter.join() || t.values.join() !== values.join())) throw new Error('portable: inner tag tokens with different tests');
  // (the unit is the last token's last one; where a longer literal ends with it, `--`, the token is asked to be the unit alone)
  const longer = e.tagInner.some((t) => ids.lids.some((l) => l.length > 1 && l.charCodeAt(l.length - 1) === t.after));
  return [`${count} >= 2`, `${tok(2, 'end')} == ${tok(1, 'off')}`, ...(longer ? [`${tok(1, 'end')} == ${tok(1, 'off')} + 1`] : []), ...notAfter.map((l) => `${tok(2, 'lid')} != ${lidOf(ids, l)}`), ...values.map((v) => `${tok(2, 'kid')} != ${kidOf(ids, v)}`)].join(' && ');
}
// Whether the lexer reads the goal of the parse (a gated token has a `when`): then every lex is handed the goal word.
export const lexReadsGoal = (ir: Pick<ParserIR, 'gates'>): boolean => Object.values(ir.gates ?? {}).some((g) => g.mask !== 0);
export const elementSkipsText = (ir: ParserIR): boolean => !!ir.elements?.textTokens.some((t) => ir.tokens.find((x) => x.name === t.token)?.skip);
// The kinds of a template literal that end at its closing delimiter: the whole literal and its
// tail (none without templates).
/** The kinds of a template's pieces: the whole one's, and those a hole parts. */
export const tplPieceKids = (ir: ParserIR, ids: LexIdPlan): number[] => (ir.tpl ? [ir.tpl.token, '$templateHead', '$templateMiddle', '$templateTail'].map((k) => kidOf(ids, k)) : []);
export const tplEndKids = (ir: ParserIR, ids: LexIdPlan): number[] => (ir.tpl ? [kidOf(ids, ir.tpl.token), kidOf(ids, '$templateTail')] : []);
// The kinds of an element region's own tokens. They carry no literal id (0), whatever their text:
// the parser matches a literal by its id alone, and a region token is never a literal (the
// interpreter's lexer records 0 for them too). The relex's paren stacks, which read an id from a
// token's text, test this class. A tag token of ElementPlan.tagKw carries a keyword's id when its
// text is one: it is not in this class.
export const regionKids = (ir: ParserIR, ids: LexIdPlan): number[] => elementTokens(ir.elements).filter((n) => !ir.elements!.tagKw.includes(n)).map((n) => kidOf(ids, n));
// The token names an element region lexes itself (never the ordinary scan).
// The brace counting of an element lexer's holes (frame kinds 0 template hole, 1 element hole):
// per punctuation literal, the frame kinds whose count it changes and by how much (a count sits
// in the bits above the kind: 4 per brace). The count changes where the literal is lexed as
// punctuation (its punct line): there the top frame is a hole or not; a closer at count 0 is the
// hole's own closer, lexed by its own test before the punct line. Elsewhere a brace literal is an
// element frame's own token (a hole opener in children or a tag), which counts nothing.
export function elementBraceSteps(ir: ParserIR): Map<string, { delta: number; kinds: number[] }> {
  const e = ir.elements!, steps = new Map<string, { delta: number; kinds: number[] }>();
  const add = (lit: string, delta: number, kind: number) => {
    if (!ir.puncts.includes(lit)) throw new Error(`portable: the hole brace ${JSON.stringify(lit)} is not a punctuation literal, so no punct line counts it`);
    const s = steps.get(lit) ?? { delta, kinds: [] };
    if (s.delta !== delta) throw new Error(`portable: ${JSON.stringify(lit)} both opens and closes a hole's braces`);
    s.kinds.push(kind); steps.set(lit, s);
  };
  if (ir.tpl) { add(ir.tpl.braceOpen, 4, 0); add(ir.tpl.interpClose, -4, 0); }
  if (e.holeOpen) { add(e.holeOpen, 4, 1); add(e.holeClose, -4, 1); }
  return steps;
}
// A text token that is no skip token is a children item, lexed only in the children (the
// interpreter's childrenOnly); a root region's void kind is given by its frames.
export const elementTokens = (e: ElementPlan | null): string[] => (e ? [...(e.text ? [e.text] : []), ...(e.closeTag ? [e.closeTag] : []), ...(e.selfClose ? [e.selfClose] : []), ...e.tagTokens, ...e.rawText.map((r) => r.token),
  ...e.textItems, ...(e.root ? [e.root.tagName] : []), ...(e.root?.voids ? [e.root.voids.token] : []), ...(e.root?.raw ?? []).map((r) => r.token), ...(e.root?.inert?.only ?? [])] : []);

// ── The markup container (an element with children whose end tag may be optional) ──
// The parser's one special arm (grammar-analysis.ts markupContainerOf, shared with the interpreter):
// its steps are markupArmSteps; its tests read the element-name register (lex-family.ts
// containerFns). Parser facts of a root region, apart from its lexer facts (ElementPlan).
export type ContainerPlan = {
  nameKinds: string[];                  // the container's name token kinds (MarkupContainer.nameTokens); none where a rule carries the name
  nameLits: string[];                   // the literals a name that is a rule's tokens may hold
  // A name that is a rule's tokens (MarkupContainer.closeTag): the literal before the start tag's name and the token kind
  // before the end tag's, where `same` walking back over the two names stops (cursor.algo.ts mkNames). null: one token each.
  back: { open: string; close: string } | null;
  ignoreCase: boolean;                  // names are compared lowercased (ElementRegion.ignoreNameCase)
  optionalEnd: [string, string[]][];    // element name -> the start-tag names that end it (lowercased under ignoreCase)
};
/** The container arm's steps: its start tag with the name kept in the register, its content while no
 *  trigger start tag follows, then its end tag with the same name or, for an optional end, nothing
 *  (the interpreter's matchMarkupContainer: an ordered choice, the end tag first). A grammar with no
 *  optional end tags has neither test: its content runs while it matches and its end tag is required. */
function markupArmSteps(c: MarkupContainer, stepOf: (e: RuleExpr) => Step, named: (e: RuleExpr, s: Step) => Step): Step[] {
  if (c.items.some((it) => it.type === 'op' || it.type === 'prefix' || it.type === 'postfix')) throw new Error('portable: markup mode: an operator in the container arm');
  const at = (i: number): Step => stepOf(c.items[i]!);
  const test = (op: MkOp): Step => ({ t: 'mkTest', op });
  const content = c.items[c.contentIdx] as Extract<RuleExpr, { type: 'quantifier' }>;
  const open: Step[] = [];
  for (let i = 0; i < c.contentIdx; i++) { open.push(at(i)); if (i === c.openNameIdx) break; }
  const inside: Step[] = [test('open')];
  for (let i = c.openNameIdx + 1; i < c.contentIdx; i++) inside.push(at(i));
  const optional = c.optionalEnd.size > 0;
  inside.push(named(content, { t: 'star', step: optional ? { t: 'seq', steps: [test('more'), stepOf(content.body)] } : stepOf(content.body) }));
  const close: Step[] = [];
  for (let i = c.closeStart; i < c.items.length; i++) { close.push(at(i)); if (i === c.closeNameIdx) close.push(test('same')); }
  if (optional) inside.push({ t: 'alt', branches: [close, [test('optional')]] }); else inside.push(...close);
  // close: how many of the last steps are the end tag (its steps, or the one choice between it and an optional end)
  return [...open, { t: 'mk', steps: inside, close: optional ? 1 : close.length }];
}

// ── buildIR: grammar + analysis → the target-agnostic parse plan ──

function isNeverPat(p: TokenPattern): boolean {
  return typeof p !== 'string' && p.type === 'never';
}

// The rules beside the grammar's entry a parse can begin at (EmitOptions.entries), in the order they are asked for. Any rule may
// stand there, as in the interpreter's `{ entry }`: none but the grammar's entry matches the empty text (defineGrammar refuses it).
// In a root region (html) a text begins among an element's children, where the lexer gives a tag's opening literal, the text run and the
// text tokens alone: a rule that begins with none of them (an attribute) stands inside a tag, and no text would parse as it. `firsts`: a
// rule's first literals and token names (grammar-analysis.ts firstSets; null: not known, taken).
function extraEntries(grammar: Grammar, entry: string, asked: readonly string[], root: ElementPlan | null, firsts: ReadonlyMap<string, ReadonlySet<string> | null>): string[] {
  for (const name of asked) if (!grammar.rules.some((r) => r.name === name)) throw new Error(`emitParser: entries: the grammar has no rule '${name}' (its rules: ${grammar.rules.map((r) => r.name).join(', ')})`);
  if (root !== null) for (const name of asked) {
    const tokens = [...(root.text !== null ? [root.text] : []), ...root.textItems], first = firsts.get(name) ?? null;
    if (first !== null && !first.has(root.tagOpen) && !tokens.some((t) => first.has(kindKey(t)))) throw new Error(`emitParser: entries: a text cannot begin with the rule '${name}': it stands inside a tag, and outside one the lexer gives only ${[`'${root.tagOpen}'`, ...tokens].join(', ')}`);
  }
  return [...new Set(asked)].filter((name) => name !== entry);
}
/** The names of a target's entry constants (Go, Rust), the grammar's entry first: each rule's name with a capital. */
export function entryNames(ir: ParserIR): string[] {
  const names = [ir.entry, ...ir.entries!], capital = names.map((n) => n[0]!.toUpperCase() + n.slice(1));
  capital.forEach((n, i) => { if (n === 'Self' || capital.indexOf(n) !== i) throw new Error(`emitParser: entries: the rule '${names[i]}' cannot be named beside ${n === 'Self' ? "Rust's Self" : `'${names[capital.indexOf(n)]}'`} (names with a capital)`); });
  return capital;
}
function buildIR(grammar: Grammar, facts: PortableFacts, asked: readonly string[]): ParserIR {
  const { keep, kept } = keeper();
  const a = analyzeGrammar(grammar);
  const tokenNames = a.tokenNames;
  const markupArm = markupContainerOf(grammar);

  // Engine-emitted tokens (`never()` pattern — NEWLINE in newline mode) are excluded from the
  // char scanner; the target lexer state machine emits them instead.
  const tokens: LexTok[] = grammar.tokens.filter((t) => !isNeverPat(t.pattern)).map((t) => lexTok(t));
  const gtComps = gtComposites(grammar);
  const puncts = literalsOf(grammar).filter((l) => !isKeywordLiteral(l) && !gtComps.includes(l)).sort((x, y) => y.length - x.length);

  const litTtype = (v: string): '$keyword' | '$punct' => (isKeywordLiteral(v) ? '$keyword' : '$punct');

  // The members of a step that matches exactly one token and decides on it alone (a literal
  // other than a composed `>` operator, a token kind, or an alternation of such); null otherwise.
  const oneTokenOf = (s: Step): TokenSet | null => {
    switch (s.t) {
      case 'lit': return gtComps.includes(s.value) ? null : { lits: [s.value], toks: [] };
      case 'tok': return s.hole !== undefined ? null : { lits: [], toks: [s.name] };   // a template with holes spans several tokens
      case 'altlit': return s.opts.some((o) => gtComps.includes(o.value)) ? null : { lits: s.opts.map((o) => o.value), toks: [] };
      case 'seq': return s.steps.length === 1 ? oneTokenOf(s.steps[0]) : null;
      case 'alt': {
        const lits: string[] = []; const toks: string[] = [];
        for (const b of s.branches) {
          const m = b.length === 1 ? oneTokenOf(b[0]) : null;
          if (m === null) return null;
          lits.push(...m.lits); toks.push(...m.toks);
        }
        return { lits, toks };
      }
      default: return null;
    }
  };
  // SLASH FORMS (grammar-analysis.ts slashFormsOf): a slash is ONE token the parser reads in the form
  // its reader demands (the regex token, `/`, `/=`; every engine re-lexes it so). A set a candidate's
  // admission is tested with (a FIRST, a SECOND, a follow set, a predictive switch's keys) holds every
  // slash form or none (closedSet, where the set is made), so no such test reads which form the lexer
  // guessed. The grammar's own one-token tests (`ahead`, from a `not`) are its reads, checked
  // (slashCheck), not closed.
  const slash = slashFormsOf(grammar);
  // The rules a type-parameter list is read by, where the lexer may have opened an element (Step 'recode').
  const typeLists = new Set(typeParameterLists(grammar));
  if (typeLists.size > 0 && slash === null) throw new Error('portable: elements.typeParameters.signature needs the slash forms (the trail its demand is kept on)');
  const closedSet = (m: TokenSet): TokenSet => {
    if (slash === null) return m;
    const syms = closeSlash([...m.lits, ...m.toks.map((k) => KIND + k)], slash, (k) => KIND + k, (l) => l);
    return syms.length === m.lits.length + m.toks.length ? m : { lits: syms.filter((x) => !x.startsWith(KIND)), toks: syms.filter((x) => x.startsWith(KIND)).map((x) => x.slice(KIND.length)) };
  };
  const tokenSets: TokenSet[] = [];
  const tokenSetIds = new Map<string, number>();
  const tokenSetOf = (m: TokenSet): number => {
    const set = { lits: [...new Set(m.lits)].sort(), toks: [...new Set(m.toks)].sort() };
    const key = JSON.stringify(set);
    let id = tokenSetIds.get(key);
    if (id === undefined) { id = tokenSets.length; tokenSets.push(set); tokenSetIds.set(key, id); }
    return id;
  };
  const lookaheads: Alt[] = [];
  const lookaheadIds = new Map<string, number>();
  const lookaheadOf = (steps: Step[]): number => {
    const key = stepKey(steps);
    let id = lookaheadIds.get(key);
    if (id === undefined) { id = lookaheads.length; lookaheads.push(steps); lookaheadIds.set(key, id); }
    return id;
  };
  // The goal word (docs/GRAMMAR.md "Goals"): a goal-only parameter (grammar-utils.ts goalOnlyMask) has its
  // goal's value for a whole parse, so it lives in a word of its own that each entry sets once, and the
  // context word never holds it: a `ctx` group keeps none of its bits (its equations name none), a `when`
  // on it tests the goal word, and a row (SitePlan.word) is not keyed by it. Its bit is the parameter's
  // bit in the context word's numbering (both words are parts of one word: the interpreter's). Every
  // other reader of the word (a gated operator or led, a reserved-word guard) is refused one by name.
  const goalBits = goalOnlyMask(grammar);
  const ctxEq = (eqs: Readonly<Record<string, boolean>>): { keep: number; set: number } => { const e = ctxEquation(eqs, grammar.params); return { keep: e.keep & ~goalBits, set: e.set }; };
  const ctxOf = (eqs: Readonly<Record<string, boolean>>, steps: Step[]): Step => ({ t: 'ctx', ...ctxEq(eqs), steps });
  const whenOn = (cond: string): WhenTest => { const t = whenTest(cond, grammar.params); return (t.mask & goalBits) === 0 ? t : { mask: t.mask & ~goalBits, val: t.val & ~goalBits, goal: { mask: t.mask & goalBits, val: t.val & goalBits } }; };
  const whenTestOf = (cond: string): { mask: number; val: number } => { const t = whenOn(cond); if (t.goal !== undefined) throw new Error(`when(${JSON.stringify(cond)}): a goal-only parameter is read by a \`when\` item only, not by a gated operator or led (the goal word)`); return t; };
  if (goalBits !== 0) {
    for (const l of grammar.precs) for (const o of l.operators) if (o.when !== undefined) whenTestOf(o.when);
    for (const r of grammar.rules) { const walk = (e: RuleExpr): void => { if (!e || typeof e !== 'object') return; if (e.type === 'not') { for (const w of notCtxWords(e.body, grammar.params)) if (w.mask & goalBits) throw new Error(`rule ${r.name}: a reserved-word guard reads a goal-only parameter (the goal word): refused`); } if ('body' in e && e.body) walk(e.body as RuleExpr); if ('items' in e) e.items.forEach(walk); if (e.type === 'sep') walk(e.element); }; walk(r.body); }
  }
  // A gated led's test, by its connector (LedPrec.when).
  const ledGate = new Map((grammar.ledPrecs ?? []).flatMap((lp) => (lp.when !== undefined ? [[lp.connector, whenTestOf(lp.when)] as const] : [])));
  // An identifier's reserved-word guard: the one-token test of its words and, in each context, the
  // words it refuses only there (its `when` items, notCtxWords: `when('+yield', 'yield')`). The
  // words' set is a constant of the site, as every `ahead` set is; only the context's words are
  // read at run time: a printer tests the set, then (outside every context, at the cost of one
  // load) whether the token is a word the context reserves. Each such word is refused where ONE
  // bit is set (ParserIR.ctxWords[k] for bit 1 << k, one word per bit across the grammar); any
  // other condition is refused by name.
  const ctxWords: string[] = [];
  const guardWords = (body: RuleExpr) => notCtxWords(body, grammar.params);
  const collectCtxWords = (e: RuleExpr): void => {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'not') {
      for (const w of guardWords(e.body)) {
        const k = Math.log2(w.mask);
        if (!Number.isInteger(k) || w.val !== w.mask) throw new Error(`portable: a guard's context word '${w.text}' must be refused where one parameter differs from its entry value`);
        if (ctxWords[k] !== undefined && ctxWords[k] !== w.text) throw new Error(`portable: context bit ${k} reserves both '${ctxWords[k]}' and '${w.text}'`);
        ctxWords[k] = w.text;
      }
    }
    if ('body' in e && e.body) collectCtxWords(e.body as RuleExpr);
    if ('items' in e) (e.items as RuleExpr[]).forEach(collectCtxWords);
    if (e.type === 'sep') collectCtxWords(e.element);
  };
  grammar.rules.forEach((r) => collectCtxWords(r.body));
  const ctxBits = ctxWordBits({ ctxWords });
  const reservableOf = (body: RuleExpr): Step | null => {
    if (guardWords(body).length === 0) return null;
    const m = oneTokenOf(stepOf(notStaticBody(body)));
    if (m === null) throw new Error('portable: a guard with context words must test one token');
    return { t: 'aheadCtx', set: tokenSetOf(m), is: false };
  };
  // A negative lookahead. Over a one-token body it is the `ahead` test of that token's set, over
  // any other body the `look` test of that body; over an `ahead` or a `look` it is the same test
  // negated (so `not(not(x))` is a positive test).
  const notOf = (steps: Step[]): Step => {
    if (steps.length === 1) {
      const s = steps[0];
      if (s.t === 'ahead' || s.t === 'aheadCtx' || s.t === 'look') return { ...s, is: !s.is };
      const m = oneTokenOf(s);
      if (m !== null) return { t: 'ahead', set: tokenSetOf(m), is: false };
    }
    return { t: 'look', id: lookaheadOf(steps), is: false };
  };

  // The names of the rule being lowered (nameRule): stepOf copies them onto the steps it makes.
  let names: RuleNames | null = null;
  const named = (e: RuleExpr, s: Step): Step => {
    const f = names?.childOf.get(e)?.name;
    if (f !== undefined) s.field = f;
    s.src = e;
    // Only an alternation the deriver walks has branch names (one inside a lookahead has none:
    // zero-width, it holds no child).
    const bs = s.t === 'alt' ? names?.branches.get(e) : undefined;
    if (bs !== undefined) (s as Extract<Step, { t: 'alt' }>).branchNames = bs.map((x) => x.name);
    return s;
  };
  // RuleExpr → Step, with the names `named` copies.
  function stepOf(e: RuleExpr): Step { return named(e, stepNode(e)); }
  function stepNode(e: RuleExpr): Step {
    switch (e.type) {
      case 'literal': return { t: 'lit', value: e.value, ttype: litTtype(e.value) };
      // A template reference carries its hole rule (RuleExpr ref.hole): the step also matches an
      // interpolated template, wherever it stands.
      // A `cooked` reference is implemented in a Pratt rule's NUD only (PrattRule.nudTplCooked).
      case 'ref':
        if (e.cooked !== undefined) throw new Error(`portable: a cooked(${e.name}) reference outside a Pratt rule's NUD arm is not implemented`);
        // A `templateStart` reference (head) is one token: the template token or an interpolated
        // template's head kind (a one-token alternation: in a lookahead, a token-set test).
        if (e.head) return { t: 'alt', branches: [[{ t: 'tok', name: e.name }], [{ t: 'tok', name: '$templateHead' }]] };
        return tokenNames.has(e.name) ? { t: 'tok', name: e.name, ...(e.hole !== undefined ? { hole: e.hole } : {}) } : { t: 'rule', name: e.name };
      case 'group': {
        // atLevel(op, R): the Pratt rule R called at op's level (the chain-rhs operand's step).
        const lvl = a.atLevelBp(e);
        if (lvl !== null) return { t: 'ruleBp', name: (e.body as { name: string }).name, bp: lvl };
        const ss = altSteps(e.body);
        if (e.when !== undefined) return whenOf(whenOn(e.when), ss);               // a context condition (api.ts when)
        if (e.ctx !== undefined) return ctxOf(e.ctx, ss);                          // context equations (api.ts ctx)
        return ss.length === 1 ? ss[0] : { t: 'seq', steps: ss };
      }
      case 'not': return reservableOf(e.body) ?? notOf(altSteps(e.body));   // zero-width negative lookahead
      case 'sameLine': return { t: 'sameLine' };                  // zero-width no-newline assertion
      case 'adjacent': return { t: 'adjacent' };                  // zero-width nothing-between assertion
      case 'noCommentBefore': return { t: 'sameLine', flag: 2 };       // zero-width: no comment was skipped before the next token (indent mode)
      case 'noMultilineFlowBefore': return { t: 'sameLine', flag: 4 }; // zero-width: the flow that closed before the next token was on one line (indent mode)
      case 'assignTarget': return { t: 'assignTarget', ctx: e.ctx };          // zero-width declared target check (assign-targets.ts)
      case 'seq': return { t: 'seq', steps: e.items.map(stepOf) };  // grouped sub-sequence (star/sep body)
      case 'sep': return { t: 'sep', elem: stepOf(e.element), delim: e.delimiter };
      case 'quantifier':
        if (e.kind === '*') return { t: 'star', step: stepOf(e.body) };
        if (e.kind === '?') return { t: 'opt', steps: altSteps(e.body) };
        if (e.kind === '+') return plusOf(a, e.body, stepOf);
        break;
      case 'alt': {
        // Fast path: an all-literal alternation of single tokens (a composed '>' operator spans
        // several, so it takes the general path through its 'lit' step).
        if (e.items.every((it) => it.type === 'literal' && !gtComps.includes(it.value))) {
          return { t: 'altlit', opts: e.items.map((it) => ({ value: (it as { value: string }).value, ttype: litTtype((it as { value: string }).value) })) };
        }
        return { t: 'alt', branches: e.items.map(altSteps) };   // general: backtracking over sub-sequences
      }
    }
    throw new Error(`portable: rd construct '${e.type}' not in scope`);
  }
  function altSteps(e: RuleExpr): Step[] {
    if (e.type === 'seq') return e.items.map(stepOf);
    return [stepOf(e)];
  }

  // The Guard of a longest-match candidate (a rule alternative), from the grammar's own FIRST and
  // SECOND sets (grammar-analysis.ts exprFirst / exprSecond — the sets the interpreter prunes its
  // longest-match candidates with; exprFirst sees through a leading guard, an optional prefix and
  // a rule reference).
  // - first: the tokens a NON-EMPTY match of the alternative can begin with. An alternative that
  //   can only match nothing at a token cannot win a longest match, so skipping it there changes
  //   no parse. Not knowable (a Pratt rule leads: exprFirst gives up on `prefix`) → no guard.
  // - second: the tokens such a match can continue with. The argument: exprSecond over-approximates
  //   the token that follows the FIRST token of every match, and `len1` says whether a match of
  //   one token exists. Only when none does (and the alternative is not nullable — the
  //   interpreter's condition, interpreter.ts altSecondDispatch) is a second token outside that set
  //   proof that the alternative cannot match non-empty here. That reads the token after the
  //   first as what follows it in the grammar, which holds only where the first token is ONE
  //   token of the stream: an interpolated template is a head token followed by its hole's
  //   tokens, so an alternative that can begin with a template kind gets no second guard.
  //   (A composed `>` operator is never a FIRST member — it is an infix operator — but may be a
  //   SECOND one; it is keyed on the `>` token it begins with.)
  //   test/fixtures/guardjs.ts has inputs the `len1` condition decides (`{x}`) and the guard refuses (`x;`).
  const templateTokens = new Set(grammar.tokens.filter((t) => t.template).map((t) => t.name));
  const keySet = (keys: Iterable<string>): TokenSet => {
    const lits: string[] = [], toks: string[] = [];
    for (const k of keys) {
      const kind = kindOfKey(k);
      if (kind === null) lits.push(k);
      else { toks.push(kind); if (templateTokens.has(kind)) toks.push('$templateHead'); }   // an interpolated template opens with its head
    }
    return closedSet({ lits, toks });
  };
  const guardSet = (m: TokenSet): GuardSet => { const id = tokenSetOf(m); return { id, ...tokenSets[id]! }; };
  // earlier: the candidates declared before `e` in its list, tried wherever they can match.
  const altGuard = (e: RuleExpr, earlier: readonly RuleExpr[]): Guard => {
    const all = a.exprFirst(e), lead = sameAsEarlierOutside(e, earlier, a.exprFirst);
    const f = lead === null ? all : all === null ? lead : new Set([...all].filter((k) => lead.has(k)));
    if (f === null || f.size === 0) return null;
    const oneToken = [...f].every((k) => !templateTokens.has(kindOfKey(k)!));
    const sec = oneToken && !a.exprNullable(e) ? a.exprSecond(e) : null;
    const second = sec !== null && sec.s !== null && !sec.len1 && sec.s.size > 0 ? guardSet(keySet(sec.s)) : null;
    return { first: guardSet(keySet(f)), second, lead: [], skip: 0 };
  };
  // The guard of a candidate whose steps are `steps`, with the candidate's leading one-token tests
  // taken over (Guard.lead). Moving a test out of the candidate's frame onto the buffered token
  // changes nothing the candidate decides, because each such test (1) is zero-width and builds
  // nothing, (2) stands before every step that consumes, fails or changes the parser's state (the
  // context: a `ctx` step is not a lead test, and none is looked
  // through), so it reads the token at the candidate's start in the state the frame starts in,
  // and (3) reads only that token — its kind and literal, and for `aheadCtx` the context in force —
  // the token every target has already buffered there (a peek that reads no further than it, so
  // no lookahead extent grows). A refused candidate cannot match, so it was never tried anywhere a
  // refusal now skips. A shared step (ParserIR.shared) is a call, not a lead test.
  const leadOf = (g: Guard, steps: readonly Step[]): Guard => {
    let skip = 0;
    const lead: LeadTest[] = [];
    for (const s of steps) {
      if ((s.t !== 'ahead' && s.t !== 'aheadCtx') || ('share' in s && s.share !== undefined)) break;
      const t: LeadTest = { set: s.set, is: s.is, ctx: s.t === 'aheadCtx' ? ctxBits : 0 };
      const prev = lead[lead.length - 1];
      if (prev !== undefined && !prev.is && !t.is) {
        // not in A, and not in B (or a context word): not in A ∪ B (or a context word)
        const x = tokenSets[prev.set]!, y = tokenSets[t.set]!;
        lead[lead.length - 1] = { set: tokenSetOf({ lits: [...x.lits, ...y.lits], toks: [...x.toks, ...y.toks] }), is: false, ctx: prev.ctx | t.ctx };
      } else lead.push(t);
      skip++;
    }
    if (skip === 0) return g;
    return g === null ? { first: null, second: null, lead, skip } : { ...g, lead, skip };
  };

  // TWO-TOKEN PAIRS (Guard.pairs): at a literal the first tokens of several candidates share, the
  // second token can separate them (`const x` is a variable statement, `const enum` a declaration).
  // A candidate's SECOND at literal l is the union of exprSecondBy over its FIRST keys l matches (l
  // itself, a kind l has); unknown when one is not known or a match of one token begins there. A
  // candidate gets the pair (l, its SECOND) where some other candidate admits l and can continue
  // with a token outside it (unknown included): there the pair refuses it at a second token the
  // other may take, and the pair decides the list there (`decides`). Literals with the same SECOND
  // are one pair. Sound as Guard.second is: every
  // match beginning with l continues with a token of the set.
  const rdItems = new Map<string, RuleExpr[]>();   // an rd rule's alternatives, for its pairs (pairsOf, once kindsOf is known)
  const kindsOfKey = (l: string) => kindsOf(gtComps.includes(l) ? l[0]! : l);
  const subsetTok = (x: TokenSet, y: TokenSet) => x.toks.every((k) => y.toks.includes(k)) && x.lits.every((l) => y.lits.includes(l) || [...kindsOf(l)].some((k) => y.toks.includes(k)));
  // Whether a candidate can be tried at a token with literal l: its first set and its lead tests
  // (a context word: the context in force decides, so it can).
  const admitsLit = (g: Guard, l: string): boolean => {
    if (g === null) return true;
    const ks = [...kindsOf(l)];
    const inS = (s: TokenSet, k: string) => s.lits.includes(l) || s.toks.includes(k);
    return ks.some((k) => (g.first === null || inS(g.first, k))
      && g.lead.every((x) => inS(tokenSets[x.set]!, k) === x.is || (x.ctx !== 0 && ctxWords.includes(l))));
  };
  const pairsOf = (items: RuleExpr[], gs: Guard[]): Guard[] => {
    const by = items.map((e, i) => (gs[i]?.first && gs[i]!.first!.toks.every((k) => !templateTokens.has(k)) && !a.exprNullable(e) ? a.exprSecondBy(e) : null));
    const secAt = (i: number, l: string): TokenSet | null => {
      const m = by[i];
      if (!m) return null;
      const keys = [...m.keys()].filter((k) => { const kind = kindOfKey(k); return kind === null ? k === l : kindsOfKey(l).has(kind); });
      if (keys.length === 0) return null;
      const s = new Set<string>();
      for (const k of keys) { const x = m.get(k)!; if (x.s === null || x.len1) return null; for (const y of x.s) s.add(y); }
      return s.size ? keySet(s) : null;
    };
    // The pair candidate i would take at literal l: its SECOND there, where another candidate
    // admits l and can continue with a token outside it.
    const pairAt = (i: number, l: string): TokenSet | null => {
      const g = gs[i];
      if (g == null || g.first === null || !g.first.lits.includes(l)) return null;
      const sec = secAt(i, l);
      if (sec === null) return null;
      const others = gs.flatMap((h, j) => (j !== i && admitsLit(h, l) ? [secAt(j, l)] : []));
      return others.some((o) => o === null || !subsetTok(o, sec)) ? sec : null;
    };
    // A pair pays only where it decides the list: some candidate that admits l takes no pair there
    // (the others' pairs leave it alone where they refuse: `const x` is a variable statement), or
    // at some kind of second token (a name, a number: what code mostly continues with) exactly one
    // candidate continues (`function f` / `function*`). Elsewhere (`<` of the JSX elements: every
    // candidate takes a pair and two continue with a name) it adds a test of the second token to
    // every attempt and decides nothing.
    const decides = (l: string): boolean => {
      const at = gs.flatMap((h, j) => (admitsLit(h, l) ? [j] : []));
      if (at.some((j) => pairAt(j, l) === null)) return true;
      const ss = at.map((j) => secAt(j, l));
      const kinds = [...new Set(ss.flatMap((x) => x?.toks ?? []))];
      return kinds.some((k) => ss.filter((x) => x === null || x.toks.includes(k)).length === 1);
    };
    const lits = [...new Set(gs.flatMap((g) => g?.first?.lits ?? []))].sort().filter(decides);
    return gs.map((g, i) => {
      if (g === null || g.first === null) return g;
      const at = new Map<string, { sec: TokenSet; lits: string[] }>();
      for (const l of lits) {
        const sec = pairAt(i, l);
        if (sec === null) continue;
        const key = JSON.stringify(sec);
        const e = at.get(key); if (e) e.lits.push(l); else at.set(key, { sec, lits: [l] });
      }
      if (at.size === 0) return g;
      return { ...g, pairs: [...at.values()].map((x) => ({ when: guardSet({ lits: x.lits, toks: [] }), second: guardSet(x.sec) })) };
    });
  };
  // Longest match never picks an alternative that advances nothing, and only the entry rule
  // may match the empty input (when it derives it: grammar-analysis.ts entryDerivesEmpty, the
  // interpreter's rule too). An entry of several alternatives cannot choose its empty one, so
  // there zero tokens are an entry node with no children; with tokens, an alternative must advance.
  const entryDecl = grammar.rules.find((r) => r.name === findEntryRule(grammar));
  const derivesEmpty = !!entryDecl && entryDerivesEmpty(a.nullableRules, entryDecl.name);
  if (derivesEmpty && (a.prattRules.has(entryDecl!.name) || a.leftRecSet.has(entryDecl!.name))) throw new Error(`portable: an entry rule that matches the empty input and is a Pratt or left-recursive rule (${entryDecl!.name}) is not supported`);
  const entryEmpty = derivesEmpty && entryDecl!.body.type === 'alt' && entryDecl!.body.items.length > 1;
  let retags = 0;
  // Only the rules a parse can reach have a parser (one nothing calls yet is a normal state of a grammar being written): the steps, sets
  // and lookaheads of the plan are then all of parsers that are printed. The lexer's literals are the whole grammar's (puncts, above).
  const live = reachedRules(grammar, [findEntryRule(grammar), ...asked]);
  const rules: RuleIR[] = grammar.rules.filter((r) => live.has(r.name)).map((r) => {
    // Pratt rules AND left-recursive non-Pratt rules (e.g. NewTarget, TS Type) both parse as
    // atom-then-continuation: buildPratt detects `startsSelf` and splits accordingly, so routing
    // left-recursive rules through it avoids the infinite left-recursion a plain rd rule would hit.
    names = nameRule(r);
    if (a.prattRules.has(r.name) || a.leftRecSet.has(r.name)) {
      const p = buildPratt(r.name, r.body, a, names, stepOf, named, notOf, reservableOf, ctxOf, whenTestOf, whenOn, litTtype, altGuard, templateTokens, keep);
      p.nudSeqGuard = p.nudSeqGuard.map((g, i) => leadOf(g, p.nudSeqs[i]!));
      p.nudCappedGuard = p.nudCappedGuard.map((g, i) => leadOf(g, p.nudCapped[i]!.steps));
      return p;
    }
    const items = r.body.type === 'alt' ? r.body.items : [r.body];
    const altNames = items.map((e) => names!.armOf.get(e)!.name);
    const alts = items.map((e) => (markupArm !== null && e === markupArm.arm ? markupArmSteps(markupArm, stepOf, named) : altSteps(e)));
    // (an element arm with children: after the start tag's tagClose, which a markup container's arm holds in its `mk` step)
    if (typeLists.size > 0) for (const [i, alt] of alts.entries()) {
      const el = grammar.elements!, first = alt[0]!, mk = alt.findIndex((x) => x.t === 'mk'), at = mk < 0 ? alt : (alt[mk] as Extract<Step, { t: 'mk' }>).steps;
      if (first.t !== 'lit' || first.value !== el.tagOpen || !at.some((x) => x.t === 'tok' && x.name === el.closeTag)) continue;
      const k = at.findIndex((x) => x.t === 'lit' && x.value === el.tagClose);
      if (k < 0) throw new Error(`elements.typeParameters.signature: the start tag of an element with children (rule ${r.name}) has no ${el.tagClose} to demand its text after`);
      const steps: Step[] = [...at.slice(0, k + 1), { t: 'retag', open: el.tagOpen, sig: el.typeParameters!.signature!.open }, ...at.slice(k + 1)];
      retags++;
      alts[i] = mk < 0 ? steps : alt.map((x, n) => (n === mk ? { ...x, steps } as Step : x));
    }
    if (typeLists.has(r.name)) for (const alt of alts) alt.push({ t: 'recode', text: grammar.elements!.text!, open: grammar.elements!.tagOpen, close: grammar.elements!.tagClose });
    // A single alternative is no candidate (ruleShell SINGLE): it has no guard to take tests over.
    const altGuards = items.map((e, i) => altGuard(e, items.slice(0, i)));
    if (items.length > 1) rdItems.set(r.name, items);
    const emptyAlt = entryEmpty && r === entryDecl ? items.findIndex((e) => a.exprNullable(e)) : -1;
    return { kind: 'rd', name: r.name, alts, altNames, altFirst: [], predictive: false, altGuard: items.length > 1 ? altGuards.map((g, i) => leadOf(g, alts[i]!)) : altGuards, altDispatch: NO_DISPATCH, clean: false, ...(emptyAlt >= 0 ? { emptyAlt } : {}) };
  });
  if (typeLists.size > 0 && retags === 0) throw new Error('elements.typeParameters.signature: no rule reads an element with children, so none demands its text');
  // Regex-vs-division context (only if the grammar declares a regex token + config).
  let regexCtx: RegexCtx | null = null;
  const rxTok = grammar.tokens.find((t) => t.flags.includes('regex'));
  const rxCfg = grammar.tokens.find((t) => t.regexContext)?.regexContext;
  if (rxTok && rxCfg) {
    regexCtx = {
      regexToken: rxTok.name,
      identToken: grammar.tokens.find((t) => t.identifier)?.name ?? '',
      // A template's tail ends a value as its NoSubstitution form does, and a regex literal is one (the
      // interpreter's LX_DIVK): in TSX the `<` of `/b/<c && d>e` opens no element.
      divisionTypes: [...(rxCfg.divisionAfterTypes ?? []), rxTok.name, ...(grammar.tokens.some((t) => t.template) ? ['$templateTail'] : [])],
      divisionTexts: [...(rxCfg.divisionAfterTexts ?? [])],
      regexTexts: [...(rxCfg.regexAfterTexts ?? [])],
      parenHeadKw: [...(rxCfg.regexAfterParenKeywords ?? [])],
      memberAccess: [...(rxCfg.memberAccessTexts ?? [])],
      postfixAfterValue: [...(rxCfg.postfixAfterValueTexts ?? [])],
    };
  }

  // Template literals (only if the grammar declares a template token).
  let tpl: TplCfg | null = null;
  const tplTok = grammar.tokens.find((t) => t.template);
  if (tplTok && tplTok.template) {
    tpl = {
      token: tplTok.name,
      open: tplTok.template.open,
      interpOpen: tplTok.template.interpOpen,
      interpClose: tplTok.template.interpClose,
      braceOpen: tplTok.template.interpOpen.slice(-1),
      escapeValid: tplTok.escapeValidPattern ?? null,
      holeCtx: tplTok.template.holeCtx !== undefined ? ctxEq(tplTok.template.holeCtx) : null,
    };
  }

  let newlineCfg: NewlineCfg | null = null;
  if (grammar.newline) {
    const nc = grammar.newline;
    newlineCfg = {
      token: nc.token,
      flowOpen: [...(nc.flowOpen ?? [])],
      flowClose: [...(nc.flowClose ?? [])],
    };
  }

  const indent = grammar.indent ? indentPlanOf(grammar, grammar.indent) : undefined;
  const identToken = grammar.tokens.find((t) => t.identifier)?.name ?? null;
  const elements = grammar.elements ? elementPlanOf(grammar, grammar.elements, identToken) : null;
  if (markupArm && markupArm.items.some((it) => it.type === 'op' || it.type === 'prefix' || it.type === 'postfix')) throw new Error('portable: markup container: an operator in the container arm');
  const container: ContainerPlan | null = markupArm ? { nameKinds: [...markupArm.nameTokens], nameLits: markupArm.nameLits, back: markupArm.closeTag === null ? null : { open: markupArm.tagOpen, close: markupArm.closeTag }, ignoreCase: markupArm.ignoreCase, optionalEnd: [...markupArm.optionalEnd].map(([k, v]) => [k, [...v]]) } : null;
  const identLike = [
    ...(identToken ? [identToken] : []),
    ...grammar.tokens.filter((t) => t.identifierPrefix).map((t) => t.name),
  ];
  // ── FIRST signatures + predictive flags ──
  // Per-branch FIRST (literal texts + token kinds the branch can begin with, or null =
  // unpredictable) feeds Phase 3's predictive switch dispatch. Computed conservatively from the
  // Step IR: a branch is predictable iff its first CONSUMING step is a literal/token/altlit or a
  // reference to an all-predictable rd rule. A leading zero-width guard (not), a nullable
  // quantifier (star/opt/sep), or a reference to a Pratt / mixed-alternative rule marks the branch
  // unpredictable → backtracking fallback. (Not a leading `sameLine`: it only refuses, so the branch begins with
  // a token of what follows it, or not at all.) `ruleLead` is the fixpoint of each rule's own leading
  // FIRST (null if any alt is unpredictable); it resolves cross-rule references.
  const ruleLead = new Map<string, FirstSig>();
  const seqFirst = (steps: Step[]): FirstSig => {
    if (steps.length === 0) return null;
    const s = steps[0];
    switch (s.t) {
      case 'lit': return closedSet({ lits: [gtComps.includes(s.value) ? s.value[0]! : s.value], toks: [] });   // a composed operator begins at its lead's token
      case 'tok': return closedSet({ lits: [], toks: templateTokens.has(s.name) ? [s.name, '$templateHead'] : [s.name] });   // an interpolated template opens with its head
      case 'altlit': return closedSet({ lits: s.opts.map((o) => o.value), toks: [] });
      case 'rule': case 'ruleBp': { const f = ruleLead.get(s.name); return f === undefined ? null : f; }
      case 'alt': {
        const lits = new Set<string>(); const toks = new Set<string>();
        for (const b of s.branches) { const f = seqFirst(b); if (f === null) return null; f.lits.forEach((x) => lits.add(x)); f.toks.forEach((x) => toks.add(x)); }
        return { lits: [...lits], toks: [...toks] };
      }
      case 'seq': return seqFirst(s.steps);
      case 'ctx': case 'mk': return seqFirst(s.steps);
      case 'sameLine': return seqFirst(steps.slice(1));   // a test of the gap before the token: what follows it begins the body where it holds
      case 'mkTest': case 'look': case 'ahead': case 'aheadCtx': case 'adjacent': case 'when': case 'assignTarget': case 'follow': case 'recode': case 'retag': case 'passed': case 'cut': case 'star': case 'opt': case 'sep': return null;   // zero-width / nullable leading → unpredictable
    }
  };
  for (let changed = true, guard = 0; changed && guard <= rules.length + 2; guard++) {
    changed = false;
    for (const r of rules) {
      if (r.kind === 'pratt') { if (!ruleLead.has(r.name)) { ruleLead.set(r.name, null); changed = true; } continue; }
      const lits = new Set<string>(); const toks = new Set<string>(); let unpredictable = false;
      for (const alt of r.alts) {
        const f = seqFirst(alt);
        if (f === null) { unpredictable = true; break; }
        f.lits.forEach((x) => lits.add(x)); f.toks.forEach((x) => toks.add(x));
      }
      const next: FirstSig = unpredictable ? null : { lits: [...lits], toks: [...toks] };
      const prev = ruleLead.get(r.name);
      const same = prev === next
        || (prev != null && next != null && prev.lits.length === next.lits.length && prev.toks.length === next.toks.length
          && prev.lits.every((x) => next.lits.includes(x)) && prev.toks.every((x) => next.toks.includes(x)));
      if (!same) { ruleLead.set(r.name, next); changed = true; }
    }
  }
  // Two signatures are disjoint iff no token can begin both. A token is a kind and, when its text
  // is a literal, that literal; which kinds can carry a literal is the lexer's (literalKinds), not
  // the literal's spelling: `get` is an identifier, `@new` a decorator. So the signatures share no
  // literal text and no token kind, and neither begins with a literal some kind of the other's can
  // carry (`alt(['get', …], [Ident, …])` must try the second branch when the first fails on `get`).
  const kindsOf = literalKinds({ tokens, tpl, elements, identToken, identLike, puncts });
  // ── Refusal by the complement of FIRST ──
  // A candidate whose FIRST the plain analysis does not know (a Pratt rule leads: Stmt's expression
  // statement, a for-head's expression arms) has no `first` set, so it was tried at every token. Its
  // FIRST over concrete symbols (grammar-analysis.ts concreteFirst: through prefix operators, with
  // one-token `not` tests and reserved-word guards applied) is known, and so is the set of tokens
  // that provably begin NO match of it: a literal outside that FIRST, and a kind outside it that
  // no literal of it may carry (the lexer plan's literalKinds, a superset: a token of such a kind
  // cannot be one of its literals, so it is not a member whatever its literal). That set is an
  // ordinary token set; the guard refuses the token when it is IN it, a negative lead test, so the
  // set test and its table are the ones every guard uses. It joins the candidate's own negative
  // lead test when it has one (one set test for both), else stands before the others.
  // It is emitted only where it can refuse a token the list is actually tried at: one that begins
  // another candidate of the same list. A refusal no such token reaches would be a test with
  // nothing to refute.
  const concrete = concreteFirst(grammar, a, { kindsOf: (l) => [...kindsOf(l)], gtComps, slash });
  {
    const kinds = [...tokens.map((t) => t.name), ...(tpl ? ['$templateHead', '$templateMiddle', '$templateTail'] : [])];
    const grammarLits = concrete.literals.filter((l) => !gtComps.includes(l));
    for (const r of rules) {
      if (r.kind !== 'rd' || r.alts.length < 2) continue;
      const decl = grammar.rules.find((d) => d.name === r.name)!;
      const items = decl.body.type === 'alt' ? decl.body.items : [decl.body];
      const firsts = items.map((e) => concrete.first1(e));
      r.altGuard = r.altGuard.map((g, i) => {
        if (g !== null && g.first !== null) return g;
        const f = firsts[i]!;
        const litsIn = [...f].filter((x) => !x.startsWith(KIND));
        const lits = grammarLits.filter((l) => !f.has(l));
        const toks = kinds.filter((k) => !f.has(KIND + k) && !litsIn.some((l) => kindsOf(l).has(k)));
        const refused = (x: string) => (x.startsWith(KIND) ? toks.includes(x.slice(KIND.length)) : lits.includes(x));
        if (!firsts.some((o, j) => j !== i && [...o].some(refused))) return g;
        const head = g?.lead[0];
        if (head !== undefined && !head.is) {
          const s = tokenSets[head.set]!;
          return { ...g!, lead: [{ set: tokenSetOf({ lits: [...s.lits, ...lits], toks: [...s.toks, ...toks] }), is: false, ctx: head.ctx }, ...g!.lead.slice(1)] };
        }
        const set = tokenSetOf({ lits, toks });
        return g === null ? { first: null, second: null, lead: [{ set, is: false, ctx: 0 }], skip: 0 } : { ...g, lead: [{ set, is: false, ctx: 0 }, ...g.lead] };
      });
    }
  }
  for (const r of rules) { const items = rdItems.get(r.name); if (r.kind === 'rd' && items) r.altGuard = pairsOf(items, r.altGuard); }
  const meets = (a: NonNullable<FirstSig>, b: NonNullable<FirstSig>): boolean =>
    a.lits.some((l) => b.lits.includes(l) || b.toks.some((k) => kindsOf(l).has(k))) || a.toks.some((k) => b.toks.includes(k));
  const disjoint = (a: FirstSig, b: FirstSig): boolean => a !== null && b !== null && !meets(a, b) && !meets(b, a);
  const allDisjoint = (fs: FirstSig[]): boolean => {
    for (let i = 0; i < fs.length; i++) if (fs[i] === null) return false;
    for (let i = 0; i < fs.length; i++) for (let j = i + 1; j < fs.length; j++) if (!disjoint(fs[i], fs[j])) return false;
    return true;
  };
  // Annotate each rule's alt-level FIRST + predictive flag, and walk nested Steps to annotate
  // inline `alt` branches (used by Phase 3's nested switch dispatch).
  // A star / opt / sep BODY GUARD (`guard`, a ParserIR.tokenSets id): the body's FIRST signature,
  // when it is known (seqFirst: every way the body can match begins by consuming one of its
  // tokens, so the body cannot match empty). Where the next token is outside it the body cannot
  // match, so the step stops (star), matches nothing (opt) or matches no element (sep: its first
  // element; after a delimiter the element must match anyway) without the body's attempt and the
  // mark it is attempted under.
  // A body that is one rd rule's call whose FIRST the plain analysis does not know (a Pratt rule
  // leads one of its alternatives: Block's `many(Stmt)`) is guarded by the rule's FIRST over concrete
  // symbols instead (concreteFirst, the one the complement refusal reads): its literals, and every
  // kind it holds as a kind. A token outside that set begins no match of the rule, so the attempt
  // (the rule's call, and the exit's attempt at `}`) is not made. A rule that can match empty has
  // no such guard (an empty match is not refused by its first token). A target whose refused rd call
  // is cheaper than the guard's test on every iteration does not take it (PortableFacts).
  const ruleGuard = (name: string): number | undefined => {
    if (!facts.calleeFirstGuards || !rules.some((r) => r.kind === 'rd' && r.name === name) || a.nullableRules.has(name)) return undefined;
    const f = concrete.first1({ type: 'ref', name });
    const lits = [...f].filter((x) => !x.startsWith(KIND));
    const toks = [...f].filter((x) => x.startsWith(KIND)).map((x) => x.slice(KIND.length));
    return tokenSetOf({ lits, toks });
  };
  const bodyGuard = (body: Step[]): number | undefined => {
    const f = seqFirst(body);
    if (f !== null) return tokenSetOf(f);
    return body.length === 1 && body[0]!.t === 'rule' ? ruleGuard(body[0]!.name) : undefined;
  };
  // A star / opt / sep body that FAILS CLEAN (`clean`): a failed attempt of it leaves the parser's
  // state (position, children, builder) as it found it, so the attempt takes no mark and a failure
  // undoes nothing. Each piece undoes its own failure: a literal or token test changes nothing until
  // it matches, a zero-width test never moves, an rd rule's function undoes itself on every form's
  // failure (ruleShell: the checkpoint at entry), an inline choice's branches each run in a BRANCH
  // frame, and a star / opt / sep never fails. A step list fails clean when everything before its
  // last step is a zero-width test and its last step fails clean (or its later steps cannot fail,
  // below). A Pratt rule's call fails clean
  // when no operator of it can fail the call after its NUD matched: a NUD that matches nothing
  // leaves the state as it found it (each arm's frame or commit undoes itself), a led or a binary
  // operand that fails is undone by its own block and ends the loop, so the call's only failure
  // after its NUD is an operator whose operand must be a target (requireAssignTarget / noUnaryLhs /
  // operandsAt, which returns at its operator for either operand / a assignTargetOps operator's declared context: a
  // binary or postfix operator returns with the left operand built; a prefix one in the NUD frame
  // returns with the best so far built). Not clean: such a Pratt rule's call, and any list whose
  // later step can fail after an earlier one consumed.
  // WHO TAKES A REFUSED OPERAND'S ROWS BACK (a document's recording forms): the caller. The rule returns at the refusing operator and leaves
  // the rows of what it had parsed, because each caller of a rule that is not clean here undoes the whole call, the row table's length with
  // it: a repetition's or an option's body and a choice's branch by their full mark (markOf), an arm by its undo, a right operand and an
  // operator's own steps by the loop's, a body without a mark (`doomed`, below) by the list around it, the recovering interpreter by the mark it
  // takes before every native call (recovery-family.ts riNat). A caller that goes on after such a call failed
  // without one of these keeps rows of nodes that are not in the tree (test/fixtures/operatorrows.ts has such texts).
  const zeroWidth = (s: Step): boolean => s.t === 'ahead' || s.t === 'aheadCtx' || s.t === 'sameLine' || s.t === 'adjacent' || s.t === 'when' || s.t === 'assignTarget' || s.t === 'look' || s.t === 'mkTest' || s.t === 'passed' || s.t === 'follow' || s.t === 'recode' || s.t === 'retag' || s.t === 'cut';
  const cleanRules = new Set(rules.filter((r) => r.kind === 'rd' || (!r.binary.some((b) => b.requireAssignTarget || b.noUnaryLhs || b.operandsAt || b.assignTargetCtx) && !r.postfix.some((o) => o.requireAssignTarget) && !r.prefix.some((o) => o.requireAssignTarget))).map((r) => r.name));
  const failsClean = (s: Step): boolean => {
    switch (s.t) {
      case 'lit': case 'tok': case 'altlit': case 'alt': case 'star': case 'opt': case 'sep': return true;
      case 'rule': case 'ruleBp': return cleanRules.has(s.name);
      case 'seq': case 'ctx': return listFailsClean(s.steps);
      default: return zeroWidth(s);
    }
  };
  // A list fails only where its first consuming step does when everything after that step cannot
  // fail (a star / opt / sep, or a group of them): before it only zero-width tests, which consume
  // nothing; so it fails clean when that step does (`[Target, opt(':' Type), opt('=' Expr)]`).
  const neverFails = (s: Step): boolean => s.t === 'cut' || s.t === 'star' || s.t === 'opt' || s.t === 'sep' || ((s.t === 'seq' || s.t === 'ctx') && s.steps.every(neverFails));
  const listFailsClean = (steps: Step[]): boolean => {
    const j = steps.findIndex((x) => !zeroWidth(x));
    return steps.length > 0 && (j < 0 || (failsClean(steps[j]!) && steps.slice(j + 1).every(neverFails)));
  };
  // A list that may be empty: an empty one cannot fail. What a frame reads that has already undone
  // the rest itself: a BRANCH frame's branch (an empty branch matches), a led arm's steps after its
  // connector (the connector's token is the led's key; the block puts the position and the scratch
  // list back on its own, so only a node built and then abandoned would need the builder's checkpoint).
  const restFailsClean = (steps: Step[]): boolean => steps.length === 0 || listFailsClean(steps);
  // A star / opt / sep body that does not fail clean but FAILS WITH LEAVES only (`leaves`): what a
  // failed attempt can have changed is the position and the scratch list, never the builder's
  // nodes. A full mark saves three things, the position, the scratch list's length and the
  // builder's checkpoint (the node arena: nodes and kids), and puts all three back; this mark saves
  // and puts back the first two only. It holds when the steps before the body's first step that is
  // neither a leaf nor zero-width are leaves (a literal, a literal alternation, a token: each
  // pushes at most a leaf on the scratch list and builds no node), that step fails clean, and
  // nothing after it can fail (`[':' Type]`, `['.', Ident]`): every failure then happens at a leaf
  // or at that step, after leaves only. A led arm's block relies on the same fact for its
  // connector (ledClean).
  const isLeaf = (s: Step): boolean => s.t === 'lit' || s.t === 'altlit' || (s.t === 'tok' && s.hole === undefined);
  const flatSeq = (steps: Step[]): Step[] => steps.flatMap((x) => (x.t === 'seq' || x.t === 'ctx' ? flatSeq(x.steps) : [x]));
  const listFailsLeaves = (steps0: Step[]): boolean => {
    const steps = flatSeq(steps0);
    const j = steps.findIndex((x) => !zeroWidth(x) && !isLeaf(x));
    return steps.length > 0 && (j < 0 || (failsClean(steps[j]!) && steps.slice(j + 1).every(neverFails)));
  };
  // A repetition whose body is one Pratt call that does NOT fail clean, followed by a one-token test
  // (`sep(Expr, ',')` then `)`): the call fails either clean (its NUD refuses the token: nothing to
  // undo) or dirty, and a dirty failure stops at a token of `dirtyAt` (an operator that requires a
  // target, where a binary or postfix operator returns; or the call's first token, where a prefix
  // one in the NUD frame returns). Where the next step refuses every such token, a dirty failure
  // makes the list fail at that step, and every frame that runs a list with a step after a
  // repetition undoes it (such a list never fails clean), so what the body's own mark would undo is
  // undone there: the attempt takes no mark (`clean`, as for a body that fails clean).
  const dirtyAt = new Map<string, Set<string>>();
  for (const r of rules) {
    if (r.kind !== 'pratt' || cleanRules.has(r.name)) continue;
    const d = concrete.first1({ type: 'ref', name: r.name });
    for (const o of [...r.binary.filter((b) => b.requireAssignTarget || b.noUnaryLhs || b.operandsAt), ...r.postfix.filter((x) => x.requireAssignTarget)]) d.add(gtComps.includes(o.op) ? o.op[0]! : o.op);
    dirtyAt.set(r.name, d);
  }
  const refusesAll = (next: Step | undefined, d: Set<string>): boolean => {
    const litOk = (l: string) => !d.has(l) && ![...kindsOf(l)].some((k) => d.has(KIND + k));
    if (next === undefined) return false;
    if (next.t === 'lit') return litOk(next.value);
    if (next.t === 'altlit') return next.opts.every((o) => litOk(o.value));
    if (next.t === 'tok' && next.hole === undefined) return !d.has(KIND + next.name) && ![...d].some((x) => !x.startsWith(KIND) && kindsOf(x).has(next.name));
    return false;
  };
  // A choice's LEAD (`lead`, choiceLead): its one branch without a FIRST guard (a call of a Pratt rule, whose
  // FIRST the Step-level signature does not know: `alt(SpreadElement, Expr)`) is tried FIRST when
  // every other branch's guard refuses every token that call can fail at (dirtyAt; for a call that
  // fails clean, its concrete FIRST) and the call cannot match empty. Then at most one branch can
  // match at any token, so the order of trial does not change the result: the call reads the token
  // itself (its NUD's dispatch) and the guards read it only after the call refused, where it fails
  // clean or at a token of dirtyAt, which they refuse. A choice of expressions then costs a call,
  // not a read and a test before it.
  const disjointFrom = (f: NonNullable<FirstSig>, d: Set<string>): boolean =>
    !f.lits.some((l) => d.has(l) || [...kindsOf(l)].some((k) => d.has(KIND + k)))
    && !f.toks.some((k) => d.has(KIND + k) || [...d].some((x) => !x.startsWith(KIND) && kindsOf(x).has(k)));
  const choiceLead = (s: Extract<Step, { t: 'alt' }>): number => {
    const n = s.branches.length, fs = s.firsts ?? [];
    const open = s.branches.flatMap((_b, i) => (isFirstGuardable(fs[i] ?? null, n) ? [] : [i]));
    if (n < 2 || open.length !== 1) return -1;
    const k = open[0]!, x = s.branches[k]!.length === 1 ? s.branches[k]![0]! : undefined;
    if (x === undefined || (x.t !== 'rule' && x.t !== 'ruleBp') || a.nullableRules.has(x.name)) return -1;
    const d = dirtyAt.get(x.name) ?? concrete.first1({ type: 'ref', name: x.name });
    return fs.every((f, i) => i === k || disjointFrom(f!, d)) ? k : -1;
  };
  // A body that is one choice is doomed the same way when every branch but its last fails clean and
  // its last is such a call (`sep(alt(SpreadElement, Expr), ',')` then `)`): the choice fails clean
  // or where that call does, so the last branch's frame takes no mark either (its `clean` is set).
  const doomed = (body: Step[], next: Step | undefined): boolean => {
    const x = body.length === 1 ? body[0]! : undefined;
    if (x?.t === 'alt') {
      const n = x.branches.length;
      if (n < 2 || !x.branches.slice(0, n - 1).every(listFailsClean) || !doomed(x.branches[n - 1]!, next)) return false;
      x.clean![n - 1] = true;
      return true;
    }
    const d = x !== undefined && (x.t === 'rule' || x.t === 'ruleBp') ? dirtyAt.get(x.name) : undefined;
    return d !== undefined && refusesAll(next, d);
  };
  // `after`: the step that follows the list where it is a `seq` or `ctx` body (both are run in
  // place, so their last step is followed by the step after them).
  const annotateSteps = (steps: Step[], after?: Step): void => {
    for (const [k, s] of steps.entries()) {
      const next = k + 1 < steps.length ? steps[k + 1] : after;
      if (s.t === 'star') { annotateSteps([s.step]); const g = bodyGuard([s.step]); if (g !== undefined) s.guard = g; if (doomed([s.step], next) || failsClean(s.step)) s.clean = true; else if (listFailsLeaves([s.step])) s.leaves = true; }
      else if (s.t === 'opt') { annotateSteps(s.steps); const g = bodyGuard(s.steps); if (g !== undefined) s.guard = g; if (doomed(s.steps, next) || listFailsClean(s.steps)) s.clean = true; else if (listFailsLeaves(s.steps)) s.leaves = true; }
      else if (s.t === 'seq' || s.t === 'ctx' || s.t === 'mk') annotateSteps(s.steps, next);
      else if (s.t === 'sep') { annotateSteps([s.elem]); const g = bodyGuard([s.elem]); if (g !== undefined) s.guard = g; if (doomed([s.elem], next) || failsClean(s.elem)) s.clean = true; else if (listFailsLeaves([s.elem])) s.leaves = true; }
      else if (s.t === 'alt') {
        s.firsts = s.branches.map((b) => seqFirst(b));
        s.predictive = allDisjoint(s.firsts);
        s.branches.forEach((x) => annotateSteps(x));
        s.clean = s.branches.map(restFailsClean);
        const k = s.predictive ? -1 : choiceLead(s);
        if (k >= 0) s.lead = k;
      }
    }
  };
  for (const r of rules) {
    if (r.kind === 'rd') {
      r.altFirst = r.alts.map((alt) => seqFirst(alt));
      r.predictive = allDisjoint(r.altFirst);
      if (!r.predictive && r.alts.length > 1) r.altDispatch = dispatchOf(r.altGuard.map((g) => g?.first ?? null));
      r.alts.forEach((x) => annotateSteps(x));
      r.clean = r.alts.every(listFailsClean);
    } else {
      r.nudSeqPredictive = allDisjoint(r.nudSeqs.map((seq) => seqFirst(seq)));
      r.nudSeqs.forEach((x) => annotateSteps(x));
      r.nudCapped.forEach((c) => annotateSteps(c.steps));
      r.nudBrackets.forEach((b) => annotateSteps(b.steps));
      r.leds.forEach((b) => annotateSteps(b.steps));
      r.ledClean = r.leds.map((b) => restFailsClean(b.steps.slice(1)));
      // The grammar's gated leds are the grammar ladder's: a rule with its own ladder reads none.
      const gated = a.ladderOf(r.name) === a.grammarLadder;
      r.ledWhen = r.leds.map((b, i) => andWhen(r.ledWhen[i] ?? null, gated && b.first !== null ? ledGate.get(b.first) ?? null : null, r.name));
    }
  }
  lookaheads.forEach((x) => annotateSteps(x));
  // A DISJUNCTION (`or`): a choice in an expression position is printed as a function of its own
  // (StepLowering.inPlace) so that its branch frames can return and its guards can share one read of
  // the next token. When every branch it tries fails clean, no frame undoes anything and a branch's
  // failure leaves the state as it found it, so the choice is the disjunction of its branches in
  // trial order (a lead first), each guarded one under its own token test; with at most one guard
  // there is no read to share. Annotated after every list, since `doomed` sets a branch's `clean`
  // from the step after the choice's list.
  const disjunctionOf = (x: Extract<Step, { t: 'alt' }>): (number | null)[] | undefined => {
    if (x.predictive) return undefined;
    const n = x.branches.length, fs = x.firsts ?? [];
    const guarded = (i: number) => isFirstGuardable(fs[i] ?? null, n);
    const always = x.branches.findIndex((br, i) => br.length === 0 && !guarded(i));
    const tried = always < 0 ? n : always;
    for (let i = 0; i < tried; i++) if (x.clean?.[i] !== true) return undefined;
    if (x.branches.slice(0, tried).filter((_b, i) => guarded(i)).length > 1) return undefined;
    return x.branches.map((_b, i) => (guarded(i) ? tokenSetOf(fs[i]!) : null));
  };
  const markOr = (steps: Step[]): void => {
    for (const x of steps) {
      if (x.t === 'alt') { x.branches.forEach(markOr); const o = disjunctionOf(x); if (o) x.or = o; }
      else if (x.t === 'star') markOr([x.step]);
      else if (x.t === 'sep') markOr([x.elem]);
      else if (x.t === 'opt' || x.t === 'seq' || x.t === 'ctx' || x.t === 'mk') markOr(x.steps);
    }
  };
  for (const r of rules) {
    if (r.kind === 'rd') r.alts.forEach(markOr);
    else { r.nudSeqs.forEach(markOr); r.nudCapped.forEach((c) => markOr(c.steps)); r.nudBrackets.forEach((b) => markOr(b.steps)); r.leds.forEach((b) => markOr(b.steps)); }
  }
  lookaheads.forEach(markOr);
  const nullableStep = (s: Step): boolean => {
    switch (s.t) {
      case 'lit': case 'tok': case 'altlit': return false;
      case 'rule': case 'ruleBp': return a.nullableRules.has(s.name);
      case 'alt': return s.branches.some(nullableList);
      case 'seq': case 'ctx': case 'mk': return nullableList(s.steps);
      default: return true;   // star / opt / sep, and every zero-width test
    }
  };
  const nullableList = (steps: Step[]): boolean => steps.every(nullableStep);
  // A repetition of what can match no token (`many(opt(X))`): marked, so that only its loop asks whether an iteration took one.
  const markEmpty = (steps: Step[]): void => { for (const s of steps) {
    if (s.t === 'star' && nullableStep(s.step)) s.empty = s.step.none = true;
    if (s.t === 'sep' && nullableStep(s.elem)) s.elem.none = true;
    markEmpty(stepKids(s));
  } };
  for (const r of rules) (r.kind === 'rd' ? r.alts : [...r.nudSeqs, ...r.nudCapped.map((c) => c.steps), ...r.nudBrackets.map((b) => b.steps), ...r.leds.map((b) => b.steps)]).forEach(markEmpty);
  lookaheads.forEach(markEmpty);
  // ── Committed choices (Commit): the candidates each token can admit, per dispatch key ──
  {
    // The kinds a parser can buffer: a skipped token (trivia) never reaches it. EVERY one: a
    // list's frame is dropped where each of these is decided (frameDispatch), so a kind missing
    // here is a token the list then fails at.
    const kinds = [...tokens.filter((t) => !t.skip).map((t) => t.name), ...engineKinds({ newlineCfg, indent, tpl })];
    pathsOf();
    lookPairsOf();
    const P = { kinds, puncts, kindsOf, tokenSets, ctxWords, slashLits: slash?.lits ?? [] };
    for (const r of rules) {
      if (r.kind === 'rd') {
        if (r.predictive || r.alts.length < 2) continue;
        const shares = altShares(r).map((g): AltGroup => { const firsts = g.rests.map(seqFirst); return { arms: g.arms, ...(allDisjoint(firsts) ? { firsts } : {}) }; });
        if (shares.length) r.shares = shares;
        const cands = r.altGuard.map((g, i) => ({
          first: g?.first ?? null, second: g?.second ?? null, lead: g?.lead ?? [], runtime: g !== null && g.second !== null, ...(g?.pairs ? { pairs: g.pairs.map((x) => x.when) } : {}), ...(g?.paths ? { paths: g.paths.map((x) => x.when!) } : {}),
          nullable: nullableList(guardedSteps(g, r.alts[i]!)), clean: listFailsClean(guardedSteps(g, r.alts[i]!)),
        }));
        const c = commitOf(cands, { ...P, shares, apart: (x, y) => disjoint(x, y) }), all = r.altDispatch;
        if (c) { r.altCommit = c; r.altDispatch = frameDispatch(all, c, kindsOf, kinds); }
      } else {
        const ops = [...new Set(r.prefix.map((p) => p.op))];
        const cutArms = new Set((r.nudCut ?? []).map((x) => x.arm));
        const nudCand = (n: NudRef): CommitCand => {
          switch (n.kind) {
            case 'tok': {
              const k = r.nudToks[n.index]!;
              const tplArm = r.nudTplHole !== undefined && tpl !== null && k === tpl.token;
              return { first: closedSet({ lits: [], toks: tplArm ? [k, '$templateHead'] : [k] }), lead: [], runtime: false, nullable: false, clean: true, ...(tplArm ? { frameAt: ['$templateHead'] } : {}) };
            }
            case 'bracket': { const b = r.nudBrackets[n.index]!; return { first: closedSet({ lits: [b.first], toks: [] }), lead: [], runtime: false, nullable: nullableList(b.steps), clean: listFailsClean(b.steps) }; }
            case 'seq': { const g = r.nudSeqGuard[n.index]!; const st = guardedSteps(g, r.nudSeqs[n.index]!); return { first: g?.first ?? null, lead: g?.lead ?? [], runtime: n.capBp !== undefined || (g !== null && g.second !== null), ...(g?.paths ? { paths: g.paths.map((x) => x.when!) } : {}), nullable: nullableList(st), clean: listFailsClean(st) }; }
            case 'capped': { const g = r.nudCappedGuard[n.index]!; const st = guardedSteps(g, r.nudCapped[n.index]!.steps); return { first: g?.first ?? null, lead: g?.lead ?? [], runtime: true, ...(g?.paths ? { paths: g.paths.map((x) => x.when!) } : {}), nullable: nullableList(st), clean: listFailsClean(st) }; }
            // (a level cap is tested where the arm runs, committed or not: refused, nothing else at its key admits the token)
            case 'prefix': return { first: closedSet({ lits: ops, toks: [] }), lead: [], runtime: false, nullable: false, clean: false };
          }
        };
        const c = commitOf(r.nudOrder.map((n, j): CommitCand => ({ ...nudCand(n), ...(cutArms.has(j) ? { cut: true } : {}) })), P);
        if (c) { r.nudCommit = c; r.nudDispatch = frameDispatch(r.nudDispatch, c, kindsOf, kinds); }
      }
    }
  }

  // TOKEN PATHS (Guard.paths, token-paths.ts): at a literal that leaves a list two candidates, the
  // tokens after the second one refuse a candidate where they part it from the other. Only a
  // candidate with a guard takes one, and only at a literal of its FIRST. Two of one guard take none:
  // their common prefix is parsed once (AltShare), which needs their guards alike.
  // LOOKAHEADS REFUSED BY TWO TOKENS (token-paths.ts lookRefusals): a `not(…)` of several steps that a name and the
  // token after it mostly answer tests those two first. Only a negative one: where it is refused, the parse goes on.
  function lookPairsOf(): void {
    const opaqueLit = (l: string) => gtComps.includes(l) || (slash?.lits.includes(l) ?? false);
    const refusal = lookRefusals({
      rules: new Map(rules.map((r) => [r.name, r])), kindsOf, sets: tokenSets, name: identToken ?? undefined,
      lits: [...new Set(grammar.rules.flatMap((r) => collectLiterals(r.body)))], kinds: grammar.tokens.map((t) => t.name),
      opaque: (k) => ('lit' in k ? opaqueLit(k.lit) : templateTokens.has(k.kind) || k.kind === slash?.regex),
    });
    const pairs = lookaheads.map((b) => { const p = b.length > 1 ? refusal(b) : null; return p === null ? null : { first: tokenSetOf(p.first), second: tokenSetOf(p.second) }; });
    const mark = (s: Step): void => { if (s.t === 'look' && !s.is && pairs[s.id]) s.pair = pairs[s.id]!; stepKids(s).forEach(mark); };
    for (const r of rules) ruleBodies(r).forEach((b) => b.forEach(mark));
    lookaheads.forEach((b) => b.forEach(mark));
  }
  function pathsOf(): void {
    const opaqueLit = (l: string) => gtComps.includes(l) || (slash?.lits.includes(l) ?? false);
    const pathOf = tokenPaths({
      rules: new Map(rules.map((r) => [r.name, r])), kindsOf,
      opaque: (k) => ('lit' in k ? opaqueLit(k.lit) || [...kindsOf(k.lit)].some((x) => templateTokens.has(x)) : templateTokens.has(k.kind) || k.kind === slash?.regex),
    });
    // (a set holding a slash form holds them all, a template's kind its head: as the guards' other sets. The
    // one `deep` entry at the second token is not tested where the guard's second set leaves no other token there.)
    const accepts = (s: TokenSet): GuardSet => guardSet(closedSet({ lits: s.lits, toks: s.toks.flatMap((k) => (templateTokens.has(k) ? [k, '$templateHead'] : [k])) }));
    const ided = (n: PathNode, second: GuardSet | null): PathNode<GuardSet> => {
      const accept = n.accept === null ? null : accepts(n.accept);
      const left = (w: TokenSet): boolean => second !== null && [...second.lits, ...second.toks.map((k) => KIND + k)].every((x) => [accept, w].some((q) => q !== null && (x.startsWith(KIND) ? q.toks.includes(x.slice(KIND.length)) : q.lits.includes(x))));
      return { at: n.at, accept, deep: n.deep.map((d) => ({ when: n.deep.length === 1 && left(d.when!) ? null : guardSet(d.when!), then: ided(d.then, null) })) };
    };
    type C = { g: Guard; steps: Step[]; first: TokenSet | null; set?: (g: Guard) => void };
    const list = (cs: C[]): void => {
      const lits = [...new Set(cs.flatMap((c) => c.first?.lits ?? []))].sort();
      const at = cs.map((): { lits: string[]; path: PathNode<GuardSet> }[] => []);
      for (const l of lits) {
        if (opaqueLit(l)) continue;
        const here = cs.flatMap((c, i) => ([...kindsOf(l)].some((k) => c.first === null || c.first.lits.includes(l) || c.first.toks.includes(k)) && admitsLit(c.g, l) ? [i] : []));
        if (here.length !== 2) continue;
        for (const [i, j] of [[here[0]!, here[1]!], [here[1]!, here[0]!]] as const) {
          const c = cs[i]!;
          if (c.g === null || c.set === undefined || !c.first?.lits.includes(l) || JSON.stringify(c.g) === JSON.stringify(cs[j]!.g)) continue;
          const p = pathOf(c.steps, cs[j]!.steps, l);
          if (p === null) continue;
          const path = ided(p, c.g.second), e = at[i]!.find((x) => JSON.stringify(x.path) === JSON.stringify(path));
          if (e) e.lits.push(l); else at[i]!.push({ lits: [l], path });
        }
      }
      cs.forEach((c, i) => { if (at[i]!.length) c.set!({ ...c.g!, paths: at[i]!.map((x) => ({ when: guardSet({ lits: x.lits, toks: [] }), path: x.path })) }); });
    };
    for (const r of rules) {
      if (r.kind === 'rd') { if (!r.predictive && r.alts.length > 1) list(r.alts.map((steps, i) => ({ g: r.altGuard[i]!, steps, first: r.altGuard[i]?.first ?? null, set: (g) => { r.altGuard[i] = g; } }))); continue; }
      list(r.nudOrder.map((n): C => {
        switch (n.kind) {
          case 'tok': { const k = r.nudToks[n.index]!; return { g: null, steps: [{ t: 'tok', name: k }], first: { lits: [], toks: [k] } }; }
          case 'bracket': { const b = r.nudBrackets[n.index]!; return { g: null, steps: b.steps, first: { lits: [b.first], toks: [] } }; }
          case 'seq': { const g = r.nudSeqGuard[n.index]!; return { g, steps: r.nudSeqs[n.index]!, first: g?.first ?? null, set: (x) => { r.nudSeqGuard[n.index] = x; } }; }
          case 'capped': { const g = r.nudCappedGuard[n.index]!; return { g, steps: r.nudCapped[n.index]!.steps, first: g?.first ?? null, set: (x) => { r.nudCappedGuard[n.index] = x; } }; }
          case 'prefix': return { g: null, steps: [], first: { lits: r.prefix.map((p) => p.op), toks: [] } };
        }
      }));
    }
  }
  planBracketChecks(rules, {
    kindsOf, gtComps, tokenSetOf, closedSet, nullable: (n) => a.nullableRules.has(n),
    first: (n) => (grammar.rules.some((d) => d.name === n) ? concrete.first1({ type: 'ref', name: n }) : null),
  });
  rules.forEach((r) => { if (r.kind === 'pratt') cutsFirst(r, kindsOf); });
  const memo = markPicks(grammar, rules, lookaheads, (keys) => guardSet(keySet(keys)), (x, y) => !disjoint(x, y), keep);
  // Declared target contexts mark their steps before steps are shared (a marked step is another step).
  const assignTargets = planAssignTargets(grammar, rules);
  // Reuse sites mark their steps before steps are shared too. Never both mechanisms in one grammar.
  const group0 = entryGroupOf(rules, findEntryRule(grammar), keep);
  const sites = planSites(rules, group0 !== null && group0.multi ? 'a multi-slot entry group' : null, group0, findEntryRule(grammar), readsOf({ rules, lookaheads, ctxWords, gtComps, tpl, ...(slash ? { slash } : {}) }), keep, lookaheads);
  // A cut candidate printed at several keys runs its arm as one step (PrattRule.nudCut's run), printed once per key.
  const runs = rules.flatMap((r) => (r.kind === 'pratt' ? (r.nudCut ?? []).flatMap((c) => (c.keys!.length > 1 ? c.keys!.map(() => [(c.run ??= { t: 'seq', steps: cutRunSteps(r, c.arm) })]) : [])) : []));
  const shared = shareSteps([
    ...rules.flatMap(printedBodies),
    ...runs,
    ...lookaheads,
  ]);
  // The first tokens of a step list where seqFirst knows none (a rule it cannot predict): by the grammar's own FIRST.
  const anyFirst = (steps: Step[]): FirstSig => {
    const known = seqFirst(steps);
    if (known !== null) return known;
    const lits = new Set<string>(), toks = new Set<string>();
    for (const s of steps) {
      const fs = s.t === 'rule' || s.t === 'ruleBp' ? [keySet(concrete.first1({ type: 'ref', name: s.name }))]
        : s.t === 'alt' ? s.branches.map((b) => anyFirst(b)) : stepKids(s).length ? [anyFirst(stepKids(s))] : s.t === 'lit' || s.t === 'tok' || s.t === 'altlit' ? [seqFirst([s])] : [];
      for (const f of fs) { if (f === null) return null; f.lits.forEach((x) => lits.add(x)); f.toks.forEach((x) => toks.add(x)); }
      if (!nullableList([s])) return { lits: [...lits], toks: [...toks] };
    }
    return { lits: [...lits], toks: [...toks] };
  };
  const firstFacts: FirstFacts = { first: anyFirst, apart: disjoint, nullable: nullableList };
  const failMemo = planFailMemo(rules, lookaheads, shared, firstFacts, keep);
  const entry = findEntryRule(grammar);
  const entries = extraEntries(grammar, entry, asked, elements?.root ? elements : null, a.firstSets);
  const forms = formsOf(rules, lookaheads, shared.length, entry, sites, entries);
  const identPrefix = Object.fromEntries(identLike.map((n) => [n, grammar.tokens.find((t) => t.name === n)?.identifierPrefix ?? '']));
  // An entry group with the entry's empty alternative (RdRule.emptyAlt) is not proven: refused, not mis-parsed.
  if (group0 && entryEmpty) throw new Error(`portable: an entry rule that matches the empty input (${entry}) with an entry group is not supported`);
  // Recovery's entry scope: where an entry of the entry group can start (derived from the group).
  let entrySync: FirstSig = null;
  const group = sites?.entry ?? null;
  if (group !== null && group.rules.length > 0 && !group.rules.some((r) => a.nullableRules.has(r))) {
    const f = new Set(group.rules.flatMap((r) => [...concrete.first1({ type: 'ref', name: r })]));
    entrySync = { lits: [...f].filter((x) => !x.startsWith(KIND)), toks: [...f].filter((x) => x.startsWith(KIND)).map((x) => x.slice(KIND.length)) };
  }
  const refersTo = (e: unknown, r: string): boolean => Array.isArray(e) ? e.some((x) => refersTo(x, r)) : typeof e === 'object' && e !== null && ((e as { type?: string; name?: string }).type === 'ref' && (e as { name?: string }).name === r || Object.values(e).some((x) => refersTo(x, r)));
  const voids = [...a.nullableRules].some((n) => n !== entry || grammar.rules.some((r) => refersTo(r.body, n)));
  // The goals: each one's context word and goal word, the two parts of the word its equations make.
  const goals = goalWords(grammar);
  const depth = depthPlan(rules, lookaheads, shared, assignTargets?.demand);
  const calls = planKeptCalls({ rules: rules.filter((r) => forms.buildRules.includes(r.name) || forms.recognizeRules.includes(r.name)), lookaheads, tokenSets, ...(assignTargets ? { assignTargets } : {}) }, firstFacts, readsOf({ rules, lookaheads, ctxWords, gtComps, tpl, ...(assignTargets ? { assignTargets } : {}), ...(slash ? { slash } : {}) }), keep);
  // A guard only some targets take (ruleGuard) does not stand before a counted call: where it refuses, no level is
  // entered, and the target would hold one level more than the others, which enter it before the rule refuses the token.
  // Nor before a rule that looks further than the token it refuses (`[not(withHoles(Text, Value)), Name, …]`): the strict
  // error names the furthest token read (rejectDiag), and the others read it.
  if (facts.calleeFirstGuards) {
    // Whether a lookahead of the steps, or of the rule they begin with, can go on from a token the guard refuses.
    const looksPast = (steps: readonly Step[], guard: TokenSet, seen = new Set<string>()): boolean => {
      const past = (f: TokenSet | null): boolean => f === null || !subsetTok(f, guard);
      // A candidate at such a token: its own tests (Guard) read on, or its steps do.
      const arm = (g: Guard, steps: readonly Step[]): boolean => past(g?.first ?? anyFirst([...steps])) && (!!(g?.second || g?.pairs?.length || g?.paths?.length) || looksPast(steps, guard, seen));
      for (const s of steps) {
        if (s.t === 'look') { if (past(anyFirst(lookaheads[s.id]!))) return true; }
        else if (s.t === 'rule' && !seen.has(s.name)) {
          seen.add(s.name);
          const r = rules.find((x) => x.name === s.name);
          return r?.kind === 'rd' ? r.alts.some((b, i) => (r.alts.length > 1 ? arm(r.altGuard[i] ?? null, b) : looksPast(b, guard, seen)))
            : r !== undefined && (r.nudSeqs.some((b, i) => arm(r.nudSeqGuard[i] ?? null, b)) || r.nudCapped.some((c, i) => arm(r.nudCappedGuard[i] ?? null, c.steps)));
        } else if (!zeroWidth(s)) return false;
      }
      return false;
    };
    const settle = (s: Step): void => {
      if (s.t === 'star' || s.t === 'opt' || s.t === 'sep') { const body = stepKids(s); if (s.guard !== undefined && seqFirst(body) === null && (countsFirst(body) || looksPast(body, tokenSets[s.guard]!))) delete s.guard; }
      stepKids(s).forEach(settle);
    };
    for (const b of [...rules, ...(assignTargets?.demand?.rd ?? [])].flatMap(ruleBodies)) b.forEach(settle);
    for (const b of [...(assignTargets?.demand?.twins ?? []).map((t) => t.steps), ...lookaheads, shared]) b.forEach(settle);
  }
  // The shared starts (ledStarts), marked in the first of the two leds: last, so that no plan above reads the mark as a step.
  for (const r of rules) if (r.kind === 'pratt') {
    r.ledAlike = ledStarts(r).map((n, i) => (n > 0 && failMemo.of.get(r.name)!.led[i] !== null ? keep('start', n, { name: `${r.name}.${r.ledNames[i]}`, steps: r.leds[i]!.steps.slice(0, n), inner: true }) : 0));
    r.ledAlike.forEach((n, i) => { if (n > 0) { const a = ledBefore(r, i); r.leds[a] = { ...r.leds[a]!, steps: [...r.leds[a]!.steps.slice(0, n), { t: 'passed' }, ...r.leds[a]!.steps.slice(n)] }; } });
  }
  const gates = tokenGates(grammar);
  const place = exactPlace(grammar) ? placeGuards(rules, lookaheads, shared, tokenSets) : {};
  return { grammarName: grammar.name, entry, ...(asked.length ? { entries } : {}), tokens, puncts, spareLits: rules.length < grammar.rules.length ? writtenLiterals(grammar) : [], punctNotBefore: Object.fromEntries(punctNotBeforeOf(grammar, puncts)), gtComps, rules, tokenSets, ctxWords, lookaheads, shared, failMemo, ...(calls === null ? {} : { calls }), kept, forms, sites, entrySync, ruleLabels: Object.fromEntries(grammar.rules.flatMap((r) => (r.label === undefined ? [] : [[r.name, r.label]]))), tokenLabels: Object.fromEntries(grammar.tokens.flatMap((t) => (t.label === undefined ? [] : [[t.name, t.label]]))), regexCtx, ...(slash ? { slash } : {}), tpl, elements, container, newlineCfg, ...(indent ? { indent } : {}), ...(goals.length ? { goals, goalCtx: ctxAll(grammar.params) & ~goalBits, goalWhen: goalBits !== 0 } : {}), ...(gates ? { gates } : {}), identToken, identLike, identPrefix, identClasses: identifierClassesOf(grammar.tokens), ...(assignTargets ? { assignTargets } : {}), ...(memo.length ? { memo } : {}), voids, depth, ...place };
}

// ── THE PLACE OF AN ERROR ──
// The first token that no attempt of the parse could take: how far its position ever got (cursor.algo.ts `far`), the attempts that a
// check on a later token spares included (place.algo.ts runs those after a refusal). The interpreter defines it (`place` there).
// The sets of the guards' second tokens (ParserIR.guards), and two facts the place asks of the plan. A lookahead's `pair` tests the
// same token for an answer of its own, so its set has an id that no guard has.
function placeGuards(rules: RuleIR[], lookaheads: Alt[], shared: Step[], tokenSets: TokenSet[]): { guards: number[]; guardReach?: number } {
  let reach = 1;
  // (tests: the sets every other test asks; held: where a guard's sets stand)
  const tests = new Set<number>(), held: { set: GuardSet; put: (s: GuardSet) => void }[] = [], done = new Set<object>(), opened = new Set<object>();
  const hold = (set: GuardSet, put: (s: GuardSet) => void): void => { held.push({ set, put }); };
  // (a guard on the tokens after the second takes the mark wherever it meets it)
  const open = (n: PathNode<GuardSet>): void => {
    if (opened.has(n)) return;
    opened.add(n);
    reach = Math.max(reach, n.at);
    if (n.accept === null) n.accept = { id: tokenSets.push({ lits: [], toks: [] }) - 1, lits: [], toks: [] };
    hold(n.accept, (s) => { n.accept = s; });
    for (const d of n.deep) { if (d.when !== null) tests.add(d.when.id); open(d.then); }
  };
  const walk = (x: unknown): void => {
    if (typeof x !== 'object' || x === null || done.has(x)) return;
    done.add(x);
    const g = x as { first?: GuardSet | number | null; second?: GuardSet | number | null; when?: GuardSet | null; paths?: (Path | number)[]; set?: number; guard?: number };
    for (const p of g.paths ?? []) if (typeof p === 'object') open(p.path);   // (a commit's test names its paths by index)
    if (typeof g.second === 'object' && g.second !== null && typeof g.second.id === 'number') hold(g.second, (s) => { g.second = s; });
    for (const q of [g.first, g.when]) if (typeof q === 'object' && q !== null && typeof q.id === 'number') tests.add(q.id);
    for (const q of [g.set, g.guard, g.first, g.second]) if (typeof q === 'number') tests.add(q);   // (a step's; a lookahead's two tokens)
    if (Array.isArray(x)) x.forEach((s: Step, i) => {
      if (s?.t !== 'assignTarget') return;
      let n = 0;
      while (i - n > 0 && (x[i - n - 1] as Step).t === 'lit') n++;
      s.since = n;
    });
    // A condition on the context rules its sequence out as a whole: nothing before it was an attempt. The context is the same all along a
    // sequence, so its tests are asked before its first token, but behind the tests that stand first (a guard may have taken those over:
    // Guard.skip). One that begins a sequence inside is asked there too: another place may hold the same inner sequence.
    if (Array.isArray(x)) {
      const from = x.findIndex((s: Step) => !['when', 'ahead', 'aheadCtx'].includes(s?.t)), tests: Step[] = [], rest: Step[] = [];
      (from < 0 ? [] : x.slice(from) as Step[]).forEach((s, i) => {
        if (s?.t === 'when') { tests.push(s); return; }
        rest.push(s);
        if (i > 0 && s?.t === 'seq') { const n = s.steps.findIndex((q) => q.t !== 'when'); tests.push(...s.steps.slice(0, n < 0 ? s.steps.length : n)); }
      });
      if (tests.length > 0) x.splice(from, x.length, ...tests, ...rest);
    }
    for (const v of x instanceof Map ? x.values() : Object.values(x)) walk(v);
  };
  walk(rules); walk(lookaheads); shared.forEach(walk);   // (a table, no sequence)
  if (hasRebind({ rules })) throw new Error('portable: a mixfix re-bind in a grammar that names the place of an error (grammar-analysis.ts exactPlace)');
  const guards = new Set<number>(), own = new Map<number, number>();
  for (const { set, put } of held) {
    if (tests.has(set.id)) {
      if (!own.has(set.id)) own.set(set.id, tokenSets.push(tokenSets[set.id]!) - 1);
      put({ ...set, id: own.get(set.id)! });
    }
    guards.add(own.get(set.id) ?? set.id);
  }
  return { guards: [...guards].sort((a, b) => a - b), ...(reach > 1 ? { guardReach: reach } : {}) };
}

// ── BRACKET CHECK: a longest-match candidate whose bracket ends where it cannot win ──
// The brackets a check counts: the pairs the mixfix re-bind counts too (rebindBrackets).
export const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [['(', ')'], ['[', ']'], ['{', '}']];
// A step list is CLOSED for a pair when every token string it can consume holds as many `open` as
// `close` tokens and no prefix of it more closes than opens. The token stream is the lexer's, read
// by the parser unchanged, and a token with the literal id of `open` / `close` is one only a literal
// step of that text consumes (lex-family.ts lexerLiterals: a kind carries a punctuation literal's id
// only as that literal), so this is decided on the steps. Each step has a PROFILE when every string
// it can consume changes the count by the same `net` and no prefix of one takes it below `min`
// (relative to where the step starts): a literal of the pair +1 / -1, any other literal, a closed
// rule's call and a zero-width test 0; a sequence adds its steps' up, a choice's branches must
// agree on `net` (`alt(['<' T '>' '('], ['('])` opens one in either), a repetition's body must have
// net 0. No profile: a token step of a kind that can carry either literal, a call of a rule that is
// not closed. A rule is closed when every step list it runs has net 0 and min 0; over the rules this
// is the GREATEST fixed point (every rule assumed closed, a rule with a step list that is not
// dropped, until none is): a derivation's tokens are balanced by induction on its height.
// RULE (2): a Pratt rule's NUD arm that is exactly `open B close`, B closed, matches (if it does)
// to one past the token `closeAt` finds from its start: tried last of its list, it is not tried
// where the best so far already ends past that, since it cannot end farther (PrattRule.nudBracketClose).
type Profile = { net: number; min: number } | null;
type BracketFacts = {
  kindsOf: (l: string) => ReadonlySet<string>; gtComps: readonly string[]; tokenSetOf: (m: TokenSet) => number;
  nullable: (rule: string) => boolean; first: (rule: string) => ReadonlySet<string> | null;   // concreteFirst's FIRST of a rule (null: not a grammar rule)
  closedSet: (m: TokenSet) => TokenSet;   // a FIRST-like set closed over the slash forms (buildIR closedSet)
};
function planBracketChecks(rules: RuleIR[], P: BracketFacts): void {
  const contents = new Map<string, (steps: Step[]) => boolean>();   // per open literal: whether a step list is closed
  for (const [open, close] of BRACKET_PAIRS) {
    const carriers = new Set([...P.kindsOf(open), ...P.kindsOf(close)]);
    const closed = new Set(rules.map((r) => r.name));
    const bare = (v: string) => v !== open && v !== close;
    const ZERO = { net: 0, min: 0 };
    const litP = (v: string): Profile => (v === open ? { net: 1, min: 0 } : v === close ? { net: -1, min: -1 } : ZERO);
    const rep = (p: Profile): Profile => (p === null || p.net !== 0 ? null : { net: 0, min: Math.min(0, p.min) });
    const stepP = (s: Step): Profile => {
      switch (s.t) {
        case 'lit': return litP(s.value);
        case 'tok': return !carriers.has(s.name) && (s.hole === undefined || closed.has(s.hole)) ? ZERO : null;
        case 'altlit': { const ps = s.opts.map((o) => litP(o.value)); return ps.every((x) => x!.net === ps[0]!.net) ? { net: ps[0]!.net, min: Math.min(...ps.map((x) => x!.min)) } : null; }
        case 'rule': case 'ruleBp': return closed.has(s.name) ? ZERO : null;
        case 'star': return rep(listP([s.step]));
        case 'opt': return rep(listP(s.steps));
        case 'sep': return bare(s.delim) ? rep(listP([s.elem])) : null;
        case 'seq': case 'ctx': case 'mk': return listP(s.steps);
        case 'alt': {
          const ps = s.branches.map(listP);
          if (ps.length === 0 || ps.some((x) => x === null || x.net !== ps[0]!.net)) return null;
          return { net: ps[0]!.net, min: Math.min(...ps.map((x) => x!.min)) };
        }
        default: return ZERO;   // zero-width: consumes nothing
      }
    };
    const listP = (steps: Step[]): Profile => {
      let net = 0, min = 0;
      for (const s of steps) {
        const p = stepP(s);
        if (p === null) return null;
        min = Math.min(min, net + p.min); net += p.net;
      }
      return { net, min };
    };
    const balanced = (steps: Step[]): boolean => { const p = listP(steps); return p !== null && p.net === 0 && p.min === 0; };
    const ruleOk = (r: RuleIR): boolean => {
      if (r.kind === 'rd') return r.alts.every(balanced);
      const kindOk = (k: string) => !carriers.has(k);
      return r.nudToks.every(kindOk) && r.postfixToks.every(kindOk)
        && [r.nudTplHole, r.postfixTplHole].every((h) => h === undefined || closed.has(h))
        && [...r.prefix, ...r.binary, ...r.postfix].every((o) => bare(o.op))
        && ruleBodies(r).every(balanced);
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const r of rules) if (closed.has(r.name) && !ruleOk(r)) { closed.delete(r.name); changed = true; }
    }
    contents.set(open, balanced);
    for (const r of rules) {
      if (r.kind !== 'pratt') continue;
      r.nudBrackets.forEach((b, k) => {
        const st = b.steps, last = st[st.length - 1];
        if (b.first === open && st.length >= 2 && last?.t === 'lit' && last.value === close && balanced(st.slice(1, -1))) r.nudBracketClose[k] = close;
      });
    }
  }
  // RULE (1): in a NUD arm of a Pratt rule, a top-level `open` step whose following steps up to a
  // top-level `close` are closed, and whose steps after that close cannot match empty and begin
  // only with literals (their FIRST, a token set): a follow step before `open`. Where the token
  // after the matching close is not in that set the candidate cannot match (its contents consumed a
  // balanced stretch, so its `close` consumed that token, and what follows must begin there), so it
  // is refused before it parses its contents, which another arm (the parenthesized one) parses.
  // Only NUD arms: two candidates of an rd rule's longest match that parse one rule at one position
  // are recognize-then-build's (markPicks), which cannot reach a Pratt rule's NUD; an rd site would
  // only add a scan to every well-formed construct (`switch (…) {`, `function f(…) {`) and move
  // the strict hint of malformed ones.
  type F = { lits: Set<string>; empty: boolean } | null;
  const KIND_MARK = '\u0000';
  const listFirst = (steps: Step[]): F => {
    const lits = new Set<string>();
    for (const s of steps) {
      const f = stepFirst(s);
      if (f === null) return null;
      f.lits.forEach((l) => lits.add(l));
      if (!f.empty) return { lits, empty: false };
    }
    return { lits, empty: true };
  };
  const lit = (v: string) => (P.gtComps.includes(v) ? v[0]! : v);
  const stepFirst = (s: Step): F => {
    switch (s.t) {
      case 'lit': return { lits: new Set([lit(s.value)]), empty: false };
      case 'altlit': return { lits: new Set(s.opts.map((o) => lit(o.value))), empty: false };
      case 'tok': return null;
      case 'rule': case 'ruleBp': {
        const f = P.first(s.name);
        return f === null || [...f].some((x) => x.startsWith(KIND_MARK)) ? null : { lits: new Set(f), empty: P.nullable(s.name) };
      }
      case 'star': { const f = listFirst([s.step]); return f && { lits: f.lits, empty: true }; }
      case 'opt': { const f = listFirst(s.steps); return f && { lits: f.lits, empty: true }; }
      case 'sep': { const f = listFirst([s.elem]); return f && { lits: f.empty ? new Set([...f.lits, lit(s.delim)]) : f.lits, empty: true }; }   // a sep matches no element too; an empty item first: it begins with a delimiter
      case 'seq': case 'ctx': case 'mk': return listFirst(s.steps);
      case 'alt': {
        const fs = s.branches.map(listFirst);
        if (fs.some((f) => f === null)) return null;
        return { lits: new Set(fs.flatMap((f) => [...f!.lits])), empty: fs.some((f) => f!.empty) };
      }
      // A commit point's `ahead` is read where the arm stands at it: the arm must run on where that
      // follows (it commits there and fails where the language's parser reports, `(a) {`: '=>'
      // expected at `{`), so a bracket check before it admits the `ahead`'s first token too.
      case 'cut': { const f = listFirst(s.ahead); return f && { lits: f.lits, empty: true }; }
      default: return { lits: new Set(), empty: true };   // zero-width
    }
  };
  const withChecks = (steps: Step[]): Step[] => {
    const out: Step[] = [];
    steps.forEach((s, k) => {
      const pair = s.t === 'lit' ? BRACKET_PAIRS.find((x) => x[0] === s.value) : undefined;
      if (pair !== undefined) {
        const closed = contents.get(pair[0])!;
        const j = steps.findIndex((x, i) => i > k && x.t === 'lit' && x.value === pair[1] && closed(steps.slice(k + 1, i)));
        const f = j > k ? listFirst(steps.slice(j + 1)) : null;
        if (f !== null && !f.empty && f.lits.size > 0) out.push({ t: 'follow', open: pair[0], close: pair[1], set: P.tokenSetOf(P.closedSet({ lits: [...f.lits], toks: [] })) });
      }
      out.push(s);
    });
    return out.length === steps.length ? steps : out;
  };
  for (const r of rules) {
    if (r.kind === 'rd') continue;
    r.nudSeqs = r.nudSeqs.map(withChecks);
    r.nudCapped = r.nudCapped.map((c) => ({ ...c, steps: withChecks(c.steps) }));
    r.nudBrackets = r.nudBrackets.map((b) => ({ ...b, steps: withChecks(b.steps) }));
  }
  // RULE (2)'s order: each bounded arm in a lid section of its own after every other candidate.
  // An arm the frame does not reach (its keys all committed: PrattRule.nudCommit) is not a
  // candidate there, and stays unmarked (the native commit runs it, and the recovery tables'
  // close cell is -1, so the interpreted frame does not skip it either).
  for (const r of rules) {
    if (r.kind !== 'pratt') continue;
    const reached = dispatchArms(r.nudDispatch);
    r.nudOrder.forEach((n, i) => { if (n.kind === 'bracket' && !reached.has(i)) r.nudBracketClose[n.index] = null; });
    const last = new Set(r.nudOrder.flatMap((n, i) => (n.kind === 'bracket' && r.nudBracketClose[n.index] !== null ? [i] : [])));
    if (last.size === 0) continue;
    const d = r.nudDispatch;
    const moved: DispatchGroup[] = [];
    const sections = d.sections.flatMap((sec): DispatchSection[] => {
      if (sec.by !== 'lid') return [sec];
      const groups = sec.groups.flatMap((g) => {
        const out = g.arms.filter((i) => last.has(i));
        if (out.length) moved.push({ key: g.key, arms: out });
        const stay = g.arms.filter((i) => !last.has(i));
        return stay.length ? [{ key: g.key, arms: stay }] : [];
      });
      return groups.length ? [{ by: 'lid', groups }] : [];
    });
    if (moved.length) r.nudDispatch = dispatchFrom([...sections, { by: 'lid', groups: moved }]);
  }
}
// A COMMIT POINT's arm (PrattRule.nudCut) is tried first at its keys only, so a token without one
// pays nothing: its keys are the literals its guard begins with (a bracket arm: its open literal); it
// is taken out of its section and put first in each key's case of the frame's first literal switch
// (a case made where the key has none), which no section that can reach the key comes before (so
// when it commits nothing has been built or chosen yet); the commit walk leaves each key to the frame
// wherever the arm is a candidate. A candidate tried after it that was declared before it wins a tie
// (dispatchFrom ranks it). Anything else is refused by name (no such grammar exists).
function cutsFirst(r: PrattRule, kindsOf: (text: string) => ReadonlySet<string>): void {
  const cuts = r.nudCut ?? [];
  if (cuts.length === 0) return;
  const out = new Set(cuts.map((c) => c.arm));
  const secs = r.nudDispatch.sections.flatMap((sec): DispatchSection[] => {
    if (sec.by === 'rest') { const arms = sec.arms.filter((i) => !out.has(i)); return arms.length ? [{ by: 'rest', arms }] : []; }
    const groups = sec.groups.flatMap((g) => { const arms = g.arms.filter((i) => !out.has(i)); return arms.length ? [{ key: g.key, arms }] : []; });
    return groups.length ? [{ by: sec.by, groups }] : [];
  });
  const lidAt = secs.findIndex((x) => x.by === 'lid');
  for (const c of cuts) {
    const name = `portable: rule ${r.name} arm '${r.nudNames[c.arm]}' (a commit point)`;
    const a = r.nudOrder[c.arm]!;
    const first = a.kind === 'bracket' ? { lits: [r.nudBrackets[a.index]!.first], toks: [] } : a.kind === 'seq' ? r.nudSeqGuard[a.index]?.first : a.kind === 'capped' ? r.nudCappedGuard[a.index]?.first : null;
    if (first == null || first.toks.length > 0 || first.lits.length === 0) throw new Error(`${name}: it does not begin with literals only`);
    for (const lit of first.lits) {
      const kinds = kindsOf(lit);
      const reach = secs.findIndex((x) => x.by === 'rest' || (x.by === 'lid' ? x.groups.some((y) => y.key === lit) : x.groups.some((y) => kinds.has(y.key))));
      if (lidAt < 0 || (reach >= 0 && reach < lidAt)) throw new Error(`${name}: a candidate at '${lit}' is tried before the frame's first literal switch`);
      const cm = r.nudCommit;
      if (cm === undefined) continue;
      const decides = (x: CommitCase['act']) => x !== 'frame' && (x === null || !x.unless.some((u) => u.arm === c.arm));
      const l = cm.lid.find((x) => x.keys.includes(lit));
      if (l !== undefined ? decides(l.act) : cm.kid.some((x) => decides(x.act) && x.keys.some((k) => kinds.has(k)))) throw new Error(`${name}: the commit walk decides '${lit}' where the arm is a candidate`);
    }
    c.keys = [...first.lits];
  }
  const sec = secs[lidAt] as Exclude<DispatchSection, { by: 'rest' }>;
  const at = (key: string) => cuts.flatMap((c) => (c.keys!.includes(key) ? [c.arm] : []));
  const fresh = [...new Set(cuts.flatMap((c) => c.keys!))].filter((k) => !sec.groups.some((g) => g.key === k));
  secs[lidAt] = { by: 'lid', groups: [...sec.groups.map((g) => ({ key: g.key, arms: [...at(g.key), ...g.arms] })), ...fresh.map((k) => ({ key: k, arms: at(k) }))] };
  r.nudDispatch = dispatchFrom(secs);
}
// The step lists a rule runs: an rd rule's alternatives, a Pratt rule's NUD and LED arms.
export const ruleBodies = (r: RuleIR): Step[][] => (r.kind === 'rd' ? r.alts : [...r.nudBrackets.map((b) => b.steps), ...r.nudSeqs, ...r.nudCapped.map((c) => c.steps), ...r.leds.map((b) => b.steps)]);
// A NUD arm's steps as a committed candidate runs them (its guard's tested lead skipped: guardedSteps).
function cutRunSteps(r: PrattRule, arm: number): Step[] {
  const a = r.nudOrder[arm]!;
  switch (a.kind) {
    case 'bracket': return r.nudBrackets[a.index]!.steps;
    case 'seq': return guardedSteps(r.nudSeqGuard[a.index]!, r.nudSeqs[a.index]!);
    case 'capped': return guardedSteps(r.nudCappedGuard[a.index]!, r.nudCapped[a.index]!.steps);
    default: throw new Error(`portable: rule ${r.name} arm '${r.nudNames[arm]}' (a commit point) is not a sequence`);
  }
}
// The step lists a rule's functions print, once per place they are printed at (what shareSteps
// counts): a candidate of a list with a Commit once in its frame if the frame still reaches it
// (frameDispatch), and once per commit of it the switch prints (commitPrinted).
const dispatchArms = (d: Dispatch): Set<number> => new Set(d.sections.flatMap((s) => (s.by === 'rest' ? s.arms : s.groups.flatMap((g) => g.arms))));
// A cut candidate with a run (PrattRule.nudCut) prints its arm only through the run.
function printedBodies(r: RuleIR): Step[][] {
  const c = r.kind === 'rd' ? r.altCommit : r.nudCommit;
  const ran = new Set(r.kind === 'pratt' ? (r.nudCut ?? []).flatMap((x) => (x.run !== undefined ? [x.arm] : [])) : []);
  if (c === undefined && ran.size === 0) return ruleBodies(r);
  const times = (i: number, d: Dispatch) => (ran.has(i) ? 0 : (dispatchArms(d).has(i) ? 1 : 0) + (c === undefined ? 0 : commitPrinted(c).filter((a) => commitArms(a).includes(i)).length));
  if (r.kind === 'rd') return r.alts.flatMap((alt, i) => Array<Step[]>(times(i, r.altDispatch)).fill(alt));
  const arm = (kind: NudRef['kind'], index: number) => r.nudOrder.findIndex((n) => n.kind === kind && 'index' in n && n.index === index);
  const each = (kind: NudRef['kind'], lists: Step[][]) => lists.flatMap((s, k) => Array<Step[]>(times(arm(kind, k), r.nudDispatch)).fill(s));
  return [...each('bracket', r.nudBrackets.map((b) => b.steps)), ...each('seq', r.nudSeqs), ...each('capped', r.nudCapped.map((c) => c.steps)), ...r.leds.map((b) => b.steps)];
}
// The steps directly inside a step (a `look` step's body is a lookahead of its own, not inside it).
export const stepKids = (s: Step): Step[] => {
  switch (s.t) {
    case 'star': return [s.step];
    case 'sep': return [s.elem];
    case 'opt': case 'seq': case 'ctx': case 'mk': return s.steps;
    case 'alt': return s.branches.flat();
    default: return [];
  }
};

// ── Forms: what is built, and what is only recognized ──
// A lookahead runs its body and then undoes everything the body did (see `look`), so nothing the
// body builds is ever seen: what it decides is only whether the body matches, and where it ends.
// So a lookahead body is printed in RECOGNIZE form: each step advances and reports whether it
// matched, and builds nothing — no leaf, no children list, no node, no builder call. It examines
// exactly the tokens the building form examines (the same peeks, the same moves back, in the same
// order), so a reuse site row's extent (its ext) is unchanged, and it reads and restores the parser's
// state (the context word) exactly as the building form does.
// A rule a recognize-form step calls is recognized too: an rd rule has a recognize form (its
// longest match compares end positions only, since the node a tie would choose is never seen); a
// Pratt rule does not, because what it accepts reads the nodes it built (the head leaf a led tests,
// PrattRule.ledNotLeftLeaf), so its recognize form runs the building form and drops the node. A
// lookahead whose body reaches such a call therefore builds, and undoes the builder as well as the
// position (`lookBuilds`); every other lookahead undoes only the position.
// Each rule and shared step is printed in the forms its call sites need: building where a
// consuming position (the entry rule's parse, a template hole, a dropped Pratt parse) reaches it,
// recognize where a lookahead body reaches it; a rule reached both ways has both.
export type Forms = {
  buildRules: string[];        // rules printed in building form
  recognizeRules: string[];    // rules printed in recognize form
  buildShared: boolean[];      // parallel to ParserIR.shared: printed in building form
  recognizeShared: boolean[];  // parallel to ParserIR.shared: printed in recognize form
  lookBuilds: boolean[];       // parallel to ParserIR.lookaheads: its body runs a Pratt rule's building form
  /** Reuse sites (SitePlan): the building-form rules whose parse can make a row (a site step is
   *  reachable from them), and the shared steps likewise. A target prints these a second time in
   *  RECORDING form, which a document's parse runs: a site step adopts or records there, the row
   *  table's length is put back by each frame that undoes, and a call of one of these rules goes to
   *  its recording form. The plain building form has no trace of sites (what `parse` runs costs what
   *  it costs in a grammar without sites); every other rule makes no row and is printed once, for
   *  both. Empty without sites. */
  siteRules: string[];
  siteShared: boolean[];
  /** The recognize-form functions that run no building form, directly or through anything they
   *  call: they read and move the token cursor alone (position, tokens, look extent, context word,
   *  context), so a target with several engine types may print them once, on the cursor. */
  cursorOnly: { rules: string[]; shared: boolean[]; looks: boolean[] };
};
// ── The step walk: one description of how a step runs, rendered by every target ──
// What a step runs, and under which frame, is decided here once: a star / opt / sep body (a step
// inside a body), an ordered choice (each branch in a BRANCH frame, tried under its FIRST set when
// that is small enough to test: isFirstGuardable), a predictive choice (only the branch its FIRST
// set selects), a ctx body (the word set around the body's conjunction), a shared
// step (ParserIR.shared: its function's call), and every leaf test. A StepLowering spells each
// piece in one target's language, for one engine form (building or recognizing, ParserIR.forms)
// over one receiver; it holds only that spelling: it is given ids, not texts, and answers, not the
// step they are read from (which matcher a literal takes, whether a body is guarded, what mark an
// attempt needs in this form, whether a call has a recording form, what a recognized context does).
export type StepLowering = {
  // an arm's form when it won (assign-targets.ts ArmForm): the last operand's, that without its low bits (FORM_LOW), a container's
  form: { own: string; high: string; acc: string };
  ids: LexIdPlan;
  builds: boolean;                               // a building form; else it recognizes: it keeps no list and computes no form
  records?: { rules: ReadonlySet<string>; shared: readonly boolean[] };   // a recording form: the rules and shared steps that have one (Forms.siteRules, siteShared)
  noGuards?: true;                               // the target attempts bodies unguarded here (a guard only skips attempts that cannot match); not those that enter a level first (countsFirst)
  inner(): StepLowering;                         // the lowering inside a body or a choice (a target whose closures take their own receiver)
  shared(id: number, rec: boolean): string;      // a call of ParserIR.shared[id] in this form (rec: its recording form)
  lit(lid: number): string;
  comp(lid: number): string;                     // a composed '>' literal (gtCompLit)
  tok(kid: number): string;
  template(hole: string, site: Kept<number>, tpl?: number): string;  // site: its failure-memo site (the matcher's own frame: planFailMemo). an interpolated template whose holes `hole` parses (a building form, recognized or not: its node is dropped when recognizing)
  // The nesting limit (DepthPlan): `call` (a boolean expression, a counted call site) as one level:
  // the level entered before it (past the limit: false, the call not made) and left after it.
  // to: what is called, for a target that keeps what its counted calls came to (kept-calls.ts).
  level(call: string, to: CallTo): string;
  /** Whether an attempt of these steps may have read a counted call: its end is counted then (kept-calls.ts); absent: this form counts none. */
  went?(steps: readonly Step[]): boolean;
  rule(name: string, rec: boolean): string;      // rec: its recording form
  // An entry group's site (SitePlan.entry): `body` (one iteration of the entry repetition, row id
  // ENTRY_GID; or plan B's head, the body of the `opt` before it, ENTRY_HEAD_GID; in the plain building
  // form) as a reuse site of the group. Present only on the lowering of the entry rule's recording
  // form: that rule's own repetition and head are the group's (printed in place even when the step
  // is shared), and its inner() has none, so everything inside a site is the plain form.
  // alone: the same iteration as the recovering parse runs it outside the repetition (recovery-family.ts enIter), where it differs (undone).
  iter?(body: string, gid: number, alone: string): string;
  // `call`, an alternative of the entry repetition that is a call of rule `name`, taking back the slash demands of its failure where it can
  // make one (slashReaders; the log's length at the iteration's start is `lm`): natively no failed alternative does, the interpreter's
  // each does (recovery-family.ts riTry), and what a recovering parse skips behind the iteration is read in the forms the log holds.
  undone?(name: string, call: string): string;
  site?(name: string, rid: Kept<number>, run?: boolean): string;   // run: the call is a repetition's whole body (its iterations follow one another with nothing between: a site may take a run of them)       // a reuse site's call of rule `name` (Step.site: row id rid); absent: the form records no row (a recognizing form, a shape build) and prints the plain call
  ruleBp(name: string, bp: number | string): string;      // only a Pratt rule is called at a binding power
  // Declared target contexts (assign-targets.ts; asked for in a building form only): a
  // container's child call `call` whose form must have the pass bits `mask`; the call that clears a
  // pending `last` child (after a ',', or before a sep element), returning true; the test of the
  // pass bit `mask` on the form of the node just returned.
  acc(call: string, mask: number): string;
  accSep(): string;
  assignTarget(mask: number, since: number): string;
  dfix(call: string, rule: string): string;    // a demand twin's Pratt call `call`, its form read as rule's (DemandIR): the position before it is the mark a re-parse starts from
  accRun(cond: string, f: ArmForm & { k: 'acc' }): string;   // a container arm's steps `cond` in a fresh accumulator; matched, the arm's form is `armForm` of it
  // body: the inner step, as a boolean expression; mark: the mark an attempt takes (MarkForm). A star's
  // guard: each attempt only when the next token is in ParserIR.tokenSets[guard] (null: always); an
  // opt's / sep's one attempt stands behind its guard already (guarded), so a refused one takes no mark.
  star(body: string, guard: number | null, mark: MarkForm): string;
  opt(body: string, mark: MarkForm, guarded: boolean): string;
  sep(elem: string, delim: number, mark: MarkForm, guarded: boolean): string;
  altlit(lids: number[]): string;
  look(id: number): string;                      // a lookahead runs in recognize form whatever the form around it
  ahead(set: number, is: boolean): string;
  second: (set: number) => string;               // whether the token after the next one is in tokenSets[set]
  ctxWord(): string;                             // the next token is an operator word of the context in force (ParserIR.ctxWords)
  sameLine(flag?: 2 | 4): string;   // flag: an indent grammar's token flag (Step sameLine)
  adjacent(): string;                // the cursor's `adjacent()` test (cursor.algo.ts), spelled for this form's receiver
  follow(open: number, close: number, set: number): string;   // the cursor's `follow(open, close, set)` (cursor.algo.ts), spelled for this form's receiver
  recode(text: number, open: number, close: number): string;   // the trail's `recode(text, open, close)` (trail.algo.ts), spelled for this form's receiver
  retag(sig: number, open: number): string;    // the trail's `retag(sig, open)`
  passed(): string;                            // the shared start of a led ends here (cfmPassed, candmemo.algo.ts): true
  cutAt(test: string): string;                 // a commit point (a `cut` step): the cursor's `cutAt(test)` (cursor.algo.ts), spelled for this form's receiver: true, and the cut flag set where test holds
  when(mask: number, val: number): string;       // the context word in force passes (word & mask) === val
  goalWhen(mask: number, val: number): string;   // the goal word passes (word & mask) === val ("The goal word"; printed only for a grammar with a goal-only parameter)
  mk(cond: string): string;                     // statements: cond with the element-name register saved, put back after (a markup container)
  mkTest(op: MkOp): string;                     // a markup container's test of the register (MkOp)
  inPlace(kind: 'alt' | 'ctx', stmts: string): string;  // the step's statements (stepStmts) run where the step is
  ret(cond: string): string;                     // statements returning cond
  ctx(keep: number, set: number, cond: string): string;   // statements: cond in the word (word & keep) | set (ctxWord), the one in force put back after
  // An attempt whose steps `cond` are failure-memo site id (planFailMemo), as one condition: false where its failure
  // here is kept, else cond, its failure offered (candmemo.algo.ts). Absent: this form keeps no failures.
  fmemo?(id: Kept<number>, cond: string): string;
  // cond, and it took a token: one that took none leaves nothing behind and is no match (an iteration of a repetition, Step.empty).
  moved(cond: string): string;
  // cond, and after it `more` where it took a token; where it took none it leaves nothing behind (Step.some).
  some(cond: string, more: string): string;
  branch(cond: string, clean: boolean, went: boolean): string;  // a BRANCH frame: returns true when cond matched, else undoes it (clean: the branch fails clean, so there is nothing to undo and no mark)
  tokenIs(by: 'lid' | 'kid', id: number, choice: boolean): string;   // the next token has the id: as a choice read it (peekChoice), or as a predictive choice or rule bound it
  peekChoice: string;                            // reads the next token for a choice's guards (before the first try that has one)
  guarded(test: string, branch: string): string;   // the branch, tried only when there is a next token and it passes test
  choice(tries: string[], total: boolean): string;  // the tries in order, then false (total: the last try returns, nothing follows it)
  predictive(arms: { test: string; branch: string }[]): string;   // the one arm the next token selects, else false
  // Statements: the LONGEST of the branches (conditions), each tried from where the position is:
  // the one ending farthest is kept (its children; the earliest on a tie, an empty match included)
  // and the position left at its end, true; none matched: false (AltShare).
  longest(branches: string[], went: boolean[]): string;
  // A shape plan's step (Step.tag / Step.mark; only a shape-building form has it): `body`, the
  // step printed, and then its slot's tag set / its children preceded by the iteration marker.
  shaped?(s: Step, body: string): string;
  // An arm's condition whose steps take the records ks (Step.rec): with what the target needs
  // around it to hold them until the accept site (absent: the accept site itself does it).
  recs?(ks: number[], cond: string): string;
};
// The mark a repetition's body attempt takes: 'none' (Step.clean: a failure undoes nothing),
// 'leaves' (Step.leaves: the position and the scratch list's length, not the builder's checkpoint),
// 'full' (the position, the scratch list's length and the builder's checkpoint). A recognizing form
// keeps no list: its every mark is the position alone ('full'). In a recording form a full mark holds the row table's length too:
// an operator rule that refuses an operand leaves its rows to it (cleanRules says which rules).
export type MarkForm = 'none' | 'leaves' | 'full';
const markOf = (s: { clean?: true; leaves?: true }, L: StepLowering): MarkForm => (s.clean ? 'none' : s.leaves && L.builds ? 'leaves' : 'full');
// Whether the next token starts a branch or an alternative: its FIRST set's literals, then its kinds.
const firstTest = (f: FirstSig, L: StepLowering, choice: boolean): string => (f === null ? 'false'
  : `(${[...f.lits.map((l) => L.tokenIs('lid', lidOf(L.ids, l), choice)), ...f.toks.map((k) => L.tokenIs('kid', kidOf(L.ids, k), choice))].join(' || ') || 'false'})`);
// A candidate's Guard as conditions on the buffered token, in the order every target tests them
// (keyed: the candidate is reached through its Dispatch key, which already tested the first token).
export type GuardLowering = {
  inSet(set: number): string;                    // the buffered token is in ParserIR.tokenSets[set]
  second(set: number): string;                   // the token after it is
  nth(n: number, set: number): string;           // the token n after it is (n > 1)
  path?(test: string): string;                   // a path's whole test out of line (absent: in place)
  ctxWords(bits: number): string;                // the buffered token is an operator word of the context in force (bits: LeadTest.ctx)
  pair?(when: number, second: number): string;   // Guard.pairs as one helper's call (absent: the two tests in place)
};
const pathTest = (n: PathNode<GuardSet>, L: GuardLowering): string => {
  const is = (s: GuardSet) => (n.at === 1 ? L.second(s.id) : L.nth(n.at, s.id));
  const ways = [...(n.accept === null ? [] : [is(n.accept)]), ...n.deep.map((d) => (d.when === null ? pathTest(d.then, L) : `${is(d.when)} && ${pathTest(d.then, L)}`))];
  return ways.length === 1 ? ways[0]! : `(${ways.join(' || ')})`;
};
/** A lookahead's body that moves back nowhere inside. */
export const looksFlat = (body: Step[]): boolean => body.every((s) => (s.t === 'tok' ? s.hole === undefined : s.t === 'seq' ? looksFlat(s.steps) : ['lit', 'altlit', 'ahead', 'look', 'ctxWord', 'sameLine', 'adjacent'].includes(s.t)));
/** A lookahead that reads the token at the position alone. */
export const looksOne = (body: Step[]): boolean => looksFlat(body) && body.every((s) => s.t !== 'look' && s.t !== 'seq') && body.slice(0, -1).every((s) => s.t === 'ahead' || s.t === 'sameLine' || s.t === 'adjacent');
/** The lookaheads that say what is WANTED: one the parse goes on only where it matches, or one denied inside another (and that other). */
const wanted = new WeakMap<object, Set<number>>();
export const looksWanted = (ir: Pick<ParserIR, 'rules' | 'lookaheads'>, id: number): boolean => {
  let w = wanted.get(ir.rules);
  if (w === undefined) {
    const got = w = new Set<number>(), done = new Set<string>();
    // counts: what a lookahead met here refuses at is a place where something was wanted (a denied one turns the sense)
    const enter = (id: number, counts: boolean, from: number): void => {
      if (counts) { got.add(id); if (from >= 0) got.add(from); }
      if (done.has(`${id} ${counts}`)) return;
      done.add(`${id} ${counts}`);
      walk(ir.lookaheads[id], counts, id, new Set());
    };
    const walk = (x: unknown, on: boolean, from: number, seen: Set<object>): void => {
      if (typeof x !== 'object' || x === null || seen.has(x) || x === ir.lookaheads) return;
      seen.add(x);
      const s = x as { t?: string; id?: number; is?: boolean };
      if (s.t === 'look') enter(s.id!, on === s.is, from);
      for (const v of x instanceof Map ? x.values() : Object.values(x)) walk(v, on, from, seen);
    };
    walk(ir, true, -1, new Set());
    wanted.set(ir.rules, w);
  }
  return w.has(id);
};
export const guardTests = (g: Guard, keyed: boolean, L: GuardLowering): string[] => (g === null ? [] : [
  ...(keyed || g.first === null ? [] : [L.inSet(g.first.id)]), ...(g.second === null ? [] : [L.second(g.second.id)]),
  ...g.lead.map((l) => `${l.is ? '' : '!'}${l.ctx ? `(${L.inSet(l.set)} || ${L.ctxWords(l.ctx)})` : L.inSet(l.set)}`),
  ...(g.paths ?? []).map((x) => { const t = pathTest(x.path, L), c = L.path ? L.path(t) : t; return x.when === null ? c : `(!${L.inSet(x.when.id)} || ${c})`; }),
  ...(g.pairs ?? []).map((x) => (L.pair ? L.pair(x.when.id, x.second.id) : `(!${L.inSet(x.when.id)} || ${L.second(x.second.id)})`))]);
const kept = (id: Kept<number> | null | undefined, cond: string, L: StepLowering): string => (id === null || id === undefined || !L.fmemo ? cond : L.fmemo(id, cond));
// All of the tests; none (an empty group, the lookahead of a `cut()` without items) hold.
export const allOf = (tests: string[]): string => (tests.length ? tests.join(' && ') : 'true');
const conjOf = (steps: Step[], L: StepLowering): string => allOf(steps.map((x) => stepExpr(x, L)));
/** An arm's own sequence as its accept site's condition (its records taken, when it has any). */
const armConj = (steps: Step[], L: StepLowering): string => {
  const ks = L.shaped ? steps.flatMap((x) => (x.rec !== undefined ? [x.rec] : [])) : [];
  return ks.length && L.recs ? L.recs(ks, conjOf(steps, L)) : conjOf(steps, L);
};
/** A step as a boolean expression: a shared step's call, else the step itself (stepBody). */
export function stepExpr(s: Step, L: StepLowering, moved = false): string {
  const own = (cond: string): string => (moved ? L.moved(cond) : cond);   // (inside a shape's iteration marker: an iteration that is none has none)
  if ('share' in s && s.share !== undefined && !((s.t === 'star' || s.t === 'opt') && L.iter)) return own(L.shared(s.share, L.records?.shared[s.share] === true));
  if ((s.tag !== undefined || s.mark !== undefined || s.inh !== undefined || s.threadInit !== undefined || s.rec !== undefined || s.won !== undefined) && L.shaped) return L.shaped(s, own(stepBody(s, L)));
  return own(stepBody(s, L));
}
// A separator's accumulator step: nothing in a recognizing form.
const accSep = (L: StepLowering): string => (L.builds ? L.accSep() : 'true');
// An opt's or sep's one attempt, made only when its guard admits the next token (refused: true).
const guardOf = (guard: number | undefined, body: Step[], L: StepLowering): number | undefined => (L.noGuards && !countsFirst(body) ? undefined : guard);
const attempt = (guard: number | undefined, L: StepLowering, run: (guarded: boolean) => string): string =>
  (guard === undefined ? run(false) : `(!${L.ahead(guard, true)} || ${run(true)})`);
/** The step itself, printed in place (a shared step's function body; every other step's site). */
export function stepBody(s: Step, L: StepLowering): string {
  switch (s.t) {
    case 'lit': {
      const lid = lidOf(L.ids, s.value), c = gtCompLit(L.ids, s) ? L.comp(lid) : L.lit(lid);
      return s.accSep ? `(${c} && ${accSep(L)})` : c;
    }
    case 'tok': {
      const t = L.tok(kidOf(L.ids, s.name));
      if (s.hole === undefined) return t;
      if (s.fmemo === undefined) throw new Error(`failure memo: a template with holes of ${s.hole} has no site: a fault of the generator`);
      const c = L.template(s.hole, s.fmemo, s.tpl);
      return `(${t.includes(' && ') ? `(${t})` : t} || ${s.lv ? L.level(c, { kind: 'template', rule: s.hole, recognized: !L.builds, bp: 0, site: s.fmemo }) : c})`;
    }
    case 'rule': case 'ruleBp': {
      const c1 = s.t === 'rule' ? (s.site !== undefined && L.site ? L.site(s.name, s.site) : L.rule(s.name, s.dfix === undefined && L.records?.rules.has(s.name) === true)) : L.ruleBp(s.name, s.bp);
      const c0 = s.lv ? L.level(c1, callTo(s, L)) : c1;
      const c = s.dfix !== undefined && L.builds ? L.dfix(c0, s.dfix) : c0;
      return s.acc !== undefined && L.builds ? L.acc(c, s.acc) : c;
    }
    case 'star': {
      const I = L.inner(), st = s.step;
      const b = st.t === 'rule' && st.site !== undefined && I.site ? (st.lv ? I.level(I.site(st.name, st.site, true), callTo(st, I)) : I.site(st.name, st.site, true)) : kept(s.fmemo, stepExpr(st, I, s.empty), I);
      const A: StepLowering = { ...I, rule: (name, rec) => L.undone!(name, I.rule(name, rec)), inner: () => A };
      return L.star(L.iter ? L.iter(b, ENTRY_GID, L.undone && st.t === 'alt' ? stepExpr(st, A, s.empty) : b) : b, guardOf(s.guard, [st], L) ?? null, markOf(s, L));
    }
    // On the entry rule's recording form (L.iter) an `opt` is plan B's head: a site of its own row id.
    case 'opt': { const I = L.inner(), b = kept(s.fmemo, s.steps.map((x) => stepExpr(x, I)).join(' && '), I); return attempt(guardOf(s.guard, s.steps, L), L, (guarded) => L.opt(L.iter ? L.iter(b, ENTRY_HEAD_GID, b) : b, markOf(s, L), guarded)); }
    case 'sep': { const I = L.inner(), b = `${s.accSep ? `${accSep(I)} && ` : ''}${kept(s.fmemo, stepExpr(s.elem, I), I)}`; return attempt(guardOf(s.guard, [s.elem], L), L, (guarded) => L.sep(b, sepDelimLid(L.ids, s.delim), markOf(s, L), guarded)); }
    case 'altlit': return L.altlit(s.opts.map((o) => lidOf(L.ids, o.value)));
    case 'alt': {
      if (s.or === undefined) return L.inPlace('alt', stepStmts(s, L.inner()));
      // A disjunction (disjunctionOf): the branches in trial order, a lead first; an empty
      // unguarded branch always matches and ends it.
      const or = s.or, k = s.lead;
      const order = k === undefined ? s.branches.map((_b, i) => i) : [k, ...s.branches.map((_b, i) => i).filter((i) => i !== k)];
      const terms: string[] = [];
      for (const i of order) {
        const br = s.branches[i]!, g = or[i] ?? null;
        if (br.length === 0 && g === null) { terms.push('true'); break; }
        terms.push(g === null ? `(${conjOf(br, L)})` : `(${L.ahead(g, true)} && ${conjOf(br, L)})`);
      }
      return `(${terms.join(' || ')})`;
    }
    case 'look': return s.pair ? `(${L.ahead(s.pair.first, true)} && ${L.second(s.pair.second)} || !${L.look(s.id)})` : `${s.is ? '' : '!'}${L.look(s.id)}`;
    case 'ahead': return L.ahead(s.set, s.is);
    case 'aheadCtx': return s.is ? `(${L.ahead(s.set, true)} || ${L.ctxWord()})` : `(${L.ahead(s.set, false)} && !${L.ctxWord()})`;
    case 'seq': return isSome(s) ? L.some(stepExpr(s.steps[0]!, L), stepExpr(s.steps[1]!, L)) : `(${conjOf(s.steps, L)})`;
    case 'sameLine': return L.sameLine(s.flag);
    case 'adjacent': return L.adjacent();
    case 'when': return s.goal ? L.goalWhen(s.mask, s.val) : L.when(s.mask, s.val);
    case 'mk': return L.inPlace('ctx', L.mk(conjOf(s.steps, L)));
    case 'mkTest': return L.mkTest(s.op);
    case 'follow': return L.follow(lidOf(L.ids, s.open), lidOf(L.ids, s.close), s.set);
    case 'recode': return L.recode(kidOf(L.ids, s.text), lidOf(L.ids, s.open), lidOf(L.ids, s.close));
    case 'retag': return L.retag(lidOf(L.ids, s.sig), lidOf(L.ids, s.open));
    case 'passed': return L.passed();
    case 'cut': return L.cutAt(stepExpr(s.test, L));
    case 'assignTarget':
      if (!L.builds) throw new Error('portable: an assignTarget() step in a recognized body');
      return L.assignTarget(s.mask!, s.since ?? 0);
    case 'ctx': return L.inPlace('ctx', L.ctx(s.keep, s.set, conjOf(s.steps, L)));
  }
}
/** The step as the statements of a function returning whether it matched (a shared step's body;
 *  an `alt` or `ctx` step run in place). */
export function stepStmts(s: Step, L: StepLowering): string {
  switch (s.t) {
    case 'alt': {
      const clean = (i: number) => s.clean?.[i] === true;
      if (s.predictive) return L.predictive(s.branches.map((br, i) => ({ test: firstTest(s.firsts![i]!, L, false), branch: L.branch(conjOf(br, L), clean(i), L.went?.(br) ?? false) })));
      const firsts = s.firsts ?? [];
      const n = s.branches.length;
      // An empty unguarded branch always matches: it is the choice's last, and its end (no
      // `false` after it); a branch after it is never tried.
      const always = s.branches.findIndex((br, i) => br.length === 0 && !isFirstGuardable(firsts[i] ?? null, n));
      const tried = always < 0 ? s.branches : s.branches.slice(0, always);
      const tries = tried.map((br, i) => {
        const b = L.branch(kept(s.fmemos?.[i], conjOf(br, L), L), clean(i), L.went?.(br) ?? false);
        const f = firsts[i] ?? null;
        return isFirstGuardable(f, n) ? L.guarded(firstTest(f, L, true), b) : b;
      });
      // A lead (choiceLead) is tried first and the guards read the token after it refused.
      const k = s.lead;
      const order = k === undefined ? tries : [tries[k]!, ...tries.filter((_, i) => i !== k)];
      const peekAt = !tried.some((_, i) => isFirstGuardable(firsts[i] ?? null, n)) ? -1 : k === undefined ? 0 : 1;
      return L.choice((always < 0 ? order : [...order, L.ret('true')]).map((t, i) => (i === peekAt ? `${L.peekChoice}${t}` : t)), always >= 0);
    }
    case 'ctx': return L.ctx(s.keep, s.set, conjOf(s.steps, L));
    case 'mk': return L.mk(conjOf(s.steps, L));
    default: return L.ret(stepBody(s, L));
  }
}

const callTo = (s: Extract<Step, { t: 'rule' | 'ruleBp' }>, L: StepLowering): CallTo => ({ kind: s.t === 'rule' ? 'rule' : 'power', rule: s.name, recognized: !L.builds, bp: s.t === 'rule' ? 0 : s.bp });

// ── The candidate dispatch: one walk over a Dispatch, rendered by every target ──
// A DispatchLowering spells a `lid` / `kid` section's switch on the buffered token (each case: its
// key and its candidates' statements, in order) and the test around it when that token may be
// absent; `rest` sections are their candidates' statements in order.
export type DispatchLowering = {
  sw(by: 'lid' | 'kid', cases: { key: string; arms: string[] }[]): string;
  nil(sw: string): string;                       // the switch, run only when there is a token
};
/** A candidate list's Dispatch: arm(i, keyed) is candidate i's statement (keyed: reached through
 *  its key, which already tested the first token). nilable: the token may be absent. */
export function dispatchWalk(d: Dispatch, ids: LexIdPlan, arm: (i: number, keyed: boolean) => string, D: DispatchLowering, nilable: boolean): string {
  return d.sections.map((sec) => {
    if (sec.by === 'rest') return sec.arms.map((i) => arm(i, false)).join('\n');
    const id = (k: string) => String(sec.by === 'lid' ? lidOf(ids, k) : kidOf(ids, k));
    const sw = D.sw(sec.by, sec.groups.map((g) => ({ key: id(g.key), arms: g.arms.map((i) => arm(i, true)) })));
    return nilable ? D.nil(sw) : sw;
  }).join('\n');
}

// ── The rule shell: how an rd rule's function runs, decided once ──
// Three forms, from the rule's plan (RdRule): PREDICTIVE (the alternative the next token's FIRST
// set selects, nothing else: no candidate frame, a commit), SINGLE (one alternative: nothing to
// choose), LONGEST (every alternative its Dispatch admits, each in a CANDIDATE frame; the longest
// wins, a tie the one declared first). A RuleLowering spells, for one rule in one engine form, the
// function around the statements, the checkpoint and undo, how an alternative's match is accepted
// (`accept(i)`: a node finished for alternative i, or only `true` when recognizing; the place a
// per-alternative construction by a shape plan would go), the candidate frame and its guard.
/** A candidate of a longest-match list, as its frame reads it. */
export type Cand = {
  i: number; cond: string;                       // the candidate; its steps
  site: Kept<number> | null;                     // its failure memo site (planFailMemo; null: none in this form)
  went: boolean;                                 // it may have read a counted call (StepLowering.went): what it read is counted when it ends
  slash: boolean;                                // it may read a slash (slashReaders.arm): not taken, the demands it made are undone
  won?: number[];                                // a typed form's group (AltShare): the arms of which Step.won names the one to finish; absent: arm i
  ties: boolean; marks: boolean; last: boolean;  // Dispatch.ranked (a tie is won by the one declared earlier: beats), .marked (bestMark), .final
};
/** The list around them: whether a tie is compared (the best one's index `bi` is kept), whether one may be tried after a
 *  winner, whether the best's form is kept (RdRule.altForm). */
export type CandList = { ties: boolean; moves: boolean; forms: boolean };
/** A committed candidate (Commit): undo: its failure is undone to a checkpoint; nullable: it may match no token (then
 *  none is matched). */
export type CommitArm = Pick<Cand, 'i' | 'cond' | 'site' | 'slash' | 'went' | 'won'> & { undo: boolean; nullable: boolean };
/** Whether candidate c, just ended at pos, beats the best so far (B: how the target names the best's end, and equality). */
export const beats = (c: Cand, pos: string, B: { best: string; eq: string }): string => (c.ties ? `(${pos} > ${B.best} || ${pos} ${B.eq} ${B.best} && ${c.i} < bi)` : `${pos} > ${B.best}`);
export const bestMark = (c: Cand): string => (c.marks ? ` bi = ${c.i};` : '');
const candList = (d: Dispatch, forms: boolean): CandList => ({ ties: d.ranked.length > 0, moves: [...dispatchArms(d)].some((i) => !d.final.includes(i)), forms });
const armForm = (f: ArmForm, S: StepLowering, pratt = false): string => (f.k === 'const' ? `${f.v}` : f.k === 'acc' ? S.form.acc : pratt ? S.form.high : S.form.own);
export type RuleLowering = {
  steps: StepLowering;                           // the alternatives' steps
  fn(lines: string[]): string;                   // the rule's function around its statements
  noTokens: string;                              // the token list is empty (RdRule.emptyAlt)
  ind: string;                                   // a statement's indentation
  ifThen(test: string, then: string): string;    // `if test then` (no indentation)
  accept(i: number, form: string | null): string;   // the statement returning alternative i's match; form: the form it sets (RdRule.altForm; null: none, or a unit arm's, set by its call)
  arm?(i: number, form: string | null): string | null;   // PREDICTIVE / SINGLE: alternative i whole, its steps and its match returned (null or absent: ifThen its condition, accept)
  open(clean: boolean): string;                  // PREDICTIVE / SINGLE: the checkpoint at entry (clean: RdRule.clean, only what accept reads)
  peekOrFail: string;                            // PREDICTIVE: buffer the next token; none: no match
  armJoin: string;                               // between PREDICTIVE arms
  fail(clean: boolean, went: boolean): string;                  // undo to the checkpoint; no match (clean: RdRule.clean, nothing to undo)
  openBest(l: CandList): string;                 // LONGEST: the checkpoint and the best so far
  peekOpt: string;                               // LONGEST: buffer the next token (when a guard reads it)
  memo?: boolean;                                // this form keeps the failure memo (planFailMemo)
  cand(c: Cand, form: string | null): string;    // the CANDIDATE frame of an alternative; form: the form kept with it when it is the best (null: none is kept)
  guard(g: Guard, keyed: boolean, stmt: string): string;   // the candidate's statement under its Guard
  dispatch: DispatchLowering;
  closeBest(forms: boolean): string;             // LONGEST: go to the best's end; return it
  // COMMITTED CHOICE (RdRule.altCommit): before the frame, the buffered token's Commit switch.
  commitPeek: string;                            // buffer the next token for the switch and the frame after it
  commitSteps?: StepLowering;                    // the committed alternative's steps, where the switch runs over another receiver than the frame
  guardConds(g: Guard): string[];                // a Guard's tests of the buffered token (in the switch, where it is present)
  committed(conds: string[], body: string): string;   // body when conds hold; then no match
  commit(c: Omit<CommitArm, 'slash'>, form: string | null): string;   // a committed alternative: when its steps match, its match returned (form: as accept's; the demands of one that fails stay: the last demand at an offset decides)
  commitFail: string;                            // no match, from the switch
  commitSw: CommitLowering;
  // RECOGNIZE, THEN BUILD (RdRule.pick; markPicks), a building form's: the frame around the rule's
  // pick function (pickShell); null in a recognize form (its frame builds nothing already);
  // absent, a rule with a pick fails loudly.
  pick?: PickLowering | null;
};
export type PickLowering = {
  // The pick function called: -2 (no pair live) runs `walk`, the frame as before; else the winner's
  // building candidate statement of `cases` (none: -1), then the live frame left (PickFnLowering.live).
  frame(cases: { i: number; stmt: string }[], walk: string): string;
};
// The rule's PICK function (pickShell), over the recognize form's lowering: whether a pair is live
// at the position, and if so the winner of its candidates recognized, leaving the position where
// it found it. One function, so the native frame and the recovery interpreter (enPick) read one
// decision.
export type PickFnLowering = {
  fn(lines: string[]): string;                   // the function around its statements, returning an int
  open: string;                                  // save the position; the winner so far none (-1), its end save; buffer the token (`_ft`)
  live(alts: string[][]): string;                // unless the token is present and one conjunction of `alts` holds: return -2; else a live frame entered (the outermost begins the memo's epoch)
  cand(i: number, cond: string, went: boolean): string;         // candidate i recognized from save: it wins when it ends past the winner so far, or at it and declared earlier; back to save
  close: string;                                 // return the winner
};
// The steps `cond` of an arm, in its target-context accumulator when it is a container (ArmForm 'acc').
function accCond(f: ArmForm | undefined, cond: string, S: StepLowering): string {
  return f?.k === 'acc' && S.builds ? S.accRun(cond, f) : cond;
}
// ── The demand form of a target context (DemandIR), what every printer prints of it ──
// A twin's body: its container arm's steps in the arm's accumulator (the building form's lowering:
// a twin runs only inside reparseFrom, which puts the scratch list and the builder back).
export const demandTwinCond = (t: DemandTwin, S: StepLowering): string => accCond(t.form, conjOf(t.steps, S), S);
// The literal ids of rule r's demand operators (none: the rule has no demand operator).
export function demandLids(r: PrattRule, ids: LexIdPlan, D: DemandIR | undefined): number[] {
  return D ? D.ops.filter((o) => o.rule === r.name).map((o) => lidOf(ids, o.op)) : [];
}
// The facts of alternative i's candidate in form L beside the list's own (its Dispatch); the form it returns with, or keeps.
const altArm = (r: RdRule, ir: ArmFacts, L: RuleLowering, i: number, cond: string, group?: number[]) => ({
  i, cond, ...(L.steps.shaped && group ? { won: group } : {}), site: L.memo ? ir.failMemo.of.get(r.name)?.alt[i] ?? null : null, slash: slashReaders(ir)?.arm(r, i) ?? false, went: (group ?? [i]).some((j) => L.steps.went?.(r.alts[j]!) ?? false),
});
const setForm = (r: RdRule, L: RuleLowering, i: number): string | null => { const f = L.steps.builds ? r.altForm?.[i] : undefined; return f === undefined || f.k === 'unit' ? null : armForm(f, L.steps); };
const keepForm = (r: RdRule, L: RuleLowering, i: number): string | null => (L.steps.builds && r.altForm ? armForm(r.altForm[i]!, L.steps) : null);
const wentIn = (r: RdRule, L: RuleLowering): boolean => r.alts.some((b) => L.steps.went?.(b) ?? false);
/** An rd rule's function in the form `L` spells. */
export function ruleShell(r: RdRule, ir: ArmFacts, ids: LexIdPlan, L: RuleLowering): string {
  if (r.emptyAlt === undefined) return L.fn(ruleBody(r, ir, ids, L));
  // RdRule.emptyAlt: with no token at all, that alternative alone (SINGLE); else the rule's choice.
  const k = r.emptyAlt;
  const empty = [L.open(r.clean), `${L.ind}${L.ifThen(accCond(r.altForm?.[k], armConj(r.alts[k]!, L.steps), L.steps), L.accept(k, setForm(r, L, k)))}`, L.fail(r.clean, wentIn(r, L))];
  return L.fn([`${L.ind}${L.ifThen(L.noTokens, `{\n${empty.join('\n')}\n${L.ind}}`)} else {\n${ruleBody(r, ir, ids, L).join('\n')}\n${L.ind}}`]);
}
// ── A LONGEST list's alternatives that begin alike: the common prefix parsed once ──
// Alternatives a..b of a LONGEST list whose steps begin with the same prefix P are, tried in turn
// from `save`, P then S_a, P then S_b, ...: P is parsed again for each. Printed instead as ONE
// candidate at a's place, P then the LONGEST of the suffixes S_a..S_b (StepLowering.longest: each
// suffix tried from where P ended, the one ending farthest kept, the earliest on a tie). It is the
// same parse (the same node, end, examined extent and failure) where all of these hold, checked
// here for every group (altShares), else the alternatives are printed as before:
// - one P: the members' steps after their (equal) guards begin with steps of equal stepKey. P is a
//   function of the parser's state (position, context word, element-name register): every member
//   tries it from the same state (each candidate's undo restores the position and the child stack;
//   a `ctx` or `mk` step restores what it set), so it matches, ends and examines the same tokens
//   each time, and once is enough. An extent is a maximum over the tokens examined, so examining
//   P's tokens once instead of n times leaves it unchanged; each suffix is tried exactly where and
//   when it was before (after P, when the members' guard admitted the token), so it examines the
//   same tokens and fails or ends at the same place.
// - P consumes a token whenever it matches (its first step is a literal or a token): a member wins
//   only by advancing, and every suffix after P advances the candidate, so `longest` may keep a
//   suffix that matched nothing and the member still advanced, as before.
// - one finish: the members are consecutive in declaration order and in the Dispatch walk (one
//   section and key), none `ranked` or `marked` (no tie is compared by index: every candidate
//   between a and a winning member j is a member), with equal guards and equal forms (altForm);
//   every member's node is the rule's node over P's children and its suffix's, so finishing at a's
//   place builds the same node. A shape's building form (StepLowering.shaped) finishes each arm as
//   its own construction: its suffixes note which one matched (Step.won), and the accept site
//   finishes that arm over the slots P and the suffix left (shapeShares, which refuses a group
//   whose arms do not leave the same slots for P). Built from locals (src/shape/direct-plan.ts), each arm
//   makes its node where its own suffix ends, and none is noted.
// - a markup container's register: a member whose remaining steps are its container (`mk`, which
//   sets the register to the name just matched and restores it after) shares its container's
//   steps with members whose remaining steps never read the register (no `mkTest` outside a nested
//   `mk` that begins with `open`, as markupArmSteps makes every one): those run inside the
//   container instead, with the register set and restored around them, which they cannot observe.
// The interpreter (src/interpreter, the reference) keeps trying each alternative: it is the oracle
// the gates compare these parsers with.
export type AltGroup = { arms: number[]; firsts?: FirstSig[]; fmemos?: (Kept<number> | null)[] };   // firsts: the suffixes' FIRST sets, where no token begins two; fmemos: else each suffix's failure-memo site (planFailMemo)
export type AltShare = { arms: number[]; pre: Step[]; mk: Step[] | null; rests: Step[][]; firsts?: FirstSig[]; fmemos?: (Kept<number> | null)[] };
const readsMk = (steps: readonly Step[]): boolean => steps.some((s) => s.t === 'mkTest'
  || (s.t === 'mk' ? s.steps[0]?.t !== 'mkTest' || s.steps[0].op !== 'open' : readsMk(stepKids(s))));
const commonPrefix = (lists: Step[][]): number => {
  let n = 0;
  while (lists.every((l) => n < l.length && stepKey(l[n]!) === stepKey(lists[0]![n]!))) n++;
  return n;
};
// The factoring of members' step lists, or null where the conditions above do not hold.
function factorAlts(lists: Step[][]): Omit<AltShare, 'arms'> | null {
  const n = commonPrefix(lists);
  if (n === 0 || (lists[0]![0]!.t !== 'lit' && lists[0]![0]!.t !== 'tok')) return null;
  const pre = lists[0]!.slice(0, n), rests = lists.map((l) => l.slice(n));
  let mk: Step[] | null = null, tails = rests;
  const isMk = (r: Step[]) => r.length === 1 && r[0]!.t === 'mk' && !readsMk(r);
  if (rests.some(isMk) && rests.every((r) => isMk(r) || (r.length > 0 && !readsMk(r)))) {
    const inner = rests.map((r) => (isMk(r) ? (r[0] as Step & { t: 'mk' }).steps : [{ t: 'mkTest', op: 'open' } as Step, ...r]));
    const k = commonPrefix(inner);
    mk = inner[0]!.slice(0, k); tails = inner.map((l) => l.slice(k));
  }
  // Worth printing: P holds more than one-token tests (a rule call, a repetition, ...).
  const cheap = (s: Step) => s.t === 'lit' || s.t === 'tok' || s.t === 'mkTest' || s.t === 'adjacent' || s.t === 'ahead' || s.t === 'sameLine';
  if ([...pre, ...(mk ?? [])].every(cheap)) return null;
  return { pre, mk, rests: tails };
}
const shareOf = (r: RdRule, g: AltGroup): AltShare => {
  const f = factorAlts(g.arms.map((i) => guardedSteps(r.altGuard[i]!, r.alts[i]!)));
  if (f === null) throw new Error(`portable: rule ${r.name}'s alternatives ${g.arms.join(', ')} no longer share a prefix`);
  return { ...g, ...f };
};
/** The groups of rule r's LONGEST list printed with their common prefix once (see AltShare). */
export function altShares(r: RdRule): AltShare[] {
  if (r.shares !== undefined) return r.shares.map((g) => shareOf(r, g));
  if (r.predictive || r.alts.length < 2) return [];
  const d = r.altDispatch, out: AltShare[] = [];
  const runs = d.sections.flatMap((sec) => (sec.by === 'rest' ? [sec.arms] : sec.groups.map((g) => g.arms)));
  const ok = (i: number) => i !== r.emptyAlt && !d.ranked.includes(i) && !d.marked.includes(i);
  const same = (i: number, j: number) => JSON.stringify(r.altGuard[i]) === JSON.stringify(r.altGuard[j]) && JSON.stringify(r.altForm?.[i] ?? null) === JSON.stringify(r.altForm?.[j] ?? null);
  for (const arms of runs) {
    for (let s = 0; s < arms.length; s++) {
      if (!ok(arms[s]!)) continue;
      let e = s;
      while (e + 1 < arms.length && arms[e + 1] === arms[e]! + 1 && ok(arms[e + 1]!) && same(arms[s]!, arms[e + 1]!)) e++;
      for (; e > s; e--) {
        const members = arms.slice(s, e + 1);
        const f = factorAlts(members.map((i) => guardedSteps(r.altGuard[i]!, r.alts[i]!)));
        if (f) { out.push({ arms: members, ...f }); s = e; break; }
      }
    }
  }
  return out;
}
/** Rule r's shape form `s` with its groups (AltShare) kept: each member's last step notes its arm (Step.won).
 *  A shape that cannot read a group's common start once is refused. Trying the arms one after the other instead would
 *  read what that start holds once per arm, and once more per arm at each level where it nests in itself (2^depth).
 *  What P does in the shape form is part of its steps' keys: the tags and iteration markers it writes, the records it
 *  takes, the inherited attributes and thread states it sets. So the common prefix is as long as the plain form's
 *  exactly where nothing done in P depends on the arm. */
export function shapeShares(r: RdRule, s: RdRule): RdRule {
  const shares = altShares(r);
  if (shares.length === 0) return s;
  const note = (steps: Step[], arm: number): Step[] => { const x = steps[steps.length - 1]; return x === undefined ? steps : [...steps.slice(0, -1), x.t === 'mk' ? { ...x, steps: note(x.steps, arm) } : { ...x, won: arm }]; };
  const alts = [...s.alts];
  for (const g of shares) {
    const refuse = (why: string): never => { throw new Error(`shape: rule ${r.name}: the arms ${g.arms.map((i) => r.altNames[i]).join(', ')} begin alike, and their common start cannot be read once: ${why}`); };
    if (g.firsts === undefined) refuse('after it one token begins two of them');
    for (const i of g.arms) alts[i] = note(alts[i]!, i);
    const f = factorAlts(g.arms.map((i) => guardedSteps(r.altGuard[i]!, alts[i]!)));
    if (f?.pre.length !== g.pre.length || f.mk?.length !== g.mk?.length) refuse('the shape reads it differently in each (or one of them ends with it)');
  }
  return { ...s, alts };
}
// ── The failure memo (candmemo.algo.ts): which attempts are its sites ──
// A SITE is an attempt whose failure the engine keeps for the parse run, keyed by (site, start, the
// parser's state there): a later try of the same attempt from the same state fails at once, its look extent
// folded. Without it an attempt that fails after a sub-parse, in a construct that is tried again from the
// same token, makes each nesting level parse the rest again (`x = c ? (a = c ? (a = …) : 1) : 1`, the
// arrow arm then the parenthesized one; `await(await(…`, a call without its `)`, left out, and the statement
// around it tried in another way: 2^n).
//
// THE RULE. Work doubles where one token begins two attempts and the text they read holds such a token again. One kept
// attempt on every such cycle is enough: at the next level the second reading of a token ends at the kept failure.
// An attempt can be a site when it can fail after a sub-parse it matched (failsLate).
//   Always, as they lie on most cycles and run on few tokens: a Pratt NUD candidate that
//     calls a rule (also at its end: `x => { … }`), but not one whose only call is its last step
//     (`keyof T`, a JSX element: like a prefix operator it fails where that rule does, whose own attempts are sites),
//     a template, a LONGEST rd list's
//     candidate (an AltShare group is one, its first arm's) and a group's suffix; not a candidate that a Commit runs
//     alone at some token (RdRule.altCommit: a statement's, a declaration's), most candidate runs in real code.
//   The others only on a cycle that those leave whole (`calls`: the attempt around a `?`, a `*` or a led matches
//     without it):
//     a candidate a Commit runs alone, if a choice in it enters one rule that leads back here by two branches
//       (`declare (Decl | Stmt)`: also where that choice is its end);
//     a led, but not where an attempt that an operand ends with is a site and begins at its token: the arguments of
//       `new C(…)` are read before a call's, `new a[…]` before `a[…]`. Never a re-bind led (rbLed keeps its own memo);
//     a led with a RIVAL, another reader the loop goes on to at its token (a led or an operator of its rule, or of a
//       Pratt rule whose operand its rule ends): the type arguments of `a<…>(…)`, of `a<…>` and the comparison
//       `a < …`. An operand's own end does not cover it (only `new C` has one), and it is a site on ANY cycle, not
//       only on one the kept attempts leave whole: a kept attempt ends a second reading only where it FAILED, and
//       here the text inside matches (`{[a<q]:1}` is a type) and the led fails behind it, where the rival reads all
//       of it again. Leds alone: the loop goes on to the rival whatever is around it. For the others the kept attempt
//       still counts as the end of the cycle; where a rival reads a text again that they matched, that is wrong too
//       (OWED: a for head's arms, `for (x[() => { for (…) }] in a)`);
//     the body of `?`, of `*` and of a separated list, if what can follow it, in its rule or around it, may begin
//       alike (`new C(`: a call's arguments);
//     an ordered choice's branch, if a later one, or what follows it, may begin alike (past optional tokens: `a?`
//       before a method's `(` or a property's `:`).
// A NUD candidate is a site wherever it runs, a Commit's run of it alone at a token included (PrattRule.nudCommit): the
// recovery interpreter, which knows no commit, tries the arm as a candidate there, and must take the hits the
// native parse takes.
//
// A candidate's site is its own number; a step's is its steps' (equal steps from one state are one computation: a
// step shared by its structure stays shared). Every printer and the recovery
// interpreter read these ids (one numbering: the memo's keys must agree where interpreted frames
// call native ones). tpl / postTpl: a Pratt rule's template arms; FailMemoPlan.tpl: every template's, by its holes' rule and
// whether its pieces must have a cooked value (tplSite).
type MemoSite = Kept<number> | null;
export type MemoSites = { alt: MemoSite[]; nud: MemoSite[]; led: MemoSite[]; tpl: MemoSite; postTpl: MemoSite };
export type FailMemoPlan = { n: number; of: Map<string, MemoSites>; tpl: Map<string, Kept<number>> };
const tplKey = (hole: string, cooked: boolean): string => `${hole} ${cooked}`;
/** The site of a template whose holes `hole` parses; `cooked`: each piece must have a cooked value. */
export const tplSite = (ir: Pick<ParserIR, 'failMemo'>, hole: string, cooked = false): Kept<number> => {
  const site = ir.failMemo.tpl.get(tplKey(hole, cooked));
  if (site === undefined) throw new Error(`failure memo: a template with holes of ${hole} has no site: a fault of the generator`);
  return site;
};
const callsRule = (s: Step): boolean => s.t === 'rule' || s.t === 'ruleBp' || (s.t === 'tok' && s.hole !== undefined) || stepKids(s).some(callsRule);
const canFail = (s: Step): boolean => (s.t === 'star' || s.t === 'opt' || s.t === 'sep' || s.t === 'cut' || s.t === 'recode' || s.t === 'retag' ? false : s.t === 'seq' || s.t === 'ctx' || s.t === 'mk' ? s.steps.some(canFail) : true);
const failsLate = (steps: readonly Step[]): boolean => {
  let called = false;
  for (const s of steps) {
    if (called && canFail(s)) return true;
    if ((s.t === 'seq' || s.t === 'ctx' || s.t === 'mk') && failsLate(s.steps)) return true;
    if (s.t === 'alt' && s.predictive && s.branches.some(failsLate)) return true;
    called ||= callsRule(s);
  }
  return false;
};
/** The failure memo's sites: every rule's candidates (by name) and their count; the sites inside steps are written on
 *  the steps (Step.fmemo). Called once, by buildIR, after the steps are shared. */
/** Whether a choice in the steps enters one rule (of those `back` names), at its first token, by two branches. */
function twiceEntered(rules: readonly RuleIR[], nullable: (steps: Step[]) => boolean): (steps: readonly Step[], back: (rule: string) => boolean) => boolean {
  const enters = new Map<string, Set<string>>(rules.map((r) => [r.name, new Set([r.name])]));
  const starts = (steps: readonly Step[], into: Set<string>): Set<string> => {
    for (const s of steps) {
      if (s.t === 'rule' || s.t === 'ruleBp') for (const n of enters.get(s.name) ?? []) into.add(n);
      else if (s.t === 'alt') s.branches.forEach((b) => starts(b, into));
      else starts(stepKids(s), into);
      if (!nullable([s])) break;
    }
    return into;
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rules) { const e = enters.get(r.name)!, n = e.size; for (const b of ruleBodies(r)) starts(b, e); grew ||= e.size > n; }
  }
  const twice = (s: Step, back: (rule: string) => boolean): boolean => {
    if (s.t === 'alt' && !s.predictive) {
      const seen = new Set<string>();
      for (const b of s.branches) { const e = starts(b, new Set()); if ([...e].some((n) => seen.has(n) && back(n))) return true; e.forEach((n) => seen.add(n)); }
    }
    return stepKids(s).some((k) => twice(k, back));
  };
  return (steps, back) => steps.some((s) => twice(s, back));
}
/** The rules that end an operand of a Pratt rule: its leds are tried where theirs ended. */
function operandEnds(rules: readonly RuleIR[], nullable: (steps: Step[]) => boolean): Map<string, Set<string>> {
  const last = (steps: readonly Step[], into: Set<string>): void => {
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i]!;
      if (s.t === 'rule' || s.t === 'ruleBp') into.add(s.name);
      else if (s.t === 'alt') s.branches.forEach((b) => last(b, into));
      else last(stepKids(s), into);
      if (!nullable([s])) return;
    }
  };
  const ends = new Map(rules.map((r) => { const e = new Set<string>(); if (r.kind === 'pratt') for (const a of r.nudOrder) if (a.kind !== 'tok' && a.kind !== 'prefix') last(nudSteps(r, a).steps, e); return [r.name, e] as const; }));
  for (let grew = true; grew;) { grew = false; for (const e of ends.values()) for (const n of [...e]) for (const m of ends.get(n) ?? []) if (!e.has(m)) { e.add(m); grew = true; } }
  return ends;
}
export const nudBody = (r: PrattRule, a: NudRef & { index: number }): Step[] => (a.kind === 'bracket' ? r.nudBrackets[a.index]!.steps : a.kind === 'seq' ? r.nudSeqs[a.index]! : r.nudCapped[a.index]!.steps);
/** Whether an arm's only call is its last step: like a prefix operator it fails where the operand does. */
const endsInOnlyCall = (steps: readonly Step[]): boolean => {
  const i = steps.findIndex(callsRule), t = steps[i]?.t;
  return i === steps.length - 1 && (t === 'rule' || t === 'ruleBp' || t === 'opt' || t === 'star');
};
/** What follows a step's own steps: a repetition may go round again. */
export const stepsAfter = (s: Step, rest: Step[]): Step[] => (s.t === 'star' || s.t === 'sep' ? [s, ...rest] : rest);
/** What can begin after each rule: the first tokens of what follows its calls, a Pratt rule's leds and operators (null: not known). */
export function followOf(rules: readonly RuleIR[], F: FirstFacts, after: (s: Step, rest: Step[]) => Step[]): Map<string, FirstSig> {
  type Set2 = { lits: Set<string>; toks: Set<string>; any: boolean };
  const out = new Map<string, Set2>(rules.map((r) => [r.name, { lits: new Set(), toks: new Set(), any: false }]));
  const add = (to: Set2, f: FirstSig): void => { if (f === null) to.any = true; else { f.lits.forEach((x) => to.lits.add(x)); f.toks.forEach((x) => to.toks.add(x)); } };
  const ends: [string, string][] = [];   // (a rule, the rule it ends)
  const walk = (owner: string, steps: readonly Step[], tail: readonly Step[]): void => steps.forEach((s, i) => {
    const rest = [...steps.slice(i + 1), ...tail];
    if ((s.t === 'rule' || s.t === 'ruleBp') && out.has(s.name)) { if (rest.length) add(out.get(s.name)!, F.first(rest)); if (F.nullable(rest)) ends.push([s.name, owner]); }
    if (s.t === 'alt') s.branches.forEach((b) => walk(owner, b, rest)); else walk(owner, stepKids(s), after(s, rest));
  });
  for (const r of rules) {
    for (const b of ruleBodies(r)) walk(r.name, b, []);
    if (r.kind !== 'pratt') continue;
    const o = out.get(r.name)!;
    for (const l of r.leds) add(o, F.first(l.steps));
    [...r.binary.map((b) => b.op), ...r.postfix.map((b) => b.op)].forEach((x) => o.lits.add(x)); r.postfixToks.forEach((k) => o.toks.add(k));
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const [a, b] of ends) { const x = out.get(a)!, y = out.get(b)!, n = x.lits.size + x.toks.size + Number(x.any); y.lits.forEach((l) => x.lits.add(l)); y.toks.forEach((k) => x.toks.add(k)); x.any ||= y.any; grew ||= x.lits.size + x.toks.size + Number(x.any) > n; }
  }
  return new Map([...out].map(([k, x]) => [k, x.any ? null : { lits: [...x.lits], toks: [...x.toks] }]));
}
export type FirstFacts = { first: (steps: Step[]) => FirstSig; apart: (a: FirstSig, b: FirstSig) => boolean; nullable: (steps: Step[]) => boolean };
function planFailMemo(rules: readonly RuleIR[], lookaheads: readonly Alt[], shared: readonly Step[], F: FirstFacts, keep: Keep): FailMemoPlan {
  const twice = twiceEntered(rules, F.nullable), ends = operandEnds(rules, F.nullable);
  let n = 0;
  const of = new Map<string, MemoSites>(), tpls = new Map<string, Kept<number>>(), ids = new Map<string, Kept<number>>();
  const id = (ok: boolean, name: string, steps: readonly Step[]): MemoSite => (ok ? keep('failmemo', n++, { name, steps }) : null);
  const byKey = (m: Map<string, Kept<number>>, key: string, body: Body): Kept<number> => { let k = m.get(key); if (k === undefined) m.set(key, k = keep('failmemo', n++, body)); return k; };
  // A body inside an arm is no site where it reads or writes the state of declared target contexts (assign-targets.ts):
  // the form of the child before it, and the arm's accumulator, which a failure leaves changed, are not in a record's
  // key. A whole arm opens its own accumulator.
  const targets = (st: Step): boolean => st.t === 'assignTarget' || ((st.t === 'rule' || st.t === 'ruleBp') && (st.acc !== undefined || st.dfix !== undefined)) || ((st.t === 'lit' || st.t === 'sep') && st.accSep === true) || stepKids(st).some(targets);
  const late = (owner: string, steps: readonly Step[]) => (failsLate(steps) && !steps.some(targets) ? byKey(ids, stepKey(steps), { name: `a body in ${owner}`, steps, inner: true }) : null);
  // (a template is one computation with its holes' rule; `cooked`: every piece must have a cooked value)
  const tpl = (hole: string | undefined, cooked = false) => (hole === undefined ? null : byKey(tpls, tplKey(hole, cooked), { name: `a template of ${hole}`, steps: [{ t: 'tok', name: '$templateHead', hole }] }));
  // What can begin after a rule (null: not known): the first tokens of what follows its calls, a Pratt rule's leds and operators.
  const follow = followOf(rules, F, stepsAfter);
  // Whether something can go on at the token `body` began at: what follows it, or what is around a rule that ends there.
  const goesOn = (owner: string, body: Step[], rest: Step[]) => !F.apart(F.first(body), F.first(rest)) || (F.nullable(rest) && !F.apart(F.first(body), follow.get(owner) ?? null));
  // The steps by the branches that can fail late: where a predictive choice is all of them, a token of another starts no such failure.
  const lateStarts = (body: Step[]): Step[] => { const c = body[0]; return body.length === 1 && c?.t === 'alt' && c.predictive ? [{ ...c, branches: c.branches.filter(failsLate) }] : body; };
  // Whether the attempt around a repeated or optional body goes on without it, at the token the body began at.
  const again = (body: Step[], rest: Step[]) => F.nullable(rest) || !F.apart(F.first(body), F.first(rest));
  const bodyOf = (s: Step): Step[] | null => (s.t === 'opt' ? s.steps : s.t === 'star' ? [s.step] : s.t === 'sep' ? [s.elem] : null);
  // The steps past the optional tokens they begin with (`a?` before a method's `(`): what a branch that fails late read
  // twice begins after them.
  const pastOpts = (steps: Step[]): Step[] => { const i = steps.findIndex((s) => callsRule(s) || !F.nullable([s])); return i < 0 ? [] : steps.slice(i); };
  // Whether a later branch, or what follows it, can go on at the token branch j began at.
  const otherWay = (owner: string, s: Step & { t: 'alt' }, j: number, rest: Step[]): boolean => !s.predictive && s.or === undefined && s.branches.some((c, k) => k > j && [[...c, ...rest], pastOpts([...c, ...rest])].some((x) => goesOn(owner, pastOpts(s.branches[j]!), x)));
  // The attempts that are always sites, and the calls whose failure is not a kept one of theirs (THE RULE).
  const always = new Set<readonly Step[]>(), groupOf = new Map<RdRule, Map<number, AltShare>>(), aloneIn = new Map<RdRule, Set<number>>();
  for (const r of rules) {
    if (r.kind === 'pratt') { for (const a of r.nudOrder) if (a.kind !== 'tok' && a.kind !== 'prefix' && nudBody(r, a).some(callsRule) && !endsInOnlyCall(nudBody(r, a))) always.add(nudBody(r, a)); continue; }
    const longest = !r.predictive && r.alts.length > 1;
    groupOf.set(r, new Map((longest ? altShares(r) : []).flatMap((g) => g.arms.map((i) => [i, g] as const))));
    aloneIn.set(r, new Set(r.altCommit === undefined ? [] : [...r.altCommit.lid, ...r.altCommit.kid].flatMap((c) => (c.act === null || c.act === 'frame' ? [] : commitArms(c.act)))));
    // (a group's members are sites together: printed as one candidate, its first arm's id)
    if (longest) r.alts.forEach((b, i) => { const arms = groupOf.get(r)!.get(i)?.arms ?? [i]; if (!arms.some((j) => aloneIn.get(r)!.has(j)) && arms.some((j) => failsLate(guardedSteps(r.altGuard[j]!, r.alts[j]!)))) always.add(b); });
  }
  // The rules the steps call. In a kept attempt (`kept`) only those a failure in which can leave it matching: a call in
  // a body it goes on without; a Pratt rule at its end (which ends before a led that failed); and what an rd rule at its
  // end lets pass likewise (`owner`: the rule the steps are of).
  const calls = (owner: string, steps: readonly Step[], tail: readonly Step[], kept: boolean, into: Set<string>, seen = new Set<string>()): Set<string> => {
    const call = (name: string, rest: Step[]): void => {
      const r = rules.find((x) => x.name === name);
      if (!kept || (r?.kind === 'pratt' && F.nullable(rest))) into.add(name);
      else if (r !== undefined && F.nullable(rest) && !seen.has(name)) { seen.add(name); for (const b of ruleBodies(r)) calls(name, b, [], true, into, seen); }
    };
    steps.forEach((s, i) => {
      const rest = [...steps.slice(i + 1), ...tail], body = bodyOf(s);
      if (s.t === 'rule' || s.t === 'ruleBp') call(s.name, rest);
      else if (s.t === 'tok' && s.hole !== undefined && !kept) into.add(s.hole);
      else if (body !== null) {
        const free = again(body, rest);
        if (kept && free) into.add(owner);
        calls(owner, body, stepsAfter(s, rest), kept && !free, into, seen);
      } else if (s.t === 'alt') s.branches.forEach((b, j) => { const free = !s.predictive && s.or === undefined && s.branches.some((c, k) => k > j && F.nullable([...c, ...rest])); if (kept && free) into.add(owner); calls(owner, b, rest, kept && !free, into, seen); });
      else calls(owner, stepKids(s), rest, kept, into, seen);
    });
    return into;
  };
  const loose = new Map(rules.map((r) => {
    const into = new Set<string>(r.kind === 'pratt' ? [r.name] : []);   // (its operators' operands)
    for (const b of ruleBodies(r)) calls(r.name, b, [], always.has(b), into);
    return [r.name, into] as const;
  }));
  for (let grew = true; grew;) { grew = false; for (const e of loose.values()) for (const n of [...e]) for (const m of loose.get(n) ?? []) if (!e.has(m)) { e.add(m); grew = true; } }
  // The same without regard to the kept attempts: what the steps can read at all.
  const all = new Map(rules.map((r) => { const into = new Set<string>(r.kind === 'pratt' ? [r.name] : []); for (const b of ruleBodies(r)) calls(r.name, b, [], false, into); return [r.name, into] as const; }));
  for (let grew = true; grew;) { grew = false; for (const e of all.values()) for (const n of [...e]) for (const m of all.get(n) ?? []) if (!e.has(m)) { e.add(m); grew = true; } }
  const leadsBack = (owner: string, body: readonly Step[]): boolean => [...calls(owner, body, [], false, new Set())].some((c) => c === owner || all.get(c)?.has(owner));
  const cycles = (owner: string, body: readonly Step[]): boolean => [...calls(owner, body, [], false, new Set())].some((c) => c === owner || loose.get(c)?.has(owner));
  // First the places, then the steps: equal steps are one computation, and a shared one is printed once, so a step is
  // a site everywhere if it is one in any list.
  const endsWith = new Map(rules.flatMap((r) => (r.kind === 'pratt' ? [[r.name, new Set<string>()] as const] : [])));   // the literals a site at an operand's end begins with
  const at = new Map<string, { one: MemoSite; many: MemoSite[] }>();
  const want = (owner: string, steps: readonly Step[], tail: readonly Step[]): void => steps.forEach((s, i) => {
    const rest = [...steps.slice(i + 1), ...tail];
    const body = bodyOf(s), one = s.t === 'tok' ? tpl(s.hole) : body !== null && goesOn(owner, lateStarts(body), rest) && cycles(owner, body) ? late(owner, body) : null;
    const many = s.t !== 'alt' ? [] : s.branches.map((b, j) => (otherWay(owner, s, j, rest) && cycles(owner, b) ? late(owner, b) : null));
    if (F.nullable(rest)) for (const b of [...(one !== null && body !== null ? [body] : []), ...(s.t === 'alt' ? s.branches.filter((_, j) => many[j] !== null) : [])]) F.first(b)?.lits.forEach((l) => endsWith.get(owner)?.add(l));
    if (one !== null || many.some((x) => x !== null)) {
      const k = stepKey([s]), had = at.get(k);
      at.set(k, { one: had?.one ?? one, many: many.map((x, j) => had?.many[j] ?? x) });
    }
    if (s.t === 'alt') s.branches.forEach((b) => want(owner, b, rest));
    else want(owner, stepKids(s), stepsAfter(s, rest));
  });
  const mark = (s: Step): void => {
    const x = at.get(stepKey([s]));
    if (x !== undefined && x.one !== null) s.fmemo = x.one;
    if (x !== undefined && s.t === 'alt' && x.many.some((y) => y !== null)) s.fmemos = x.many;
    stepKids(s).forEach(mark);
  };
  for (const r of rules) {
    if (r.kind === 'rd') {
      const longest = !r.predictive && r.alts.length > 1;
      const alt = r.alts.map((b, i) => {
        if (!longest) return null;
        const arms = groupOf.get(r)!.get(i)?.arms ?? [i], bodies = arms.map((j) => guardedSteps(r.altGuard[j]!, r.alts[j]!));
        return id(always.has(b) || bodies.some((x) => twice(x, (n) => n === r.name || loose.get(n)!.has(r.name)) && cycles(r.name, x)), `${r.name}.${r.altNames[i]}`, [{ t: 'alt', branches: arms.map((j) => r.alts[j]!) }]);
      });
      of.set(r.name, { alt, nud: [], led: [], tpl: null, postTpl: null });
      continue;
    }
    const nud = r.nudOrder.map((a) => (a.kind === 'tok' || a.kind === 'prefix' ? null : id(always.has(nudBody(r, a)), `${r.name}.${r.nudNames[r.nudOrder.indexOf(a)]}`, nudBody(r, a))));
    const led: MemoSite[] = [];
    of.set(r.name, { alt: [], nud, led, tpl: tpl(r.nudTplHole, r.nudTplCooked !== undefined), postTpl: tpl(r.postfixTplHole) });
    if (r.nudTplHole !== undefined) tpl(r.nudTplHole);   // (a cooked reference recovers as a plain one)
  }
  for (const r of rules) {
    for (const g of r.kind === 'rd' && r.shares !== undefined ? r.shares : []) if (g.firsts === undefined) {
      const m = shareOf(r as RdRule, g).rests.map((b) => late(r.name, b));
      if (m.some((x) => x !== null)) g.fmemos = m;
    }
    for (const b of ruleBodies(r)) want(r.name, b, []);
  }
  // Whether the loop goes on to another reader at the token led i of r begins with (THE RULE: a rival).
  const begins = (g: PrattRule, x: string, but = -1): boolean => g.leds.some((l, j) => j !== but && l.first === x) || g.binary.some((b) => b.op === x);
  const rival = (r: PrattRule, i: number): boolean => begins(r, r.leds[i]!.first, i) || rules.some((g) => g.kind === 'pratt' && g !== r && ends.get(g.name)!.has(r.name) && begins(g, r.leds[i]!.first));
  // A led after what an operand of its rule can end with: the inner rules' first.
  const leds = (r: PrattRule, open: Set<string>): MemoSite[] => {
    const m = of.get(r.name)!;
    if (m.led.length || open.has(r.name)) return m.led;
    const inner = rules.filter((g): g is PrattRule => g.kind === 'pratt' && g !== r && ends.get(r.name)!.has(g.name));
    const held = new Set([r, ...inner].flatMap((g) => [...endsWith.get(g.name)!]));
    for (const g of inner) leds(g, new Set([...open, r.name])).forEach((k, i) => { if (k !== null) held.add(g.leds[i]!.first); });
    r.leds.forEach((b, i) => m.led.push(id((r.ledRebind[i] ?? null) === null && failsLate(b.steps) && (rival(r, i) ? leadsBack(r.name, b.steps) : !held.has(b.first) && cycles(r.name, b.steps)), `${r.name}.${r.ledNames[i]}`, b.steps)));
    return m.led;
  };
  for (const r of rules) if (r.kind === 'pratt') leds(r, new Set());
  for (const r of rules) {
    for (const b of ruleBodies(r)) b.forEach(mark);
    for (const c of r.kind === 'pratt' ? r.nudCut ?? [] : []) if (c.run !== undefined) mark(c.run);
  }
  shared.forEach(mark);
  // (a template that is only looked at is read by its building form too, which is a site)
  const looked = (s: Step): void => { if (s.t === 'tok' && s.hole !== undefined) s.fmemo = tpl(s.hole)!; stepKids(s).forEach(looked); };
  lookaheads.forEach((b) => b.forEach(looked));
  return { n, of, tpl: tpls };
}
/** A SHARED START: two leds one after the other in the loop that begin with the same steps, one of them a rule call (`a<…>(…)`
 *  and `a<…>`): where the first fails inside that start, the second fails there too and is not tried (candmemo.algo.ts
 *  cfmRetry). THE CONDITION, what makes the second run the same computation:
 *  - the steps are the same by structure (stepKey): the same rules at the same levels, in the same context words (a `ctx`
 *    step is part of the key: `<` inCtx(sep(T)) is another start than `<` sep(T)), the same literals, which decide how a
 *    composite token is split (`>` of a `>>`), the same lookaheads;
 *  - no step of it is a commit point (`cut`: its failure is the choice's) or reads or writes a declared target's state (its
 *    accumulator is left changed by a failure), and neither led is a re-bind (rbLed runs its steps in another order);
 *  - the state is the same at run time: the position, the context word and the element-name register are put back by the
 *    steps that set them; the slash forms' demands are not (a led has no mark), so a first try that left one is
 *    no answer for the second (cfmRetry compares the log's length).
 *  Returned: per led the length of the start it shares with the led before it, the first of its literal (a third led is
 *  tried: what the second, not tried, would have shared with it is not known). */
const ledBefore = (r: PrattRule, i: number): number => r.leds.map((l, j) => (j < i && l.first === r.leds[i]!.first ? j : -1)).reduce((a, b) => Math.max(a, b), -1);
export function ledStarts(r: PrattRule): number[] {
  const never = (s: Step): boolean => s.t === 'cut' || s.t === 'assignTarget' || ((s.t === 'rule' || s.t === 'ruleBp') && (s.acc !== undefined || s.dfix !== undefined)) || ((s.t === 'lit' || s.t === 'sep') && s.accSep === true) || stepKids(s).some(never);
  return r.leds.map((b, i) => {
    const a = ledBefore(r, i);
    if (a < 0 || ledBefore(r, a) >= 0 || (r.ledRebind[a] ?? null) !== null || (r.ledRebind[i] ?? null) !== null) return 0;
    let n = commonPrefix([r.leds[a]!.steps, b.steps]);
    const cut = b.steps.findIndex(never);
    if (cut >= 0) n = Math.min(n, cut);
    return b.steps.slice(0, n).some(callsRule) && n < r.leds[a]!.steps.length ? n : 0;
  });
}
/** The suffixes of a group where no token begins two of them: the one the next token begins (its failure is the candidate's, which undoes it). */
const suffixStep = (g: AltShare): Step => ({ t: 'alt', branches: g.rests, firsts: g.firsts!, predictive: true, clean: g.rests.map(() => true) });
/** Such a group as one arm's steps: P, then the suffix, inside the container when P ends in one. */
export const groupSteps = (g: AltShare): Step[] => [...g.pre, ...(g.mk === null ? [suffixStep(g)] : [{ t: 'mk', steps: [...g.mk, suffixStep(g)] } as Step])];
// A group's candidate condition: P, then the longest of the suffixes (inside the container when P ends in one):
// where no token begins two of them, the one the next token begins.
function shareCond(g: AltShare, S: StepLowering): string {
  const I = S.inner();
  const longest = g.firsts !== undefined ? stepExpr(suffixStep(g), S)
    : S.inPlace('alt', I.longest(g.rests.map((b, i) => kept(g.fmemos?.[i], conjOf(b, I), I)), g.rests.map((b) => I.went?.(b) ?? false)));
  const tail = g.mk === null ? longest : S.inPlace('ctx', S.mk([...g.mk.map((x) => stepExpr(x, S)), longest].join(' && ')));
  return [...g.pre.map((x) => stepExpr(x, S)), tail].join(' && ');
}
function ruleBody(r: RdRule, ir: ArmFacts, ids: LexIdPlan, L: RuleLowering): string[] {
  // A container arm of a target context (RdRule.altForm) runs its steps inside its accumulator.
  const condAt = (i: number, steps: Step[], S = L.steps) => accCond(r.altForm?.[i], armConj(steps, S), S);
  const whole = (i: number, steps: Step[]): string => L.arm?.(i, setForm(r, L, i)) ?? L.ifThen(condAt(i, steps), L.accept(i, setForm(r, L, i)));
  if (r.predictive) {
    const arm = (steps: Step[], i: number) => `${L.ind}${i === 0 ? '' : 'else '}${L.ifThen(firstTest(r.altFirst[i] ?? null, L.steps, false), `{ ${whole(i, steps)} }`)}`;
    return [L.open(r.clean), L.peekOrFail, r.alts.map(arm).join(L.armJoin), L.fail(r.clean, wentIn(r, L))];
  }
  if (r.alts.length === 1) return [L.open(r.clean), `${L.ind}${whole(0, r.alts[0]!)}`, L.fail(r.clean, wentIn(r, L))];
  // The groups sharing a prefix (AltShare): one candidate at the first member's place, the other
  // members left out of the walk (the Dispatch of what is left: the same order, ranks and ends).
  const shares = altShares(r), dispatch = r.altDispatch, commit = r.altCommit;
  const shareAt = new Map(shares.map((g) => [g.arms[0]!, g]));
  const gone = new Set(shares.flatMap((g) => g.arms.slice(1)));
  const d = gone.size === 0 ? dispatch : dispatchFrom(dispatch.sections.flatMap((sec): DispatchSection[] => (sec.by === 'rest'
    ? [{ by: 'rest', arms: sec.arms.filter((i) => !gone.has(i)) }]
    : [{ by: sec.by, groups: sec.groups.map((g) => ({ key: g.key, arms: g.arms.filter((i) => !gone.has(i)) })) }])));
  const armCond = (i: number) => { const g = shareAt.get(i); return g ? accCond(r.altForm?.[i], shareCond(g, L.steps), L.steps) : condAt(i, guardedSteps(r.altGuard[i]!, r.alts[i]!)); };
  const arm = (i: number, keyed: boolean) => L.guard(frameGuard(r.altGuard[i]!, commit, i), keyed, L.cand({ ...altArm(r, ir, L, i, armCond(i), shareAt.get(i)?.arms), ties: d.ranked.includes(i), marks: d.marked.includes(i), last: d.final.includes(i) }, keepForm(r, L, i)));
  const needPeek = r.altGuard.some((g) => g !== null);
  const walk = dispatchWalk(d, ids, arm, L.dispatch, true);
  const list = candList(d, L.steps.builds && !!r.altForm);
  const frame = [r.pick !== undefined && L.pick !== null ? pickFrame(r, ir, L, walk) : walk, L.closeBest(list.forms)];
  if (commit === undefined) return [L.openBest(list), ...(needPeek ? [L.peekOpt] : []), ...frame];
  const S = L.commitSteps ?? L.steps;
  const tests = (t: CommitTest) => L.guardConds(commitGuard(r.altGuard[t.arm]!, t));
  const cond = (a: CommitAct): string => (a.arms === undefined ? condAt(a.arm, guardedSteps(r.altGuard[a.arm]!, r.alts[a.arm]!), S)
    : accCond(r.altForm?.[a.arm], shareCond(shares.find((g) => g.arms[0] === a.arm)!, S), S));
  const run = (a: CommitAct) => L.commit({ ...altArm(r, ir, L, a.arm, cond(a), a.arms), undo: !a.clean || a.nullable, nullable: a.nullable }, setForm(r, L, a.arm));
  const act = (a: CommitAct | null): string => {
    if (a === null) return L.commitFail;
    const units = [a, ...(a.or ?? [])], last = units.pop()!;
    const end = L.committed(tests(last), run(last));
    return units.length === 0 ? end : `{ ${units.map((u) => { const b = run(u); return L.ifThen(tests(u).join(' && '), b.startsWith('{') ? b : `{ ${b} }`); }).join('\n')}\n${end} }`;
  };
  // A frame left with no candidate (the switch decides every key it could reach) matches nothing.
  const rest = dispatchArms(d).size === 0 ? [`${L.ind}${L.commitFail}`] : [L.openBest(list), ...frame];
  return [L.commitPeek, L.dispatch.nil(commitWalk(commit, ids, act, tests, L.commitSw)), ...rest];
}

// A LONGEST frame with RdRule.pick (see markPicks): the pick function's winner built alone, or
// (no pair live) `walk`, as before.
function pickFrame(r: RdRule, ir: ArmFacts, L: RuleLowering, walk: string): string {
  if (!L.pick) throw new Error(`portable: rule ${r.name} recognizes, then builds (RdRule.pick), and this target does not print that`);
  // The winner is the one candidate built: none is tried after it and none before it, so no tie is compared.
  const cases = [...dispatchArms(pickDispatch(r))].sort((x, y) => x - y).map((i) => ({ i,
    stmt: L.cand({ ...altArm(r, ir, L, i, accCond(r.altForm?.[i], armConj(guardedSteps(r.altGuard[i]!, r.alts[i]!), L.steps), L.steps)), ties: false, marks: false, last: true }, keepForm(r, L, i)) }));
  return L.pick.frame(cases, walk);
}
// The candidates a live pair leaves in the frame (RdRule.pickArms).
function pickDispatch(r: RdRule): Dispatch {
  const admits = (i: number): boolean => r.pickArms!.includes(i);
  const sections = r.altDispatch.sections.flatMap((sec): DispatchSection[] => {
    if (sec.by === 'rest') { const arms = sec.arms.filter(admits); return arms.length ? [{ by: 'rest', arms }] : []; }
    const groups = sec.groups.map((g) => ({ key: g.key, arms: g.arms.filter(admits) })).filter((g) => g.arms.length > 0);
    return groups.length ? [{ by: sec.by, groups }] : [];
  });
  return dispatchFrom(sections);
}
/** Rule r's pick function (RdRule.pick), over its recognize form's lowering `L`. */
export function pickShell(r: RdRule, ids: LexIdPlan, L: Pick<RuleLowering, 'steps' | 'guard' | 'dispatch' | 'guardConds'>, P: PickFnLowering): string {
  const alts = r.pick!.map((p) => [...(p.first ? L.guardConds({ first: p.first, second: null, lead: [], skip: 0 }) : []), ...L.guardConds(r.altGuard[p.i]!), ...L.guardConds(r.altGuard[p.j]!)]);
  const recognize = dispatchWalk(pickDispatch(r), ids, (i, keyed) => L.guard(r.altGuard[i]!, keyed, P.cand(i, accCond(r.altForm?.[i], armConj(guardedSteps(r.altGuard[i]!, r.alts[i]!), L.steps), L.steps), L.steps.went?.(r.alts[i]!) ?? false)), L.dispatch, true);
  return P.fn([P.open, P.live(alts), recognize, P.close]);
}

// ── The committed choice: one walk over a Commit, rendered by every target ──
// A CommitLowering spells a switch on the buffered token's literal or kind (each case: its keys
// and its statement, '' for one that goes on to the frame; `dflt`: every other key's statements),
// and the run-time tests: `ifAll` (stmt under conds) and `notAll` (the negation of a conjunction).
// A commit's statement and the failure always return; `picked` runs only commits.
// A commit that several cases share (one arm, the same run-time tests, under different `unless`
// sets) is printed once: those cases `pick` its number (from 1; `pickDecl` declares the variable,
// 0: none picked) and `picked` runs the one picked after the switch.
export type CommitLowering = {
  sw(by: 'lid' | 'kid', cases: { keys: string[]; stmt: string; ends: boolean }[], dflt: string): string;   // ends: the statement always returns
  ifAll(conds: string[], stmt: string): string;
  notAll(conds: string[]): string;
  pickDecl: string;
  pick(n: number): string;
  picked(cases: { n: number; stmt: string }[]): string;
};
/** The statements of `s` when it is one block `{ … }` (its first brace closes at its end), else
 *  null: for a printer that puts a block's statements into the block around it. A brace inside a
 *  double-quoted string is text; the printers spell no other literal that can hold one. */
export function blockBody(s: string): string | null {
  if (!s.startsWith('{ ') || !s.endsWith(' }')) return null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; }
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0 && i < s.length - 1) return null;
  }
  return depth === 0 ? s.slice(2, -2) : null;
}
/** The tests a run still makes of a candidate's Guard at a key (CommitTest). A path is tested only at a
 *  literal of its `when` (commitOf's whenAt), so there that is known; and the second set is not tested
 *  before a path that admits none but its tokens there. */
export const commitGuard = (g: Guard, t: CommitTest): Guard =>
  (g === null ? null : { first: t.first ? g.first : null, second: t.paths?.some((k) => pathWithin(g.paths![k]!.path, g.second)) ? null : g.second, lead: t.lead.map((k) => g.lead[k]!), skip: g.skip, ...(t.pairs ? { pairs: t.pairs.map((k) => g.pairs![k]!) } : {}), ...(t.paths ? { paths: t.paths.map((k) => ({ when: null, path: g.paths![k]!.path })) } : {}) });
/** A candidate's Guard in the frame a Commit's switch leads to: without the paths the switch has tested
 *  there (at each literal of the path's `when`, it goes to the frame only where this candidate admits the token). */
const frameGuard = (g: Guard, c: Commit | undefined, i: number): Guard => {
  const tested = (l: string) => { const a = c?.lid.find((x) => x.keys.includes(l))?.act; return a != null && a !== 'frame' && a.unless.length === 1 && a.unless[0]!.arm === i; };
  if (!g?.paths) return g;
  const { paths, ...rest } = g, left = paths.filter((x) => x.when === null || !x.when.lits.every(tested));
  return left.length ? { ...rest, paths: left } : rest;
};
/** A Commit's switch: act(a) commits (or, null, fails); tests(t) are a candidate's run-time tests,
 *  each `unless` candidate's refusal a condition of its commit. */
// A commit by what it runs (its arm and its own tests): the cases that run the same are one printing.
const commitWhat = (a: CommitAct) => JSON.stringify({ ...a, unless: undefined });
/** The arms a commit runs: its own, its group's (arms), its other units' (or). */
export const commitArms = (a: CommitAct): number[] => [...(a.arms ?? [a.arm]), ...(a.or ?? []).flatMap(commitArms)];
/** Every commit of a Commit's switch, its other units included. */
export const commitsIn = (c: Commit): CommitAct[] => [...c.lid, ...c.kid].flatMap((x) => (x.act === null || x.act === 'frame' ? [] : [x.act, ...(x.act.or ?? [])]));
/** The commits a Commit's switch prints, once each (commitWalk): the arms whose steps it prints. */
export function commitPrinted(c: Commit): CommitAct[] {
  const out = new Map<string, CommitAct>();
  for (const x of [...c.lid, ...c.kid]) if (x.act !== null && x.act !== 'frame' && !out.has(commitWhat(x.act))) out.set(commitWhat(x.act), x.act);
  return [...out.values()];
}
export function commitWalk(c: Commit, ids: LexIdPlan, act: (a: CommitAct | null) => string, tests: (t: CommitTest) => string[], C: CommitLowering): string {
  // Each case as it prints: its `unless` conditions and its commit's statement ('' for the frame,
  // the failure for null). Commits are decided per arm, but what a target prints for two arms can
  // be the same text (a token arm's leaf is the buffered token's, whatever its kind): cases of a
  // section that print the same are one case, and a statement more than one case prints is picked.
  const body = new Map<string, string>();
  const bodyOf = (a: CommitAct): string => { const w = commitWhat(a); let s = body.get(w); if (s === undefined) { s = act(a); body.set(w, s); } return s; };
  const conds = (a: CommitAct): string[] => a.unless.map((u) => {
    const t = tests(u);
    if (t.length === 0) throw new Error('commitWalk: an unless candidate has no run-time test');
    return C.notAll(t);
  });
  const id = (by: 'lid' | 'kid', k: string): string => {
    const n = by === 'lid' ? lidOf(ids, k) : kidOf(ids, k);
    if (n === 0 && !(by === 'kid' && k === '')) throw new Error(`commitWalk: ${by} key ${JSON.stringify(k)} has no id`);
    return String(n);
  };
  type Printed = { keys: string[]; cond: string[]; stmt: string; commits: boolean };
  const printed = (by: 'lid' | 'kid', cs: CommitCase[]): Printed[] => {
    const out = new Map<string, Printed>();
    for (const x of cs) {
      const p: Printed = x.act === 'frame' ? { keys: [], cond: [], stmt: '', commits: false }
        : x.act === null ? { keys: [], cond: [], stmt: act(null), commits: false }
        : { keys: [], cond: conds(x.act), stmt: bodyOf(x.act), commits: true };
      const k = JSON.stringify([p.cond, p.stmt, p.commits]);
      const q = out.get(k) ?? p;
      out.set(k, q);
      q.keys.push(...x.keys.map((key) => id(by, key)));
    }
    return [...out.values()];
  };
  const lid = printed('lid', c.lid), kid = printed('kid', c.kid);
  const uses = new Map<string, number>();
  for (const p of [...lid, ...kid]) if (p.commits) uses.set(p.stmt, (uses.get(p.stmt) ?? 0) + 1);
  const shared = [...uses].filter(([, n]) => n > 1).map(([s]) => s);
  const cases = (ps: Printed[]) => ps.map((p) => {
    const n = p.commits ? shared.indexOf(p.stmt) + 1 : 0;
    return { keys: p.keys, stmt: p.commits ? C.ifAll(p.cond, n > 0 ? C.pick(n) : p.stmt) : p.stmt, ends: p.commits ? p.cond.length === 0 && n === 0 : p.stmt !== '' };
  });
  const kidSw = kid.length ? C.sw('kid', cases(kid), '') : '';
  const sw = lid.length ? C.sw('lid', cases(lid), kidSw) : kidSw;
  if (shared.length === 0) return sw;
  return [C.pickDecl, sw, C.picked(shared.map((stmt, k) => ({ n: k + 1, stmt })))].join('\n');
}

// ── The Pratt shell: how a Pratt rule's functions run, decided once ──
// Three functions: the entry, `bp` (a NUD,
// then the LED loop at a minimum binding power) and `nud` (every NUD arm the rule's Dispatch
// admits, each a longest-match candidate). The LED loop tries, in order: the led groups (the leds
// by their connector's lid, each arm under its guard; a group whose arms all failed ends the loop
// when prattLedExits says no later check can take its token), the postfix tokens (by kid; then an
// interpolated template), the postfix operator, the binary operator. A PrattLowering spells, for
// one rule in one engine form, each piece. Where a match becomes a value (the place a shape plan's
// per-arm `construct` goes): nudLeaf / nudTpl / nudSeq / nudPrefix (a NUD arm's node), led (a
// led's node over the left operand), postfixToks / postfixTpl / postfixOp / binary (an operator
// node over it); and `leftDone`: the left operand the loop leaves, once nothing continues it.
export type LedGuardLowering = {
  tailOpen: string;                              // no postfix closed the access tail
  lbpAbove(lbp: number): string;                 // the led's precedence gate: lbp > minBp
  sameLine: string;                              // the connector is on the operand's line
  notLeftLeaf(words: string[]): string;          // the left node's head-leaf text is none of words
  when(mask: number, val: number): string;       // a gated led: the context word in force passes (word & mask) === val
  ifAll(parts: string[]): string;                // the `if` before the led's block ('' when nothing gates it)
};
/** What a NUD arm's node leaves in the engine's state: its form; the access tail closed; the capped flag: never
 *  ('false'), always (a capExpr arm: an assignment-level arrow) or (capKept) as the arm's trailing self operand left it. */
export type NudState = { form: string; tail: boolean; capped: string; capKept: boolean };
export type NudCand = Cand & NudState;
export type PrattLowering = {
  steps: StepLowering;                           // the arms' steps
  bare: StepLowering;                            // a re-bind's steps: in the plain forms, also in a recording form (what ran under a cap that is taken back, or read the list as if it ended there, leaves no rows)
  ifAll(conds: string[], stmt: string): string;  // `if conds then stmt` as one statement (stmt alone when none)
  kidIs(kid: number): string;                    // the buffered token's kind is kid
  lidIs(lid: number): string;                    // the buffered token's literal is lid
  capBelow(bp: number): string;                  // minBp < bp: a capped arm is a candidate
  nudGuard(g: Guard, keyed: boolean): string[];  // the conditions of a NUD candidate's Guard on the buffered token (keyed: its Dispatch key tested the first token)
  capped: string;                                // the engine's capped flag
  best: { best: string; eq: string };            // the best's end and equality (beats)
  reachable(open: number, close: number): string;   // a bounded arm (PrattRule.nudBracketClose) can still win: nothing has matched, or the bracket at the frame's start does not close before the best so far ends (the cursor's closesBefore: it reads only tokens the best examined)
  leafEnd: string;                               // where a one-token arm ends
  nudLeaf(c: NudCand): string;                   // a token arm (after its tests): its node as the best
  nudTpl(c: NudCand, hole: string, cooked: boolean, word: { keep: number; set: number } | null): string;  // a token arm's interpolated template, whose holes `hole` parses (cooked: each piece must have a cooked value, PrattRule.nudTplCooked), matched in the word `(word & keep) | set` (PrattRule.nudTplCtx; null: the word in force)
  tplCooked: string;                             // the buffered token, a template without substitutions, has a cooked value (else it is recorded as the farthest such failure)
  nudSeq(c: NudCand): string;                    // the CANDIDATE frame of a sequence arm
  // A COMMIT POINT's arm (PrattRule.nudCut), first at its key: as nudSeq, with the engine's cut flag
  // cleared before the arm and read after (the one it found put back). Set: the arm is the choice, as
  // commitSeq's (its match returned at once, its failure the NUD's failure, not kept by the
  // failure memo: cfmEndCut); clear: nudSeq's candidate.
  nudCut(c: NudCand): string;
  // The prefix-operator arm, a candidate or (commit) the arm the commit switch chose: the operator's leaf, the
  // operand at its rbp; an operand that parses but is not the target the operator requires fails the whole Pratt
  // call, whatever another arm matched.
  prefix(c: NudCand, commit: boolean): string;
  prefixForm: string;                            // that operator's form (prattOpTables)
  dispatch: DispatchLowering;
  led: LedGuardLowering;
  ledArm(i: number, cond: string, form: number, closesTail: boolean, exit: boolean, clean: boolean, capsFromTail: boolean, site: Kept<number> | null, went: boolean): string;  // led i's block: its node over the left operand, else undone (and the loop left when exit; clean: PrattRule.ledClean, no builder checkpoint); capsFromTail: PrattRule.ledCapsFromTail (matched with the capped flag set, the node returns at once, still capped, with form: as `binary`)
  // Two leds with a shared start (PrattRule.ledAlike): what declares the log's length before the first (guarded: -1 until
  // its guards let it run), what notes it where they do, and the test before the second (candmemo.algo.ts cfmRetry).
  alike: { open(guarded: boolean): string; note: string; retry: string };
  // The call of a led's re-bind (PrattRule.ledRebind): the runtime's one led-with-re-bind function
  // (rebind-family.ts rbLed; its spelling per target, rebindBrackets its bracket ids), the led's
  // condition: the connector, then the call (`open && rbLed(...)`; the connector inline kept the
  // Pratt loop's code as before for the leds without a `?`). open, operand, sep, rest are the
  // led's steps as conditions in the inner lowering (the connector, a single test, the self
  // operand, L2, the rest), sepLid is L2's literal id.
  rebind(p: { open: string; operand: string; sep: string; rest: string; sepLid: number }): string;
  // The buffered token's operator row (prattOpRow) as `row`: the loop's one table load, after
  // bpOpen; the led switch, postfixOp and binary read it.
  opRow: string;
  // the led groups, by the row's dense led index (idx = row >> OP_ROW.ledShift, 1..k; key: the group's lid;
  // leaves: the last arm is unconditional and leaves the loop, so nothing follows the arms)
  ledSwitch(cases: { key: number; idx: number; arms: string[]; leaves: boolean }[]): string;
  postfixToks(kids: number[]): string;           // the postfix tokens, by the token's kid
  postfixTpl(hole: string, site: Kept<number>): string;              // the postfix interpolated template
  postfixOp: string;                             // the postfix operator
  noBinary: string;                              // the loop's end in a rule without binary operators (the loop leaves: nothing else continues it)
  binary: string;                                // the binary operator, its right operand at rbp; a CAPPED right operand (an assignment-level arrow) caps the node: it returns at once, still capped, so no further led or operator takes it, here or in an enclosing call (`a = () => {} || x` rejects: the interpreter's cap propagation)
  leftDone?: string;                             // after the loop: the left operand's finishing step (none for the CST)
  entry(bp: boolean): string;                    // the entry function (and the operator tables, where the target prints them beside it); bp: `bp` takes the binding power
  bpOpen(label: boolean, nudBp: boolean, bp: boolean, tail: 'none' | 'read' | 'reassigned'): string; // `bp` up to the loop's buffered token (label: a led continues the loop by name; nudBp: `nud` takes the binding power; bp: `bp` takes it; tail: prattTail, whether the tail flag is declared and reassigned)
  bpClose: string;                               // `bp`'s normal return: the node is not capped (a sub-parse's capped flag, an arrow inside a call's arguments, is not its own)
  nudEnter(bp: boolean): string;                 // `nud` up to its buffered token `t` (none: no match); bp: it takes the binding power (a capped arm reads it)
  nudOpen(l: CandList): string;                  // `nud`'s candidate frame, up to its candidates
  nudClose: string;
  nudEnd: string;                                // the end of `nud`'s function, where it has no frame (the commit switch decides every key)
  // COMMITTED CHOICE (PrattRule.nudCommit): before the frame, the buffered token's Commit switch.
  // Each commit runs its arm when conds hold and returns its node, else fails (commitFail: no
  // match, with the state the frame leaves when nothing matched).
  committed(conds: string[], body: string, returns?: boolean): string;   // returns: the body always does
  commitLeaf(i: number, s: NudState): string;    // token arm i
  commitSeq(c: CommitArm & NudState): string;    // a bracket / sequence / capped arm
  commitFail: string;
  commitSw: CommitLowering;
  // SLASH FORMS: the statements that ask for the form the rule reads (slashDemands). nud: where the buffered token is a
  // slash literal (test: that test, null where the case it stands in made it), the NUD parsed again in the regex form;
  // led: where it is the regex token `kid`, the loop goes on in the division form. inSwitch: asked in the literals' own
  // case of the commit switch and in the LED group of a token of no literal (prattOpRow), where a rule has them, not of
  // every token at the head of the NUD and of the loop (inGroup: that case).
  demand: { inSwitch: boolean; nud(test: string | null, bp: boolean): string; led(kid: number, inGroup: boolean): string };
};
// A commit switch whose cases on the literals `lids` begin with the statement `ask` (literals of one case stay one).
const askingSwitch = (C: CommitLowering, lids: string[], ask: string): CommitLowering => ({ ...C, sw: (by, cases, dflt) => {
  if (by !== 'lid') return C.sw(by, cases, dflt);
  const at = lids.map((k) => cases.find((c) => c.keys.includes(k)));
  const own = [...new Set(at)].map((c) => ({ keys: lids.filter((_, i) => at[i] === c), stmt: [ask, c === undefined ? dflt : c.stmt].filter((x) => x !== '').join('\n'), ends: false }));
  return C.sw(by, [...cases.map((c) => ({ ...c, keys: c.keys.filter((k) => !lids.includes(k)) })).filter((c) => c.keys.length > 0), ...own], dflt);
} });
// A NUD arm of steps (not a token's or a prefix operator's): its guard, its steps after it, the binding power below
// which alone it is a candidate (a capped arm's).
const nudSteps = (r: PrattRule, a: NudRef & { index: number }): { g: Guard; steps: Step[]; bp?: number } => {
  if (a.kind === 'bracket') return { g: null, steps: r.nudBrackets[a.index]!.steps };
  const [g, steps, bp] = a.kind === 'seq' ? [r.nudSeqGuard[a.index]!, r.nudSeqs[a.index]!, a.capBp] : [r.nudCappedGuard[a.index]!, r.nudCapped[a.index]!.steps, r.nudCapped[a.index]!.capBp];
  return { g, steps: guardedSteps(g, steps), bp };
};
// The Pratt rules a step calls at a binding power (a ruleBp step), once per IR.
const calledAtBp: (ir: Pick<ParserIR, 'rules' | 'lookaheads'>) => Set<string> = perIR((ir: Pick<ParserIR, 'rules' | 'lookaheads'>) => {
  const found = new Set<string>(), seen = new Set<Step>();
  const walk = (s: Step): void => { if (seen.has(s)) return; seen.add(s); if (s.t === 'ruleBp') found.add(s.name); for (const k of stepKids(s)) walk(k); };
  for (const r of ir.rules) for (const body of ruleBodies(r)) for (const s of body) walk(s);
  for (const alt of ir.lookaheads) for (const s of alt) walk(s);
  return found;
});
// Only a capped arm reads the binding power in `nud` (capBelow): without one, nud takes none.
/** How a Pratt rule's loop uses the access-tail flag: 'none' (no postfix, postfix token or tail-led
 *  test reads it: the flag is not printed, nor any store to it), 'read' (read, never reassigned),
 *  'reassigned' (read, and a binary / postfix operator or a led closes the tail). */
export const prattTail = (r: PrattRule): 'none' | 'read' | 'reassigned' =>
  !(r.postfix.length > 0 || r.postfixToks.length > 0 || r.postfixTplHole !== undefined || r.ledAccessTail.some((a) => a)) ? 'none'
    : r.binary.length > 0 || r.postfix.length > 0 || r.ledClosesTail.some((c) => c) ? 'reassigned' : 'read';
// A level read's refusal in a Pratt rule's prefix arm (PrattRule.prefix cap): the matched operator,
// its rbp `pbp`, begins an operand only while minBp is below its cap. A cap is a function of the rbp
// (grammar-analysis levelCaps: the least level read above it), so one test per distinct cap: below it,
// or an operator at or above it. '' without a cap. Written in the syntax the three printers share.
export const prefixCapTest = (r: PrattRule, minBp: string, pbp: string): string => {
  const caps = [...new Set(r.prefix.flatMap((p) => (p.cap === undefined ? [] : [p.cap])))].sort((x, y) => x - y);
  return caps.map((c) => (r.prefix.every((p) => p.rbp < c) ? `${minBp} < ${c}` : `(${minBp} < ${c} || ${pbp} >= ${c})`)).join(' && ');
};
export const nudTakesBp = (r: PrattRule): boolean => r.nudOrder.some((a) => a.kind === 'capped' || (a.kind === 'seq' && a.capBp !== undefined)) || r.prefix.some((p) => p.cap !== undefined);
// Whether `bp` takes the binding power: something reads it (nud, a prefix or binary or postfix
// operator, a precedence-gated led, a re-bind) or a step calls the rule at one. A rule without
// is called at none, natively or by the recovery's interpreter (recovery-family.ts nativeCases).
export function prattTakesBp(r: PrattRule, ir: Pick<ParserIR, 'rules' | 'lookaheads'>): boolean {
  return nudTakesBp(r) || r.binary.length > 0 || r.postfix.length > 0 || r.prefix.length > 0 || r.ledLbp.some((l) => l !== null) || r.ledRebind.some((x) => x !== null && x !== undefined) || calledAtBp(ir).has(r.name);
}

export function prattShell(r: PrattRule, ir: Pick<ParserIR, 'rules' | 'lookaheads' | 'tokens' | 'tpl' | 'elements' | 'identToken' | 'identLike' | 'puncts' | 'gtComps' | 'slash' | 'failMemo'>, ids: LexIdPlan, L: PrattLowering): string {
  const cond = (steps: Step[]) => armConj(steps, L.steps);
  const armCond = (i: number, steps: Step[]) => accCond(r.nudForm?.[i], cond(steps), L.steps);
  const d = r.nudDispatch, ms = ir.failMemo.of.get(r.name)!;
  // Each NUD arm's state when its node is made (NudState), and the facts of its candidate (cond '': the printer's own).
  const states = r.nudOrder.map((a, i): NudState => {
    const [tail, kept] = a.kind === 'bracket' ? [r.nudBracketClosesTail[a.index]!, r.nudBracketCapsFromTail[a.index]!] : a.kind === 'seq' ? [r.nudSeqClosesTail[a.index]!, r.nudSeqCapsFromTail[a.index]!] : [a.kind === 'prefix', false];
    return { form: a.kind === 'prefix' ? L.prefixForm : armForm(r.nudForm?.[i] ?? { k: 'const', v: nudLowForm(r, i) }, L.steps, true), tail, capped: kept ? L.capped : `${a.kind === 'capped'}`, capKept: kept };
  });
  // (a prefix operator's arm holds its operand's call, a template's its holes')
  const nudWent = (i: number): boolean => { const a = r.nudOrder[i]!; return L.steps.went !== undefined && (a.kind === 'prefix' || (a.kind === 'tok' ? r.nudTplHole !== undefined && r.nudToks[a.index] === ir.tpl?.token : L.steps.went(nudBody(r, a)))); };
  const arm = (i: number, cond: string) => ({ ...states[i]!, i, cond, site: ms.nud[i] ?? null, slash: slashReaders(ir)?.arm(r, i) ?? false, went: nudWent(i) });
  const candAt = (i: number, cond = ''): NudCand => ({ ...arm(i, cond), ties: d.ranked.includes(i), marks: d.marked.includes(i), last: d.final.includes(i) });
  // A commit point's arm (PrattRule.nudCut; cutsFirst placed it first at its keys) is printed as its
  // CUT CANDIDATE (nudCut), and its steps, at more than one key, as its run (one shared step).
  const cutOf = new Map((r.nudCut ?? []).map((c) => [c.arm, c]));
  const cand = (i: number, steps: Step[]): string => {
    const c = cutOf.get(i);
    return c === undefined ? L.nudSeq(candAt(i, armCond(i, steps))) : L.nudCut(candAt(i, armCond(i, c.run !== undefined ? [c.run] : steps)));
  };
  const capTest = (a: NudRef & { index: number }): string[] => { const { bp } = nudSteps(r, a); return bp === undefined ? [] : [L.capBelow(bp)]; };
  const nudArm = (i: number, keyed: boolean): string => {
    const a = r.nudOrder[i]!;
    switch (a.kind) {
      case 'tok': {
        const k = r.nudToks[a.index]!;
        const tplArm = r.nudTplHole !== undefined && !!ir.tpl && k === ir.tpl.token;
        const leaf = L.ifAll([...(keyed ? [] : [L.kidIs(kidOf(ids, k))]), ...(tplArm && r.nudTplCooked === 'all' ? [L.tplCooked] : []), beats(candAt(i), L.leafEnd, L.best)], L.nudLeaf(candAt(i)));
        return !tplArm ? leaf : `${leaf}\n${L.nudTpl({ ...candAt(i), site: ms.tpl }, r.nudTplHole!, r.nudTplCooked !== undefined, r.nudTplCtx ?? null)}`;
      }
      case 'bracket': {
        const b = r.nudBrackets[a.index]!;
        const close = r.nudBracketClose[a.index]!;
        return L.ifAll([...(keyed ? [] : [L.lidIs(lidOf(ids, b.first))]), ...(close !== null ? [L.reachable(lidOf(ids, b.first), lidOf(ids, close))] : [])], cand(i, b.steps));
      }
      case 'seq': case 'capped': {
        const { g, steps } = nudSteps(r, a);
        return L.ifAll([...capTest(a), ...L.nudGuard(frameGuard(g, r.nudCommit, i), keyed)], cand(i, steps));
      }
      case 'prefix': return L.prefix(candAt(i), false);
    }
  };
  const G = L.led;
  const ledIf = (i: number, first?: string) => {
    const parts: string[] = [];
    if (r.ledAccessTail[i]) parts.push(G.tailOpen);
    const lbp = r.ledLbp[i]!;
    if (lbp !== null) parts.push(G.lbpAbove(lbp));
    if (r.ledSameLine[i]) parts.push(G.sameLine);
    const nll = r.ledNotLeftLeaf[i]!;
    if (nll) parts.push(G.notLeftLeaf(nll));
    const gate = r.ledWhen[i];
    if (gate) parts.push(G.when(gate.mask, gate.val));
    if (first !== undefined) parts.push(first);
    return G.ifAll(parts);
  };
  const exits = prattLedExits(r, ir, ids);
  // A re-bind led's condition is its rbLed call (rebind-family.ts): its steps are the cases of the
  // engine's one step method (rbStep), so they are spelled in the lowering of the method's body
  // (not a closure's).
  const outer = L.bare;
  const rebinds = r.leds.map((b, i) => {
    const sep = r.ledRebind[i];
    if (sep === null || sep === undefined) return null;
    const st = b.steps;
    const open = stepExpr(st[0]!, outer);
    if (/\|\||\?/.test(open)) throw new Error(`re-bind: the connector of led ${i} is not a single test: ${open}`);
    return L.rebind({ open, operand: stepExpr(st[1]!, outer), sep: stepExpr(st[2]!, outer), rest: conjOf(st.slice(3), outer), sepLid: lidOf(ids, sep) });
  });
  // Where the slash demands are asked (PrattLowering.demand).
  const dm = ir.slash ? slashDemands(r, ir.slash) : null, hasLeds = r.leds.length > 0;
  const nudLids = dm?.nud ? ir.slash!.lits.map((l) => lidOf(ids, l)) : [], ledKid = dm?.led ? kidOf(ids, ir.slash!.regex) : null;
  const nudInSwitch = L.demand.inSwitch && nudLids.length > 0 && (r.nudCommit?.lid.length ?? 0) > 0, ledInSwitch = L.demand.inSwitch && ledKid !== null && hasLeds;
  const { ledIdx } = prattOpRow(r, ids, L.demand.inSwitch ? ir.slash : undefined);
  const leds = !hasLeds ? '' : L.ledSwitch([...groupByPreserveOrder(r.leds, (b) => lidOf(ids, b.first)).map((g) => {
    const lid = g.key as number;
    const leaves = exits.has(lid) && ledIf(g.members[g.members.length - 1]!.index) === '';
    const second = g.members.findIndex(({ index: i }) => (r.ledAlike?.[i] ?? 0) > 0);   // the led that shares the start of the one before it
    return { key: lid, idx: ledIdx.get(lid)!, leaves, arms: g.members.map(({ item: b, index: i }, j) => {
      const arm = L.ledArm(i, rebinds[i] ?? cond(b.steps), r.ledForm[i]!, r.ledClosesTail[i]! && prattTail(r) !== 'none', exits.has(lid) && j === g.members.length - 1, r.ledClean[i]!, r.ledCapsFromTail[i]!, ms.led[i] ?? null, L.steps.went?.(b.steps) ?? false);
      return j === second ? `${ledIf(i, L.alike.retry)}${arm} }` : second > 0 && j === second - 1 ? ledIf(i) === '' ? `{ ${L.alike.open(false)}${arm}` : `{ ${L.alike.open(true)}${ledIf(i)}{ ${L.alike.note}${arm} }` : `${ledIf(i)}${arm}`;
    }) };
  }), ...(ledInSwitch ? [{ key: 0, idx: ledIdx.get(0)!, leaves: false, arms: [L.demand.led(ledKid!, true)] }] : [])]);
  const postToks = r.postfixToks.length === 0 ? ''
    : L.postfixToks(groupByPreserveOrder(r.postfixToks, (tok) => kidOf(ids, tok)).map((g) => g.key as number)) + (r.postfixTplHole !== undefined ? L.postfixTpl(r.postfixTplHole, ms.postTpl!) : '');
  // A rule without postfix (binary) operators prints no postfix (binary) test: its row has no such
  // field, and a test that never passes still costs its instructions on every iteration.
  const hasBin = r.binary.length > 0, hasPost = r.postfix.length > 0;
  const nudBp = nudTakesBp(r), takesBp = prattTakesBp(r, ir);
  const bp = [L.bpOpen(hasLeds || r.postfixToks.length > 0, nudBp, takesBp, prattTail(r)), ...(ledKid !== null && !ledInSwitch ? [L.demand.led(ledKid, false)] : []), ...(hasLeds || hasPost || hasBin ? [L.opRow] : []), leds, postToks, ...(hasPost ? [L.postfixOp] : []), hasBin ? L.binary : L.noBinary, ...(L.leftDone ? [L.leftDone] : []), L.bpClose].join('\n');
  // The committed arm's run-time tests at a key (CommitTest): its token / literal unless the key
  // decides it, its guard's remaining tests, a capped arm's binding power.
  const tests = (t: CommitTest): string[] => {
    const a = r.nudOrder[t.arm]!;
    switch (a.kind) {
      case 'tok': {
        const k = r.nudToks[a.index]!;
        // a `cooked` reference's whole template: it must have a cooked value (PrattRule.nudTplCooked)
        const ck = r.nudTplCooked === 'all' && r.nudTplHole !== undefined && !!ir.tpl && k === ir.tpl.token;
        return [...(t.first ? [L.kidIs(kidOf(ids, k))] : []), ...(ck ? [L.tplCooked] : [])];
      }
      case 'bracket': return t.first ? [L.lidIs(lidOf(ids, r.nudBrackets[a.index]!.first))] : [];
      case 'seq': case 'capped': return [...capTest(a), ...L.nudGuard(commitGuard(nudSteps(r, a).g, t), false)];
      case 'prefix': if (t.first) throw new Error('prattShell: a prefix arm is decided by its key'); return [];
    }
  };
  const act = (c: CommitAct | null): string => {
    if (c === null) return L.commitFail;
    const a = r.nudOrder[c.arm]!;
    switch (a.kind) {
      case 'tok': return L.committed(tests(c), L.commitLeaf(c.arm, states[c.arm]!), true);
      case 'prefix': return L.committed(tests(c), L.prefix(candAt(c.arm), true));
      default: return L.committed(tests(c), L.commitSeq({ ...arm(c.arm, armCond(c.arm, nudSteps(r, a).steps)), undo: !c.clean || c.nullable, nullable: c.nullable }));
    }
  };
  const commit = r.nudCommit === undefined ? [] : [commitWalk(r.nudCommit, ids, act, tests, nudInSwitch ? askingSwitch(L.commitSw, nudLids.map(String), L.demand.nud(null, nudBp)) : L.commitSw)];
  const frame = r.nudCommit !== undefined && dispatchArms(d).size === 0 ? [L.commitFail, L.nudEnd] : [L.nudOpen(candList(d, true)), dispatchWalk(d, ids, nudArm, L.dispatch, false), L.nudClose];
  const nud = [L.nudEnter(nudBp), ...(nudLids.length > 0 && !nudInSwitch ? [L.demand.nud(nudLids.map(L.lidIs).join(' || '), nudBp)] : []), ...commit, ...frame].join('\n');
  return [L.entry(takesBp), bp, nud].join('\n');
}

// ── RECOGNIZE, THEN BUILD: a longest match whose two candidates would parse one rule twice ──
// At a site (grammar-analysis.ts reenteredSites) two candidates i < j of an rd rule's longest match
// both enter rule N at one position: building both, the loser's parse of N is thrown away, at every
// nesting level (yaml's `[ [ [ x ] ] ]`: 2^depth). Where a pair is LIVE (the token at the frame is
// in its `first` set and both candidates' guards admit the token), the LONGEST form recognizes
// every candidate its guards admit, in the frame's order, and then builds the winner alone (the
// longest, the earliest declared on a tie: the building frame's rule); N's recognize form keeps
// its end per position (ParserIR.memo), so the recognitions inside one outermost live frame read
// N at a position once, and the winner's build meets them again as kept ends. Not live: the
// frame as before. The winner's build matches and ends where its recognition did (the two forms
// examine the same tokens), so no verdict or tree changes, only the losers are no longer built.
// Only where recognizing builds nothing: an alternation one of whose candidates reaches a Pratt
// rule is not marked, because a Pratt rule has no nodeless recognize form (its leds read the
// nodes it built: see Forms), so recognizing there IS building, and recognize-then-build would
// build every winner twice. That is the uncovered family (ts/js `arrow default parameter`,
// python's nested `try`); a nodeless recognize form for Pratt rules would lift it.
// A rule is kept (memo) only when its function reads the token at its position before anything
// moves back (a peek first), so a kept end replays the run's look extent exactly: what the run
// folded and its last peek, nothing of the caller's.
export type PickPair = { i: number; j: number; first: GuardSet | null };
function markPicks(grammar: Grammar, rules: RuleIR[], lookaheads: Alt[], setOf: (keys: Iterable<string>) => GuardSet, together: (a: GuardSet, b: GuardSet) => boolean, keep: Keep): Kept<string>[] {
  const byName = new Map(rules.map((r) => [r.name, r]));
  // The rules that reach a Pratt rule (a template hole or a call at a binding power is one), a fixed point.
  const pratt = new Set(rules.filter((r) => r.kind === 'pratt').map((r) => r.name));
  const stepP = (s: Step): boolean => s.t === 'ruleBp' || (s.t === 'tok' && s.hole !== undefined) || (s.t === 'rule' && pratt.has(s.name))
    || (s.t === 'look' && lookaheads[s.id]!.some(stepP)) || stepKids(s).some(stepP);
  for (let changed = true; changed;) {
    changed = false;
    for (const r of rules) if (!pratt.has(r.name) && r.kind === 'rd' && r.alts.some((a) => a.some(stepP))) { pratt.add(r.name); changed = true; }
  }
  const peeksFirst = (r: RuleIR | undefined): boolean => r?.kind === 'rd' && r.emptyAlt === undefined && r.twinOf === undefined
    && (r.predictive || r.altCommit !== undefined || (r.alts.length > 1 && r.altGuard.some((g) => g !== null))
      || (r.alts.length === 1 && (r.alts[0]![0]?.t === 'lit' || r.alts[0]![0]?.t === 'altlit' || (r.alts[0]![0]?.t === 'tok' && r.alts[0]![0].hole === undefined))));
  const memo = new Set<string>();
  const pairs = new Map<RdRule, Map<string, { i: number; j: number; first: Set<string> | null }>>();
  for (const site of reenteredSites(grammar)) {
    const decl = grammar.rules.find((x) => x.name === site.owner);
    const r = byName.get(site.owner);
    if (decl?.body !== site.alt || site.alt.type !== 'alt' || r?.kind !== 'rd' || r.predictive || r.twinOf !== undefined || r.alts.length !== site.alt.items.length) continue;
    if (pratt.has(r.name) || !peeksFirst(byName.get(site.rule))) continue;
    memo.add(site.rule);
    const at = pairs.get(r) ?? new Map();
    const k = `${site.i},${site.j}`, had = at.get(k);
    at.set(k, { i: site.i, j: site.j, first: had === undefined ? (site.first && new Set(site.first)) : had.first === null || site.first === null ? null : new Set([...had.first, ...site.first]) });
    pairs.set(r, at);
  }
  for (const [r, at] of pairs) {
    r.pick = [...at.values()].map((p) => ({ i: p.i, j: p.j, first: p.first === null ? null : setOf(p.first) }));
    // By the token, not by the keys' names: `if` is an identifier too where a rule asks for one, so a pair live at an identifier is live
    // at it, and the candidate that begins with the word `if` is one of the frame's.
    r.pickArms = r.alts.flatMap((_, i) => { const f = r.altGuard[i]?.first; return !f || r.pick!.some((p) => p.first === null || together(f, p.first)) ? [i] : []; });
  }
  return rules.filter((r) => memo.has(r.name)).map((r) => keep('picks', r.name, callOf(r.name)));
}

/** Whether a parse ever sets the context word (a `ctx` step anywhere): else it is 0 throughout. */
/** Whether any step of the plan is an `adjacent` test: the run time it needs (the cursor's
 *  `adjacent`, the recovery engine's REC_S_ADJ, the reuse alignment's gap compare) is printed only then. */
export const hasAdjacentSteps = (ir: ParserIR): boolean => hasStep(ir, (s) => s.t === 'adjacent');
const hasStep = (ir: ParserIR, is: (s: Step) => boolean): boolean => {
  const has = (s: Step): boolean => is(s) || stepKids(s).some(has);
  return ir.rules.some((r) => ruleBodies(r).some((b) => b.some(has))) || ir.lookaheads.some((b) => b.some(has)) || ir.shared.some(has);
};
/** An `x x*` that tries the x* only after an x that took a token (plusOf). */
const isSome = (s: Step): boolean => s.t === 'seq' && s.some === true && s.steps.length === 2;
/** Whether the recovery engine meets one (REC_S_SOME). */
export const hasSomeSteps = (ir: ParserIR): boolean => hasStep(ir, isSome);
// The BRACKET CHECK's run time: the cursor's `follow` and `closeAt` (a follow step), `closesBefore` (a bounded arm's test).
export const hasFollowSteps = (ir: ParserIR): boolean => {
  const has = (s: Step): boolean => s.t === 'follow' || stepKids(s).some(has);
  return ir.rules.some((r) => ruleBodies(r).some((b) => b.some(has))) || ir.lookaheads.some((b) => b.some(has)) || ir.shared.some(has);
};
export const hasBoundedArms = (ir: ParserIR): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.nudBracketClose.some((c) => c !== null));
// The bracket matches' cells (cursor.algo.ts bmAt): kept by every target where a scan of the check runs.
export const hasBracketCells = (ir: ParserIR): boolean => hasFollowSteps(ir) || hasBoundedArms(ir);
// Whether the bracket checks ask the stream's slash tokens (cursor.algo.ts slashIn): a grammar with
// slash forms that has a bracket check. Its lexer records them (each target's slash literals' lines and
// regex scan), and each engine entry that sets the token list sets their list.
export const hasSlashSkips = (ir: ParserIR): boolean => ir.slash !== undefined && hasBracketCells(ir);
export const hasCtxSteps = (ir: ParserIR): boolean => {
  const has = (s: Step): boolean => s.t === 'ctx' || stepKids(s).some(has);
  return (ir.tpl?.holeCtx ?? null) !== null || ir.rules.some((r) => (r.kind === 'pratt' && r.nudTplCtx !== undefined) || ruleBodies(r).some((b) => b.some(has))) || ir.lookaheads.some((b) => b.some(has)) || ir.shared.some(has);
};

/** The bits of the context word that some step sets for what it holds. Any other parameter has one value for the whole parse. */
export const ctxSetBits: (ir: Pick<ParserIR, 'rules' | 'lookaheads' | 'tpl' | 'assignTargets'>) => number = perIR((ir: Pick<ParserIR, 'rules' | 'lookaheads' | 'tpl' | 'assignTargets'>) => {
  const D = ir.assignTargets?.demand, bits = (steps: readonly Step[]): number => steps.reduce((b, s) => b | (s.t === 'ctx' ? ~s.keep : 0) | bits(stepKids(s)), 0);
  let all = ir.tpl?.holeCtx ? ~ir.tpl.holeCtx.keep : 0;
  for (const r of [...ir.rules, ...(D?.rd ?? [])]) { for (const b of ruleBodies(r)) all |= bits(b); if (r.kind === 'pratt' && r.nudTplCtx) all |= ~r.nudTplCtx.keep; }
  for (const b of [...ir.lookaheads, ...(D?.twins ?? []).map((t) => t.steps)]) all |= bits(b);
  return all;
});

function formsOf(rules: RuleIR[], lookaheads: Alt[], nShared: number, entry: string, sites: SitePlan | null, entries: readonly string[]): Forms {
  const byName = new Map(rules.map((r) => [r.name, r]));
  const build = new Set<string>(), recognize = new Set<string>();
  const buildShared = new Array<boolean>(nShared).fill(false), recognizeShared = new Array<boolean>(nShared).fill(false);
  const buildRule = (name: string): void => {
    if (build.has(name)) return;
    build.add(name);
    const r = byName.get(name);
    if (r === undefined) return;
    for (const body of ruleBodies(r)) for (const s of body) buildStep(s);
    if (r.kind === 'pratt') for (const h of [r.nudTplHole, r.postfixTplHole]) if (h !== undefined) buildRule(h);
    if (r.kind === 'pratt') for (const c of r.nudCut ?? []) if (c.run !== undefined) buildStep(c.run);
  };
  const buildStep = (s: Step): void => {
    if ('share' in s && s.share !== undefined) { if (buildShared[s.share]) return; buildShared[s.share] = true; }
    if (s.t === 'rule' || s.t === 'ruleBp') buildRule(s.name);
    if (s.t === 'tok' && s.hole !== undefined) buildRule(s.hole);
    for (const k of stepKids(s)) buildStep(k);
  };
  const recognizeRule = (name: string): void => {
    const r = byName.get(name);
    if (r === undefined || recognize.has(name)) return;
    recognize.add(name);
    if (r.kind === 'pratt') buildRule(name);   // recognized by its building form
    else for (const alt of r.alts) for (const s of alt) recognizeStep(s);
  };
  const recognizeStep = (s: Step): void => {
    if ('share' in s && s.share !== undefined) { if (recognizeShared[s.share]) return; recognizeShared[s.share] = true; }
    if (s.t === 'rule') recognizeRule(s.name);
    if (s.t === 'ruleBp') buildRule(s.name);   // only a Pratt rule is called at a binding power
    if (s.t === 'tok' && s.hole !== undefined) buildRule(s.hole);   // a template is matched by its building form, its node dropped
    for (const k of stepKids(s)) recognizeStep(k);
  };
  buildRule(entry);
  entries.forEach(buildRule);
  for (const body of lookaheads) for (const s of body) recognizeStep(s);
  // A recognize-then-build frame (RdRule.pick) recognizes its candidates' steps.
  for (const r of rules) if (r.kind === 'rd' && r.pick !== undefined && build.has(r.name)) for (const alt of r.alts) for (const s of alt) recognizeStep(s);
  // Whether a recognize-form step runs a building form (a Pratt rule's), directly or through the
  // rd rules it recognizes (a fixed point over their recursion); a nested lookahead undoes its own.
  const rdBuilds = new Set<string>();
  const builds = (s: Step): boolean => s.t === 'ruleBp' || (s.t === 'tok' && s.hole !== undefined) || (s.t === 'rule' && (byName.get(s.name)?.kind === 'pratt' || rdBuilds.has(s.name))) || stepKids(s).some(builds);
  for (let changed = true; changed;) {
    changed = false;
    for (const name of recognize) {
      const r = byName.get(name)!;
      if (r.kind === 'rd' && !rdBuilds.has(name) && r.alts.some((alt) => alt.some(builds))) { rdBuilds.add(name); changed = true; }
    }
  }
  // Which recognizers read the cursor alone: none of what they run, directly or through the rules,
  // shared steps and lookaheads they call (nested lookaheads included, unlike `builds`), is a
  // building form. A fixed point over rd rules and lookaheads together, which call each other.
  const ruleCalls = new Set<string>(), lookCalls = new Array<boolean>(lookaheads.length).fill(false);
  const callsBuild = (s: Step): boolean => s.t === 'ruleBp' || (s.t === 'tok' && s.hole !== undefined)
    || (s.t === 'rule' && (byName.get(s.name)?.kind === 'pratt' || ruleCalls.has(s.name)))
    || (s.t === 'look' && lookCalls[s.id]!) || stepKids(s).some(callsBuild);
  for (let changed = true; changed;) {
    changed = false;
    for (const name of recognize) {
      const r = byName.get(name)!;
      if (!ruleCalls.has(name) && (r.kind === 'pratt' || r.alts.some((alt) => alt.some(callsBuild)))) { ruleCalls.add(name); changed = true; }
    }
    lookaheads.forEach((body, id) => { if (!lookCalls[id] && body.some(callsBuild)) { lookCalls[id] = true; changed = true; } });
  }
  const sharedCalls = new Array<boolean>(nShared).fill(false);
  const markShared = (s: Step): void => {
    if ('share' in s && s.share !== undefined && recognizeShared[s.share] && callsBuild(s)) sharedCalls[s.share] = true;
    stepKids(s).forEach(markShared);
  };
  for (const r of rules) for (const body of ruleBodies(r)) body.forEach(markShared);
  lookaheads.forEach((body) => body.forEach(markShared));
  // The recording form (Forms.siteRules): a fixed point over the building-form rd rules.
  const siteRules = new Set<string>();
  const rows = (s: Step): boolean => (s.t === 'rule' && s.site !== undefined) || ((s.t === 'rule' || s.t === 'ruleBp') && s.dfix === undefined && siteRules.has(s.name)) || stepKids(s).some(rows);
  if (sites !== null && sites.rules.length > 0) {
    for (let changed = true; changed;) {
      changed = false;
      for (const r of rules) if (sites.records.has(r.name) && build.has(r.name) && !siteRules.has(r.name) && ruleBodies(r).some((alt) => alt.some(rows))) { siteRules.add(r.name); changed = true; }
    }
    // A document's parse enters the entry rule's recording form; a site no parse reaches would be a plan that does nothing.
    if (!siteRules.has(entry)) throw new Error(`reuse sites: no site is reachable from the entry rule ${entry}`);
    for (const n of sites.rules) if (!siteRules.has(n)) throw new Error(`reuse sites: rule ${n} has rows and no recording form`);
    // A recording form is called from a recording form only (a template hole, a lookahead and a re-bind's operands call the
    // plain one): the rules the entry's recording form reaches through such calls; no other is printed.
    const live = new Set<string>();
    const reachS = (name: string): void => {
      if (live.has(name) || !siteRules.has(name)) return;
      live.add(name);
      const walk = (st: Step): void => { if ((st.t === 'rule' || st.t === 'ruleBp') && st.dfix === undefined) reachS(st.name); stepKids(st).forEach(walk); };
      for (const alt of ruleBodies(byName.get(name)!)) alt.forEach(walk);
    };
    reachS(entry);
    for (const n of [...siteRules]) if (!live.has(n)) siteRules.delete(n);
  }
  const siteShared = new Array<boolean>(nShared).fill(false);
  const markSite = (s: Step): void => {
    if ('share' in s && s.share !== undefined && buildShared[s.share] && rows(s)) siteShared[s.share] = true;
    stepKids(s).forEach(markSite);
  };
  if (siteRules.size > 0) for (const r of rules) if (siteRules.has(r.name)) { for (const body of ruleBodies(r)) body.forEach(markSite); if (r.kind === 'pratt') for (const c of r.nudCut ?? []) if (c.run !== undefined) markSite(c.run); }
  return {
    buildRules: rules.filter((r) => build.has(r.name)).map((r) => r.name),
    recognizeRules: rules.filter((r) => recognize.has(r.name)).map((r) => r.name),
    buildShared, recognizeShared,
    siteRules: rules.filter((r) => siteRules.has(r.name)).map((r) => r.name), siteShared,
    lookBuilds: lookaheads.map((body) => body.some(builds)),
    cursorOnly: {
      rules: rules.filter((r) => recognize.has(r.name) && !ruleCalls.has(r.name)).map((r) => r.name),
      shared: recognizeShared.map((rec, id) => rec && !sharedCalls[id]),
      looks: lookCalls.map((c) => !c),
    },
  };
}

// ── Shared steps: a repeated step sequence is one function ──
// A step is a computation over the parser's state alone: the position, the token stream and the
// lexer's state behind it, the context word in force, the look
// extent, and the children list it appends to (TS: the `kids`/`spans` arrays in scope, passed as
// arguments; Go/Rust: the parser's scratch list and builder). It reads nothing of the site it
// stands at — not the enclosing rule's longest-match bookkeeping, not its node — and on a failure
// it leaves what it advanced and appended for the construct around it to undo, as every step does
// (a `ctx` step puts back the word it changed itself, on either outcome, so
// no failure leaves one changed). So two
// structurally identical steps are one computation wherever they stand, and a function that runs
// the step, called at each site, does exactly what the inlined copies did, failure included.
// Steps are shared, not arms: a rule alternative or Pratt arm builds its node and keeps its best
// candidate around its steps; only the steps inside it are candidates here.
// What is shared: every compound step (star / opt / sep / alt / seq / ctx) that the printed
// program would hold at two or more places. Places are counted as printed: a step inside a shared
// step is printed once, in that step's function, however many sites call it; inside an unshared
// step, once per place that step is printed. So a step that only ever stands inside one shared
// step is not a function of its own. A leaf step (a literal, a token, a rule call, a zero-width
// test) is already one helper call and is never shared. `Step.share` marks every occurrence with
// the id of its entry in ParserIR.shared; it says only how a target prints the step (a call to
// that function), so a reader that does not know the field still reads the step it marks.
function shareSteps(roots: Step[][]): Step[] {
  type Compound = Extract<Step, { share?: number }>;
  const isCompound = (s: Step): s is Compound => s.t === 'star' || s.t === 'opt' || s.t === 'sep' || s.t === 'alt' || s.t === 'seq' || s.t === 'ctx';
  const kids = stepKids;
  // Each distinct compound step by its structure: its size (in steps, itself included), how often
  // each distinct compound child occurs in it, how often it stands directly in a root list, and
  // every occurrence.
  type Entry = { size: number; children: Map<string, number>; atRoot: number; occ: Compound[] };
  const entries = new Map<string, Entry>();
  const keyOf = new Map<Step, string>();
  const visit = (s: Step): number => {   // the step's size; records its entry when compound
    let size = 1;
    for (const c of kids(s)) size += visit(c);
    if (!isCompound(s)) return size;
    let key = keyOf.get(s);
    if (key === undefined) { key = stepKey(s); keyOf.set(s, key); }
    let e = entries.get(key);
    if (e === undefined) {
      e = { size, children: new Map(), atRoot: 0, occ: [] };
      for (const c of kids(s)) if (isCompound(c)) { const ck = keyOf.get(c)!; e.children.set(ck, (e.children.get(ck) ?? 0) + 1); }
      entries.set(key, e);
    }
    e.occ.push(s);
    return size;
  };
  for (const list of roots) for (const s of list) { visit(s); if (isCompound(s)) entries.get(keyOf.get(s)!)!.atRoot++; }
  // Places each step is printed at, from the biggest down (a parent is bigger than its children).
  const printed = new Map<string, number>();
  for (const [k, e] of entries) printed.set(k, e.atRoot);
  const shared: Step[] = [];
  const idOf = new Map<string, number>();
  for (const [k, e] of [...entries].sort((x, y) => y[1].size - x[1].size)) {
    const n = printed.get(k)!;
    const share = n >= 2;
    if (share) idOf.set(k, -1);
    for (const [ck, m] of e.children) printed.set(ck, printed.get(ck)! + m * (share ? 1 : n));
  }
  // Ids in the order the steps are first met (an inner step before the step around it).
  for (const [k, e] of entries) if (idOf.has(k)) { idOf.set(k, shared.length); shared.push(e.occ[0]!); }
  for (const [k, e] of entries) { const id = idOf.get(k); if (id !== undefined) for (const s of e.occ) s.share = id; }
  return shared;
}

// Classify a token: a fast-path shape (run/string/line/block) when the pattern IS that shape,
// otherwise the general `pattern` matcher. A fast path scans its shape's language, so it is
// taken only for a pattern of exactly that language; a pattern that merely begins and ends like
// a string or a comment is scanned by its own matcher. The fast paths keep the common simple
// tokens (and the calc/minijs grammars) on tight, readable scan code in every target.
// An indent grammar's lexer plan. What the shared indent lexer does not implement is refused by name.
// Which kinds the key indicator's look-ahead decides (IndentPlan.keyKinds / keyBefore). A kind is a
// key kind when its pattern (or its block-context pattern) is a sequence ending in a positive
// look-ahead whose body is a sequence holding the indicator as one of its items: the token is that
// kind only where the indicator follows. A kind declared after a key kind is tried after it, so a
// token of it whose text the key kind's body can match turns into the key kind once the indicator
// follows; over-approximated by the first characters meeting (a pattern that can match nothing
// meets every one).
function keyLookahead(grammar: Grammar, sep: string): { keyKinds: string[]; keyBefore: string[] } {
  const needs = (p: TokenPattern | undefined): boolean => {
    if (p === undefined || typeof p === 'string' || p.type !== 'seq') return false;
    const last = p.items[p.items.length - 1];
    if (last === undefined || typeof last === 'string' || last.type !== 'lookahead' || last.negate) return false;
    const b = last.body;
    return b === sep || (typeof b !== 'string' && b.type === 'seq' && b.items.includes(sep));
  };
  const scanned = grammar.tokens.filter((t) => !isNeverPat(t.pattern) && !t.flags.includes('skip'));
  const first = (t: TokenDecl) => [tokenPatternFirstCharSet(t), ...(t.blockPattern !== undefined ? [tokenBlockPatternFirstCharSet(t)] : [])];
  const meet = (a: TokenDecl, b: TokenDecl) => first(a).some((x) => first(b).some((y) => x === null || y === null || x.nonAscii && y.nonAscii || [...x.ascii].some((c) => y.ascii.has(c))));
  const keyKinds = scanned.filter((t) => needs(t.pattern) || needs(t.blockPattern));
  const keyBefore = scanned.filter((t, i) => !keyKinds.includes(t) && keyKinds.some((k) => scanned.indexOf(k) < i && meet(k, t)));
  return { keyKinds: keyKinds.map((t) => t.name), keyBefore: keyBefore.map((t) => t.name) };
}

// Whether a match of p can hold the unit c (a superset: what stands around it is not read).
function takesUnit(p: TokenPattern, c: number): boolean {
  if (typeof p === 'string') return p.includes(String.fromCharCode(c));
  switch (p.type) {
    case 'charClass': return p.negate !== p.items.some((it) => (it.type === 'range' ? it.from.charCodeAt(0) <= c && c <= it.to.charCodeAt(0) : it.type === 'char' && it.value.charCodeAt(0) === c));
    case 'seq': case 'alt': return p.items.some((it) => takesUnit(it, c));
    case 'repeat': return takesUnit(p.body, c);
    case 'anyChar': return true;
    default: return false;
  }
}

function indentPlanOf(grammar: Grammar, c: NonNullable<Grammar['indent']>): IndentPlan {
  const no = (what: string): never => { throw new Error(`portable: an indent grammar with ${what} is not supported (src/ir/indent-family.ts)`); };
  if (c.rawBlock && ((c.rawBlock.introChar ?? ':') !== ':' || c.rawBlock.signature !== undefined)) no('an `indent.rawBlock` whose `signature` or `introChar` is not the default (a regular expression\'s source; the default works: `:mode` or `:` at the end of a line)');
  if (grammar.newline) no('`newline`');
  if (grammar.elements) no('an element region');
  for (const t of grammar.tokens) {
    if ((t.identifier || t.identifierPrefix) && takesUnit(t.pattern, 0x5c)) no(`an identifier token whose pattern can take a backslash (${t.name}: the escapes in a name)`);
    if (t.regexContext || t.flags.includes('regex')) no(`a regex token (${t.name})`);
  }
  if (gtComposites(grammar).length) no("composed '>' operators");
  const variants: IndentPlan['variants'] = {};
  for (const t of grammar.tokens) {
    if (isNeverPat(t.pattern)) continue;
    const v = { ...(t.blockPattern !== undefined ? { blockPattern: t.blockPattern } : {}), ...(t.blockOnly ? { blockOnly: true as const } : {}), ...(t.string ? { string: true as const } : {}) };
    if (Object.keys(v).length) variants[t.name] = v;
  }
  const keyLook = keyLookahead(grammar, c.keyValueSeparator ?? ':');
  return {
    ...keyLook,
    indentToken: c.indentToken, dedentToken: c.dedentToken, newlineToken: c.newlineToken,
    flowOpen: [...(c.flowOpen ?? [])], flowClose: [...(c.flowClose ?? [])],
    comment: c.comment ?? null, commentExcept: c.commentExcept ?? null,
    keyValueSep: c.keyValueSeparator ?? ':',
    flowSepAfter: [...(c.flowSeparatorAfterTokens ?? [])], foldTokens: [...(c.foldTokens ?? [])],
    blockScalar: c.blockScalar ? { introducers: [...c.blockScalar.introducers], token: c.blockScalar.token, documentMarkers: [...(c.blockScalar.documentMarkers ?? [])] } : null,
    rawBlock: c.rawBlock?.token ?? null,
    compactIndicators: [...(c.compactIndicators ?? [])],
    tagScope: c.tagScope ? { ...c.tagScope } : null,
    variants,
  };
}

function lexTok(t: TokenDecl): LexTok {
  const skip = t.flags.includes('skip');
  const delim = stringShape(t.pattern);
  if (delim !== null) return { kind: 'string', name: t.name, delim, skip };
  const bd = blockShape(t.pattern);
  if (bd) return { kind: 'block', name: t.name, ...bd, skip };
  const loop = tokenPatternCharLoop(t);
  // Plain `run` only when NOTHING needs the general matcher: no cont-stop bails AND no
  // complex head alternative (`run` has no fallback path — a headBail entry char would
  // otherwise be unlexable in the portable targets, diverging from the interpreter).
  if (loop && loop.bail.length === 0 && !loop.bailNonAscii && loop.headBail.length === 0 && !loop.headBailNonAscii) {
    return { kind: 'run', name: t.name, first: codesToRanges(loop.first), cont: codesToRanges(loop.cont), skip };
  }
  if (loop) {
    return {
      kind: 'runBail', name: t.name,
      first: codesToRanges(loop.first), cont: codesToRanges(loop.cont),
      bail: loop.bail, bailNonAscii: loop.bailNonAscii,
      headBail: loop.headBail, headBailNonAscii: loop.headBailNonAscii,
      pattern: t.pattern, skip,
    };
  }
  const line = lineCommentShape(t.pattern);
  if (line) return { kind: 'line', name: t.name, ...line, skip };
  return { kind: 'pattern', name: t.name, pattern: t.pattern, skip };
}

const isLit = (p: TokenPattern | undefined): p is string => typeof p === 'string' && p.length > 0;
const isAny = (p: TokenPattern): boolean => typeof p !== 'string' && p.type === 'anyChar';
const notAhead = (p: TokenPattern, lit: string): boolean => typeof p !== 'string' && p.type === 'lookahead' && p.negate && p.body === lit;

// `d ([^d\\] | \\ anyChar)* d`, the alternatives in either order: the delimiter, then a run in
// which a backslash takes the next character, then the delimiter. The string scanner compares
// one unit with the delimiter, so the delimiter is one unit in every target's units.
function stringShape(p: TokenPattern): string | null {
  if (typeof p === 'string' || p.type !== 'seq' || p.items.length !== 3) return null;
  const [open, body, close] = p.items;
  if (!isLit(open) || !oneUnit(open) || close !== open) return null;
  if (typeof body === 'string' || body.type !== 'repeat' || body.min !== 0 || body.max !== undefined || !body.greedy) return null;
  const alt = body.body;
  if (typeof alt === 'string' || alt.type !== 'alt' || alt.items.length !== 2) return null;
  const plain = (q: TokenPattern): boolean => {
    if (typeof q === 'string' || q.type !== 'charClass' || !q.negate || q.items.length !== 2) return false;
    const cs = q.items.map((it) => (it.type === 'char' ? it.value : null));
    return cs.includes(open) && cs.includes('\\');
  };
  const escaped = (q: TokenPattern): boolean => typeof q !== 'string' && q.type === 'seq' && q.items.length === 2 && q.items[0] === '\\' && isAny(q.items[1]);
  const [a, b] = alt.items;
  return (plain(a) && escaped(b)) || (escaped(a) && plain(b)) ? open : null;
}

// `open guard* body close` where the body runs to the first close: a lazy `anyChar*`, or a repeat
// of `(?!close) anyChar` (which stops at the first close, greedy or not). The guards are
// zero-width tests right after the opener.
function blockShape(p: TokenPattern): { open: string; close: string; guard: TokenPattern | null } | null {
  if (typeof p === 'string' || p.type !== 'seq' || p.items.length < 3) return null;
  const items = p.items;
  const open = items[0], close = items[items.length - 1], body = items[items.length - 2];
  const guards = items.slice(1, -2);
  if (!isLit(open) || !isLit(close)) return null;
  if (!guards.every((g) => typeof g !== 'string' && g.type === 'lookahead')) return null;
  if (typeof body === 'string' || body.type !== 'repeat' || body.min !== 0 || body.max !== undefined) return null;
  const step = body.body;
  const toClose = (isAny(step) && !body.greedy)
    || (typeof step !== 'string' && step.type === 'seq' && step.items.length === 2 && notAhead(step.items[0], close) && isAny(step.items[1]));
  if (!toClose) return null;
  return { open, close, guard: guards.length === 0 ? null : guards.length === 1 ? guards[0] : { type: 'seq', items: guards } };
}

// `<literal> [^stops]*`: a literal, then a greedy run of every character but a set of stops, each
// one character of the Basic Multilingual Plane (not a surrogate), so a target finds it by its
// UTF-16 unit or its UTF-8 bytes. The shape is the pattern exactly: the scanner runs to the first
// stop, so the stops are all the class's characters. A class with a range is no line shape.
function lineCommentShape(p: TokenPattern): { prefix: string; stops: number[] } | null {
  if (typeof p === 'string' || p.type !== 'seq' || p.items.length !== 2) return null;
  const [head, tail] = p.items;
  if (!isLit(head)) return null;
  if (typeof tail === 'string' || tail.type !== 'repeat' || tail.min !== 0 || tail.max !== undefined || !tail.greedy) return null;
  const body = tail.body;
  if (typeof body === 'string' || body.type !== 'charClass' || !body.negate || body.items.length === 0) return null;
  const stops: number[] = [];
  for (const it of body.items) {
    if (it.type !== 'char' || it.value.length !== 1) return null;
    const c = it.value.charCodeAt(0);
    if (c >= 0xd800 && c <= 0xdfff) return null;
    stops.push(c);
  }
  return { prefix: head, stops: [...new Set(stops)].sort((a, b) => a - b) };
}

function codesToRanges(codes: number[]): CharRange[] {
  const s = [...new Set(codes)].sort((x, y) => x - y);
  const out: CharRange[] = [];
  for (const c of s) {
    const last = out[out.length - 1];
    if (last && c === last[1] + 1) last[1] = c;
    else out.push([c, c]);
  }
  return out;
}

// Whether a step matches wherever it stands. One that can match no token need not: a lookahead, a `sameLine`, a condition can fail.
const matches = (s: Step): boolean => s.t === 'star' || s.t === 'opt' || s.t === 'sep' || ((s.t === 'seq' || s.t === 'ctx') && s.steps.every(matches)) || (s.t === 'alt' && s.branches.some((b) => b.every(matches)));
/** `x+`: `x x*`. An x that can match no token is tried once where it stands (twice, a text that fails inside it is read twice again at each
 * level it is nested): where it matches whatever follows, `x*` is the same; where it can fail, the x* is tried only after an x that took a token. */
const plusOf = (a: { exprNullable(e: RuleExpr): boolean }, x: RuleExpr, stepOf: (e: RuleExpr) => Step): Step => {
  const star: Step = { t: 'star', step: stepOf(x) };
  return !a.exprNullable(x) ? { t: 'seq', steps: [stepOf(x), star] } : matches(star.step) ? star : { t: 'seq', steps: [stepOf(x), star], some: true };
};

// A Pratt rule's alternatives → NUD atoms/brackets/prefix + binary + mixfix LEDs.
// Binding powers come from the analysis (opTable/prefixOps), single-sourced with the interpreter.
function buildPratt(
  name: string, body: RuleExpr, a: ReturnType<typeof analyzeGrammar>, names: RuleNames,
  stepOf: (e: RuleExpr) => Step, named: (e: RuleExpr, s: Step) => Step, notOf: (steps: Step[]) => Step, reservableOf: (body: RuleExpr) => Step | null,
  ctxOf: (eqs: Readonly<Record<string, boolean>>, steps: Step[]) => Step, whenTestOf: (cond: string) => { mask: number; val: number }, whenOn: (cond: string) => WhenTest,
  litTtype: (v: string) => '$keyword' | '$punct',
  altGuard: (e: RuleExpr, earlier: readonly RuleExpr[]) => Guard, templateTokens: ReadonlySet<string>, keep: Keep,
): PrattRule {
  const alts = body.type === 'alt' ? body.items : [body];
  const L = a.ladderOf(name);   // the rule's own ladder, else the grammar's
  // A level read's refusals (grammar-analysis levelCaps): a NUD arm with a level cap is a sequence
  // arm with that cap (NudRef.capBp, as a capped prefix's), a prefix operator carries its own.
  const lvCaps = a.levelCaps.get(name);
  let lvArms = 0;
  const nudToks: string[] = [];
  const nudBrackets: Bracket[] = [];
  const nudSeqs: Step[][] = [];
  const nudCapped: Array<{ steps: Step[]; capBp: number }> = [];
  const nudSeqGuard: Guard[] = [];
  const nudCappedGuard: Guard[] = [];
  const nudOrder: NudRef[] = [];
  const nudNames: string[] = [], ledNames: string[] = [], ledLeftNames: string[] = [], postfixTokNames: string[] = [];
  const armName = (alt: RuleExpr): string => names.armOf.get(alt)!.name;
  // The written NUD alternative behind each nudOrder entry (none: the prefix arm, a capped prefix's seq).
  const nudAlt: Array<RuleExpr | undefined> = [];
  // The NUD alternatives so far that are candidates at every binding power (a token, a bracket
  // or a sequence: a capped one is not, and the prefix arm is no written sequence) — what a later
  // sequence may only repeat (altGuard).
  const nudWritten: RuleExpr[] = [];
  let sawPrefix = false, sawBinary = false, sawPostfix = false, postfixSameLine = false;
  const leds: Bracket[] = [];
  const ledRebind: PrattRule['ledRebind'] = [];
  const ledAccessTail: boolean[] = [];
  const ledLbp: Array<number | null> = [];
  const ledSameLine: boolean[] = [];
  const ledOwnWhen: Array<{ mask: number; val: number } | null> = [];   // a led's own gate (a `when` after its connector); the grammar ladder's LedPrec gate joins it (ledWhen)
  const ledNotLeftLeaf: Array<string[] | null> = [];
  const postfixToks: string[] = [];
  // The hole rule of the template reference in NUD / postfix position. One Pratt rule matches
  // the template token there through ONE arm, so two references naming different hole rules
  // cannot both be honoured: refuse the grammar instead of picking one.
  let nudTplHole: string | undefined, postfixTplHole: string | undefined, nudTplCooked: 'all' | 'substituted' | undefined;
  let nudTplCtx: { keep: number; set: number } | undefined, sawNudTpl = false;
  const oneHole = (where: string, prev: string | undefined, hole: string): string => {
    if (prev !== undefined && prev !== hole) throw new Error(`portable: rule ${name} references its template token in ${where} position with two hole rules (${prev}, ${hole})`);
    return hole;
  };
  for (const alt of alts) {
    let items = alt.type === 'seq' ? alt.items : [alt];
    // A left-recursive continuation may carry a leading `notLeftLeaf(words)` head-leaf guard
    // before the self `$` — strip it and attach the word set to the led it produces.
    let nllWords: string[] | null = null;
    if (items[0].type === 'notLeftLeaf' && items[1]?.type === 'ref' && items[1].name === name) {
      nllWords = items[0].words; items = items.slice(1);
    }
    const startsSelf = items[0].type === 'ref' && items[0].name === name;
    if (!startsSelf) {
      // NUD
      // A token arm; a template reference may stand in a `ctx` group, the word its holes are read
      // in (PrattRule.nudTplCtx; one per NUD position, as its hole rule is).
      const g0 = items.length === 1 && items[0].type === 'group' && items[0].ctx !== undefined && items[0].when === undefined && items[0].atLevel === undefined && items[0].capBelow === undefined ? items[0] : null;
      const tokRef = items.length === 1 && items[0].type === 'ref' ? items[0] : g0 !== null && g0.body.type === 'ref' && g0.body.hole !== undefined ? g0.body : null;
      if (tokRef !== null && a.tokenNames.has(tokRef.name)) {
        nudOrder.push({ kind: 'tok', index: nudToks.length }); nudNames.push(armName(alt)); nudAlt[nudOrder.length - 1] = alt;
        nudToks.push(tokRef.name);
        nudWritten.push(alt);
        if (tokRef.hole !== undefined) nudTplHole = oneHole('NUD', nudTplHole, tokRef.hole);
        if (tokRef.cooked !== undefined) nudTplCooked = tokRef.cooked;
        if (tokRef.hole !== undefined) {
          const eq = g0 !== null ? ctxOf(g0.ctx!, []) as Extract<Step, { t: 'ctx' }> : null;
          const word = eq !== null ? { keep: eq.keep, set: eq.set } : undefined;
          if (sawNudTpl && (word?.keep !== nudTplCtx?.keep || word?.set !== nudTplCtx?.set)) throw new Error(`portable: rule ${name} references its template token in NUD position in two contexts`);
          sawNudTpl = true; nudTplCtx = word;
        }
        continue;
      }
      if (items[0].type === 'prefix') {
        if (!sawPrefix) {
          if ([...L.prefixOps.values()].some((info) => info.capBp === undefined)) { nudOrder.push({ kind: 'prefix' }); nudNames.push(names.ops!.prefix); }
          // A capped prefix operator (cappedPrefix) is the sequence `op $` with its operand at the
          // level's rbp (a ruleBp step), a candidate only below its level (capBelow): the existing
          // steps and guard, so no target spells anything new. Its node is that sequence's.
          for (const [op, info] of L.prefixOps) {
            if (info.capBp === undefined) continue;
            const arm: RuleExpr = { type: 'seq', items: [{ type: 'literal', value: op }, { type: 'ref', name }] };
            nudOrder.push({ kind: 'seq', index: nudSeqs.length, capBp: info.capBp }); nudNames.push(names.ops!.prefix);
            nudSeqGuard.push(altGuard(arm, nudWritten));
            nudSeqs.push([{ t: 'lit', value: op, ttype: litTtype(op) }, { t: 'ruleBp', name, bp: info.rbp }]);
          }
        }
        sawPrefix = true; continue;
      }
      // A capExpr (arrow function): an assignment-level group{capBelow}.
      if (items.length === 1 && items[0].type === 'group' && items[0].capBelow !== undefined) {
        const capBp = L.nudCapOf(items[0]);
        if (capBp === null) throw new Error(`portable: capBelow connector '${items[0].capBelow}' has no binding power (rule ${name})`);
        const b = cutCopy(alt, items[0]).body;
        nudOrder.push({ kind: 'capped', index: nudCapped.length }); nudNames.push(armName(alt)); nudAlt[nudOrder.length - 1] = alt;
        nudCappedGuard.push(altGuard(alt, []));
        nudCapped.push({ steps: (b.type === 'seq' ? b.items : [b]).map((it) => stepOfPratt(it)), capBp });
        continue;
      }
      if (items[0].type === 'literal') {
        const steps = cutItems(alt, items).map((it) => stepOfPratt(it));
        // A NUD of a rule ladder (`['keyof', $]`): its trailing self operand is read at its level's bp.
        const bp = L.nudOperandBp.get(items[0].value), last = steps[steps.length - 1];
        if (bp !== undefined && last?.t === 'rule' && last.name === name) steps[steps.length - 1] = { t: 'ruleBp', name, bp, ...(last.field !== undefined ? { field: last.field } : {}), src: last.src };   // keeps the operand's names
        const lvCap = lvCaps?.nuds.get(alt);
        if (lvCap !== undefined) {
          lvArms++;
          nudOrder.push({ kind: 'seq', index: nudSeqs.length, capBp: lvCap }); nudNames.push(armName(alt)); nudAlt[nudOrder.length - 1] = alt;
          nudSeqGuard.push(altGuard(alt, nudWritten)); nudSeqs.push(steps); continue;
        }
        nudOrder.push({ kind: 'bracket', index: nudBrackets.length }); nudNames.push(armName(alt)); nudAlt[nudOrder.length - 1] = alt; nudBrackets.push({ first: items[0].value, steps }); nudWritten.push(alt); continue;
      }
      // A single transparent group (no context) unwraps to its body (an explicit grouping).
      let nudItems = cutItems(alt, items);
      if (items.length === 1 && items[0].type === 'group' && items[0].ctx === undefined && items[0].when === undefined && items[0].atLevel === undefined) {
        const g = cutCopy(alt, items[0]);
        nudItems = g.body.type === 'seq' ? g.body.items : [g.body];
      }
      const lvCap = lvCaps?.nuds.get(alt);
      if (lvCap !== undefined) lvArms++;
      nudOrder.push({ kind: 'seq', index: nudSeqs.length, ...(lvCap !== undefined ? { capBp: lvCap } : {}) }); nudNames.push(armName(alt)); nudAlt[nudOrder.length - 1] = alt;
      nudSeqGuard.push(altGuard(alt, nudWritten));
      if (lvCap === undefined) nudWritten.push(alt);
      nudSeqs.push(nudItems.map((it) => stepOfPratt(it)));   // general NUD sequence (guarded ident, class expr)
      continue;
    }
    // LED (starts with self): `$ op $` (binary, op slot + trailing self) or `$ <lit> …` (mixfix)
    const restAll = items.slice(1);
    const hasSameLine = restAll[0]?.type === 'sameLine';   // a TS type tail: `$ sameLine '<' …`
    const rest = hasSameLine ? restAll.slice(1) : restAll;
    if (!hasSameLine && rest[0].type === 'op') { sawBinary = true; continue; }
    if (rest[0].type === 'postfix') { sawPostfix = true; postfixSameLine = hasSameLine; continue; }   // postfix operator (`x++`), restricted when `$ sameLine ++`
    const conn = ledConnector(restAll);
    if (conn !== null) {
      const prec = L.ledPrecByConnector.get(conn);   // { lbp, rhsBp } for ternary/in/instanceof
      // A zero-width `when` right after the connector is the led's gate (PrattRule.ledWhen): the
      // connector does not change the word, so testing it before the led is the same test, and the
      // led keeps the shape `<L1> $ <L2> …` its re-bind reads (`[$, 'extends', when(…), $, '?', …]`).
      let k = 1;
      const gates: Array<{ mask: number; val: number }> = [];
      for (let g = rest[k]; g?.type === 'group' && g.when !== undefined && g.ctx === undefined && g.atLevel === undefined && g.capBelow === undefined && g.body.type === 'seq' && g.body.items.length === 0; g = rest[++k]) gates.push(whenTestOf(g.when));
      const ledItems = [rest[0]!, ...rest.slice(k)];
      ledOwnWhen.push(gates.reduce<{ mask: number; val: number } | null>((a, b) => andWhen(a, b, name), null));
      const steps = ledItems.map((it) => stepOfPratt(it));
      const last = steps[steps.length - 1];
      const lastIsOperand = last !== undefined && last.t === 'rule' && last.name === name;   // open binary/ternary operand
      // chain-rhs (`in`/`instanceof`): the trailing self-operand parses at the level's bp (left-chain).
      if (prec && prec.rhsBp !== null && lastIsOperand) steps[steps.length - 1] = { t: 'ruleBp', name, bp: prec.rhsBp, ...(last.field !== undefined ? { field: last.field } : {}), src: last.src };   // keeps the operand's names
      const wordConnector = /^[A-Za-z]/.test(conn);                                           // `in`/`instanceof`/`as` — not a tail
      leds.push({ first: conn, steps });
      // The shape the interpreter's mixfixOf reads past the zero-width tests: a leading `sameLine`
      // (ledSameLine) and the `when` after the connector (the gate above) stand outside the steps.
      // The operand may stand in a `ctx` group (the ternary's middle, [+In]): the re-bind re-runs
      // the operand step (rebind-family.ts rbStep 1), so it re-parses in the group's word too.
      const r1 = ledItems[1], r2 = ledItems[2];
      const selfOp = (e: RuleExpr | undefined): boolean => e?.type === 'ref' ? e.name === name : e?.type === 'group' && e.ctx !== undefined && e.when === undefined && e.body.type === 'ref' && e.body.name === name;
      ledRebind.push(ledItems.length >= 4 && ledItems[0]!.type === 'literal' && selfOp(r1) && r2?.type === 'literal' && litTtype(r2.value) === '$punct' ? keep('rebind', r2.value, { name: `${name}.${armName(alt)}`, steps: steps.slice(1, 3) }) : null);
      ledNames.push(armName(alt)); ledLeftNames.push(names.childOf.get(items[0])!.name);
      ledAccessTail.push(!lastIsOperand && !wordConnector);
      ledLbp.push(prec ? prec.lbp : null);
      ledSameLine.push(hasSameLine);
      ledNotLeftLeaf.push(nllWords);
      continue;
    }
    if (rest.length === 1 && rest[0].type === 'ref' && a.tokenNames.has(rest[0].name)) {   // postfix token (tagged template)
      postfixToks.push(rest[0].name); postfixTokNames.push(armName(alt));
      if (rest[0].cooked !== undefined) throw new Error(`portable: rule ${name}: a cooked template reference in postfix (tagged) position`);
      if (rest[0].hole !== undefined) postfixTplHole = oneHole('postfix', postfixTplHole, rest[0].hole);
      continue;
    }
    throw new Error(`portable: Pratt LED shape not in scope (rule ${name})`);
  }
  // An arm with commit points (RuleExpr.cut) runs its copy with them: its items, and its one group,
  // read from that copy (the same nodes but for the groups and sequences that hold a point).
  function cutItems(alt: RuleExpr, items: RuleExpr[]): RuleExpr[] {
    const c = alt.cut;
    return c === undefined ? items : c.type === 'seq' ? c.items : [c];
  }
  function cutCopy(alt: RuleExpr, g: Extract<RuleExpr, { type: 'group' }>): Extract<RuleExpr, { type: 'group' }> {
    const c = cutItems(alt, [g]);
    if (c.length !== 1 || c[0]!.type !== 'group') throw new Error(`portable: rule ${name} arm '${armName(alt)}': its commit copy is not one group`);
    return c[0] as Extract<RuleExpr, { type: 'group' }>;
  }
  // a self-ref inside a NUD/LED sub-sequence is a fresh parse of this rule
  function stepOfPratt(e: RuleExpr): Step { return e.cutAhead !== undefined ? cutStepOf(e.cutAhead) : named(e, prattNode(e)); }
  // A commit point: its `ahead` items as steps (FIRST's reading of it) and as one positive test.
  function cutStepOf(ahead: RuleExpr[]): Step {
    const steps = ahead.map((x) => stepOf(x)), neg = notOf(steps) as Extract<Step, { is: boolean }>;
    return { t: 'cut', test: { ...neg, is: !neg.is }, ahead: steps };
  }
  function prattNode(e: RuleExpr): Step {
    if (e.type === 'ref' && e.name === name) return { t: 'rule', name };
    if (e.type === 'group' && e.atLevel !== undefined) return stepOf(e);   // a ruleBp step (atLevel)
    if (e.type === 'seq') return { t: 'seq', steps: e.items.map(stepOfPratt) };
    if (e.type === 'sameLine') return { t: 'sameLine' };
    if (e.type === 'adjacent') return { t: 'adjacent' };
    if (e.type === 'not') return reservableOf(e.body) ?? notOf((e.body.type === 'seq' ? e.body.items : [e.body]).map(stepOfPratt));
    if (e.type === 'group' && e.when !== undefined && !e.capBelow) return whenOf(whenOn(e.when), (e.body.type === 'seq' ? e.body.items : [e.body]).map(stepOfPratt));
    if (e.type === 'group' && e.ctx !== undefined && !e.capBelow) return ctxOf(e.ctx, (e.body.type === 'seq' ? e.body.items : [e.body]).map(stepOfPratt));
    if (e.type === 'group' && !e.capBelow) {
      return e.body.type === 'seq' ? { t: 'seq', steps: e.body.items.map(stepOfPratt) } : stepOfPratt(e.body);
    }
    if (e.type === 'sep') return { t: 'sep', elem: stepOfPratt(e.element), delim: e.delimiter };
    if (e.type === 'quantifier' && e.kind === '?') return { t: 'opt', steps: (e.body.type === 'seq' ? e.body.items : [e.body]).map(stepOfPratt) };
    if (e.type === 'quantifier' && e.kind === '*') return { t: 'star', step: stepOfPratt(e.body) };
    if (e.type === 'quantifier' && e.kind === '+') return plusOf(a, e.body, stepOfPratt);
    if (e.type === 'literal') return { t: 'lit', value: e.value, ttype: litTtype(e.value) };
    return stepOf(e);   // names its step itself (`named` again finds the same names)
  }
  if (lvArms !== (lvCaps?.nuds.size ?? 0)) throw new Error(`portable: rule ${name}: ${(lvCaps?.nuds.size ?? 0) - lvArms} NUD arm(s) with a level cap are not lowered as a sequence arm`);
  const prefix = sawPrefix
    ? [...L.prefixOps.entries()].filter(([, info]) => info.capBp === undefined).map(([op, info]) => ({ op, rbp: info.rbp, requireAssignTarget: !!info.requireAssignTarget, form: (L.postfixOpValues.has(op) ? FORM_NOT_TARGET : FORM_UNARY) as AssignForm, ...(info.when ? { when: info.when } : {}), ...(lvCaps?.prefix.has(op) ? { cap: lvCaps.prefix.get(op)! } : {}) }))
    : [];
  const binary = sawBinary
    ? [...L.opTable.entries()].filter(([, info]) => info.position === 'infix').map(([op, info]) => ({ op, lbp: info.lbp, rbp: info.rbp, requireAssignTarget: !!info.requireAssignTarget, noUnaryLhs: L.noUnaryLhsOps.has(op), ...(L.operandsAtOps.has(op) ? { operandsAt: true as const } : {}), ...(L.skipOps.has(op) ? { skipped: true as const } : {}), ...(info.assignTargetCtx !== undefined ? { assignTargetCtx: true as const } : {}) }))
    : [];
  const postfix = sawPostfix
    ? [...L.opTable.entries()].filter(([, info]) => info.position === 'postfix').map(([op, info]) => ({ op, lbp: info.lbp, requireAssignTarget: !!info.requireAssignTarget }))
    : [];
  const ledForm = leds.map((l): AssignForm => L.binaryConnectors.has(l.first) ? FORM_NOT_TARGET : FORM_TARGET);
  const endsInOperand = (steps: Step[]): boolean => { const l = steps[steps.length - 1]; return l !== undefined && l.t === 'rule' && l.name === name; };
  // A NUD ending in an operand read at an operator's level (a capped prefix operator's `op operand`,
  // a type assertion's `<T> operand`) is prefix-shaped: it closes the tail and has the prefix form.
  const endsInLevelOperand = (steps: Step[]): boolean => { const l = steps[steps.length - 1]; return l !== undefined && l.t === 'ruleBp' && l.name === name; };
  const nudBracketClosesTail = nudBrackets.map((b) => endsInOperand(b.steps) || endsInLevelOperand(b.steps));
  const nudSeqClosesTail = nudSeqs.map((st) => endsInOperand(st) || endsInLevelOperand(st));
  const nudBracketForm = nudBrackets.map((b): AssignForm => (endsInLevelOperand(b.steps) ? FORM_UNARY : FORM_TARGET));
  const nudSeqForm = nudSeqs.map((st): AssignForm => (endsInLevelOperand(st) ? FORM_UNARY : FORM_TARGET));
  // A trailing NEGATIVE lookahead closes the tail (`Foo<T>` then no `(`); a positive one asserts that a
  // continuation follows (Python's `&t_lookahead`) and leaves it open (interpreter.ts negativeLook).
  const ledClosesTail = leds.map((l, i) => { const last = l.steps[l.steps.length - 1]; return !ledAccessTail[i] || ((last?.t === 'look' || last?.t === 'ahead' || last?.t === 'aheadCtx') && !last.is); });
  const capsFromTail = (steps: Step[]): boolean => nudCapped.length > 0 && endsInOperand(steps);
  const nudBracketCapsFromTail = nudBrackets.map((b) => capsFromTail(b.steps));
  const nudSeqCapsFromTail = nudSeqs.map(capsFromTail);
  const ledCapsFromTail = leds.map((l) => capsFromTail(l.steps));
  // A template token arm also matches an interpolated template (its head token), so it is in `rest`.
  const nudDispatch = dispatchOf(nudOrder.map((a): TokenSet | null => {
    switch (a.kind) {
      case 'tok': return nudTplHole !== undefined && templateTokens.has(nudToks[a.index]!) ? null : { lits: [], toks: [nudToks[a.index]!] };
      case 'bracket': return { lits: [nudBrackets[a.index]!.first], toks: [] };
      case 'seq': return nudSeqGuard[a.index]?.first ?? null;
      case 'capped': return nudCappedGuard[a.index]?.first ?? null;
      case 'prefix': return null;
    }
  }));
  // The commit points (RuleExpr.cut): the arms whose steps hold a `cut` step.
  const nudCut = nudAlt.flatMap((alt, arm) => {
    if (alt?.cut === undefined) return [];
    if (nudOrder[arm]!.kind === 'tok') throw new Error(`portable: rule ${name} arm '${armName(alt)}': a commit point in a one-token arm`);
    return [{ arm }];
  });
  return { kind: 'pratt', ...(nudCut.length ? { nudCut } : {}), name, nudToks, nudBrackets, nudSeqs, nudSeqGuard, nudSeqPredictive: false, nudBracketClosesTail, nudSeqClosesTail, nudBracketForm, nudSeqForm, nudBracketCapsFromTail, nudBracketClose: nudBrackets.map(() => null), nudSeqCapsFromTail, nudCapped, nudCappedGuard, nudOrder, nudNames, nudDispatch, prefix, binary, leds, ledNames, ledLeftNames, ledAccessTail, ledLbp, ledSameLine, ledNotLeftLeaf, ledWhen: ledOwnWhen, ledForm, ledClosesTail, ledCapsFromTail, ledRebind, ledClean: [], postfixToks, postfixTokNames, postfix, postfixSameLine, opNames: names.ops ?? null, ...(nudTplHole !== undefined ? { nudTplHole } : {}), ...(postfixTplHole !== undefined ? { postfixTplHole } : {}), ...(nudTplCooked !== undefined ? { nudTplCooked } : {}), ...(nudTplCtx !== undefined ? { nudTplCtx } : {}) };
}

// ── Lex integer ids (kid = kind index, lid = text/literal index) ──
//
// Parser matching hot paths compare u16/uint16/number instead of strings. kid indexes
// `kids` (token kind names); lid indexes `lids` (literal texts). lid is a pure function of
// text and is independent of kind — matching the existing `match_lit` (text-only) contract.

export type LexIdPlan = {
  kids: string[];   // kids[0]='' reserved for punct (kind=""); then tokens in decl order + engine-emitted (NEWLINE, $template*)
  lids: string[];   // lids[0]='' = "not any literal"; then puncts (longest-first), then the other non-word texts, then the words (each lexicographically)
  gtComps: string[];   // ir.gtComps: lids composed from single-character tokens, never lexed
  /** The first word lid: a literal matched in the tree is a `$keyword` leaf exactly when its text
   *  is a word (isKeywordLiteral; a `$punct` leaf otherwise), and the words are the lids
   *  from here on, so a target tells the two apart by its lid and no site passes the type. */
  kwLid: number;
  /** ParserIR.guards. The parser then knows, beside the lexer's, the tokens a run for the place of an error marks (place.algo.ts):
   *  the literal id `lids.length` for a token without a literal, and for one with a literal its kind + `kids.length`. */
  guards: readonly number[] | null;
};
/** The parser's literal ids and kinds: the lexer's, and those of marked tokens (LexIdPlan.guards). */
export const lidCount = (plan: LexIdPlan): number => plan.lids.length + (plan.guards ? 1 : 0);
export const kidCount = (plan: LexIdPlan): number => plan.kids.length * (plan.guards ? 2 : 1);

/**
 * The token kinds that can carry a literal text, by the lexer's plan: `''` (punctuation) for a
 * punctuation literal the lexer scans, each scanned kind whose shape admits the text
 * (tokenLiterals: the literals a kind's token is looked up among), and the template pieces whose
 * delimiters admit it (templateLiterals). A superset, as those are: a kind not listed never
 * carries the literal, so a token with the literal's id has one of these kinds.
 */
export function literalKinds(ir: Pick<ParserIR, 'tokens' | 'tpl' | 'elements' | 'identToken' | 'identLike' | 'puncts'>): (text: string) => ReadonlySet<string> {
  const memo = new Map<string, Set<string>>();
  return (text) => {
    let ks = memo.get(text);
    if (ks === undefined) {
      ks = new Set<string>();
      if (ir.puncts.includes(text)) ks.add('');
      for (const t of scannedTokens(ir)) if (tokenLiterals(ir, t, [text]).length) ks.add(t.name);
      const tl = templateLiterals(ir, [text]);
      if (ir.tpl && tl.whole.length) ks.add(ir.tpl.token);
      if (tl.head.length) ks.add('$templateHead');
      if (tl.middle.length) ks.add('$templateMiddle');
      if (tl.tail.length) ks.add('$templateTail');
      memo.set(text, ks);
    }
    return ks;
  };
}

/** Collect every literal text that appears in the Step IR (match_lit / altlit / sep / FIRST / Pratt). */
function collectStepLitTexts(steps: Step[], out: Set<string>): void {
  for (const s of steps) {
    switch (s.t) {
      case 'lit': out.add(s.value); break;
      case 'altlit': for (const o of s.opts) out.add(o.value); break;
      case 'sep': out.add(s.delim); collectStepLitTexts([s.elem], out); break;
      case 'ctx': case 'mk': collectStepLitTexts(s.steps, out); break;
      case 'star': collectStepLitTexts([s.step], out); break;
      case 'opt': case 'seq': collectStepLitTexts(s.steps, out); break;
      case 'alt': for (const b of s.branches) collectStepLitTexts(b, out); break;
      default: break;
    }
  }
}

/** The kinds a lexer's machine emits beside the scanned ones (`ParserIR.tokens`): the newline
 *  token, an indent grammar's structural tokens and its block scalar, the pieces of an
 *  interpolated template. The one list of them: the kid table and the commit analysis' "every
 *  kind a parser can buffer" both read it. */
/** The tokens the indent lexer makes itself (no pattern of theirs is matched). */
const indentKinds = (c: IndentPlan): string[] => [c.indentToken, c.dedentToken, c.newlineToken, ...(c.blockScalar ? [c.blockScalar.token] : []), ...(c.rawBlock !== null ? [c.rawBlock] : [])];
export function engineKinds(ir: { newlineCfg: NewlineCfg | null; indent?: IndentPlan | undefined; tpl: ParserIR['tpl'] }): string[] {
  return [
    ...(ir.newlineCfg ? [ir.newlineCfg.token] : []),
    ...(ir.indent ? indentKinds(ir.indent) : []),
    ...(ir.tpl ? ['$templateHead', '$templateMiddle', '$templateTail'] : []),
  ];
}

/**
 * Build stable kid/lid tables for a ParserIR. Semantics:
 * - kid(kind) = kids.indexOf(kind) (kidOf); punct kind "" → 0.
 * - lid(text) = lids.indexOf(text) (lidOf), independent of kind; a token whose text is no literal has lid 0.
 */
export function buildLexIdPlan(ir: ParserIR): LexIdPlan {
  // kids: '' + lexer token names (declaration order) + engine-emitted kinds not already present
  const kids: string[] = [''];
  const seenKid = new Set<string>(['']);
  const addKid = (k: string) => { if (!seenKid.has(k)) { seenKid.add(k); kids.push(k); } };
  for (const t of ir.tokens) addKid(t.name);
  for (const k of engineKinds(ir)) addKid(k);

  // lids universe: puncts + keyword/other lit texts from IR + regexCtx text sets + tpl delimiters
  const litTexts = new Set<string>();
  for (const p of ir.puncts) litTexts.add(p);
  for (const x of ir.spareLits) litTexts.add(x);
  for (const r of ir.rules) {
    if (r.kind === 'rd') {
      for (const alt of r.alts) collectStepLitTexts(alt, litTexts);
    } else {
      for (const b of r.nudBrackets) { litTexts.add(b.first); collectStepLitTexts(b.steps, litTexts); }
      for (const seq of r.nudSeqs) collectStepLitTexts(seq, litTexts);
      for (const c of r.nudCapped) collectStepLitTexts(c.steps, litTexts);
      for (const p of r.prefix) litTexts.add(p.op);
      for (const b of r.binary) litTexts.add(b.op);
      for (const b of r.leds) { litTexts.add(b.first); collectStepLitTexts(b.steps, litTexts); }
      for (const p of r.postfix) litTexts.add(p.op);
      for (const nll of r.ledNotLeftLeaf) if (nll) for (const x of nll) litTexts.add(x);
    }
  }
  for (const body of ir.lookaheads) collectStepLitTexts(body, litTexts);
  for (const s of ir.tokenSets) for (const x of s.lits) litTexts.add(x);
  for (const x of ir.ctxWords) if (x !== undefined) litTexts.add(x);
  if (ir.regexCtx) {
    for (const x of ir.regexCtx.divisionTexts) litTexts.add(x);
    for (const x of ir.regexCtx.regexTexts) litTexts.add(x);
    for (const x of ir.regexCtx.parenHeadKw) litTexts.add(x);
    for (const x of ir.regexCtx.memberAccess) litTexts.add(x);
    for (const x of ir.regexCtx.postfixAfterValue) litTexts.add(x);
    for (const x of ['(', ')']) litTexts.add(x);   // the rule reads the brackets of a head (`if (x) /re/`), which a grammar need not have
  }
  if (ir.tpl) {
    litTexts.add(ir.tpl.open);
    litTexts.add(ir.tpl.interpOpen);
    litTexts.add(ir.tpl.interpClose);
    litTexts.add(ir.tpl.braceOpen);
  }
  if (ir.elements) {
    const e = ir.elements;
    for (const x of e.root ? [e.tagOpen, e.tagClose, e.closeMarker] : [e.tagOpen, e.tagClose, e.holeOpen, e.holeClose, '=', '(', ')']) litTexts.add(x);
  }
  if (ir.newlineCfg) {
    for (const x of ir.newlineCfg.flowOpen) litTexts.add(x);
    for (const x of ir.newlineCfg.flowClose) litTexts.add(x);
  }
  if (ir.indent) for (const x of [...ir.indent.flowOpen, ...ir.indent.flowClose, ir.indent.keyValueSep, ...ir.indent.compactIndicators]) litTexts.add(x);

  // Stable order: puncts longest-first (ir.puncts, never words), then the remaining non-word texts,
  // then the words, each lexicographically: the words are one range from kwLid on.
  const punctSet = new Set(ir.puncts);
  const rest = [...litTexts].filter((t) => !punctSet.has(t)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lids: string[] = ['', ...ir.puncts, ...rest.filter((t) => !isKeywordLiteral(t)), ...rest.filter((t) => isKeywordLiteral(t))];
  const kwLid = lids.findIndex((t, i) => i > 0 && isKeywordLiteral(t));
  if (lids.some((t, i) => i > 0 && isKeywordLiteral(t) !== (kwLid >= 0 && i >= kwLid))) throw new Error('buildLexIdPlan: a punctuation literal is a word');
  return { kids, lids, gtComps: ir.gtComps, kwLid: kwLid < 0 ? lids.length : kwLid, guards: ir.guards ?? null };
}

/**
 * ParserIR.tokenSets as bit rows, the one table every target prints for its `ahead` test. There is
 * one row per token key: row `lid` for each lid, then row `kidBase + kid` for each kid; bit k of a
 * row says whether that key is a member of set k. A token t is in set k iff bit k of row `t.lid` or
 * of row `kidBase + t.kid` is set (lid 0, "no literal", and kid 0 are never members). Row r is
 * `words[r * width .. (r + 1) * width)`, 32 bits per word, low bit first, so a test reads word
 * `k >> 5` of the token's two rows: at a call site k is a constant, so that word's offset and the
 * mask `1 << (k & 31)` are constants and the test is two loads keyed by the token's own ids.
 */
export type TokenSetBits = { width: number; kidBase: number; words: number[] };
// The words of a row of the token-set table: at least n, and a count whose row offset (the id times the row's
// bytes) a target computes in one address step: 2^j, 3·2^j, 5·2^j or 9·2^j words (x86: one lea with a scaled
// index, or a shift). Seven words took three instructions per row instead of one (the emitted Rust's
// in_token_set: 15 instructions at 7 words, 11 at 5, 6, 9 and 10, 10 at 8), and the test runs in every first-set
// dispatch; the padding words are zeros, never read as a set.
function rowWords(n: number): number {
  for (let w = n; ; w++) { let a = w; while (a % 2 === 0) a /= 2; if (a === 1 || a === 3 || a === 5 || a === 9) return w; }
}
export function tokenSetBits(plan: LexIdPlan, sets: readonly TokenSet[]): TokenSetBits {
  const kidBase = lidCount(plan);
  const width = rowWords(Math.max(1, Math.ceil(sets.length / 32)));
  const words = new Array<number>((kidBase + kidCount(plan)) * width).fill(0);
  const put = (row: number, k: number) => { words[row * width + (k >>> 5)] = (words[row * width + (k >>> 5)] | (1 << (k & 31))) >>> 0; };
  sets.forEach((s, k) => {
    for (const l of s.lits) {
      const lid = plan.lids.indexOf(l);
      if (lid <= 0) throw new Error(`tokenSetBits: literal ${JSON.stringify(l)} has no lid`);
      put(lid, k);
    }
    for (const t of s.toks) {
      const kid = plan.kids.indexOf(t);
      if (kid <= 0) throw new Error(`tokenSetBits: token kind ${JSON.stringify(t)} has no kid`);
      put(kidBase + kid, k);
      if (plan.guards) put(kidBase + plan.kids.length + kid, k);
    }
  });
  for (const k of plan.guards ?? []) { put(plan.lids.length, k); for (let i = 0; i < plan.kids.length; i++) put(kidBase + plan.kids.length + i, k); }
  return { width, kidBase, words };
}

/** The context bit and the literal id of each word of ParserIR.ctxWords (an `aheadCtx` test
 *  refuses the token when the context has the bit and the token's lid is the word's). */
export function ctxWordLids(ir: ParserIR, plan: LexIdPlan): Array<{ bit: number; lid: number }> {
  return ir.ctxWords.flatMap((w, i) => {
    if (w === undefined) return [];
    const lid = plan.lids.indexOf(w);
    if (lid <= 0) throw new Error(`portable: context word ${JSON.stringify(w)} has no literal id`);
    return [{ bit: 1 << i, lid }];
  });
}
/** The bits of the word an `aheadCtx` test reads (those ParserIR.ctxWords names a word for). */
export const ctxWordBits = (ir: Pick<ParserIR, 'ctxWords'>): number => ir.ctxWords.reduce((m, w, i) => (w === undefined ? m : m | (1 << i)), 0);
/** A literal's lid. A text the grammar has no literal of fails the emission (at run time such a token has lid 0). */
export function lidOf(plan: LexIdPlan, text: string): number {
  const i = plan.lids.indexOf(text);
  if (i < 0) throw new Error(`lidOf: the grammar has no literal ${JSON.stringify(text)} (its id would be that of every token without a literal; lidsIn skips it)`);
  return i;
}
/** The ids of those of texts that are the grammar's literals: for a list more than one grammar shares. */
export const lidsIn = (plan: LexIdPlan, texts: readonly string[]): number[] => texts.filter((t) => plan.lids.includes(t)).map((t) => lidOf(plan, t));

/** Whether some led of the grammar has a re-bind (PrattRule.ledRebind): the runtime then has the
 *  one re-bind function. */
/** The grammar has a capped prefix operator: a NUD sequence arm with a cap (NudRef.capBp). */
/** The grammar has a commit point (PrattRule.nudCut): recovery's Pratt records carry the P_CUT section. */
export const hasNudCuts = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.nudCut !== undefined);
/** A prefix operator has a level cap (PrattRule.prefix cap): every recovery prefix row carries one. */
/** The grammar has an operandsAt operator (PrattRule.binary): its recovery rows carry the opAt / skip cells. */
export const hasOperandsAt = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.binary.some((b) => b.operandsAt));
export const hasPrefixCaps = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.prefix.some((p) => p.cap !== undefined));
export const hasCappedSeq = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.nudOrder.some((a) => a.kind === 'seq' && a.capBp !== undefined));
/** NUD arm i's (PrattRule.nudOrder) form without declared contexts: FORM_UNARY for a prefix-shaped
 *  bracket / sequence arm (nudBracketForm / nudSeqForm), else FORM_TARGET (a prefix arm's is its operator's). */
export const nudLowForm = (r: PrattRule, i: number): AssignForm => {
  const a = r.nudOrder[i]!;
  return a.kind === 'bracket' ? r.nudBracketForm[a.index]! : a.kind === 'seq' ? r.nudSeqForm[a.index]! : FORM_TARGET;
};
/** The grammar has a prefix-shaped NUD bracket or sequence arm (PrattRule.nudSeqForm): its form is not FORM_TARGET. */
export const hasUnaryNud = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && (r.nudBracketForm.some((f) => f !== FORM_TARGET) || r.nudSeqForm.some((f) => f !== FORM_TARGET)));
/** Whether two leds of a rule share a start (PrattRule.ledAlike). */
export const hasSharedStart = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.ledAlike?.some((n) => n > 0) === true);
export const hasRebind = (ir: Pick<ParserIR, 'rules'>): boolean => ir.rules.some((r) => r.kind === 'pratt' && r.ledRebind.some((x) => x !== null));
/** The re-bind's brackets (the interpreter's matchMixfixLed counts `( [ {` against `) ] }`): the
 *  literal ids of those that are the grammar's literals (a text no literal has is no token's). */
export function rebindBrackets(ids: LexIdPlan): { opens: number[]; closes: number[] } {
  const of = (texts: string[]) => lidsIn(ids, texts);
  return { opens: of(BRACKET_PAIRS.map((p) => p[0])), closes: of(BRACKET_PAIRS.map((p) => p[1])) };
}
/** A Pratt rule's operator tables keyed by literal id: the one description of the binding-power
 *  lookups (binary LED, prefix NUD, postfix LED) that every printer renders as its lookup (a
 *  `match`, a lid-indexed array, a record). Entries in the rule's declaration order, at most one
 *  per lid in each table; `size` = the number of literal ids, so a table of that length takes any
 *  token's lid as its index. */
export type PrattOpTables = {
  size: number;
  // left: in a grammar with target contexts, an operator whose left operand's form is read (ctx:
  // assignTargetOps' pass bit, which the left must have; acc: the pass bits the node takes from it).
  // Decided per operator here, at generation time: an operator without `left` tests no form
  // beyond tgt / noUnary and its node's form is a constant, so the printers' tables keep their
  // four columns and the LED loop reads `left` only behind the table's one test bit
  // (binTestsLeft), through a switch on the few operators that have it (binLeftOps).
  bin: Array<{ lid: number; lbp: number; rbp: number; tgt: boolean; noUnary: boolean; opAt: boolean; skip: boolean; lv: boolean; left?: { ctx: number; acc: number } }>;   // lv: its right operand is a counted site (binRhsCounted); opAt / skip: PrattRule.binary operandsAt / skipped
  pre: Array<{ lid: number; rbp: number; tgt: boolean; form: number; when?: { mask: number; val: number }; cap?: number }>;   // when: a gated operator (PrattRule.prefix); cap: its level cap
  post: Array<{ lid: number; lbp: number; tgt: boolean }>;
};
/** Whether binary operator b's right operand is a counted call site of the nesting limit: a
 *  right-associative one's (rbp < lbp: a chain `a = b = c` calls at the same minBp, unboundedly),
 *  never a left-associative one's (depthPlan: bounded by the distinct binding powers). */
export const binRhsCounted = (r: PrattRule, b: { lbp: number; rbp: number }): boolean => r.lv?.binary === true && b.rbp < b.lbp;
export function prattOpTables(r: PrattRule, plan: LexIdPlan): PrattOpTables {
  const keyed = <T extends { op: string }, U>(table: string, xs: T[], f: (x: T, lid: number) => U): U[] => {
    const seen = new Set<number>();
    return xs.map((x) => {
      const lid = plan.lids.indexOf(x.op);
      if (lid <= 0) throw new Error(`portable: ${r.name}: ${table} operator ${JSON.stringify(x.op)} has no literal id`);
      if (seen.has(lid)) throw new Error(`portable: ${r.name}: ${table} operator ${JSON.stringify(x.op)} is declared twice`);
      seen.add(lid);
      return f(x, lid);
    });
  };
  return {
    size: lidCount(plan),
    bin: keyed('binary', r.binary, (b, lid) => ({ lid, lbp: b.lbp, rbp: b.rbp, tgt: b.requireAssignTarget, noUnary: b.noUnaryLhs, opAt: !!b.operandsAt, skip: !!b.skipped, lv: binRhsCounted(r, b), ...(r.binForm && (b.needCtx || b.accLeft) ? { left: { ctx: b.needCtx ?? 0, acc: b.accLeft ?? 0 } } : {}) })),
    pre: keyed('prefix', r.prefix, (p, lid) => ({ lid, rbp: p.rbp, tgt: p.requireAssignTarget, form: p.form | (r.preLeaf ?? 0), ...(p.when ? { when: p.when } : {}), ...(p.cap !== undefined ? { cap: p.cap } : {}) })),
    post: keyed('postfix', r.postfix, (p, lid) => ({ lid, lbp: p.lbp, tgt: p.requireAssignTarget })),
  };
}

/** A Pratt rule's operator read as ONE table load: a u32 row per literal id, the table's length a
 *  power of two (`size`, so `lid & (size - 1)` is in range by construction: no bounds check), and
 *  every operator test of the LED loop a bit or field of the row, the led group the lid selects
 *  included. Why a row and not a `match` per table: how a compiler lowers a match on the lid (a
 *  lookup table, a range compare, compares folded into neighbouring conditions) and whether it
 *  inlines a match function depend on the lid VALUES and on the call sites, so a renumbering or a
 *  second call site moved the Rust loop by 1-5% with the same work (docs/MEASUREMENT.md "What moves
 *  the Pratt loop's instruction count"). The loop loads the row of the buffered token once
 *  (PrattLowering.opRow) and every test reads it. Fields (OP_ROW):
 *  bits 0-5 the binary lbp (0: not a binary operator; every lbp is >= 1 and min_bp >= 0, so
 *  `lbp <= min_bp` also refuses a non-operator), 6-11 its rbp, 12-17 the postfix lbp (0: none; the
 *  same `plbp > min_bp` test), 18 the binary test bit (binTestsLeft), 19 noUnaryLhs, 20 the postfix
 *  requireAssignTarget, 21 a composite lead (the lid a composite operator such as `>>` begins with: the
 *  operator read extends it), 22 the binary right operand is a counted site of the nesting limit
 *  (binRhsCounted), 23 operandsAt (the operator fails on an operand of FORM_SKIP), 24 skipped (its node's
 *  form is FORM_SKIP: `(row >>> 23) & 2` is the bit to OR into FORM_NOT_TARGET), 25-26 free (a lane
 *  adds a per-operator flag here), 27-31 the led
 *  group's dense index (1..k in the rule's group order, 0: no led starts with the lid): the led
 *  switch is `row >> 27`, cases 1..k, so its lowering is a dense jump table whatever the lids. */
export const OP_ROW = { bpMask: 0x3f, rbpShift: 6, postShift: 12, test: 1 << 18, noUnary: 1 << 19, postTgt: 1 << 20, lead: 1 << 21, lv: 1 << 22, opAt: 1 << 23, skip: 1 << 24, skipShift: 23, ledShift: 27, ledMax: 31 } as const;
export type PrattOpRow = { size: number; rows: number[]; ledIdx: Map<number, number> };
// ask: the slash forms, where the LED loop's demand (slashDemands) is a group of the row's: the last one, of the row
// of a token of no literal, which is no operator, so the loop ends there when the demand is refused.
export function prattOpRow(r: PrattRule, plan: LexIdPlan, ask?: SlashForms): PrattOpRow {
  const ops = prattOpTables(r, plan);
  let size = 1;
  while (size < ops.size) size <<= 1;
  const rows = new Array<number>(size).fill(0);
  const fits = (bp: number) => bp >= 0 && bp <= OP_ROW.bpMask;
  for (const b of ops.bin) {
    if (b.lbp < 1 || !fits(b.lbp) || !fits(b.rbp)) throw new Error(`portable: ${r.name}: binary lid ${b.lid}: binding powers ${b.lbp}/${b.rbp} do not fit the operator row (1..${OP_ROW.bpMask})`);
    rows[b.lid] |= b.lbp | (b.rbp << OP_ROW.rbpShift) | (binTestsLeft(b) ? OP_ROW.test : 0) | (b.noUnary ? OP_ROW.noUnary : 0) | (b.opAt ? OP_ROW.opAt : 0) | (b.skip ? OP_ROW.skip : 0) | (b.lv ? OP_ROW.lv : 0);
  }
  for (const p of ops.post) {
    if (p.lbp < 1 || !fits(p.lbp)) throw new Error(`portable: ${r.name}: postfix lid ${p.lid}: lbp ${p.lbp} does not fit the operator row (1..${OP_ROW.bpMask})`);
    rows[p.lid] |= (p.lbp << OP_ROW.postShift) | (p.tgt ? OP_ROW.postTgt : 0);
  }
  // the lead bit only where the operator read can find an operator: a rule with binary operators
  if (ops.bin.length > 0) for (const c of plan.gtComps) {
    const lead = plan.lids.indexOf(c[0]!);
    if (lead > 0) rows[lead] |= OP_ROW.lead;
  }
  const ledIdx = new Map<number, number>();
  const asks = ask !== undefined && r.leds.length > 0 && slashDemands(r, ask).led;
  if (asks && rows[0]) throw new Error(`portable: ${r.name}: an operator row for a token of no literal`);
  for (const lid of [...groupByPreserveOrder(r.leds, (b) => lidOf(plan, b.first)).map((g) => g.key as number), ...(asks ? [0] : [])]) {
    if (ledIdx.size === OP_ROW.ledMax) throw new Error(`portable: ${r.name}: more than ${OP_ROW.ledMax} led groups do not fit the operator row`);
    ledIdx.set(lid, ledIdx.size + 1);
    rows[lid] |= ledIdx.size << OP_ROW.ledShift;
  }
  return { size, rows: rows.map((x) => x >>> 0), ledIdx };
}

/** The table's test bit of a binary operator: its left operand's form is read (requireAssignTarget, or a
 *  declared target context's `left`); an operator without it reads nothing more. */
export const binTestsLeft = (b: PrattOpTables['bin'][number]): boolean => b.tgt || b.left !== undefined;
/** The operators whose left operand a target context reads (PrattOpTables bin `left`), for the
 *  printers' switch behind the test bit; an operator of the switch is never also requireAssignTarget
 *  (assignTargetOps and lhsAssignTarget are exclusive: api.ts). */
export function binLeftOps(ops: PrattOpTables): Array<{ lid: number; ctx: number; acc: number }> {
  return ops.bin.flatMap((b) => {
    if (b.left === undefined) return [];
    if (b.tgt) throw new Error(`portable: operator lid ${b.lid} both requires a target and is read by a target context`);
    return [{ lid: b.lid, ...b.left }];
  });
}
/** What a Pratt rule's printers read of its forms (assign-targets.ts; without target contexts
 *  a postfix token's 0, a postfix or binary node's 1), derived once. Behind
 *  the operator row's test bit: the left operand's `test` ('left': leftOps' switch, else the low bits;
 *  'demand': the low bits, else a twin number goes to the cold <rule>_demand; 'low') and the binary
 *  node's form `bin` ('leaf': binLeaf, plus keep's pass bits; 'demand': demForm for a demand
 *  operator (dem), else 1; 'one'). `lid`: the test or the form reads the operator's lid. */
export type PrattForms = {
  post: number; tpl: { key: string; form: number };   // tpl: the interpolated-template postfix's
  postTok(kid: number): { key: string; form: number };   // the postfix token arm a kind selects (the first declared): its node key, its form
  leftOps: Array<{ lid: number; ctx: number; acc: number }>; keep: PrattForms['leftOps'];   // keep: those whose node takes pass bits from the left operand
  dem: number[]; demForm: number; defer: number;         // DemandIR: 1 | assigned; the twin number's mask
  test: 'left' | 'demand' | 'low'; bin: 'leaf' | 'demand' | 'one'; binLeaf: number; lid: boolean;
  // the rule has an operandsAt operator (OP_ROW.opAt): the binary path tests both operands for FORM_SKIP
  // and a binary node's form takes the row's skip bit (FORM_NOT_TARGET | 2); without one, neither is printed
  opAt: boolean;
  // an operator whose operand fails ends the loops around too (binaryForms `once`). Not with on-demand target contexts:
  // their twins read the capped flag of an operand (target-ts.ts _dfix)
  once: boolean;
};
/** Whether a loop of the grammar may end at an operator whose operand failed (binaryForms `once`): the parser that recovers then
 *  notes when it does (`repairs`, a field of its state). */
export const endsLoops = (ir: Pick<ParserIR, 'rules' | 'assignTargets'>): boolean => ir.assignTargets?.demand === undefined && ir.rules.some((r) => r.kind === 'pratt' && r.binary.length > 0);
export function prattForms(r: PrattRule, ir: Pick<ParserIR, 'tpl' | 'assignTargets'>, ids: LexIdPlan): PrattForms {
  const postTok = (kid: number) => {
    const j = r.postfixToks.findIndex((tok) => kidOf(ids, tok) === kid);
    return { key: `post${j}`, form: r.postfixTokForm?.[j] ?? 0 };
  };
  const leftOps = binLeftOps(prattOpTables(r, ids)), D = ir.assignTargets?.demand, dem = demandLids(r, ids, D);
  return {
    postTok, tpl: ir.tpl ? postTok(kidOf(ids, ir.tpl.token)) : { key: 'post0', form: 0 }, post: r.postForm ?? 1,
    leftOps, keep: leftOps.filter((o) => o.acc), dem, demForm: 1 | (D?.assigned ?? 0), defer: D?.defer ?? 0,
    test: leftOps.length ? 'left' : dem.length ? 'demand' : 'low',
    bin: r.binForm ? 'leaf' : dem.length ? 'demand' : 'one',
    binLeaf: 1 | (r.binForm?.leaf ?? 0),
    lid: leftOps.length > 0 || dem.length > 0,
    opAt: r.binary.some((b) => b.operandsAt),
    once: D === undefined,
  };
}

/** The binary operator's tests and its node's form, over how a target spells their parts: `refuse`, the left operand
 *  is none the operator takes; `refuseRight` (null: no such test), the right one, after it parsed; `form`, the node's.
 *  `once` (null: never): an operator whose right operand failed is not tried again. The loop ends at it, and the loop around, whose
 *  operand this node is, finds the same operator at the same token: it would read the same operand again and fail again, and so each
 *  loop around that, twice the work with every level (`k = l > <S>{` in TSX, nested). So the node is left capped: as after an
 *  assignment-level arrow, no loop around it takes an operator. Not at an operator that tests its left operand (or a postfix one):
 *  there a loop around does not end, it fails (`a = b = ]`: the loop of `b` ends at the second `=`, and around it `a = b` is no target).
 *  Nor while a broken text is recovered (`strict`): the interpreter's loop around tries the operand again with repairs. */
export type OperandSpell = {
  is(flag: number): string;                      // the operator row's flag is set
  clear(mask: number): string;                   // none of the row's bits in the mask is set
  strict: string | null;                         // no recovery is under way (null: the parser has none)
  low(form: string): string; left: string; right: string;   // a form's low bits (FORM_LOW); the two operands' forms
  eq: string; ne: string;
  test: string;                                  // the left operand fails its context or demand (PrattForms.test 'left' / 'demand')
  keep: string; dem: string; skip: string;       // the node's pass bits from the left operand; a demand operator's form; the row's skip bit
};
export const binaryForms = (F: PrattForms, E: OperandSpell): { refuse: string; refuseRight: string | null; form: string; once: string | null } => ({
  refuse: `${E.is(OP_ROW.test)} && ${F.test === 'low' ? `${E.low(E.left)} ${E.ne} 0` : E.test} || ${E.is(OP_ROW.noUnary)} && ${E.low(E.left)} ${E.eq} ${FORM_UNARY}${F.opAt ? ` || ${E.is(OP_ROW.opAt)} && ${E.low(E.left)} ${E.eq} ${FORM_SKIP}` : ''}`,
  refuseRight: F.opAt ? `${E.is(OP_ROW.opAt)} && ${E.low(E.right)} ${E.eq} ${FORM_SKIP}` : null,
  once: F.once ? `${E.clear(OP_ROW.test | OP_ROW.noUnary | OP_ROW.opAt | OP_ROW.bpMask << OP_ROW.postShift)}${E.strict === null ? '' : ` && ${E.strict}`}` : null,
  form: `${F.bin === 'leaf' ? `${F.binLeaf}${F.keep.length ? ` | ${E.keep}` : ''}` : F.bin === 'demand' ? E.dem : '1'}${F.opAt ? ` | ${E.skip}` : ''}`,
});

/** The LED loop's exits: the literal ids of a Pratt rule's led groups (its leds by first literal)
 *  after which the loop ENDS when every arm of the group was tried and failed. The reference
 *  (interpreter.ts parsePratt) goes on to the operator table when no led matched; it can match only
 *  a token that a later check of the loop takes: a postfix token (by the kinds the lexer gives the
 *  literal, or the head of an interpolated template), a postfix or binary operator by its own lid, or a `>` that composes with the tokens
 *  after it (`>>`, `>=`, ...: ParserIR.gtComps). A group whose lid none of them takes ends the
 *  loop at once, as those checks would have; any other falls through to them. */
export function prattLedExits(r: PrattRule, ir: Pick<ParserIR, 'tokens' | 'tpl' | 'elements' | 'identToken' | 'identLike' | 'puncts' | 'gtComps'>, plan: LexIdPlan): Set<number> {
  const kinds = literalKinds(ir);
  const ops = new Set([...r.binary.map((b) => b.op), ...r.postfix.map((p) => p.op)]);
  const exits = new Set<number>();
  for (const b of r.leds) {
    const ks = kinds(b.first);
    const later = ops.has(b.first) || ir.gtComps.some((c) => c[0] === b.first)
      || [...ks].some((k) => r.postfixToks.includes(k)) || (r.postfixTplHole !== undefined && ks.has('$templateHead'));
    if (!later) exits.add(lidOf(plan, b.first));
  }
  return exits;
}

/**
 * O(1) early exit for runtime `lid_of`: a text whose key (length, first unit) no literal has is
 * no literal (lid 0), found without the table lookup.
 *
 * Sound by construction: the bits are set from EVERY literal of the table, under the key
 * (`lidKey`) the emitted `lid_of` computes for any text it is given, and `lid_of` probes them for
 * every text. No literal can be filtered out, whatever its shape.
 *
 * Layout: `(maxLen + 1)` rows × 32 bytes (256 bits), row = key length, bit = key first unit.
 */
export type LidPrefilterPlan = {
  /** The longest literal in the target's string units; a longer text is no literal. */
  maxLen: number;
  /** Flat bit table, length `(maxLen + 1) * 32`: bit `first` of row `len` is set iff a literal has that key. */
  firstByLenBits: Uint8Array;
};

/**
 * `lid_of` keys a text by its length in the target's units (text-units.ts) and the low byte of its
 * first unit — the one definition the emitted `lid_of` of each target computes.
 */
export function lidKey(text: string, units: TextUnits): { len: number; first: number } {
  return { len: unitLen(text, units), first: firstUnit(text, units) & 255 };
}

/** The length × first-unit prefilter over every literal of the table. */
export function buildLidPrefilter(plan: LexIdPlan, units: TextUnits): LidPrefilterPlan {
  const keys = plan.lids.slice(1).map((t) => lidKey(t, units));
  const maxLen = Math.max(0, ...keys.map((k) => k.len));
  const firstByLenBits = new Uint8Array((maxLen + 1) * 32);
  for (const { len, first } of keys) firstByLenBits[len * 32 + (first >> 3)] |= 1 << (first & 7);
  return { maxLen, firstByLenBits };
}

/**
 * The literal table split by the first-byte class `lid_of` routes a text by (lidWordByte): words
 * and the rest, each grouped by the literal's length in `units` (ascending). A target prints a
 * match per half, so an identifier is compared with word literals only.
 */
export function buildLidTables(plan: LexIdPlan, units: TextUnits): { word: [number, { text: string; id: number }[]][]; rest: [number, { text: string; id: number }[]][] } {
  const word = new Map<number, { text: string; id: number }[]>(), rest = new Map<number, { text: string; id: number }[]>();
  for (let i = 1; i < plan.lids.length; i++) {
    const text = plan.lids[i]!;
    const len = unitLen(text, units);
    const m = lidWordByte(firstUnit(text, units)) ? word : rest;
    m.set(len, [...(m.get(len) ?? []), { text, id: i }]);
  }
  const sorted = (m: Map<number, { text: string; id: number }[]>) => [...m.entries()].sort((a, b) => a[0] - b[0]);
  return { word: sorted(word), rest: sorted(rest) };
}

/**
 * The first-byte class by which a target that splits its literal table in two (Rust: words and
 * the rest, so an identifier is compared with words only) splits it, and by which its `lid_of`
 * routes a text: the table half a literal is in is the half `lid_of` looks in for that text.
 */
export function lidWordByte(b: number): boolean {
  return (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 95 || b === 36 || b === 64;
}

/** The lid of a `sep` step's delimiter. A target matches it as a literal like any other, so it
 *  is a `$punct` leaf because it is not a word; a word delimiter is refused here rather
 *  than given a type of its own. */
export function sepDelimLid(plan: LexIdPlan, delim: string): number {
  const lid = lidOf(plan, delim);
  if (plan.gtComps.includes(delim)) throw new Error(`sep delimiter ${JSON.stringify(delim)} is a composed '>' literal: the portable targets match a delimiter as one token`);
  return lid;
}
/** The lids a composite begins at (grammar-utils compositeLeads: `>` under composeGt, `<` under
 *  composeLt), in a fixed order; each printer tests a token's lid against these. */
export function compLeadLids(plan: LexIdPlan): number[] {
  return [...new Set(plan.gtComps.map((c) => c[0]!))].map((l) => lidOf(plan, l));
}
/** Whether a literal step is a composed '>'-led literal (LexIdPlan.gtComps), decided at generation
 *  time: it spans several tokens and is only a lookahead operand, so it is matched by the target's
 *  composite reader and never becomes a tree leaf. */
export function gtCompLit(plan: LexIdPlan, s: { value: string; ttype: string }): boolean {
  if (!plan.gtComps.includes(s.value)) return false;
  if (s.ttype !== '$punct') throw new Error(`composed literal ${JSON.stringify(s.value)} must be punctuation`);
  return true;
}
/** A token kind's kid; '' is punctuation's, 0. A name the grammar has no kind of fails the emission. */
export function kidOf(plan: LexIdPlan, kind: string): number {
  const i = plan.kids.indexOf(kind);
  if (i < 0) throw new Error(`kidOf: the grammar has no token kind ${JSON.stringify(kind)} (its id would be that of every punctuation token; kidsIn skips it)`);
  return i;
}
/** The kids of those of kinds that the grammar has: for a list more than one grammar shares (regexContext.divisionTypes). */
export const kidsIn = (plan: LexIdPlan, kinds: readonly string[]): number[] => kinds.filter((k) => plan.kids.includes(k)).map((k) => kidOf(plan, k));

/**
 * Bool table indexed by lid for O(1) set membership in emitted lexers.
 * Slot 0 stays false: lids[0]='' means "not any literal" (Ident/Number text → lid 0).
 */
/** Per lid: +1 for a text of `open`, -1 for one of `close`, else 0. Newline mode's flow depth
 *  moves by it at each literal token, a table lookup instead of a set of strings. */
export function lidDeltaTable(plan: LexIdPlan, open: readonly string[], close: readonly string[]): number[] {
  const o = lidFlagTable(plan, open), c = lidFlagTable(plan, close);
  return o.map((x, i) => (x ? 1 : 0) - (c[i] ? 1 : 0));
}
export function lidFlagTable(plan: LexIdPlan, texts: readonly string[]): boolean[] {
  const t = Array.from({ length: plan.lids.length }, () => false);
  for (const x of texts) {
    const i = plan.lids.indexOf(x);
    if (i > 0) t[i] = true;
  }
  return t;
}

// ── Arena id tables (rule_id / tt_id for slim Node + inlined leaves) ──
//
// Arena stores only rule nodes; leaf kids are negative i32 encodings that pack
// (tok_idx, tt_id). TT_NAMES is indexed by tt_id; RULE_NAMES by rule_id.
// TT_NAMES starts with LexIdPlan.kids so token-kind leaves can use Tok.kid as tt_id.

export type ArenaIdPlan = {
  ttNames: string[];   // TT_NAMES — leaf tokenType strings
  ruleNames: string[]; // RULE_NAMES — CST rule labels
};

/** Collect every ttype text that push_leaf / match_lit|match_tok may emit. */
function collectStepTtypes(steps: Step[], out: Set<string>): void {
  for (const s of steps) {
    switch (s.t) {
      case 'lit': out.add(s.ttype); break;
      case 'tok': out.add(s.name); break;
      case 'altlit': for (const o of s.opts) out.add(o.ttype); break;
      case 'sep': collectStepTtypes([s.elem], out); break;
      case 'ctx': case 'mk': collectStepTtypes(s.steps, out); break;
      case 'star': collectStepTtypes([s.step], out); break;
      case 'opt': case 'seq': collectStepTtypes(s.steps, out); break;
      case 'alt': for (const b of s.branches) collectStepTtypes(b, out); break;
      default: break;
    }
  }
}

/**
 * Build TT_NAMES + RULE_NAMES for arena slim encoding.
 * TT_NAMES = kids 全体 ∪ {$keyword,$operator,$templateHead,$templateMiddle,$templateTail,$punct}
 *            ∪ other push_leaf ttypes collected from the IR (exhaustive).
 * RULE_NAMES = every rule cstName ∪ {$template} when templates are enabled.
 */
export function buildArenaIdPlan(ir: ParserIR, lexIds: LexIdPlan): ArenaIdPlan {
  const ttNames = [...lexIds.kids];
  const seenTt = new Set<string>(ttNames);
  const addTt = (s: string) => { if (!seenTt.has(s)) { seenTt.add(s); ttNames.push(s); } };
  for (const s of ['$keyword', '$operator', '$templateHead', '$templateMiddle', '$templateTail', '$punct']) addTt(s);

  const fromSteps = new Set<string>();
  for (const r of ir.rules) {
    if (r.kind === 'rd') {
      for (const alt of r.alts) collectStepTtypes(alt, fromSteps);
    } else {
      for (const t of r.nudToks) fromSteps.add(t);
      for (const b of r.nudBrackets) collectStepTtypes(b.steps, fromSteps);
      for (const seq of r.nudSeqs) collectStepTtypes(seq, fromSteps);
      for (const c of r.nudCapped) collectStepTtypes(c.steps, fromSteps);
      for (const b of r.leds) collectStepTtypes(b.steps, fromSteps);
      for (const t of r.postfixToks) fromSteps.add(t);
    }
  }
  for (const body of ir.lookaheads) collectStepTtypes(body, fromSteps);
  if (ir.newlineCfg) fromSteps.add(ir.newlineCfg.token);
  for (const s of fromSteps) addTt(s);

  if (ttNames.length > 64) {
    throw new Error(`TT_NAMES length ${ttNames.length} exceeds tt_id limit 63`);
  }

  const ruleNames: string[] = [];
  const seenR = new Set<string>();
  const addR = (s: string) => { if (!seenR.has(s)) { seenR.add(s); ruleNames.push(s); } };
  for (const r of ir.rules) addR(r.name);
  if (ir.tpl) addR('$template');

  return { ttNames, ruleNames };
}

/** Resolve tt_id for a leaf tokenType; throws if missing (codegen bug). */
export function ttIdOf(plan: ArenaIdPlan, ttype: string): number {
  const i = plan.ttNames.indexOf(ttype);
  if (i < 0) throw new Error(`ttIdOf: unknown ttype ${JSON.stringify(ttype)}`);
  return i;
}

/** Resolve rule_id for a CST rule label; throws if missing. */
export function ruleIdOf(plan: ArenaIdPlan, rule: string): number {
  const i = plan.ruleNames.indexOf(rule);
  if (i < 0) throw new Error(`ruleIdOf: unknown rule ${JSON.stringify(rule)}`);
  return i;
}

// ── Lexer first-byte dispatch (IR analysis; targets render buckets) ──

export type LexFirstBytes = { bytes: number[]; nonAscii: boolean };

/** Conservative FIRST-byte analysis for a punct literal. */
export function punctFirstBytes(value: string): LexFirstBytes | null {
  if (value.length === 0) return null;
  const c = value.charCodeAt(0);
  if (c >= 128) return { bytes: [], nonAscii: true };
  return { bytes: [c], nonAscii: false };
}

function expandRangeToAscii(lo: number, hi: number, out: Set<number>): boolean {
  let nonAscii = false;
  if (lo >= 128 || hi >= 128) nonAscii = true;
  for (let c = Math.max(0, lo); c <= Math.min(127, hi); c++) out.add(c);
  return nonAscii;
}

function rangesToFirstBytes(ranges: CharRange[]): LexFirstBytes {
  const bytes = new Set<number>();
  let nonAscii = false;
  for (const [lo, hi] of ranges) nonAscii = expandRangeToAscii(lo, hi, bytes) || nonAscii;
  return { bytes: [...bytes].sort((a, b) => a - b), nonAscii };
}

/** Which ASCII bytes (0..127) may start this token matcher; nonAscii ⇒ also in fallback. null ⇒ all bytes + nonAscii. */
export function lexTokFirstBytes(t: LexTok): LexFirstBytes | null {
  switch (t.kind) {
    case 'run': return rangesToFirstBytes(t.first);
    case 'runBail': {
      // first ASCII ∪ bail ASCII ∪ headBail ASCII — so both a `\`-led Ident (cont-escape
      // opener) and a complex-head-only entry char reach this token's dispatch arm.
      const fb = rangesToFirstBytes(t.first);
      const bytes = new Set(fb.bytes);
      let nonAscii = fb.nonAscii || t.bailNonAscii || t.headBailNonAscii;
      for (const b of [...t.bail, ...t.headBail]) {
        if (b < 128) bytes.add(b);
        else nonAscii = true;
      }
      return { bytes: [...bytes].sort((a, b) => a - b), nonAscii };
    }
    case 'string': return punctFirstBytes(t.delim);
    case 'line': return punctFirstBytes(t.prefix);
    case 'block': return punctFirstBytes(t.open);
    // the characters a match can begin with, whatever the pattern may skip or look at first (lex-match-plan)
    case 'pattern': return rangesToFirstBytes(info(t.pattern).first);
  }
}

/** True if any range endpoint is ≥128 (non-ASCII). Used by targets to refuse byte-tight cont loops. */
export function rangesHaveNonAscii(rs: CharRange[]): boolean {
  return rs.some(([, hi]) => hi >= 128);
}

export type LexDispatchMeta = {
  key: string;
  shape: LexTok['kind'] | 'punct';
  firstBytes: LexFirstBytes | null;
};

export type LexDispatchArm = { bytes: number[]; indices: number[] };

/** Build per-byte buckets (0..127) over a fixed global candidate sequence; fallback (a non-ASCII
 * unit at the token's start) = the candidates that may begin with one: first bytes unknown, or nonAscii. */
export function buildLexDispatchPlan(firsts: (LexFirstBytes | null)[]): { arms: LexDispatchArm[]; fallbackIndices: number[] } {
  const n = firsts.length;
  const fallbackIndices = [...Array(n).keys()].filter((i) => firsts[i] === null || firsts[i]!.nonAscii);
  const asciiBuckets: number[][] = Array.from({ length: 128 }, () => []);
  for (let i = 0; i < n; i++) {
    const fb = firsts[i];
    if (fb === null) {
      for (let b = 0; b < 128; b++) asciiBuckets[b].push(i);
    } else {
      for (const b of fb.bytes) if (b >= 0 && b < 128) asciiBuckets[b].push(i);
    }
  }
  const keyToBytes = new Map<string, number[]>();
  const keyToIndices = new Map<string, number[]>();
  for (let b = 0; b < 128; b++) {
    const indices = asciiBuckets[b];
    if (!indices.length) continue;
    const key = indices.join(',');
    if (!keyToIndices.has(key)) { keyToIndices.set(key, indices); keyToBytes.set(key, []); }
    keyToBytes.get(key)!.push(b);
  }
  const arms: LexDispatchArm[] = [...keyToIndices.entries()].map(([key, indices]) => ({
    bytes: keyToBytes.get(key)!.sort((a, b) => a - b),
    indices,
  }));
  arms.sort((a, b) => a.bytes[0] - b.bytes[0]);
  return { arms, fallbackIndices };
}

/** Interval notation for report tables, e.g. "a-z, A-Z, 48". */
export function formatFirstBytes(fb: LexFirstBytes | null): string {
  if (fb === null) return 'null (all ASCII + nonAscii)';
  if (!fb.bytes.length && fb.nonAscii) return '(empty ASCII) nonAscii';
  const parts: string[] = [];
  const sorted = [...fb.bytes].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const lo = sorted[i];
    let hi = lo;
    while (i + 1 < sorted.length && sorted[i + 1] === hi + 1) { hi = sorted[++i]; }
    if (lo === hi) {
      parts.push(lo >= 32 && lo <= 126 ? `'${String.fromCharCode(lo)}'(${lo})` : String(lo));
    } else {
      const ls = lo >= 32 && lo <= 126 ? `'${String.fromCharCode(lo)}'` : String(lo);
      const hs = hi >= 32 && hi <= 126 ? `'${String.fromCharCode(hi)}'` : String(hi);
      parts.push(`${ls}..${hs}`);
    }
  }
  if (fb.nonAscii) parts.push('nonAscii');
  return parts.join(', ');
}

// ── Recovery plan: the parse plan as int tables (the emit option `recovery`) ──
// Total parsing interprets the plan (src/ir/recovery-family.ts, one interpreter printed by every
// target) where the native functions cannot repair. The interpreter reads this ONE table, a
// function of the ParserIR and its id plans; nothing here is a target's. Everything is an int:
// a rule id is its ArenaIdPlan id, a literal / kind its LexIdPlan lid / kid, a token set its
// ParserIR.tokenSets index, a lookahead its ParserIR.lookaheads index; -1 is "none". A record is
// addressed by its index in the table: [2 + rid] holds it, and every other reference (a record is
// appended after every record it refers to) holds the distance back from the cell that holds it to
// the record (>= 1; -1 none), so most fit in one or two packed digits. The plan's choices that exist only to skip work (Dispatch
// order, Commit, elided marks) are not encoded: the interpreter tries a longest-match list's
// candidates in declaration order, each where its Guard admits the token, which is the same match
// (parser-ir "LONGEST MATCH"); FIRST-set guards are kept, so the candidates tried are the
// native parser's.
//
// Layout: [0] the number of rules N; [1] the kid of a template head ($templateHead, or -1);
// [2 + rid] each rule's record. Records, by their first int:
//   RD   predictive nAlts (guard list key)*     an rd rule: per alternative its Guard, steps and key (rd's keyOf)
//                                               (predictive 2: a longest match with RdRule.pick)
//                                               (+4, with RecoveryTables.measure: a rule of ParserIR.memo)
//   PRATT ...                                   a Pratt rule (see pratt below)
// A step list is [n, step*]; a step is [op, operand*] (the REC_S_* ops below). A Guard is
// [first second nLead (set is ctx)* nPairs (when second)* firstSig], first / second token sets
// (or -1), firstSig a FIRST signature [nLits lid* nKinds kid*] (or -1) tested as the predictive
// and ordered choices test theirs.
// A new kind of step or of Pratt arm is one more op / tag: the interpreter's dispatch on it is
// an addition.
export const REC_RD = 0, REC_PRATT = 1;
// (REC_S_ENDED: a REC_S_STAR with two cells more, FIRST signatures: the tokens that end its list, and others no such list holds)
// (REC_S_SHUT: such a list in a tag that ends with the tagClose alone: fails where it leaves a closeMarker and the tagClose, RecoveryTables.ended)
// (REC_S_KEPT: a failure-memo site (planFailMemo): [id, 1 for a cut candidate's arm, its steps])
export const REC_S_LIT = 0, REC_S_COMP = 1, REC_S_TOK = 2, REC_S_TPLTOK = 3, REC_S_RULE = 4, REC_S_RULEBP = 5, REC_S_STAR = 6, REC_S_OPT = 7,
  REC_S_SEP = 8, REC_S_ALTLIT = 9, REC_S_ALT = 10, REC_S_LOOK = 11, REC_S_AHEAD = 12, REC_S_AHEADCTX = 13, REC_S_SEQ = 14, REC_S_SAMELINE = 15,
  REC_S_CTX = 16, REC_S_SHARED = 17, REC_S_WHEN = 18, REC_S_MK = 19, REC_S_MKTEST = 20, REC_S_FLAG = 21, REC_S_ADJ = 22, REC_S_LONGEST = 23, REC_S_FOLLOW = 24, REC_S_CUT = 25, REC_S_GWHEN = 26, REC_S_KEPT = 27, REC_S_RECODE = 28, REC_S_RETAG = 29, REC_S_ENDED = 30, REC_S_SOME = 31, REC_S_SHUT = 32;
// A markup container's test (REC_S_MKTEST's operand), by MkOp.
export const MK_OPS: readonly MkOp[] = ['open', 'more', 'same', 'optional'];
/** The container tests a plan has (markupArmSteps): `more` and `optional` only with optional end tags. */
export const mkOpsOf = (c: ContainerPlan): readonly MkOp[] => (c.optionalEnd.length ? MK_OPS : MK_OPS.filter((o) => o === 'open' || o === 'same'));
// A Pratt rule's NUD arms (PrattRule.nudOrder), by tag.
export const REC_N_TOK = 0, REC_N_BRACKET = 1, REC_N_SEQ = 2, REC_N_CAPPED = 3, REC_N_PREFIX = 4;
// whole: the scope of an attempt is the whole input (no top-level element: the trailer's el is -1).
// emptyEntry: the entry rule's record ends with its empty alternative (RdRule.emptyAlt).
// stateKinds: the trailer holds kinds a lexer gives by its state (cell 8).
// picks: a rule has RdRule.pick (its record says so; the interpreter asks enPick).
// measure: picks, and the recovering interpreter measures, then builds (recovery-family.ts riMeasure;
// measureBlocked names what keeps it off); each rule of ParserIR.memo then has 4 added to its
// record's predictive cell (the interpreter keeps its outcome inside a measure pass: riMemo).
// shares: the trailer cell of the groups a longest match tries with their common prefix once (AltShare,
// the native parser's: altShares), or -1 where no rule has one. The cell refers to [nG (rid a b list)*]:
// rule rid's alternatives a..b are one candidate, a's guard and then `list` = P, then LONGEST of the
// suffixes [REC_S_LONGEST n list*] (inside the container's REC_S_MK when P ends in one), as
// shareCond prints it; the interpreter takes it where its frame is strict (recovery-family.ts riRdIn).
// ended: the table has a REC_S_ENDED step; the literals a self-closing tag ends with, closeMarker and tagClose (marker -1: one token, the list's own end; touch: with nothing between the two).
// slash: the trailer cell of the trail's hooks (trail.algo.ts) where the grammar has slash forms and the
// target prints the trail (`trail`), else -1: [regex kid, nLits, lid*, then per rule id -1 (it reaches no
// read of a slash form: slashReaders) or a reference to [nud, led, then per candidate in the interpreter's
// order: 1 where the native candidate carries the hooks (slashReaders' arm)]]; nud 1: its NUD
// demands the regex token at a slash literal, led 1: its LED loop demands division at the regex token.
export type RecoveryTables = { data: number[]; ruleAt: number[]; whole: boolean; emptyEntry: boolean; stateKinds: boolean; picks: boolean; measure: boolean; shares: number; slash: number; ended: { marker: number; close: number; touch: boolean } | null };
/** Whether a rule can stand inside itself. Where none can, a parse nests to a fixed depth, and the work a build undoes cannot double with the
 * text: the recovery interpreter then has no measured build (recovery-family.ts PASS_PICK). A Pratt rule counts as one that can. */
export function rulesNest(ir: ParserIR): boolean {
  // (every object under a body, a lookahead's own steps with them)
  const into = (x: unknown, out: Set<string>, seen: Set<object>): void => {
    if (typeof x !== 'object' || x === null || seen.has(x)) return;
    seen.add(x);
    const s = x as Partial<Step> & { name?: string; hole?: string };
    if ((s.t === 'rule' || s.t === 'ruleBp') && s.name !== undefined) out.add(s.name);
    if (s.t === 'tok' && s.hole !== undefined) out.add(s.hole);
    for (const y of Object.values(x)) into(y, out, seen);
  };
  const at = new Map(ir.rules.map((r) => { const out = new Set<string>(); into(ruleBodies(r), out, new Set()); return [r.name, out] as const; }));
  const open = new Set<string>(), done = new Set<string>();
  const back = (n: string): boolean => { if (open.has(n)) return true; if (done.has(n)) return false; open.add(n); const b = [...at.get(n) ?? []].some(back); open.delete(n); done.add(n); return b; };
  return ir.rules.some((r) => r.kind === 'pratt' || back(r.name));
}
/** Whether a rule's longest match has a group sharing its prefix (altShares): the recovery interpreter then reads the groups. */
export const hasAltShares = (ir: ParserIR): boolean => ir.rules.some((r) => r.kind === 'rd' && altShares(r).length > 0);
// The reads inside a kept rule (ParserIR.memo) that kept measuring off, per rule with RdRule.pick:
// where one is in the grammar, the recovering interpreter does not measure (its marked frames try
// every candidate, as an unmarked one does: the work doubles per nesting level on a repair's path)
// and the decision report says so. A re-bind (rebind-family.ts) interprets a capped operand over
// `toks` sliced; a markup grammar's element-name register (ST_MK) is read and written inside a rule.
// Both are keys (and the register an outcome) of the rule memo since land/recovery-failure-memo
// (recovery-family.ts riMemo), so they no longer block it; lifting the block changes which grammars
// measure, and is owed to its own change with its own identity evidence. (Target contexts, whose native rd
// frames write the form: recoveryTables refuses a grammar that declares them.)
/** Whether total parsing measures, then builds (RecoveryTables.measure): a rule has RdRule.pick and nothing blocks it. */
export const measureOn = (ir: ParserIR): boolean => ir.rules.some((r) => r.kind === 'rd' && r.pick !== undefined) && measureBlocked(ir).length === 0;
export function measureBlocked(ir: ParserIR): { rule: string; reads: string[] }[] {
  const reads = [...(hasRebind(ir) ? ['a re-bind interprets a capped operand over a sliced token list'] : []), ...(ir.container ? ['the markup element-name register'] : [])];
  return reads.length === 0 ? [] : ir.rules.flatMap((r) => (r.kind === 'rd' && r.pick !== undefined ? [{ rule: r.name, reads }] : []));
}
// The rule names total parsing reserves (emit option `recovery`): its repair nodes. Their ids come
// after the grammar's (ArenaIdPlan.ruleNames) in a module emitted with the option; a builder is
// offered them through node / finish like any rule's.
export const RESERVED_RULES = ['$error', '$missing'] as const;
export const reservedRuleIds = (ar: ArenaIdPlan): [number, number] => [ar.ruleNames.length, ar.ruleNames.length + 1];
// The id plan of a module emitted with the option: the reserved names after the grammar's.
export const withReservedRules = (ar: ArenaIdPlan): ArenaIdPlan => ({ ...ar, ruleNames: [...ar.ruleNames, ...RESERVED_RULES] });
export function recoveryTables(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, trail = false): RecoveryTables {
  // Declared target contexts are not in the recovery encoding yet (the interpreter would ignore
  // their checks and accept what the parser rejects): refused by name.
  if (ir.assignTargets) throw new Error(`portable recovery: grammar ${ir.grammarName} declares target contexts (Grammar.assignTargets), which total parsing does not encode yet`);
  const data: number[] = [];
  const picks = ir.rules.some((r) => r.kind === 'rd' && r.pick !== undefined);
  const measure = measureOn(ir), memo = new Set<string>(ir.memo ?? []);
  const cappedSeq = hasCappedSeq(ir);   // REC_N_SEQ entries carry their cap (recovery-family riNudOf)
  const preCaps = hasPrefixCaps(ir);    // prefix rows carry their level cap (-1: none)
  const opAt = hasOperandsAt(ir);       // binary rows carry operandsAt and skipped
  const cuts = hasNudCuts(ir);          // Pratt records carry the P_CUT section (recovery-family riNudOf)
  const unaryNud = hasUnaryNud(ir);     // REC_N_BRACKET / REC_N_SEQ entries carry their form (likewise)
  const rid = (name: string) => ruleIdOf(ar, name);
  const lid = (text: string) => { const l = lidOf(ids, text); if (l === 0) throw new Error(`recoveryTables: ${JSON.stringify(text)} has no lid`); return l; };
  // A cell is an int or a reference to a record already appended (-1: none), held relative.
  type Cell = number | { ref: number };
  const ref = (at: number): Cell => ({ ref: at });
  // Records are read only, so one with the same cells as an earlier one is that one.
  const seen = new Map<string, number>();
  const emit = (xs: Cell[]): number => {
    const key = xs.map((x) => (typeof x === 'number' ? x : `r${x.ref}`)).join(',');
    const old = seen.get(key);
    if (old !== undefined) return old;
    const at = data.length;
    seen.set(key, at);
    xs.forEach((x, j) => {
      if (typeof x === 'number') { data.push(x); return; }
      if (x.ref >= at + j) throw new Error('recoveryTables: a reference to a record not yet appended');
      data.push(x.ref < 0 ? -1 : at + j - x.ref);
    });
    return at;
  };
  const firstSig = (f: FirstSig): number => (f === null ? -1 : emit([f.lits.length, ...f.lits.map((l) => lidOf(ids, l)), f.toks.length, ...f.toks.map((k) => kidOf(ids, k))]));
  const guard = (g: Guard, sig: FirstSig = null): number => {
    if (g === null && sig === null) return -1;
    const fs = firstSig(sig);
    const gg = g ?? { first: null, second: null, lead: [], skip: 0, pairs: [] };
    return emit([gg.first?.id ?? -1, gg.second?.id ?? -1, gg.lead.length, ...gg.lead.flatMap((l) => [l.set, l.is ? 1 : 0, l.ctx ? 1 : 0]),
      (gg.pairs ?? []).length, ...(gg.pairs ?? []).flatMap((p) => [p.when.id, p.second.id]), ref(fs)]);
  };
  // A TAG RULE (the tag repairs, recovery-family.ts): an rd rule whose every alternative begins with the root region's tagOpen literal (an
  // element rule), in a grammar with a markup container. Its calls carry the flag (REC_S_RULE cell 2).
  const tagOpenLit = ir.container !== null && ir.container.back === null && ir.elements ? ir.elements.tagOpen : null;
  const tagRule = (name: string): boolean => {
    const r = ir.rules.find((x) => x.name === name);
    return tagOpenLit !== null && r !== undefined && r.kind === 'rd' && r.altFirst.length > 0 && r.altFirst.every((f) => f !== null && f.toks.length === 0 && f.lits.length === 1 && f.lits[0] === tagOpenLit);
  };
  const shared = new Map<number, number>();
  // The attribute list of a tag (ElementPlan): the repetition in front of the tag's end. The lexer says where a tag
  // ends, so between two attributes there is none of the end's tokens, nor a token of the element's children or of another tag.
  // A closeMarker ends it only with the tagClose behind it: alone it can stand between two attributes as well (`<a b/="x">`).
  const region = ir.elements, marker = region !== null && region.selfClose === '';
  let ended = false, touch = false;
  const tagEnd = (s: Step | undefined): boolean => region !== null && s !== undefined && (s.t === 'opt' ? s.steps.length === 1 && tagEnd(s.steps[0])
    : s.t === 'lit' ? s.value === region.tagClose || marker && s.value === region.closeMarker : s.t === 'tok' && s.name === region.selfClose);
  const named = (toks: (string | null)[]): string[] => toks.filter((t): t is string => t !== null && t !== '');   // (a root region has no selfClose or closeTag token)
  // (`<C "x" />` with `/` taken for one more misfit would be an open tag, its siblings its children: the arm of such a tag is not the one)
  const open = (s: Step, next: Step | undefined): boolean => marker && s.t === 'star' && s.guard !== undefined && next?.t === 'lit' && next.value === region.tagClose;
  const list = (steps: Step[]): number => { const offs = steps.map((s, i) => { const x = step(s, tagEnd(steps[i + 1])); if (marker && s.t === 'star' && tagEnd(steps[i + 1]) && steps[i + 2]?.t === 'adjacent') touch = true; return open(s, steps[i + 1]) ? emit([REC_S_SHUT, ref(x)]) : x; }); return emit([offs.length, ...offs.map(ref)]); };
  // An attempt's steps under its failure-memo site (planFailMemo; none: as they are), as a list of one step, or as a step.
  const keptStep = (id: number, list: number, cut = false): number => emit([REC_S_KEPT, id, cut ? 1 : 0, ref(list)]);
  const under = (id: number | null | undefined, list: number, cut = false): number => (id === null || id === undefined ? list : emit([1, ref(keptStep(id, list, cut))]));
  const kept = (id: number | null | undefined, steps: Step[], cut = false): number => under(id, list(steps), cut);
  function step(s: Step, ends = false): number {
    const sh = 'share' in s ? s.share : undefined;
    if (sh !== undefined) {
      let body = shared.get(sh);
      if (body === undefined) { const { share: _, ...plain } = s as Step & { share: number }; body = step(plain as Step, ends); shared.set(sh, body); }
      return emit([REC_S_SHARED, sh, ir.forms.buildShared[sh] ? 1 : 0, ref(body)]);
    }
    switch (s.t) {
      case 'lit': return gtCompLit(ids, s) ? emit([REC_S_COMP, lid(s.value)]) : emit([REC_S_LIT, lid(s.value)]);
      // (cell 3 of a call: 1 when it is a counted site of the nesting limit, Step.lv)
      case 'tok': return s.hole === undefined ? emit([REC_S_TOK, kidOf(ids, s.name)]) : emit([REC_S_TPLTOK, kidOf(ids, s.name), rid(s.hole), s.lv ? 1 : 0]);
      case 'rule': return emit([REC_S_RULE, rid(s.name), tagRule(s.name) ? 1 : 0, s.lv ? 1 : 0]);
      case 'ruleBp': return emit([REC_S_RULEBP, rid(s.name), s.bp, s.lv ? 1 : 0]);
      case 'star': { const b = s.fmemo === undefined ? step(s.step) : keptStep(s.fmemo, list([s.step]));
        if (region === null || !ends || s.guard === undefined) return emit([REC_S_STAR, s.guard ?? -1, ref(b)]);
        ended = true;
        return emit([REC_S_ENDED, s.guard, ref(b), ref(firstSig({ lits: [region.tagClose], toks: named([region.selfClose]) })), ref(firstSig({ lits: [region.tagOpen], toks: named([region.closeTag, region.text]) }))]); }
      case 'opt': { const b = kept(s.fmemo, s.steps); return emit([REC_S_OPT, s.guard ?? -1, ref(b)]); }
      case 'sep': { const b = s.fmemo === undefined ? step(s.elem) : keptStep(s.fmemo, list([s.elem])); return emit([REC_S_SEP, s.guard ?? -1, ref(b), sepDelimLid(ids, s.delim)]); }
      case 'altlit': return emit([REC_S_ALTLIT, s.opts.length, ...s.opts.map((o) => lid(o.value))]);
      case 'alt': {
        const n = s.branches.length, fs = s.firsts ?? [];
        const arms0 = s.branches.map((b, i): Cell[] => {
          const f = fs[i] ?? null;
          return [ref(s.predictive || isFirstGuardable(f, n) ? firstSig(f) : -1), ref(kept(s.fmemos?.[i], b))];
        });
        // A lead (choiceLead) is tried first: the order of trial does not change the result.
        const arms = s.lead === undefined ? arms0 : [arms0[s.lead]!, ...arms0.filter((_, i) => i !== s.lead)];
        return emit([REC_S_ALT, s.predictive ? 1 : 0, n, ...arms.flat()]);
      }
      // (a body that is one `sameLine` step reads no token, only the gap before the next one, which a token supplied
      // there keeps: it is that gap test, with the polarity, and leaves no window, as the step itself leaves none)
      case 'look': { const b = ir.lookaheads[s.id]!; const g = b.length === 1 && b[0]!.t === 'sameLine' ? b[0] : null;
        return g !== null && g.t === 'sameLine' ? emit(g.flag === undefined ? [REC_S_SAMELINE, s.is ? 1 : 0] : [REC_S_FLAG, g.flag, s.is ? 1 : 0]) : emit([REC_S_LOOK, s.id, s.is ? 1 : 0]); }
      case 'ahead': return emit([REC_S_AHEAD, s.set, s.is ? 1 : 0]);
      case 'aheadCtx': return emit([REC_S_AHEADCTX, s.set, s.is ? 1 : 0]);
      case 'seq': { if (isSome(s)) { const x = step(s.steps[0]!), more = step(s.steps[1]!); return emit([REC_S_SOME, ref(x), ref(more)]); } const b = list(s.steps); return emit([REC_S_SEQ, ref(b)]); }
      case 'sameLine': return emit(s.flag === undefined ? [REC_S_SAMELINE, 1] : [REC_S_FLAG, s.flag, 1]);
      case 'adjacent': return emit([REC_S_ADJ]);
      case 'when': return emit([s.goal ? REC_S_GWHEN : REC_S_WHEN, s.mask, s.val]);
      case 'assignTarget': throw new Error('portable recovery: unreachable (recoveryTables refuses target contexts)');
      case 'mk': { const b = list(s.steps); return emit([REC_S_MK, ref(b), s.close ?? 0]); }
      case 'mkTest': return emit([REC_S_MKTEST, MK_OPS.indexOf(s.op)]);
      case 'follow': return emit([REC_S_FOLLOW, lid(s.open), lid(s.close), s.set]);
      case 'recode': return emit([REC_S_RECODE, kidOf(ids, s.text), lid(s.open), lid(s.close)]);
      case 'retag': return emit([REC_S_RETAG, lid(s.sig), lid(s.open)]);
      case 'passed': throw new Error('portable: the recovery interpreter tries every led');   // (pratt() below leaves the mark out)
      case 'cut': return emit([REC_S_CUT, ref(step(s.test))]);
      case 'ctx': { const b = list(s.steps); return emit([REC_S_CTX, s.keep, s.set, ref(b)]); }
    }
  }
  const skip = (g: Guard, steps: Step[]) => guardedSteps(g, steps);
  // An alternative's KEY: the one literal (2 lid) or the one kind (2 kid + 1) its guard's first-token
  // set is, the native Dispatch's key (dispatchOf), else -1. Set {L} holds bit k in row lid(L) only
  // (tokenSetBits), and a FIRST signature of one literal is that literal, so only a token with the key
  // can pass the guard's first-token tests: the interpreter skips a candidate whose key the token lacks
  // (recovery-family.ts riRdIn), as the native Dispatch does.
  const keyOf = (f: TokenSet | null): number =>
    f === null ? -1 : f.lits.length === 1 && f.toks.length === 0 ? 2 * lid(f.lits[0]!) : f.toks.length === 1 && f.lits.length === 0 ? 2 * kidOf(ids, f.toks[0]!) + 1 : -1;
  function rd(r: RdRule): number {
    const ms = ir.failMemo.of.get(r.name)!;
    // The single form runs its alternative whole and unguarded; the predictive one by FIRST
    // signature; a longest-match list each candidate after the lead tests its guard took over.
    // Each alternative is (guard, steps, key).
    const alts = r.alts.map((a, i) => (r.predictive ? [ref(guard(null, r.altFirst[i]!)), ref(list(a)), keyOf(r.altFirst[i]!)]
      : r.alts.length === 1 ? [ref(-1), ref(list(a)), -1] : [ref(guard(r.altGuard[i]!)), ref(kept(ms.alt[i], skip(r.altGuard[i]!, a))), keyOf(r.altGuard[i]?.first ?? null)]));
    // (RdRule.emptyAlt, the entry's: its index after the alternatives; RecoveryTables.emptyEntry)
    const at = emit([REC_RD, (r.predictive ? 1 : r.pick !== undefined ? 2 : 0) + (measure && memo.has(r.name) ? 4 : 0), r.alts.length, ...alts.flat(), ...(r.emptyAlt !== undefined ? [r.emptyAlt] : [])]);
    for (const g of altShares(r)) {
      const longest = emit([REC_S_LONGEST, g.rests.length, ...g.rests.map((b, i) => ref(kept(g.fmemos?.[i], b)))]);
      const tail = g.mk === null ? longest : emit([REC_S_MK, ref(emit([g.mk.length + 1, ...g.mk.map((s) => step(s)).map(ref), ref(longest)])), 0]);
      groups.push(rid(r.name), g.arms[0]!, g.arms[g.arms.length - 1]!, ref(under(ms.alt[g.arms[0]!]!, emit([g.pre.length + 1, ...g.pre.map((s) => step(s)).map(ref), ref(tail)]))));
    }
    return at;
  }
  const groups: Cell[] = [];
  // A Pratt rule: [PRATT nudTplHole postfixTplHole postfixSameLine lvPrefix lvNudTpl lvPostfixTpl
  //   (the implicit calls that are counted sites of the nesting limit, PrattRule.lv) nudTplKeep nudTplSet (the
  //   word its NUD template is matched in, PrattRule.nudTplCtx; -1 0 without one), then the offsets from the
  //   record's start of its six sections:
  //   nArms (tag operand*)*      NUD arms in declaration order, a bounded bracket arm (PrattRule.nudBracketClose) after
  //                              the others as the native walk tries it: TOK kid isTemplateToken | BRACKET
  //                              firstLid steps closesTail capsFromTail closeLid(-1: not bounded) | SEQ guard steps closesTail capsFromTail | CAPPED
  //                              guard steps capBp | PREFIX
  //   nPre (lid rbp requireAssignTarget form mask val cap?)*  (cap with hasPrefixCaps)  nBin (lid lbp rbp requireAssignTarget noUnaryLhs lv (operandsAt nodeForm)?)*  (with hasOperandsAt)
  //   nPost (lid lbp requireAssignTarget)*
  //   nLed (firstLid steps lbp sameLine accessTail closesTail capsFromTail form notLeftLeaf rebind nSupp set*)*
  //                              lbp -1: none; notLeftLeaf -1 or [n lid*]; rebind: the L2 lid of
  //                              its re-bind (PrattRule.ledRebind) or -1
  //   nPostTok kid*]
  function pratt(r: PrattRule): number {
    const ms = ir.failMemo.of.get(r.name)!;
    const nudAt = new Map(r.nudOrder.map((a, i) => [a, i] as const)), isCut = (a: NudRef) => (r.nudCut ?? []).some((c) => c.arm === nudAt.get(a));
    const armSteps = (a: NudRef, steps: Step[]) => ref(kept(ms.nud[nudAt.get(a)!], steps, isCut(a)));
    const bounded = (a: NudRef): boolean => a.kind === 'bracket' && r.nudBracketClose[a.index] !== null;
    const arms = [...r.nudOrder.filter((a) => !bounded(a)), ...r.nudOrder.filter(bounded)].map((a): Cell[] => {
      switch (a.kind) {
        // the template cell (recovery-family.ts TPL_COOKED_ALL / TPL_COOKED_SUB): 2 / 3 for a `cooked` reference
        case 'tok': return [REC_N_TOK, kidOf(ids, r.nudToks[a.index]!), r.nudTplHole !== undefined && ir.tpl !== null && r.nudToks[a.index] === ir.tpl.token ? (r.nudTplCooked === 'all' ? 2 : r.nudTplCooked === 'substituted' ? 3 : 1) : 0];
        case 'bracket': { const cl = r.nudBracketClose[a.index]; return [REC_N_BRACKET, lid(r.nudBrackets[a.index]!.first), armSteps(a, r.nudBrackets[a.index]!.steps), r.nudBracketClosesTail[a.index] ? 1 : 0, r.nudBracketCapsFromTail[a.index] ? 1 : 0, cl ? lid(cl) : -1, ...(unaryNud ? [r.nudBracketForm[a.index]!] : [])]; }
        case 'seq': { const g = r.nudSeqGuard[a.index]!; return [REC_N_SEQ, ref(guard(g)), armSteps(a, skip(g, r.nudSeqs[a.index]!)), r.nudSeqClosesTail[a.index] ? 1 : 0, r.nudSeqCapsFromTail[a.index] ? 1 : 0, ...(cappedSeq ? [a.capBp ?? -1] : []), ...(unaryNud ? [r.nudSeqForm[a.index]!] : [])]; }
        case 'capped': { const g = r.nudCappedGuard[a.index]!, c = r.nudCapped[a.index]!; return [REC_N_CAPPED, ref(guard(g)), armSteps(a, skip(g, c.steps)), c.capBp]; }
        case 'prefix': return [REC_N_PREFIX];
      }
    });
    // The commit points (with `cuts`, every Pratt record), in the arms' order: the arm's index there and
    // its row's offset in the arms' section (recovery-family.ts riNudOf runs these first).
    const armOrder = [...r.nudOrder.map((a, i) => [a, i] as const).filter(([a]) => !bounded(a)), ...r.nudOrder.map((a, i) => [a, i] as const).filter(([a]) => bounded(a))].map(([, i]) => i);
    const rowAt = arms.map((_, k) => 1 + arms.slice(0, k).reduce((m, x) => m + x.length, 0));
    const cutCells = (r.nudCut ?? []).map((c) => armOrder.indexOf(c.arm)).sort((x, y) => x - y).flatMap((k) => [k, rowAt[k]!]);
    const ops = prattOpTables(r, ids);
    const leds = r.leds.map((b, i): Cell[] => {
      const nll = r.ledNotLeftLeaf[i];
      return [lid(b.first), ref(kept(ms.led[i], b.steps.filter((s) => s.t !== 'passed'))), r.ledLbp[i] ?? -1, r.ledSameLine[i] ? 1 : 0, r.ledAccessTail[i] ? 1 : 0, r.ledClosesTail[i] ? 1 : 0, r.ledCapsFromTail[i] ? 1 : 0, r.ledForm[i]!,
        ref(nll ? emit([nll.length, ...nll.map(lid)]) : -1), r.ledRebind[i] ? lid(r.ledRebind[i]!) : -1, r.ledWhen[i]?.mask ?? 0, r.ledWhen[i]?.val ?? 0];
    });
    const sections: Cell[][] = [
      [arms.length, ...arms.flat()],
      [ops.pre.length, ...ops.pre.flatMap((p) => [p.lid, p.rbp, p.tgt ? 1 : 0, p.form, p.when?.mask ?? 0, p.when?.val ?? 0, ...(preCaps ? [p.cap ?? -1] : [])])],
      [ops.bin.length, ...ops.bin.flatMap((b) => [b.lid, b.lbp, b.rbp, b.tgt ? 1 : 0, b.noUnary ? 1 : 0, b.lv ? 1 : 0, ...(opAt ? [b.opAt ? 1 : 0, b.skip ? FORM_SKIP : FORM_NOT_TARGET] : [])])],
      [ops.post.length, ...ops.post.flatMap((p) => [p.lid, p.lbp, p.tgt ? 1 : 0])],
      [leds.length, ...leds.flat()],
      [r.postfixToks.length, ...r.postfixToks.map((k) => kidOf(ids, k))],
      ...(cuts ? [[(r.nudCut ?? []).length, ...cutCells]] : []),
    ];
    // The header: the sections' offsets from the record's start.
    const head = [REC_PRATT, r.nudTplHole !== undefined ? rid(r.nudTplHole) : -1, r.postfixTplHole !== undefined ? rid(r.postfixTplHole) : -1, r.postfixSameLine ? 1 : 0,
      r.lv?.prefix ? 1 : 0, r.lv?.nudTpl ? 1 : 0, r.lv?.postfixTpl ? 1 : 0, r.nudTplCtx?.keep ?? -1, r.nudTplCtx?.set ?? 0];
    let rel = head.length + sections.length;
    for (const x of sections) { head.push(rel); rel += x.length; }
    return emit([...head, ...sections.flat()]);
  }
  const n = ar.ruleNames.length;
  data.push(n, ir.tpl ? kidOf(ids, '$templateHead') : -1, ...Array.from({ length: n }, () => -1), -1);
  const ruleAt = Array.from({ length: n }, () => -1);
  for (const r of ir.rules) {
    const at = r.kind === 'rd' ? rd(r) : pratt(r);
    ruleAt[rid(r.name)] = at;
    data[2 + rid(r.name)] = at;
  }
  // The trailer ([2 + N] holds its index): the reserved rule ids, the entry rule, the top-level
  // element and the FIRST signature that can begin one (recovery-family.ts riTotal).
  const deref = (c: number): number => (data[c]! < 0 ? -1 : c - data[c]!);
  // The top-level element is read off the entry's record, whatever the reuse plan: an rd entry of
  // one alternative that is one repetition (a reuse plan of form A has that entry; so has html's
  // `many(alt(Element, Comment, Text))`, which has no reuse plan). A plan whose entry the table holds
  // otherwise (a guarded alternative, a Pratt entry) recovers the whole input.
  let el = -1;
  const rec = ruleAt[rid(ir.entry)]!;
  if (data[rec] === REC_RD && data[rec + 2] === 1) {
    const lst = deref(rec + 4);
    let star = deref(lst + 1);
    while (data[star] === REC_S_SHARED) star = deref(star + 3);
    if (data[lst] === 1 && data[star] === REC_S_STAR) el = deref(star + 2);
  }
  const sync = ir.entrySync === null ? -1 : firstSig({ lits: ir.entrySync.lits.filter((l) => lidOf(ids, l) > 0), toks: ir.entrySync.toks });
  // What a token-set test (`ahead` / `aheadCtx`) would read at a supplied literal: per lid, the
  // tokens [lid kid]* its text can lex as (a '>'-composed literal as its single-character first
  // token, which is what the native test reads), and the context words as [bit lid]* with the
  // number of context bits (recovery-family.ts riSetPass).
  const kindsOf = literalKinds(ir);
  const firstToks = ids.lids.map((text, l) => {
    if (l === 0) return -1;
    const head = ids.gtComps.includes(text) ? text[0]! : text;
    const ks = [...kindsOf(head)].map((k) => kidOf(ids, k));
    const pairs = (ks.length ? ks : [0]).flatMap((k) => [lid(head), k]);
    return emit([pairs.length / 2, ...pairs]);
  });
  const litFirst = emit([firstToks.length, ...firstToks.map(ref)]);
  const words = ctxWordLids(ir, ids);
  const ctxWords = emit([words.length, ...words.flatMap((w) => [Math.log2(w.bit), w.lid])]);
  const [errId, missId] = reservedRuleIds(ar);
  // The kinds a lexer gives by its state, not by the text at the position. Total parsing never
  // supplies one (recovery-family.ts riMiss): no text put in its place is that token.
  // - a root region (ElementPlan.root): an element's name, a void element's name, raw text: which of them a text
  //   lexes as is decided by the tags around it (a name after a tag open, a void tag's name, the body
  //   of a raw-text tag), and the element-name register then always holds a token of the text, which
  //   its tests compare;
  // - indent (IndentPlan): the layout tokens and the block scalar: the indent stack decides them.
  const stateKinds = ir.elements?.root ? [...new Set([...(ir.container?.nameKinds ?? []), ...(ir.elements.root.voids ? [ir.elements.root.voids.token] : []), ...ir.elements.rawText.map((r) => r.token), ...(ir.elements.root.raw ?? []).map((r) => r.token)])]
    : ir.indent ? indentKinds(ir.indent) : [];
  const states = stateKinds.length ? [ref(emit([stateKinds.length, ...stateKinds.map((k) => kidOf(ids, k))]))] : [];
  // The literals whose text changes how the text AROUND them lexes (indent: IndentPlan). A repair is
  // a text edit, so such a literal is supplied, or taken out as the extra token, only where the
  // edited text lexes to the stream the repair claims (recovery-family.ts riLexOk):
  // - cell 9: the key indicator, which the lexer reads AHEAD for: not where the token with a width
  //   before it would change kind: supplied after a kind of cell 11 (IndentPlan.keyBefore: it would
  //   lex as its key kind), taken out after a kind of cell 12 (keyKinds: it would lex as another);
  // - cell 10: changing the lexer's state for what follows: the flow openers and closers (flow depth
  //   decides how the text after lexes): only where no token with a width follows.
  const lits = (xs: string[]) => ref(emit([xs.length, ...xs.map((x) => lidOf(ids, x))]));
  const kinds = (xs: string[]) => ref(emit([xs.length, ...xs.map((x) => kidOf(ids, x))]));
  const relex = ir.indent ? [lits([ir.indent.keyValueSep]), lits([...ir.indent.flowOpen, ...ir.indent.flowClose]), kinds(ir.indent.keyBefore), kinds(ir.indent.keyKinds)] : [];
  const shares = groups.length ? [ref(emit([groups.length / 4, ...groups]))] : [];
  // The trail's hooks (RecoveryTables.slash), per rule id, in the interpreter's order (an rd rule's alternatives; a Pratt
  // rule's NUD arms as its record lists them: a bounded bracket arm after the others).
  const slash: Cell[] = [];
  if (trail && ir.slash) {
    const sf = ir.slash, sr = slashReaders(ir)!;
    const slOf: Cell[] = Array.from({ length: n }, () => -1);
    for (const r of ir.rules) {
      if (!sr.rules.has(r.name)) continue;
      const bounded = (a: NudRef): boolean => r.kind === 'pratt' && a.kind === 'bracket' && r.nudBracketClose[a.index] !== null;
      const order = r.kind === 'rd' ? r.alts.map((_, i) => i) : [...r.nudOrder.keys()].sort((x, y) => Number(bounded(r.nudOrder[x]!)) - Number(bounded(r.nudOrder[y]!)) || x - y);
      const nud = r.kind === 'pratt' && r.nudToks.includes(sf.regex), led = r.kind === 'pratt' && r.binary.some((b) => sf.lits.includes(b.op));
      slOf[rid(r.name)] = ref(emit([nud ? 1 : 0, led ? 1 : 0, ...order.map((i) => (sr.arm(r, i) ? 1 : 0))]));
    }
    slash.push(ref(emit([kidOf(ids, sf.regex), sf.lits.length, ...sf.lits.map((l) => lidOf(ids, l)), ...slOf])));
  }
  const head = [errId, missId, rid(ir.entry), ref(el), ref(sync), ref(litFirst), ref(ctxWords), ir.ctxWords.length, ...states, ...relex];
  data[2 + n] = emit([...head, ...shares, ...slash]);
  return { data, ruleAt, whole: el < 0, emptyEntry: ir.rules.some((r) => r.kind === 'rd' && r.emptyAlt !== undefined), stateKinds: stateKinds.length > 0, picks, measure, shares: shares.length ? head.length : -1, slash: slash.length ? head.length + shares.length : -1, ended: ended ? { marker: marker ? lid(region.closeMarker) : -1, close: lid(region!.tagClose), touch } : null };
}
