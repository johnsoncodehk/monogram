import type { Grammar, RuleExpr, RuleDecl } from '../grammar/types.ts';
import { ctxEquation, ctxSpan, goalWord, gtComposites, isKeywordLiteral, notCtxWords, notStaticBody, whenTest } from '../grammar/grammar-utils.ts';
import { tokenEscapeValidPatternSource } from '../grammar/token-pattern.ts';
import { analyzeGrammar, entryDerivesEmpty, findEntryRule, kindOfKey, ledConnector, markupContainerOf, SLASH_CONFLICT, signatureStart, slashFormsOf, typeParameterLists, exactPlace } from '../grammar/grammar-analysis.ts';
import { compileTokenizer, lexSpecOf, type Token } from './lexer.ts';
import { assignTargetWalker } from './assign-targets-cst.ts';
import { nameRule } from '../grammar/grammar-names.ts';

// ── CST output ──

export interface CstNode {
  rule: string;
  children: CstChild[];
  offset: number;
  end: number;
  /** The arm the parser took to build this node (its name, src/grammar/grammar-names.ts), set only
   * under `parse(text, { arms: true })`: the parser's own decision, for a consumer that reads a
   * node by its arm (the checks, src/shape/checks.ts) instead of matching it again. */
  arm?: string;
  /** With `arm`, what the parser took inside the arm, one number for each choice it came to, in order: of an `alt` the
   * branch, of `opt` / `many` / `many1` how often it matched, of a `sep` twice its elements, and one more where a
   * delimiter with no element after it ends the list. Absent where the arm has no choice. */
  took?: number[];
}

export interface CstLeaf {
  tokenType: string;
  offset: number;
  end: number;
}

export type CstChild = CstNode | CstLeaf;

/** The error a parse throws for a text it does not derive. `at`: the first token that no attempt of the parse could take. `offset`: the same number; in a grammar with a regex that a
 *  slash can also be, with markup, or with an operator of two parts like `? :`, where the parse stopped, which can be far before it.
 *  `stopped`: the error where the parse stopped, in the words of the generated parsers' total parsing (its `strict`). */
export type ParseError = Error & { offset: number; at?: number; stopped?: string };
// The error of a text the grammar does not derive: `offset` as the emitted parsers' SyntaxError has it.
const parseError = (message: string, offset: number, options?: ErrorOptions): ParseError => Object.assign(new Error(message, options), { offset });
/** The error for a text nested deeper than the native stack holds: no verdict on the text, and no fault of the
 * program either (`tooDeep` tells it from both). `node --stack-size` moves the limit. The generated parsers have a
 * fixed one instead (src/ir/parser-ir.ts DEPTH_LIMIT). */
export type TooDeepError = RangeError & { tooDeep: true; offset: number };
export const tooDeep = (offset: number, cause: unknown): TooDeepError =>
  Object.assign(new RangeError(`unexpected nesting at offset ${offset}: deeper than the stack holds (Maximum call stack size exceeded)`, { cause }), { tooDeep: true as const, offset });
/** Whether `e` is the engine's own stack overflow. */
export const isOverflow = (e: unknown): boolean => e instanceof RangeError && e.message === 'Maximum call stack size exceeded';

/** What `parse` takes beside the text. */
export interface ParseOptions {
  /** The rule the text is parsed as (left out: the grammar's entry rule). */
  entry?: string;
  /** One of the grammar's goals (Grammar.goals), the word the parse begins in (left out: the entry word, 0). */
  goal?: string;
  /** Record on every node the arm that built it and the choices made in it (CstNode.arm, CstNode.took); off, the tree is unchanged. */
  arms?: boolean;
}
// Every option's name (the type says when one is missing), with the ones `parseTotal` takes.
const PARSE_OPTIONS: Record<keyof ParseOptions, true> = { entry: true, goal: true, arms: true }, TOTAL_OPTIONS = { goal: true };
// Node runs a program without checking its types: an argument that is not read would parse the text as something else.
function checkOptions(fn: string, opts: unknown, known: object): void {
  if (opts === undefined || opts === null) return;
  if (typeof opts !== 'object') throw new TypeError(`${fn}: the second argument is an object of options${typeof opts === 'string' && 'entry' in known ? `; to parse the text as a rule: ${fn}(text, { entry: ${JSON.stringify(opts)} })` : ''}`);
  for (const key of Object.keys(opts)) if (!Object.hasOwn(known, key)) throw new TypeError(`${fn}: unknown option '${key}' (known: ${Object.keys(known).join(', ')})`);
}

// The settings of a diagnostic run; a browser has no `process`.
const env = (globalThis as { process?: { env?: { PROF?: string; MONOGRAM_MEMO_VERIFY?: string; MONOGRAM_MEMO?: string; MONOGRAM_KEEP_FROM?: string; MONOGRAM_START_SETS?: string } } }).process?.env;

// ── Precedence info ──

// ── Parser ──

// The CST is span-only: a node's text is derived from the source it was parsed from.
export function getText(node: { offset: number; end: number }, source: string): string {
  return source.slice(node.offset, node.end);
}

// The lexer is the generated one (lexer.ts), compiled in-process once per grammar.
const tokenizers = new WeakMap<Grammar, ReturnType<typeof compileTokenizer>>();

export function createParser(grammar: Grammar) {
  let lex = tokenizers.get(grammar);
  if (lex === undefined) {
    lex = compileTokenizer(lexSpecOf(grammar));
    tokenizers.set(grammar, lex);
  }
  const tokenize = lex;
  // The lexer that records a character no token begins with as a token (lexer.ts `recovering`): the
  // stream a parse with slash forms runs on once the lexer's guesses fail to lex (reslash).
  let lexTotal: ReturnType<typeof compileTokenizer> | null = null;
  const tokenizeTotal: ReturnType<typeof compileTokenizer> = (source, forced, goal) => (lexTotal ??= compileTokenizer(lexSpecOf(grammar), true))(source, forced, goal);
  // The rules that read a type-parameter list whose tagOpen the lexer may have opened an element at, and
  // what follows such a list in that reading (recode).
  const listRules = new Set(typeParameterLists(grammar)), textToken = grammar.elements?.text, sigStart = listRules.size > 0 ? new RegExp(signatureStart(grammar.tokens, grammar.elements!.typeParameters!.signature!), 'y') : null;
  // An element arm with children, where the lexer may have read a list at its tagOpen (retag).
  const isTagArm = (e: RuleExpr): boolean => sigStart !== null && e.type === 'seq' && e.items[0]?.type === 'literal' && e.items[0].value === grammar.elements!.tagOpen && e.items.some((it) => it.type === 'ref' && it.name === grammar.elements!.closeTag);
  const tagArms = new Set(grammar.rules.flatMap((r) => (r.body.type === 'alt' ? r.body.items : [r.body]).filter(isTagArm)));
  // The slash forms (grammar-analysis.ts slashFormsOf): the regex token and the slash literals.
  const slash = slashFormsOf(grammar);
  const rxName: string | null = slash?.regex ?? null;
  const slashLit = new Set(slash?.lits ?? []);
  // Whether t is a slash, in either form: its form is the reader's (reslash), so a test that reads
  // a token's form without demanding one reads both.
  const slashLead = (t: Token | null): boolean => t !== null && (t.type === '' ? slashLit.has(t.text) : t.type === rxName);
  // A memo key joins a position with the context word: pos * CTX_SPAN + word.
  const CTX_SPAN = ctxSpan(grammar.params);
  const holeCtx = grammar.tokens.find((t) => t.template?.holeCtx !== undefined)?.template?.holeCtx;
  const holeEq = holeCtx !== undefined ? ctxEquation(holeCtx, grammar.params) : null;
  const whenTests = new Map<string, { mask: number; val: number }>(), ctxEqs = new Map<object, { keep: number; set: number }>();
  const whenOf = (cond: string) => whenTests.get(cond) ?? whenTests.set(cond, whenTest(cond, grammar.params)).get(cond)!;
  const eqOf = (eqs: Readonly<Record<string, boolean>>) => ctxEqs.get(eqs) ?? ctxEqs.set(eqs, ctxEquation(eqs, grammar.params)).get(eqs)!;
  const tokenNames = new Set(grammar.tokens.map(t => t.name));
  // The template token's escape (TokenDecl.escapeValidPattern), read only at a `cooked` reference.
  const tplDecl = grammar.tokens.find((t) => t.template !== undefined);
  const tplEscSrc = tplDecl ? tokenEscapeValidPatternSource(tplDecl) : undefined;
  const tplEsc = tplEscSrc !== undefined ? new RegExp(tplEscSrc, 'y') : null;
  // The first backslash in source[from, to) (a template piece's text after its lead delimiter)
  // that begins no escape of the template's pattern, or -1: the scan of lex-family.ts tplSpan, strict.
  function tplBadEscape(source: string, from: number, to: number): number {
    for (let q = from; q < to;) {
      if (source.charCodeAt(q) !== 92) { q++; continue; }
      tplEsc!.lastIndex = q;
      const m = tplEsc!.exec(source);
      if (m === null) return q;
      q += m[0].length;
    }
    return -1;
  }


  // ── Markup container arm (an element with children whose end tag spells its start tag's name) ──
  // Which arm it is, and the optional-end map, are a function of the grammar alone and are
  // derived once for both engines (grammar-analysis.ts markupContainerOf). The control —
  // matchMarkupContainer below — is this engine's own. No such arm →
  // `markupContainer` is null and the dedicated path is never taken.
  const markupContainer = markupContainerOf(grammar);

  const {
    grammarLadder, ladderOf, atLevelBp, levelCaps,
    prattRules, prattClassified, leftRecClassified, leftRecSet, ruleByName,
    nullableRules, exprNullable, templateTokenName, templateTokenNames,
    firstSets, exprFirst, exprSecond, ctxObserve,
  } = analyzeGrammar(grammar);
  // The NUD arms with a commit point, per Pratt rule, in declaration order (absent: none).
  const cutNuds = new Map<string, RuleExpr[]>();
  for (const [name, { nuds }] of prattClassified) { const c = nuds.filter((n) => n.cut !== undefined); if (c.length) cutNuds.set(name, c); }
  // Declared target contexts (assign-targets-cst.ts): the predicate as a walk over the CST; absent, nothing is recorded.
  const tw = grammar.assignTargets && Object.keys(grammar.assignTargets).length ? assignTargetWalker(grammar, ruleByName.values(), tokenNames) : null;
  // The arm names (grammar-names.ts) by grammar arm, and each Pratt rule's operator forms: what
  // `parse(…, { arms: true })` records at node finish. Derived on the first such parse.
  let armNames: { byAlt: Map<RuleExpr, string>; ops: Map<string, { binary: string; prefix: string; postfix: string }> } | null = null;
  const armNamesOf = () => {
    if (armNames) return armNames;
    armNames = { byAlt: new Map(), ops: new Map() };
    for (const r of ruleByName.values()) {
      const nr = nameRule(r);
      for (const [alt, slot] of nr.armOf) armNames.byAlt.set(alt, slot.name);
      if (nr.ops) armNames.ops.set(r.name, nr.ops);
    }
    return armNames;
  };

  const PROF = !!env?.PROF;   // per-rule call profiling (diagnostic)
  // The packrat memo's soundness, as a witness (docs/CORRECTNESS.md, the memo row): with
  // MONOGRAM_MEMO_VERIFY=1 every memo hit is parsed again and must give the recorded end, cap and
  // tree, or the parse throws. Off: the hit is returned.
  const MEMO_VERIFY = env?.MONOGRAM_MEMO_VERIFY === '1';
  // Whether the results of a rule are kept: those of a Pratt or left-recursive rule always; those of another once the parse is seen to
  // read it again (isKept). A grammar can read a rule twice at one place in many ways (two alternatives that begin with it, an optional
  // part before the same rule, …), each time twice as often a level deeper, and no list of such shapes is whole. MONOGRAM_MEMO=all keeps
  // every rule's from the start, =none no other's ever: the same trees and errors.
  const MEMO = env?.MONOGRAM_MEMO;
  /** A rule in the parse at hand. `last`: the token it was last entered at; `far`: the furthest one; `spare`: see isKept. */
  type Entered = { rule: RuleDecl; always: boolean; kept: boolean; last: number; far: number; spare: number };
  const entered = new Map<string, Entered>([...ruleByName].map(([name, rule]) => [name, { rule, always: MEMO === 'all' || prattRules.has(name) || leftRecSet.has(name), kept: false, last: -1, far: -1, spare: 0 }]));
  const MEMO_SPARE = 65_536;   // the entries kept for logs of slash demands not in force (memoNow)
  const sameCst = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => sameCst((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  };
  const gtComps = new Set(gtComposites(grammar));
  const gtLeads = new Set([...gtComps].map((c) => c[0]));   // the characters a composite begins at (compositeLeads)


  // Per-LED binding-power lookup (object-keyed like ledFirst): a led whose connector
  // (ledConnector: its first literal, past a leading `sameLine`) has a declared LedPrec is
  // precedence-gated; chainRhs leds must end in a self-operand (the trailing ref the chain
  // re-parses at the level's bp).
  const ledPrecOf = new Map<object, { lbp: number; rhsBp: number | null }>();
  // A gated led (LedPrec.when): it exists only where the word passes the test.
  const ledWhenOf = new Map<object, { mask: number; val: number }>();
  const ledWhen = new Map((grammar.ledPrecs ?? []).flatMap((lp) => (lp.when !== undefined ? [[lp.connector, whenTest(lp.when, grammar.params)] as const] : [])));
  // A NUD of a rule ladder whose connector is on a level (Ladder.nudOperandBp): its trailing self
  // operand is read at that bp, as a prefix operator's operand is.
  const nudBpOf = new Map<object, number>();
  for (const [ruleName, { leds, nuds }] of prattClassified.entries()) {
    const ladder = ladderOf(ruleName);
    for (const nud of nuds) {
      const first = nud.type === 'seq' ? nud.items[0] : nud;
      const bp = first?.type === 'literal' ? ladder.nudOperandBp.get(first.value) : undefined;
      if (bp !== undefined) nudBpOf.set(nud, bp);
    }
    for (const led of leds) {
      const conn = ledConnector(led.items);
      if (conn === null) continue;
      // The grammar's gated leds are the grammar ladder's: a rule with its own ladder reads none.
      const gate = ladder === grammarLadder ? ledWhen.get(conn) : undefined;
      if (gate !== undefined) ledWhenOf.set(led, gate);
      const lp = ladder.ledPrecByConnector.get(conn);
      if (!lp) continue;
      if (lp.rhsBp !== null) {
        const last = led.items[led.items.length - 1];
        if (!(last?.type === 'ref' && last.name === ruleName)) {
          throw new Error(`ledPrec ${conn}: chainRhs requires a trailing self-operand`);
        }
      }
      ledPrecOf.set(led, lp);
    }
  }
  // Per-LED notLeftLeaf head-leaf word set (object-keyed like ledFirst/ledPrecOf): the arm matches
  // only when the LEFT node's outermost (head) leaf text is NOT in this set.
  const ledNotLeftLeaf = new Map<object, Set<string>>();
  for (const { leds } of prattClassified.values()) {
    for (const led of leds) if (led.notLeftLeaf) ledNotLeftLeaf.set(led, new Set(led.notLeftLeaf));
  }


  // ── First-token dispatch ──
  // The single token an expression MUST begin with, if statically knowable (a leading
  // literal or token ref); `null` = not knowable (rule ref / prefix / optional first) →
  // always try. The alternative loops now use the deeper `altMightStart` (which resolves
  // a leading rule ref through `firstSets`); `firstTokenOf` remains the dispatch for the
  // Pratt LED continuations (`ledFirst`), whose connectors are operator literals for
  // which the single-token form is already exact.
  // With MONOGRAM_START_SETS=0 a parser has no sets: it tries every alternative and every rule everywhere, and a `not`
  // reads its body, so what it accepts is what the grammar says, whatever the sets hold (test/start-sets.ts compares it
  // with one that has them).
  const SETS = env?.MONOGRAM_START_SETS !== '0';
  type FirstTok = { lit: string; tok: null } | { lit: null; tok: string } | null;
  function firstTokenOf(alt: RuleExpr): FirstTok {
    const items = alt.type === 'seq' ? alt.items : [alt];
    const first = items[0];
    if (!first) return null;
    if (first.type === 'literal') return { lit: first.value, tok: null };
    if (first.type === 'ref' && tokenNames.has(first.name)) return { lit: null, tok: first.name };
    return null;
  }
  // A key of the shared sets (grammar-analysis.ts KIND) as what it names.
  const startOf = (key: string): Start => { const tok = kindOfKey(key); return tok === null ? { lit: key, tok } : { lit: null, tok }; };
  type Start = NonNullable<FirstTok>;
  // Does a FIRST-set key (a token name, or a literal keyword/punctuation) match a token?
  function keyMatchesTok(start: Start, tok: Token): boolean {
    if (start.tok !== null) {
      const key = start.tok;
      if (tok.type === key) return true;
      if (key === rxName) return tok.type === '' && slashLit.has(tok.text);   // a slash read as the regex (reslash)
      return templateTokenNames.has(key) && tok.type === '$templateHead';  // interpolated template
    }
    const key = start.lit;
    if (isKeywordLiteral(key)) {
      return tok.type !== '' && tok.text === key;       // keyword → ident token
    }
    // punctuation; a slash literal also where the regex token stands (reslash reads it as the literal)
    return tok.type === '' ? tok.text === key : tok.type === rxName && slashLit.has(key);
  }
  // Conservative: return true unless the alternative provably cannot start here.
  function canStart(first: FirstTok | undefined, tok: Token | null): boolean {
    if (!first || !tok) return true;
    return keyMatchesTok(first, tok);
  }
  // First token of each Pratt LED continuation (the element right after `$`), so
  // the LED loop can skip leds whose continuation can't begin with the lookahead
  // — that loop was otherwise ~97% wasted matchSeq attempts that fail on token 1.
  // A led restricted to its operand's line (`[$, sameLine, 'as', Type]`) begins at the item after
  // the zero-width `sameLine`, as its connector does (ledConnector).
  const ledFirst = new Map<object, FirstTok>();
  for (const { leds } of prattClassified.values()) {
    for (const led of leds) ledFirst.set(led, !SETS ? null : firstTokenOf({ type: 'seq', items: led.items[0]?.type === 'sameLine' ? led.items.slice(1) : led.items } as RuleExpr));
  }

  // ── Mixfix operand re-bound info ──
  // A LED of the shape `<lit L1> $self <lit L2> …` (e.g. a ternary `? $ : $`) has
  // an *inner* operand (`$self`, the bit between L1 and L2) that the greedy
  // non-backtracking engine may over-consume — swallowing the L2 the operator
  // itself needs (the classic conditional-`?:` vs arrow-return-type-`:` clash:
  // `b ? (c) : d => e`, where `(c): d => e` parses as one arrow, leaving no `:`).
  // When the normal match of such a LED fails, the LED loop retries the inner
  // operand with a position cap so it stops before an L2 at the operator's own
  // bracket-nesting depth, freeing that L2 for the operator. Language-agnostic:
  // keyed purely on the structural shape, no knowledge of `?`/`:`/arrows.
  function selfRefName(e: RuleExpr | undefined, ruleName: string): boolean {
    return !!e && e.type === 'ref' && e.name === ruleName;
  }
  // An operand of this rule read at an operator's level (`atLevel(op, $)`): a NUD ending in one is
  // PREFIX-SHAPED (the type assertion `<T>e`, a capped prefix `not e`): its node closes the tail and
  // has the prefix-unary form (not a target, no noUnaryLhs left operand), as parser-ir derives.
  function selfAtLevel(e: RuleExpr | undefined, ruleName: string): boolean {
    return !!e && e.type === 'group' && e.atLevel !== undefined && selfRefName(e.body, ruleName);
  }
  // eq: the operand is read under a `ctx` group (the ternary's middle, [+In]): its equations, which
  // the re-bind's re-parse runs in too.
  // pre / mid: the zero-width tests (`sameLine`, a `when` with no body) before the connector and
  // between it and the operand; restAt: where the items after L2 begin.
  type MixfixInfo = { openLit: string; sepLit: string; eq: { keep: number; set: number } | null; pre: RuleExpr[]; mid: RuleExpr[]; restAt: number };
  // The self operand, bare or inside a `ctx` group (its equations), or undefined.
  function selfOperand(e: RuleExpr | undefined, ruleName: string): { keep: number; set: number } | null | undefined {
    if (selfRefName(e, ruleName)) return null;
    if (e?.type === 'group' && e.ctx !== undefined && e.when === undefined && selfRefName(e.body, ruleName)) return ctxEquation(e.ctx, grammar.params);
    return undefined;
  }
  // A continuation `<lit L1> $self <lit L2> …` whose inner `$self` operand can
  // over-consume the `L2` the operator needs (e.g. ternary `? $ : $`, conditional
  // type `extends $ ? $ : $`). The re-bind retries that operand capped.
  // A zero-width test (`sameLine`, a `when` with no body) does not move the shape: the led
  // `[$, sameLine, 'extends', $, '?', …]` and `[$, 'extends', when(…), $, '?', …]` re-bind as
  // `extends $ ? …` does, their tests made where they stand.
  const zeroWidthTest = (e: RuleExpr | undefined): boolean => e?.type === 'sameLine' || (e?.type === 'group' && e.when !== undefined && e.ctx === undefined && e.body.type === 'seq' && e.body.items.length === 0);
  function mixfixOf(items: RuleExpr[], ruleName: string): MixfixInfo | null {
    let i = 0;
    while (zeroWidthTest(items[i])) i++;
    const pre = items.slice(0, i), open = items[i];
    let j = i + 1;
    while (zeroWidthTest(items[j])) j++;
    const mid = items.slice(i + 1, j);
    const eq = selfOperand(items[j], ruleName), sep = items[j + 1];
    if (items.length >= j + 3 && open?.type === 'literal' && eq !== undefined && sep?.type === 'literal') {
      return { openLit: open.value, sepLit: sep.value, eq, pre, mid, restAt: j + 2 };
    }
    return null;
  }
  const ledMixfix = new Map<object, MixfixInfo>();
  for (const [ruleName, { leds }] of prattClassified.entries()) {
    for (const led of leds) {
      const info = mixfixOf(led.items, ruleName);
      if (info) ledMixfix.set(led, info);
    }
  }
  // Same re-bind for left-recursive (non-Pratt) rules like `Type`, whose
  // continuations carry the implicit leading `$`, so they are already stripped.
  const contMixfix = new Map<object, MixfixInfo>();
  for (const [ruleName, { continuations }] of leftRecClassified.entries()) {
    for (const cont of continuations) {
      const info = mixfixOf(cont, ruleName);
      if (info) contMixfix.set(cont, info);
    }
  }
  // Per-continuation notLeftLeaf head-leaf word set (object-keyed like contMixfix): the continuation
  // matches only when the LEFT node's outermost (head) leaf text is NOT in this set.
  const contNotLeftLeaf = new Map<object, Set<string>>();
  for (const { continuations, contNotLeftLeaf: words } of leftRecClassified.values()) {
    continuations.forEach((cont, i) => { if (words[i]) contNotLeftLeaf.set(cont, new Set(words[i]!)); });
  }

  // ── Access-tail LEDs (closed under a postfix operator) ──
  // A postfix operator (`a++`) turns its operand into an "update expression" that
  // member-access tails can no longer attach to: `a++[b]`, `a++.c`, `a++()`,
  // `a++<T>()`, `` a++`x` `` are all ill-formed (member access needs a primary, not
  // a postfix result). So once a postfix binds, such tails must NOT continue — the
  // bracketed term belongs to whatever follows (e.g. the next class field after an
  // ASI). Detected structurally, language-agnostically: an access tail is a non-op
  // LED that is "closed" (its last item is not a fresh same-rule operand, unlike a
  // binary/ternary `… in $` / `? $ : $`) AND whose connector is a punctuator, not a
  // word-operator — so `as`/`satisfies`/`in`/`instanceof`/`?:` still bind after `a++`.
  const accessTailLeds = new Set<object>();
  // ── Tail-closing LEDs (a LED whose result is no access-tail base) ──
  // Only an access tail extends an access tail. Every other LED — a binary/ternary
  // form (`… in $`, `? $ : $`) or a word connector (`as T`) — builds a node that
  // member/element/call access can't attach to (`x as T (1)` is ill-formed). So does
  // a LED ending in a zero-width *negative lookahead* (`… not($)`): it asserts that
  // nothing may follow it (e.g. a bare type-argument instantiation `Foo<T>`, which TS
  // forbids from being followed by property access, TS1477). Closure is a property of
  // the node, so it is decided when the node is built — never by the frame that tries
  // the next tail, which would let an outer frame attach `.x` to `a = b++`.
  // A left-recursive rule's continuations (`Type`'s `[$, '.', Ident]`, `[$, sameLine, '[', ']']`)
  // are LEDs of the same kind and close the same way (`keyof void.x` is no `(keyof void).x`);
  // the connector is the first item after a leading `sameLine` (`[$, sameLine, '<' …]`).
  const tailClosingLeds = new Set<object>();
  const negativeLook = (e: RuleExpr): boolean => e.type === 'not' && e.body.type !== 'not';
  const classifyTail = (it: RuleExpr[], ruleName: string): void => {
    if (it.length === 0) return;
    if (it[0].type === 'op' || it[0].type === 'postfix') return;   // operator LEDs, not tails
    const conn = ledConnector(it);
    const last = it[it.length - 1];
    const lastIsOperand = selfRefName(last, ruleName);                // open binary/ternary operand
    const wordConnector = conn !== null && /^[A-Za-z]/.test(conn);
    if (!lastIsOperand && !wordConnector) accessTailLeds.add(it);
    // A trailing NEGATIVE lookahead closes the tail: the construct asserts that nothing of its kind
    // follows (`Foo<T>` then no `(`). A positive one (`not(not(X))`, Python's `&t_lookahead`) asserts
    // that a continuation DOES follow, so it leaves the tail open.
    if (lastIsOperand || wordConnector || negativeLook(last)) tailClosingLeds.add(it);
  };
  for (const [ruleName, { leds }] of prattClassified.entries()) for (const led of leds) classifyTail(led.items, ruleName);
  for (const [ruleName, { continuations }] of leftRecClassified.entries()) for (const cont of continuations) classifyTail(cont, ruleName);

  // FIRST sets (plain) and the SECOND-token dispatch are single-sourced in
  // grammar-analysis.ts and destructured above; ruleMightStart / altMightStart /
  // altMightSecond below are the interpreter's dispatch built on top of them.
  // Can a (non-nullable) rule possibly begin with this token? Used to skip dead parseRule calls.
  const ruleStarts = new Map([...firstSets].map(([name, keys]) => [name, SETS && keys ? [...keys].map(startOf) : null] as const));
  function ruleMightStart(name: string, tok: Token | null): boolean {
    if (!tok || nullableRules.has(name)) return true;
    const starts = ruleStarts.get(name);
    if (!starts) return true;                                    // null/unknown → don't filter
    for (let i = 0; i < starts.length; i++) if (keyMatchesTok(starts[i]!, tok)) return true;
    return false;
  }

  // ── Deep per-alternative dispatch ──
  // The shallow `firstTokenOf` above only prunes an alternative when its FIRST element
  // is a literal or a *token* ref; a leading *rule* ref (e.g. an alt `Decl …` / `Expr …`)
  // defeats it (→ null → always tried). But the longest-match loops try EVERY alt that
  // isn't pruned, so a rule-ref-led alt is speculatively parsed (and usually fails) at
  // every position — measured at ~57% of all alternative attempts on real TS. The full
  // transitive `firstSets` already knows what each rule can begin with, so resolve the
  // alt's FIRST set through it and prune the alt when the lookahead is provably outside.
  //
  // Sound by construction: `exprFirst` is a sound OVER-approximation (it never omits a
  // token a non-empty match could begin with), so an alt pruned here genuinely cannot
  // match non-empty at this token. A NULLABLE alt is always tried — its only extra match
  // is the empty one, and an empty match never wins the longest-match comparison
  // (`pos === saved`, never `> bestPos`), so behaviour is identical with or without it.
  // Strictly dominates `canStart(firstOf…)`: whenever the shallow check pruned, the deep
  // FIRST set (whose leading member is that same literal/token) prunes too.
  // Precompute each alt's dispatch keys ONCE: `null` = always try (nullable / unknowable
  // / empty FIRST — collapsed so the hot path is a single branch), else the flat array of
  // FIRST-set keys to test the lookahead against. Doing the nullability + FIRST resolution
  // here keeps `altMightStart` to a map lookup + a bounded scan — no per-call tree walk.
  const altDispatch = new Map<RuleExpr, Start[] | null>();
  for (const rule of grammar.rules) {
    const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
    for (const alt of alts) {
      const fs = !SETS || exprNullable(alt) ? null : exprFirst(alt);
      altDispatch.set(alt, fs && fs.size > 0 ? [...fs].map(startOf) : null);
    }
  }
  function altMightStart(alt: RuleExpr, tok: Token | null): boolean {
    if (!tok) return true;
    const keys = altDispatch.get(alt);
    if (!keys) return true;                                      // always try (nullable / top / empty)
    for (let i = 0; i < keys.length; i++) if (keyMatchesTok(keys[i], tok)) return true;
    return false;
  }


  // null = always try (nullable / top / len1 / empty — the emit tables' always rows).
  const altSecondDispatch = new Map<RuleExpr, Start[] | null>();
  for (const rule of grammar.rules) {
    const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
    for (const alt of alts) {
      const sec = exprSecond(alt);
      const always = !SETS || exprNullable(alt) || sec.s === null || sec.len1 || sec.s.size === 0;
      altSecondDispatch.set(alt, always ? null : [...sec.s!].map(startOf));
    }
  }
  function altMightSecond(alt: RuleExpr, tok2: Token | null): boolean {
    const keys = altSecondDispatch.get(alt);
    if (!keys) return true;
    if (!tok2) return false;                                     // needs a second token; none exists
    for (let i = 0; i < keys.length; i++) if (keyMatchesTok(keys[i], tok2)) return true;
    return false;
  }
  // (a slash may be read in its other form, which moves what stands second)
  const altMightStart2 = (alt: RuleExpr, tok: Token | null, tok2: Token | null): boolean => altMightStart(alt, tok) && (slashLead(tok) || altMightSecond(alt, tok2));

  // ── What a kind of token can start, kept ──
  // The tests above are asked of the same few kinds of token at every place. A parser that has read KEEP_FROM characters
  // keeps their answers: from then on a loop over alternatives walks the list of those that can start with the tokens at
  // hand, and a rule reference reads whether its rule can. Before that `starts` is null and the loops ask the tests: a
  // parser made for a few short texts never pays for the lists. Both read every text alike. Decided at the start of a
  // parse, for all of it.
  // An answer is kept under everything the tests read, and they read nothing else (not the context word, the binding
  // power, a line break before the token, nor where it stands: the tests that do stay in the loops):
  //   • of the first token its type, and its text where that is one of the literals a test compares with;
  //   • where an alternative of the list has a second set, the same of the second token, or that there is none (the
  //     text's end, or the cap of a re-bind).
  // (That there is no FIRST token has a kind of its own as well, 0, so that a kind has one answer. Without it no parse
  // would change: every test says yes there, and a rule that cannot match empty fails where no token is left.)
  // MONOGRAM_KEEP_FROM sets the number of characters (test/kept-starts.ts reads each text on both sides of it).
  const KEEP_FROM = env?.MONOGRAM_KEEP_FROM === undefined ? 2400 : Number(env.MONOGRAM_KEEP_FROM);
  let seen = 0, starts: ReturnType<typeof keepStarts> | null = null;
  function keepStarts() {
    const asked = new Map<string, number>();
    const texts = [altDispatch, altSecondDispatch, ruleStarts].flatMap((of: ReadonlyMap<unknown, readonly Start[] | null>) => [...of.values()].flatMap((starts) => starts ?? [])).concat([...ledFirst.values()].filter((f) => f !== null)).map((s) => s.lit);
    for (const k of [...texts, ...slashLit]) if (k !== null && !asked.has(k)) asked.set(k, asked.size + 1);
    // What the tests read of a token, as a number from 1 (0: no token), given out as the kinds are met. From the token's
    // own type and text, as the tests read it, not from the lexer's ids: those give none to a literal's text where the
    // lexer expects no literal.
    const kinds = new Map<string, Map<number, number>>();
    const PAIR = (tokenNames.size + 8) * (asked.size + 1) + 1;   // above every kind: a pair of kinds is one number
    let kindN = 0;
    function kindOf(tok: Token): number {
      let ofType = kinds.get(tok.type);
      if (ofType === undefined) kinds.set(tok.type, ofType = new Map());
      const lit = asked.get(tok.text) ?? 0;
      let kind = ofType.get(lit);
      if (kind === undefined) {
        if (++kindN >= PAIR) throw new Error('more kinds of token than the grammar has');
        ofType.set(lit, kind = kindN);
      }
      return kind;
    }
    // Per list of alternatives: whether one of them has a second set, and the members by kind, or by pair of kinds.
    interface Kept<A> { pairs: boolean; of: Map<number, readonly A[]> }
    const altsOf = new Map<readonly RuleExpr[], Kept<RuleExpr>>(), ledsOf = new Map<readonly unknown[], Map<number, readonly unknown[]>>();
    // (what is asked for the first time is answered in functions of their own: a closure in `alts` would cost every call)
    const newList = (all: readonly RuleExpr[]): Kept<RuleExpr> => { const l = { pairs: all.some((alt) => altSecondDispatch.get(alt) != null), of: new Map() }; altsOf.set(all, l); return l; };
    const keep = <A>(of: Map<number, readonly A[]>, key: number, all: readonly A[], can: (a: A) => boolean): readonly A[] => { const now = all.filter(can), l = now.length === all.length ? all : now; of.set(key, l); return l; };
    const newAlts = (of: Map<number, readonly RuleExpr[]>, key: number, all: readonly RuleExpr[], tok: Token | null, tok2: Token | null) => keep(of, key, all, (alt) => altMightStart2(alt, tok, tok2));
    const newLeds = <L extends object>(all: readonly L[], tok: Token, kind: number): readonly L[] => {
      let of = ledsOf.get(all) as Map<number, readonly L[]> | undefined;
      if (of === undefined) ledsOf.set(all, of = new Map());
      return keep(of, kind, all, (led) => canStart(ledFirst.get(led), tok));
    };
    // Whether each kind can start each rule: a row of rules per kind (0: not asked, 1: no, 2: yes).
    const ruleNo = new Map([...ruleByName.keys()].map((name, i) => [name, i] as const));
    let rows = new Uint8Array(ruleNo.size * 16);
    return {
      kindOf,
      alts(all: readonly RuleExpr[], tok: Token | null, kind: number, tok2: Token | null, kind2: number): readonly RuleExpr[] {
        const list = altsOf.get(all) ?? newList(all), key = list.pairs ? kind * PAIR + kind2 : kind;
        return list.of.get(key) ?? newAlts(list.of, key, all, tok, tok2);
      },
      leds: <L extends object>(all: readonly L[], tok: Token, kind: number): readonly L[] => (ledsOf.get(all)?.get(kind) as readonly L[] | undefined) ?? newLeds(all, tok, kind),
      rule(name: string, tok: Token | null, kind: number): boolean {
        const at = kind * ruleNo.size + ruleNo.get(name)!;
        if (at >= rows.length) { const more = new Uint8Array(at * 2); more.set(rows); rows = more; }
        if (rows[at] === 0) rows[at] = ruleMightStart(name, tok) ? 2 : 1;
        return rows[at] === 2;
      },
    };
  }

  // ── Fast `not(alt-of-keywords)` ──
  // A negative lookahead over a literal / alternation of KEYWORD literals (e.g. an
  // identifier that isn't a reserved word, `not('catch'|'delete'|…)`) is matched by trying
  // each literal in turn — O(N) matchLiteral calls (+ an `out` alloc each) at every position
  // the construct sits on, which on the identifier path is the hottest in the grammar. The
  // set of keywords is static, so collapse it to ONE membership test. Byte-identical: the
  // `not` fails iff some literal matches the token, and a keyword literal matches iff the
  // token is an ident-kind whose text equals it — exactly `kwSet.has(tok.text)`. Pure-keyword
  // bodies only (a punctuation literal would need matchLiteral's split-`>` semantics) → else
  // the recursive path stands. `null` cached = no fast form for this node.
  const notKwCache = new Map<RuleExpr, NotKw | null>();
  // The keywords a guard refuses, and those it refuses only where a condition holds (its `when`
  // items: grammar-utils.ts notCtxWords); null when its body is not keywords alone.
  type NotKw = { kw: Set<string>; ctxw: Array<{ text: string; mask: number; val: number }> };
  function notKwSet(notNode: RuleExpr): NotKw | null {
    const cached = notKwCache.get(notNode);
    if (cached !== undefined) return cached;
    const set = new Set<string>();
    const collect = (e: RuleExpr): boolean =>
      e.type === 'literal' ? (isKeywordLiteral(e.value) && (set.add(e.value), true))
        : e.type === 'alt' ? e.items.every(collect)
        : false;
    const body = (notNode as Extract<RuleExpr, { type: 'not' }>).body;
    const ctxw = notCtxWords(body, grammar.params);
    const result = collect(notStaticBody(body)) && set.size > 0 && ctxw.every((w) => isKeywordLiteral(w.text)) ? { kw: set, ctxw } : null;
    notKwCache.set(notNode, result);
    return result;
  }

  // What a parse with arms reads in place of the branch of an `alt`, the body of a repetition and the element of a `sep`: the
  // same, and it says so in the list of what was found (CstNode.took). `at`: where the count stands there; `end`: how long
  // the list was after the last match.
  type Took = { type: 'branch'; body: RuleExpr; index: number } | { type: 'one'; body: RuleExpr; adds: 1 | 2; at: number; end: number };
  const branchesOf = new WeakMap<readonly RuleExpr[], Took[]>();
  function branches(items: readonly RuleExpr[]): readonly Took[] {
    let bs = branchesOf.get(items);
    if (bs === undefined) branchesOf.set(items, bs = items.map((body, index) => ({ type: 'branch', body, index })));
    return bs;
  }

  const NO_ARMS: readonly RuleExpr[] = [];
  const armsOf = new Map(grammar.rules.map((r) => [r, r.body.type === 'alt' ? r.body.items : [r.body]] as const));

  // ── Parser core ──

  const profCounts = new Map<string, number>();
  // A text the grammar does not derive is parsed twice. The first run only says no: it skips every alternative that the next
  // two tokens rule out. The second (`place`) runs those too, and finds THE PLACE of the error: the first token that no
  // attempt of the parse could take. It always throws. The error's `at` is that place. Its offset is the place too where the generated
  // parsers find it (exactPlace); else it is where the first run stopped, as theirs is, and the message says how far the parse got.
  const exact = exactPlace(grammar);
  // (escape: a piece a cooked reference refused, where no match reached past it)
  type Stop = { off: number; text: string | null; whole: boolean; escape: number };
  let stop: Stop = { off: 0, text: null, whole: false, escape: -1 };
  const escapeText = (q: number): string => `Parse error at offset ${q}: invalid escape sequence in template`;
  const stopText = (s: Stop): string => `Parse error at offset ${s.off}: unexpected ${s.text !== null ? `'${s.text}'` : 'end of input'}${s.whole && s.text !== null ? ' after successful parse' : ''}`;
  const parse = (source: string, opts?: ParseOptions): CstNode => {
    if (opts) checkOptions('parse', opts, PARSE_OPTIONS);
    return run(source, opts, false) ?? run(source, opts, true)!;
  };
  function run(source: string, opts: ParseOptions | undefined, place: boolean): CstNode | null {
    const startWord = goalWord(grammar, opts?.goal);
    // Node finish: the assign-target walk's record, and the arm when asked for.
    const names = opts?.arms ? armNamesOf() : null;
    const built = (node: CstNode, alt: RuleExpr): void => {
      tw?.built(node, alt);
      if (names) named(node, alt);
    };
    const named = (node: CstNode, alt: RuleExpr): void => {
      node.arm = names!.byAlt.get(alt) ?? fail(`no arm name for an arm of ${node.rule}`);
      const took = tookOf!.get(node.children);
      if (took) node.took = took;
    };
    const tookOf = names && new WeakMap<CstChild[], number[]>();   // the choices of a node's children, until it is built
    // The functions a plain parse runs know nothing of the choices: what they are is asked once, here and where matchExpr comes to one.
    const childrenFrom = names ? childrenAndTook : taken;
    const builtOp = (node: CstNode, form: 'binary' | 'prefix' | 'postfix', op: string): void => {
      tw?.op(node, node.rule, form, op);
      if (names) node.arm = names.ops.get(node.rule)?.[form] ?? fail(`${node.rule} has no ${form} operator form`);
    };
    const fail = (why: string): never => { throw new Error(`arms: ${why}`); };
    // A text the lexer's guesses do not lex may lex in the forms the parser demands (a regex guessed
    // after `}` that swallows a quote): with slash forms the parse then runs on the total lexer's
    // stream, and the text is accepted only if the lexer, with the forms the parse demanded, lexes it
    // (checked after the parse; its error is the text's error).
    let total = false;
    let tokens: Token[];
    try { tokens = tokenize(source, undefined, startWord); } catch (e) { if (rxName === null) throw e; total = true; tokens = tokenizeTotal(source, undefined, startWord); }
    let pos = 0;
    // The furthest the parse got: the furthest token index it held in this stream (raised where a token is taken), and the
    // furthest place in the text before the stream last changed (fold: placeOf). HIDDEN: what is taken now does not count, a lookahead's body.
    let maxPos = 0, maxOff = 0;
    const HIDDEN = Infinity;
    const offsetOf = (i: number): number => tokens[i]?.offset ?? source.length;
    // Token i as a place in the text, whichever list it is in: its offset, and as a fraction how many tokens before it begin there too
    // (an indentation grammar's layout tokens have no text).
    const placeOf = (i: number): number => { const o = offsetOf(i); let k = 0; while (i - k > 0 && offsetOf(i - k - 1) === o) k++; return o + k / 4096; };
    // Everything reached so far into maxOff; the index starts again.
    function fold(): void {
      if (maxPos === HIDDEN) return;
      maxOff = Math.max(maxOff, placeOf(maxPos));
      maxPos = 0;
    }
    // The farthest piece a `cooked` template reference refused (its offset; -1: none) and the
    // backslash it refused at: the reject's error when no match reached past it.
    let tplFailOff = -1, tplFailQ = -1;
    const escapeAt = (): number => { fold(); return tplFailOff >= Math.floor(Math.max(placeOf(pos), maxOff)) ? tplFailQ : -1; };
    // Whether the template piece tok (its lead delimiter `lead` units) has a cooked
    // value; a piece without one is recorded as a failure.
    function tplCooked(tok: Token, lead: number): boolean {
      const q = tplBadEscape(source, tok.offset + lead, tok.offset + tok.text.length);
      if (q < 0) return true;
      if (tok.offset > tplFailOff) { tplFailOff = tok.offset; tplFailQ = q; }
      return false;
    }
    for (const r of entered.values()) { r.kept = r.always; r.last = r.far = -1; r.spare = 0; }
    // Cap-propagation flag (capExpr), mirrors the emitted engine: set true when a parsePratt
    // call returns a CAPPED assignment-level expression (an ArrowFunction). An enclosing
    // operator LED reads it right after parsing its RHS and refuses to continue (so the RHS of
    // `a = () => {}` admits no trailing `||`/`?:` — it stays unconsumed and the parse rejects).
    let _prattCapped = false;
    // Set by a commit point the running arm reaches with its `ahead` next (prattCore reads it).
    let cutHit = false;
    // Packrat memo for pratt/left-recursive rules (Expr, Type, …),
    // and for a rule the parse reads again (isKept): cache the parse result + end position by start position, so backtracking doesn't
    // re-parse the same rule at the same spot. Sound because a rule's result is
    // a function of its start position and context word (the capped parses
    // that are not bypass the memo — see parseRule). The result includes the node's
    // cap (`_prattCapped`): a hit restores it, so a construct that reads it after a
    // trailing self operand (cap propagation) sees the same flag as a fresh parse.
    // An entry is keyed by (position, the context word masked by what the rule reads: ctxObserve), in the memo
    // of the log its run began with (memoNow): a demand re-lexes the text, and what was read before it holds
    // again once it is undone. `made`: the demands an entry's run left in the log, where it left any; a hit makes them again.
    type Entry = { node: CstNode | null; end: number; capped: boolean; far?: number; farHidden?: number };
    type Memo = Map<string, Map<number, Entry>>;
    const memos = new Map<number, Memo>(), logIds = new Map<number, number>();   // by the log's number, the one last asked for last
    let memo: Memo | null = null;            // the log's; null: the log changed since it was asked for
    let made: WeakMap<Entry, [number, boolean][]> | null = null;
    // The context word in force (grammar-utils.ts CTX_PARAMS; docs/GRAMMAR.md "Contexts"): set by a
    // context marker for its body and put back after it, read by a `when`, a gated prefix operator
    // and a reserved-word guard. A rule's parse is a function of (position, word & ctxObserve).
    let ctxWord = startWord;
    let memoVerifying = false;   // inside a MEMO_VERIFY re-parse

    // Bounded-parse cap (token index). When >= 0, no token at index >= parseLimit
    // may be consumed — i.e. a sub-parse is forced to stop before that token. Used
    // for the mixfix-operand re-parse (see matchMixfixLed): re-running an over-greedy
    // operand so it leaves a required separator for the enclosing mixfix operator.
    // `null`-equivalent is -1 (no cap). A capped parse is position+cap dependent,
    // so it bypasses the packrat memo (which is keyed by start position only).
    let parseLimit = -1;

    function peek(): Token | null {
      if (parseLimit >= 0 && pos >= parseLimit) return null;
      return tokens[pos] ?? null;
    }
    // With the lists: each token's kind (lists.kindOf), as the stream stands.
    // (they hold the answers of the second-token test, which the run for the place does not ask)
    if (starts === null && !place && (seen += source.length) > KEEP_FROM) starts = keepStarts();
    const lists = place ? null : starts;
    const altCanStart = place ? altMightStart : altMightStart2;
    let kinds: number[] = lists === null ? [] : tokens.map(lists.kindOf);
    // The alternatives to try at token i: all, or with the lists those its token and the next can start.
    function candidates(all: readonly RuleExpr[], i: number, tok: Token | null, tok2: Token | null): readonly RuleExpr[] {
      return lists === null ? all : lists.alts(all, tok, tok === null ? 0 : kinds[i]!, tok2, tok2 === null ? 0 : kinds[i + 1]!);
    }
    function canBegin(name: string): boolean {
      const tok = peek();
      return lists === null ? ruleMightStart(name, tok) : lists.rule(name, tok, tok === null ? 0 : kinds[pos]!);
    }

    // ── Slash forms: the parser's demand re-lexes a slash (tsc's reScanSlashToken) ──
    // The lexer's context rule guesses each slash's form from the token before it. Where the parser
    // reads one in the other form (a reference to the regex token at a slash literal; a slash literal,
    // or an operator, at the regex token), the token is re-lexed in the demanded form. The stream is a
    // pure function of the text and the LOG of demands: a list of (offset, form); the lexer's regex
    // attempt at an offset takes the last demand there, else its context rule. A demand lexes the text
    // again whole: every index into the old stream is mapped to the new one (by offset where the
    // streams differ), the memo is the new log's (its entries are positions in its stream) and `gen`
    // counts the change. Tokens below the reader's position are the same in both streams.
    // A FAILED candidate's demands are undone: a longest-match candidate's MARK is the log's length
    // at its start (the loop's BASELINE: when it opened, or when its live best was taken), and the
    // end of a candidate that is not taken truncates the log to it and lexes again. A candidate that
    // succeeds keeps the demands it made below its end (the slashes it consumed); those at or past
    // its end read no token it consumed and are undone (settle). Two candidates that both succeed
    // and read one slash in two forms below the live best's end are a CONFLICT: a syntax error at
    // that slash. The portable engines run the same steps (src/ir/trail.algo.ts).
    // Counted over test262 language + annexB and ts-repo conformance + compiler (37,082 files):
    // 13 demands (round 6).
    const log: [number, boolean][] = [];
    let gen = 0;
    let base = 0;
    const same = (x: Token, y: Token) => x.offset === y.offset && x.type === y.type && x.text.length === y.text.length;
    // The text lexed with the log's demands (the total lexer once the guessing one has thrown: the two
    // lex alike wherever the guessing one does not throw, so the stream stays a function of the log).
    function lexLog(): Token[] {
      memo = null;
      const forced = new Map(log);
      if (!total) try { return tokenize(source, forced, startWord); } catch { total = true; }
      return tokenizeTotal(source, forced, startWord);
    }
    // Make nt the stream, mapping every index the parse keeps outside its frames; false when nothing changes.
    // d: the least offset whose demand changed. The tokens before it are the same in both streams (the
    // parse holds those it has read as indices): a lexer that breaks this is thrown on (trail.algo.ts).
    function adopt(nt: Token[], d: number): boolean {
      let p = 0;
      while (p < tokens.length && p < nt.length && same(tokens[p], nt[p])) p++;
      if ((p < tokens.length && tokens[p].offset < d) || (p < nt.length && nt[p].offset < d)) throw new Error(`a re-lexed slash changed a token before it, at offset ${d}`);
      let a = tokens.length, b = nt.length;
      while (a > p && b > p && same(tokens[a - 1], nt[b - 1])) { a--; b--; }
      if (a === p && b === p) return false;
      const map = (j: number): number => {
        if (j < p) return j;
        if (j >= a) return j + b - a;
        let k = p;
        while (k < b && nt[k].offset < tokens[j].offset) k++;
        return k;
      };
      if (maxPos !== HIDDEN) { fold(); nodeReach = 0; }
      if (parseLimit >= 0) parseLimit = map(parseLimit);
      pos = map(pos);
      tokens = nt;
      if (lists !== null) kinds = nt.map(lists.kindOf);
      gen++;
      return true;
    }
    // The last demand changed nothing: it is not one.
    function unlog(): void { log.pop(); memo = null; }
    // The memo of the log as it stands. The memos of the other logs hold MEMO_SPARE entries at most: past that the
    // log asked for longest ago loses its own, which costs a second reading, never a result.
    function memoNow(): Memo {
      if (memo !== null) return memo;
      let id = 0;   // the log's number: a number for each (log, demand after it)
      for (const [o, rx] of log) {
        const key = (id * (source.length + 1) + o) * 2 + (rx ? 1 : 0);
        let next = logIds.get(key);
        if (next === undefined) logIds.set(key, next = logIds.size + 1);
        id = next;
      }
      const had = memos.get(id), m: Memo = had ?? new Map();
      memos.delete(id);
      memos.set(id, m);
      if (had !== undefined) return memo = m;
      const size = (x: Memo): number => { let n = 0; for (const of of x.values()) n += of.size; return n; };
      let spare = 0;
      for (const x of memos.values()) spare += size(x);
      for (const [k, x] of memos) {
        if (spare <= MEMO_SPARE) break;
        memos.delete(k);
        spare -= size(x);
      }
      return memo = m;
    }
    // Demand form rx (true: the regex) of the slash at token i (= pos): false when it does not lex
    // differently (the demand is dropped).
    function reslash(i: number, rx: boolean): boolean {
      log.push([tokens[i].offset, rx]);
      if (adopt(lexLog(), tokens[i].offset)) return true;
      unlog();
      return false;
    }
    // A type-parameter list just read (its node), before what follows it: where the region's text token
    // follows and begins a signature, the lexer had opened an element at the
    // list's tagOpen (only a tag's end is followed by text). The reader knows better: code is demanded
    // there. The list's own tokens are the same in both readings.
    function recode(list: CstNode): void {
      const t = tokens[pos];
      if (t === undefined || t.type !== textToken) return;
      sigStart!.lastIndex = t.offset;
      if (!sigStart!.test(source)) return;
      log.push([list.offset, false]);
      if (!adopt(lexLog(), list.offset)) unlog();
    }
    // An element arm at token i: `<Name>` followed by the signature's bracket is a tag the lexer guessed to be a
    // type-parameter list (in an element text follows a tag's end): an element is demanded there.
    function retag(i: number): void {
      const el = grammar.elements!, at = (j: number, v: string): boolean => tokens[j]?.type === '' && tokens[j].text === v;
      if (!at(i, el.tagOpen) || !at(i + 2, el.tagClose) || !at(i + 3, el.typeParameters!.signature!.open)) return;
      log.push([tokens[i].offset, true]);
      if (!adopt(lexLog(), tokens[i].offset)) unlog();
    }
    // Put back the demands of mark m (the log's length then).
    function undoTo(m: number): void {
      if (log.length > m) { const d = Math.min(...log.slice(m).map(([o]) => o)); log.length = m; adopt(lexLog(), d); }
    }
    // Where the token at pos begins (the end of the text past the last token): a candidate's end.
    function endOffset(): number { return pos < tokens.length ? tokens[pos].offset : source.length; }
    // A candidate of the loop at `start` that succeeded (ending at pos), against the live best (ending
    // at token bestPos of the baseline's stream; bestPos === start: none), before the two are compared.
    // Its demands at or past its end are undone. The first slash it reads in another form than the
    // baseline is a conflict if the best consumed it (bestPos past the k tokens below it); below it
    // the two streams agree, and with no conflict they agree below both ends, so `pos > bestPos`
    // compares them exactly. That slash is found from the least offset d it still demands: where
    // undoing its demands at d changes no token, they read the baseline's form there (a sub-attempt
    // that failed read it in the other form; no frame undid it), so they go and the next offset is d.
    function settle(start: number, bestPos: number): void {
      if (log.length === base) return;
      const end = endOffset();
      let w = base;
      for (let k = base; k < log.length; k++) if (log[k][0] < end) log[w++] = log[k];
      if (w < log.length) { log.length = w; adopt(lexLog(), end); }
      if (bestPos === start) return;
      for (;;) {
        let d = source.length;
        for (let k = base; k < log.length; k++) if (log[k][0] < d) d = log[k][0];
        if (d === source.length) return;
        let k = 0;
        while (k < tokens.length && tokens[k].offset < d) k++;
        if (bestPos <= k) return;
        w = base;
        for (let j = base; j < log.length; j++) if (log[j][0] !== d) log[w++] = log[j];
        log.length = w;
        if (adopt(lexLog(), d)) throw parseError(`Parse error at offset ${d}: ${SLASH_CONFLICT}`, d);
      }
    }
    // The end of a candidate that is not taken: its demands are undone.
    function drop(): void { undoTo(base); }

    // The punctuator read at token i where an operator or a composite literal is read: a lone
    // `>` (or `<`: a composite's lead, gtLeads) extends over each adjacent single-character token
    // after it while the text stays a composite (gtComposites; one token per character); any other
    // token reads as itself. Not bounded by parseLimit: an operator leaf's extent is a function of
    // the token stream alone.
    function opText(i: number): string {
      const t = tokens[i];
      if (gtComps.size === 0 || t.type !== '' || !gtLeads.has(t.text)) return t.text;
      let text = t.text;
      for (let j = i + 1; j < tokens.length; j++) {
        const u = tokens[j];
        if (u.type !== '' || u.text.length !== 1 || u.offset !== t.offset + (j - i) || !gtComps.has(text + u.text)) break;
        text += u.text;
      }
      return text;
    }

    function offset(): number {
      return peek()?.offset ?? (tokens.length > 0 ? tokens[tokens.length - 1].offset + tokens[tokens.length - 1].text.length : 0);
    }

    // Match a literal string against current token
    function matchLiteral(value: string): CstLeaf | null {
      let tok = peek();
      if (!tok) return null;

      if (isKeywordLiteral(value)) {
        // Keyword literal: match against Ident token with same text
        if (tok.type !== '' && tokenNames.has(tok.type) && tok.text === value) {
          if (++pos > maxPos) maxPos = pos;
          return { tokenType: '$keyword', offset: tok.offset, end: tok.offset + tok.text.length };
        }
        return null;
      }
      // Punctuation literal (a slash literal where the regex token stands: re-lexed as the literal)
      if (tok.type === rxName && slashLit.has(value) && reslash(pos, false)) tok = peek()!;
      if (tok.type === '' && tok.text === value) {
        if (++pos > maxPos) maxPos = pos;
        return { tokenType: '$punct', offset: tok.offset, end: tok.offset + tok.text.length };
      }
      if (gtComps.has(value) && opText(pos) === value) {
        pos += value.length;
        if (pos > maxPos) maxPos = pos;
        return { tokenType: '$punct', offset: tok.offset, end: tok.offset + value.length };
      }
      return null;
    }

    // Match a token ref
    function matchToken(name: string): CstLeaf | null {
      let tok = peek();
      if (!tok) return null;
      // the regex token where a slash literal stands: re-lexed as the regex
      if (name === rxName && tok.type === '' && slashLit.has(tok.text) && reslash(pos, true)) tok = peek()!;
      if (tok.type === name) {
        if (++pos > maxPos) maxPos = pos;
        return { tokenType: name, offset: tok.offset, end: tok.offset + tok.text.length };
      }
      return null;
    }

    // Whether a not()'s body matches here, for the place. What a lookahead reads nobody takes, so it does not count; but a
    // not() that refuses inside another one says what was wanted there (`not(not(x))`: x is), so within it, it counts again.
    // It counts for nothing where the outer one lets the parse go on.
    function hiddenIn(body: RuleExpr): boolean {
      const outer = maxPos === HIDDEN;
      fold();
      const kept = maxOff;
      maxPos = outer ? pos : HIDDEN;
      const hit = matchExpr(body);
      fold();
      maxPos = outer ? HIDDEN : 0;
      if (!outer && !hit) maxOff = kept;
      return hit;
    }
    // An alternative whose first token stands here and whose second cannot stand next got to that second one and no further, whatever a
    // lookahead in it read (`[a, not(not(b)), c]` before `a b`). narrowed: what was reached before such a one is run, else -1.
    // (Asked in the run for the place only: a text that is right makes neither call.)
    function narrowed(alt: RuleExpr, tok: Token | null, tok2: Token | null): number {
      if (altMightStart2(alt, tok, tok2)) return -1;
      fold();
      const before = maxOff;
      maxOff = 0;
      return before;
    }
    function widen(before: number, start: number): void {
      fold();
      maxOff = Math.max(before, Math.min(maxOff, placeOf(start + 1)));
    }
    // Whether a condition on the context rules the sequence out: nothing of it is an attempt then, whatever stands before the condition.
    const ruledOut = (items: readonly RuleExpr[]): boolean => items.some((i) => { if (i.type !== 'group' || i.when === undefined) return false; const w = whenOf(i.when); return (ctxWord & w.mask) !== w.val; });

    // The node before the item the current sequence is matching, for a target check that opens an
    // opt / alternation branch (matchSeqAssignTargets); undefined at a rule's start.
    let assignTargetPrev: CstChild | undefined;
    // `maxPos` when the last node had been read. A target check has only literals between itself and that node
    // (assign-targets.ts), and where it refuses the node, nothing could take those literals.
    let nodeReach = 0;

    // A reference to the template token, matched at the current position: the token itself (a
    // template with no holes), or a head·hole·(middle·hole)*·tail chain whose holes are parsed
    // by `hole` — the rule the reference declares (RuleExpr ref.hole).
    // `cooked` (RuleExpr ref.cooked): every piece must have a cooked value ('substituted': every
    // piece of an interpolated template), else the match fails.
    function parseTemplateExpr(hole: string, cooked: 'all' | 'substituted' | undefined): CstChild | null {
      const tok = peek();
      if (!tok) return null;
      if (tok.type === templateTokenName) {
        if (cooked === 'all' && !tplCooked(tok, tplDecl!.template!.open.length)) return null;
        if (++pos > maxPos) maxPos = pos;
        return { tokenType: templateTokenName, offset: tok.offset, end: tok.offset + tok.text.length };
      }
      if (tok.type === '$templateHead') {
        const children: CstChild[] = [];
        const save = pos;
        if (cooked !== undefined && !tplCooked(tok, tplDecl!.template!.open.length)) return null;
        if (++pos > maxPos) maxPos = pos;
        children.push({ tokenType: '$templateHead', offset: tok.offset, end: tok.offset + tok.text.length });
        // a head COMMITS to the full chain: every substitution must hold an
        // expression and every span must continue (middle) or close (tail) — an
        // unterminated template is a parse failure, not a shorter match
        while (true) {
          // A hole is parsed in the word its template's equations make (TemplateDelimiters.holeCtx).
          const outer = ctxWord;
          if (holeEq !== null) ctxWord = (ctxWord & holeEq.keep) | holeEq.set;
          let exprNode: CstNode | null;
          try { exprNode = parseRule(hole); } finally { ctxWord = outer; }
          if (!exprNode) { pos = save; return null; }
          children.push(exprNode);
          const next = peek();
          if (!next) { pos = save; return null; }
          if ((next.type === '$templateMiddle' || next.type === '$templateTail') && cooked !== undefined && !tplCooked(next, tplDecl!.template!.interpClose.length)) { pos = save; return null; }
          if (next.type === '$templateMiddle') {
            if (++pos > maxPos) maxPos = pos;
            children.push({ tokenType: '$templateMiddle', offset: next.offset, end: next.offset + next.text.length });
            continue;
          }
          if (next.type === '$templateTail') {
            if (++pos > maxPos) maxPos = pos;
            children.push({ tokenType: '$templateTail', offset: next.offset, end: next.offset + next.text.length });
            break;
          }
          pos = save;
          return null;
        }
        const startOff = childOffset(children[0]);
        const endOff = childEnd(children[children.length - 1]);
        return { rule: '$template', children, offset: startOff, end: endOff };
      }
      return null;
    }

    // Parse a rule by name
    function enter(name: string): Entered {
      if (PROF) profCounts.set(name, (profCounts.get(name) ?? 0) + 1);
      return entered.get(name) ?? unknownRule(name);
    }
    const unknownRule = (name: string): never => { throw new Error(`Unknown rule: ${name}`); };
    const parseRule = (name: string): CstNode | null => { const r = enter(name); return isKept(r) ? parseMemo(r.rule) : parseNonRec(r.rule); };
    // Asked at each entry. A rule entered at the token it was last entered at is read twice there. So is, somewhere, one entered at or
    // before its furthest token more than twice as often as at a new one: without that, a grammar that enters the rule elsewhere between
    // the two readings would go on doubling. Thus a rule is read at most three times a token before its results are kept, and once after.
    function isKept(r: Entered): boolean {
      if (r.kept || MEMO === 'none') return r.kept;
      if (pos === r.last) return r.kept = true;
      r.last = pos;
      if (pos > r.far) { r.far = pos; r.spare += 2; return false; }
      return r.kept = --r.spare < 0;
    }
    function parseMemo(rule: RuleDecl): CstNode | null {
      const name = rule.name, isPratt = prattRules.has(name), isLeftRec = leftRecSet.has(name);

      // Memoizable: look up by start position and the context word it
      // reads. A capped parse (parseLimit active, from the mixfix re-bind retry) is
      // position+cap dependent, so it bypasses the memo entirely.
      const capped = parseLimit >= 0;
      const start = pos;
      const own = capped ? null : memo ?? memoNow(), logged = log.length;
      let m = own?.get(name);
      const key = start * CTX_SPAN + (ctxWord & ctxObserve.get(name)!);
      const sense = maxPos === HIDDEN ? 'farHidden' : 'far';
      const had = m?.get(key), hit = place && had?.[sense] === undefined ? undefined : had;
      // A hit met inside a verifying re-parse is returned: verifying it too would re-parse every
      // nesting level again (exponential in depth); each entry is still verified where it is hit
      // outside one.
      const verify = hit !== undefined && MEMO_VERIFY && !memoVerifying;
      if (hit !== undefined && !verify) {
        if (place) maxOff = Math.max(maxOff, hit[sense]!);
        const again = made?.get(hit);
        if (again !== undefined) { log.push(...again); adopt(lexLog(), Math.min(...again.map(([o]) => o))); }
        pos = hit.end; _prattCapped = hit.capped;
        return hit.node;
      }

      let before = 0;
      if (place && !capped) { fold(); before = maxOff; maxOff = 0; }
      let result: CstNode | null;
      if (verify) memoVerifying = true;
      try {
        result = isPratt ? parsePratt(rule, 0) : isLeftRec ? parseLeftRec(rule) : parseNonRec(rule);
      } finally {
        if (verify) memoVerifying = false;
      }
      if (verify) {   // MEMO_VERIFY: the entry must be what the parse it stands for returns
        const nowCapped = isPratt && result !== null && _prattCapped;
        if (hit.end !== pos || hit.capped !== nowCapped || String(made?.get(hit) ?? []) !== String(log.slice(logged)) || !sameCst(hit.node, result)) {
          throw new Error(`memo: ${name} at token ${start} recorded {end ${hit.end}, capped ${hit.capped}} but re-parses to {end ${pos}, capped ${nowCapped}}${sameCst(hit.node, result) ? '' : ', another tree'}`);
        }
        return result;
      }
      if (own !== null) {
        if (!m) { m = new Map(); own.set(name, m); }
        const entry: Entry = { node: result, end: pos, capped: isPratt && result !== null && _prattCapped };
        if (place) { fold(); entry.far = had?.far; entry.farHidden = had?.farHidden; entry[sense] = maxOff; maxOff = Math.max(maxOff, before); }
        m.set(key, entry);
        if (log.length > logged) (made ??= new WeakMap()).set(entry, log.slice(logged));
      }
      return result;
    }

    // Non-recursive rule: try alternatives, pick longest match
    function parseNonRec(rule: RuleDecl): CstNode | null {
      const alts = armsOf.get(rule)!;
      const saved = pos;

      let bestNode: CstNode | null = null;
      let bestPos = saved;
      const startTok = tokens[saved] ?? null;
      const startTok2 = (parseLimit >= 0 && saved + 1 >= parseLimit) ? null : (tokens[saved + 1] ?? null);

      const base0 = base; base = log.length; try {
      for (const alt of candidates(alts, saved, startTok, startTok2)) {
        if (lists === null && !altCanStart(alt, startTok, startTok2)) continue;
        pos = saved;
        if (tagArms.has(alt)) retag(saved);
        // The markup container arm (HTML element with children) is matched by a
        // dedicated path that honours optional end tags — content stops at a trigger
        // sibling and the close tag may be omitted (see matchMarkupContainer). For all
        // OTHER elements it reproduces the plain sequence match byte-for-byte.
        const from = list.length, before = place ? narrowed(alt, startTok, startTok2) : -1;
        const ok = (markupContainer && alt === markupContainer.arm)
          ? matchMarkupContainer()
          : isSeq(alt) ? matchSeq(alt.items) : matchExpr(alt);
        if (before >= 0) widen(before, saved);
        const node = ok ? nodeOf(rule, childrenFrom(from), alt) : null;
        if (node !== null) settle(saved, bestPos);
        if (node !== null && pos > bestPos) {
          bestNode = node;
          bestPos = pos; base = log.length;
        } else drop();
      }
      } finally { base = base0; }

      if (bestNode) {
        pos = bestPos;
        if (listRules.has(rule.name)) recode(bestNode);
        return bestNode;
      }
      pos = saved;
      return null;
    }
    function nodeOf(rule: RuleDecl, children: CstChild[], alt: RuleExpr): CstNode {
      const startOff = children.length > 0 ? childOffset(children[0]) : offset();
      const endOff = children.length > 0 ? childEnd(children[children.length - 1]) : offset();
      const node: CstNode = { rule: rule.name, children, offset: startOff, end: endOff };
      built(node, alt);
      return node;
    }

    // Left-recursive rule without Pratt: parse atom then try continuations
    function parseLeftRec(rule: RuleDecl): CstNode | null {
      const { atoms, continuations, contAlts } = leftRecClassified.get(rule.name)!;
      const saved = pos;

      // Parse atom (longest match)
      let node: CstNode | null = null;
      let bestAtomPos = saved;
      // As in prattCore: an atom ending in a fresh operand of this rule (`keyof $`) closes the
      // access tail, and so does a tail-closing continuation; an access tail extends only an open one.
      let tailClosed = false;
      const startTok = tokens[saved] ?? null;
      const startTok2 = (parseLimit >= 0 && saved + 1 >= parseLimit) ? null : (tokens[saved + 1] ?? null);
      const run = (atom: RuleExpr): CstNode | null => {
        pos = saved;
        const from = list.length;
        if (!matchExpr(atom)) return null;
        const children = childrenFrom(from);
        const startOff = children.length > 0 ? childOffset(children[0]) : offset();
        const endOff = children.length > 0 ? childEnd(children[children.length - 1]) : offset();
        const n: CstNode = { rule: rule.name, children, offset: startOff, end: endOff };
        built(n, atom);
        return n;
      };
      const base0 = base; base = log.length; try {
      for (const atom of candidates(atoms, saved, startTok, startTok2)) {
        if (lists === null && !altCanStart(atom, startTok, startTok2)) continue;
        const before = place ? narrowed(atom, startTok, startTok2) : -1, n = run(atom);
        if (before >= 0) widen(before, saved);
        if (n !== null) settle(saved, bestAtomPos);
        if (n !== null && pos > bestAtomPos) {
          node = n;
          bestAtomPos = pos; base = log.length;
          const items = atom.type === 'seq' ? atom.items : [atom];
          tailClosed = selfRefName(items[items.length - 1], rule.name);
        } else drop();
      }
      } finally { base = base0; }
      if (!node) { pos = saved; return null; }
      pos = bestAtomPos;

      // Try continuations repeatedly
      outer: while (true) {
        const contSaved = pos;
        for (const [ci, cont] of continuations.entries()) {
          // notLeftLeaf head-leaf gate: skip this continuation when the LEFT node's outermost (head)
          // leaf text is in its word set (e.g. `void`/`null`/`this` can't be `.`-qualified as a type).
          if (tailClosed && accessTailLeds.has(cont)) continue;
          const nll = contNotLeftLeaf.get(cont);
          if (nll !== undefined && nll.has(headLeafText(node))) continue;
          pos = contSaved;
          const from = list.length;
          add(node);
          let ok = matchSeq(cont);
          // Mixfix operand re-bind (same fix parsePratt uses): a continuation of the
          // shape `<lit> $self <lit> …` (e.g. the conditional type `extends $ ? $ : $`)
          // can have its inner operand over-consume the separator the operator needs
          // (an `infer U extends T ? …` swallowing the conditional's `?`). Retry it
          // capped so the operand stops before that separator.
          if (!ok) {
            const mix = contMixfix.get(cont);
            if (mix) { pos = contSaved; ok = matchMixfixLed({ items: cont }, rule.name, mix); }
          }
          if (!ok) cut(from);
          else {
            const children = childrenFrom(from);
            node = { rule: rule.name, children, offset: node.offset, end: childEnd(children[children.length - 1]) };
            built(node, contAlts[ci]!);
            if (tailClosingLeds.has(cont)) tailClosed = true;
            continue outer;
          }
        }
        pos = contSaved;
        break;
      }

      return node;
    }

    // The nodes a prefix-shaped NUD built (selfAtLevel): their form is the prefix-unary one.
    const unaryNodes = new WeakSet<CstNode>();
    // The nodes a skipped operator built (Ladder.skipOps): neither operand of an operandsAt operator.
    const skipNodes = new WeakSet<object>();
    // Assignment-target shape test (ECMAScript AssignmentTargetType): a node is NOT a valid
    // LHS target iff its outermost form is a prefix-op (prefix-unary OR prefix-update `++x`)
    // — head child is an `$operator` leaf in prefixOps — or a postfix-update (`x++`) — tail
    // child is an `$operator` leaf in postfixOpValues. A parenthesized cover / member /
    // element / call / non-null (`!`) tail has no `$operator` leaf at head or tail → passes.
    const notAssignTarget = (node: CstNode): boolean => {
      if (unaryNodes.has(node)) return true;
      const { prefixOps, postfixOpValues, binaryConnectors } = ladderOf(node.rule);
      const cs = node.children;
      if (cs.length === 0) return false;
      const head = cs[0];
      if (head && 'tokenType' in head && head.tokenType === '$operator'
          && prefixOps.has(source.slice(head.offset, head.end))) return true;
      const tail = cs[cs.length - 1];
      if (tail && 'tokenType' in tail && tail.tokenType === '$operator'
          && postfixOpValues.has(source.slice(tail.offset, tail.end))) return true;
      // a binary / relational / conditional expression (`a + b`, `a in b`, `a as T`) is not a
      // LeftHandSideExpression: its MIDDLE child is an `$operator` leaf or a binary-connector
      // leaf. Member `a.b` / element `a[b]` / typed call `f<T>()` have a `$punct` leaf there, a
      // paren cover has a NODE child → those pass.
      // Only a LED builds such a node: its first child is the left operand, a node of this rule (a NUD
      // never starts with one), so a NUD whose second child is a name spelled like a connector
      // (`class as {}`) is decided by its construct, as the portable engine's ledForm decides it.
      if (cs.length >= 3 && !('tokenType' in cs[0]) && cs[0].rule === node.rule) {
        const m = cs[1];
        if (m && 'tokenType' in m && (m.tokenType === '$operator' || binaryConnectors.has(source.slice(m.offset, m.end)))) return true;
      }
      return false;
    };

    // Head-leaf TEXT of a node: descend the LEFTMOST-child spine to the OUTERMOST leaf and return
    // its source text (the same head leaf `notAssignTarget` reads, generalized to recurse through
    // child nodes). Drives the notLeftLeaf LED gate. A childless node returns '' (matches no word).
    const headLeafText = (node: CstNode): string => {
      let cur: CstChild = node;
      while (!('tokenType' in cur)) {
        if (cur.children.length === 0) return '';
        cur = cur.children[0];
      }
      return source.slice(cur.offset, cur.end);
    };

    // Pratt parser for rules with op/prefix/postfix.
    // A failed parse leaves the position where it started — the contract every caller that
    // goes on after a failure reads (`?`, a `sep` element, the packrat memo). It is kept HERE,
    // once, for every way `prattCore` fails: an operator check refuses its operand after the
    // operand's tokens were read, and nothing below has to remember to step back.
    function parsePratt(rule: RuleDecl, minBp: number): CstNode | null {
      // Every minBp is 0, an operator's rbp (at most 2 * levels) or a chain's rhsBp (its lbp),
      // all below maxBp = 2 * (levels + 1): the non-op LEDs are therefore never skipped by
      // `maxBp <= minBp` (the skip this replaces; docs/CORRECTNESS.md). A new caller that passes
      // more (an operator's level read by atLevel, say) fails here, loudly.
      const { maxBp } = ladderOf(rule.name);
      if (minBp >= maxBp) throw new Error(`parsePratt: ${rule.name} read at bp ${minBp}, not below maxBp ${maxBp}`);
      const saved = pos;
      const node = prattCore(rule, minBp);
      if (node === null) pos = saved;
      return node;
    }
    function prattCore(rule: RuleDecl, minBp: number): CstNode | null {
      const { nuds, leds, postfixSameLine } = prattClassified.get(rule.name)!;
      const { opTable, prefixOps, noUnaryLhsOps, operandsAtOps, skipOps, postfixOpValues, nudCapOf } = ladderOf(rule.name);
      // A level read's refusals (grammar-analysis levelCaps): a prefix operator or prefix-shaped NUD
      // with a level cap is a candidate only while minBp < its cap.
      const lvCaps = levelCaps.get(rule.name);
      const armCap = (nud: RuleExpr): number | null => nudCapOf(nud) ?? lvCaps?.nuds.get(nud) ?? null;
      const saved = pos;
      _prattCapped = false;   // reset; set true only on a capped (arrow) return

      // NUD: parse atom or prefix (longest match)
      let lhs: CstNode | null = null;
      let bestNudPos = saved;
      // True iff the winning NUD ends in a fresh operand of this rule (a prefix op, `... $`):
      // its node closes the access tail like a binary node.
      let nudClosed = false;
      // True iff the winning NUD is a capped (assignment-level) expression — an
      // ArrowFunction. Such a NUD admits no led; the led loop is skipped entirely.
      let capped = false;
      const startTok = tokens[saved] ?? null;
      const startTok2 = (parseLimit >= 0 && saved + 1 >= parseLimit) ? null : (tokens[saved + 1] ?? null);
      // COMMIT POINTS (RuleExpr.cut): an arm with one runs FIRST where it is a candidate, as its copy
      // with the points (cutHit: a point reached with its `ahead` next). An arm that reaches one is the
      // choice: its match the NUD, its failure the NUD's failure, no other arm run. Else its result is
      // an ordinary candidate's, taken in declaration order below (not run again). With several cut
      // arms the earliest-declared one that commits is the choice.
      let committed: RuleExpr | null = null;
      // A cut arm's run: its children, end and the splice count it ran under (a later re-lex of a
      // slash makes it stale: it is run again where it is taken).
      const ran = new Map<RuleExpr, [CstChild[] | null, number, number]>();
      const runCut = (nud: RuleExpr): CstChild[] | null => {
        const prev = cutHit; cutHit = false;
        const bp = nudBpOf.get(nud), cut = nud.cut!;
        const from = list.length;
        const ch = (bp === undefined ? matchExpr(cut) : matchSeqAtBp(cut.type === 'seq' ? cut.items : [cut], rule, bp)) ? childrenFrom(from) : null;
        const hit = cutHit; cutHit = prev;
        if (hit) committed = nud;
        return ch;
      };
      // The NUD candidates' loop opens here: a cut arm's run is a candidate not yet taken (its demands
      // are undone after it; a run so made stale by `gen` is run again where it is taken).
      const base0 = base, m0 = log.length; base = m0; try {
      for (const nud of candidates(cutNuds.get(rule.name) ?? NO_ARMS, saved, startTok, startTok2)) {
        const capBp = armCap(nud);
        if (capBp !== null && minBp >= capBp) continue;
        if (lists === null && !altCanStart(nud, startTok, startTok2)) continue;
        pos = saved;
        const before = place ? narrowed(nud, startTok, startTok2) : -1, ch = runCut(nud);
        if (before >= 0) widen(before, saved);
        ran.set(nud, [ch, pos, gen]);
        drop();
        if (committed !== null) break;
      }
      // One NUD candidate run from `saved`: its node and what the loop records of it, null when it
      // does not match, 'fail' when it fails the whole expression.
      type NudRun = { node: CstNode; closed: boolean; capped: boolean };
      const runNud = (nud: RuleExpr, capBp: number | null): NudRun | null | 'fail' => {
        pos = saved;
        const items = nud.type === 'seq' ? nud.items : [nud];

        // prefix $ pattern
        if (items[0]?.type === 'prefix') {
          const tok = peek();
          if (!tok) return null;
          const key = tok.text;
          const op = prefixOps.get(key);
          // A gated operator (`await`) exists only where its `when` holds in the rule's family.
          const info = op?.when !== undefined && (ctxWord & op.when.mask) !== op.when.val ? undefined : op;
          // A capped prefix (Python `not`) begins an operand only below its own level.
          if (!info || (info.capBp !== undefined && minBp >= info.capBp)) return null;
          // A prefix with a level cap begins no operand of a level read at or above it.
          const lvCap = lvCaps?.prefix.get(key);
          if (lvCap !== undefined && minBp >= lvCap) return null;
          // A capped prefix's node is the sequence `op $` (its operator a literal leaf), as
          // the portable engine lowers it; an ordinary prefix's operator is an `$operator` leaf.
          let opLeaf: CstLeaf | null;
          if (info.capBp !== undefined) opLeaf = matchLiteral(key);
          else {
            if (++pos > maxPos) maxPos = pos;
            opLeaf = { tokenType: '$operator', offset: tok.offset, end: tok.offset + tok.text.length };
          }
          if (!opLeaf) return null;
          const rhs = parsePratt(rule, info.rbp);
          // A target-requiring prefix (`++`/`--`) operand must be a LeftHandSideExpression
          // (`++-x`, `++ ++x`, `++x--` are syntax errors). Fail hard like noUnaryLhs.
          if (rhs && info.requireAssignTarget && notAssignTarget(rhs)) return 'fail';
          if (!rhs) return null;
          const node: CstNode = { rule: rule.name, children: [opLeaf, rhs], offset: opLeaf.offset, end: rhs.end };
          if (info.capBp !== undefined) unaryNodes.add(node);
          builtOp(node, 'prefix', key);
          return { node, closed: true, capped: false };   // a prefix NUD is never capped
        }

        const nudBp = nudBpOf.get(nud), r = ran.get(nud);
        let children: CstChild[] | null;
        const from = list.length;
        if (r !== undefined && r[2] === gen) { pos = r[1]; children = r[0]; }
        else if (r !== undefined) children = runCut(nud);
        else children = (nudBp === undefined ? isSeq(nud) ? matchSeq(nud.items) : matchExpr(nud) : matchSeqAtBp(items, rule, nudBp)) ? childrenFrom(from) : null;
        if (children === null) return null;
        const startOff = children.length > 0 ? childOffset(children[0]) : offset();
        const endOff = children.length > 0 ? childEnd(children[children.length - 1]) : offset();
        const node: CstNode = { rule: rule.name, children, offset: startOff, end: endOff };
        built(node, nud);
        const endsSelf = selfRefName(items[items.length - 1], rule.name);
        const unary = nudBp !== undefined || selfAtLevel(items[items.length - 1], rule.name);
        if (unary) unaryNodes.add(node);
        // The LONGEST match wins; record whether it is capped: a capped arm, or one whose
        // trailing self operand returned capped (`...() => {}`: CAP PROPAGATION, below).
        return { node, closed: endsSelf || unary, capped: capBp !== null || (endsSelf && _prattCapped) };
      };
      pos = saved;
      for (const nud of candidates(nuds, saved, startTok, startTok2)) {
        if (committed !== null && nud !== committed) continue;
        // A capped NUD parses only at a minBp LOOSER than its cap: refused as the operand
        // of any tighter operator (so `a || () => {}` rejects — `||`'s rhs minBp >= cap); an arm
        // with a level cap, only below it.
        const lvCap = lvCaps?.nuds.get(nud);
        if (lvCap !== undefined && minBp >= lvCap) continue;
        const capBp = nudCapOf(nud);
        if (capBp !== null && minBp >= capBp) continue;
        if (lists === null && !altCanStart(nud, startTok, startTok2)) continue;
        const before = place ? narrowed(nud, startTok, startTok2) : -1, run = runNud(nud, capBp);
        if (before >= 0) widen(before, saved);
        if (run === 'fail') { undoTo(m0); return null; }
        if (run !== null) settle(saved, bestNudPos);
        if (run !== null && pos > bestNudPos) {
          lhs = run.node;
          bestNudPos = pos; base = log.length;
          nudClosed = run.closed;
          capped = run.capped;
        } else drop();
      }
      } finally { base = base0; }
      if (!lhs) return null;
      pos = bestNudPos;

      // A capped NUD (assignment-level arrow) admits no led: return it as-is so a trailing
      // tighter operator stays unconsumed and the enclosing parse rejects (`() => {} || a`).
      if (capped) { _prattCapped = true; return lhs; }

      // Once a postfix operator binds (`a++`), the operand is an update expression
      // that access tails (`[…]`, `.x`, `(…)`, `<T>`, tagged template) can't extend;
      // likewise once any non-tail form (prefix, binary, tail-closing LED) is built.
      let tailClosed = nudClosed;

      // LED loop
      while (true) {
        let tok = peek();
        if (!tok) break;
        // An operator's place: the regex token here is re-lexed as a slash literal (division).
        if (tok.type === rxName && reslash(pos, false)) tok = peek()!;

        const ledSaved = pos;
        let matched = false;

        // Check non-op LED patterns first ($ '.' Ident, $ '<' ... '>' '(', etc.)
        for (const led of lists === null ? leds : lists.leds(leds, tok, kinds[pos]!)) {
          if (led.items[0]?.type === 'op' || led.items[0]?.type === 'postfix') continue;
          if (tailClosed && accessTailLeds.has(led.items)) continue;   // no access tail after a postfix
          // A gated led (`in` under [~In]) exists only where the word passes its test.
          const gate = ledWhenOf.get(led);
          if (gate !== undefined && (ctxWord & gate.mask) !== gate.val) continue;
          // Precedence gate for alternative-form LEDs: without it they bind maximally
          // tight (`a == b ? c : d` mis-grouped as `a == (b ? c : d)`).
          const lp = ledPrecOf.get(led);
          if (lp !== undefined && lp.lbp <= minBp) continue;
          // notLeftLeaf head-leaf gate: skip the arm when the LEFT node's outermost (head) leaf text
          // is in the arm's word set (e.g. `void`/`null`/`this` can't be `.`-qualified as a type).
          const nll = ledNotLeftLeaf.get(led);
          if (nll !== undefined && 'children' in lhs && nll.has(headLeafText(lhs))) continue;
          if (lists === null && !canStart(ledFirst.get(led), tok)) continue;   // first-token dispatch for LED continuations

          pos = ledSaved;
          const from = list.length;
          add(lhs);
          let ok: boolean;
          if (lp !== undefined && lp.rhsBp !== null) {
            // Chain-rhs led ('in'/'instanceof'): the trailing self-operand parses at the
            // level's bp (left-chaining like a ladder op), not as a full expression.
            ok = matchSeqAtBp(led.items, rule, lp.rhsBp);
          } else {
            ok = matchSeq(led.items);
          }
          // Mixfix operand re-bound: if a `<L1> $ <L2> …` LED failed, the inner
          // operand may have over-consumed the L2 it needs — retry it capped.
          if (!ok && ledMixfix.has(led)) {
            pos = ledSaved;
            ok = matchMixfixLed(led, rule.name, ledMixfix.get(led)!);
          }
          if (!ok) cut(from);
          else {
            const children = childrenFrom(from);
            lhs = { rule: rule.name, children, offset: lhs.offset, end: childEnd(children[children.length - 1]) };
            built(lhs, led.expr);
            // CAP PROPAGATION through a trailing operand: a node whose rightmost child is a
            // self operand parsed as a full expression that returned capped is itself capped
            // (`a ? b : () => {} || x` rejects, as the binary RHS below). The operand was the
            // last thing parsed, so `_prattCapped` is its flag (the memo restores it on a hit).
            if (lp?.rhsBp == null && selfRefName(led.items[led.items.length - 1], rule.name) && _prattCapped) {
              _prattCapped = true;
              return lhs;
            }
            if (tailClosingLeds.has(led.items)) tailClosed = true;
            matched = true;
            break;
          }
        }

        if (matched) continue;

        // Then check $ op $ pattern
        const tokKey = opText(pos);
        const info = opTable.get(tokKey);
        if (info && info.lbp > minBp) {
          if (info.position === 'postfix') {
            // can't postfix an update expr (`a++ --`); a restricted postfix (`[$, sameLine,
            // postfix]`) binds only on its operand's line — after a line break the operator
            // is not this expression's (`x\n++\ny` is `x; ++y`).
            if (!tailClosed && !(postfixSameLine && tok.newlineBefore)) {
              // A target-requiring postfix (`++`/`--`) operand must be a LeftHandSideExpression
              // (`++x++`, `x++ ++` are syntax errors). Fail hard like noUnaryLhs.
              if (info.requireAssignTarget && 'children' in lhs && notAssignTarget(lhs)) return null;
              pos += tokKey === tok.text ? 1 : tokKey.length;
              if (pos > maxPos) maxPos = pos;
              const opLeaf: CstLeaf = { tokenType: '$operator', offset: tok.offset, end: tok.offset + tokKey.length };
              lhs = { rule: rule.name, children: [lhs, opLeaf], offset: lhs.offset, end: opLeaf.end };
              builtOp(lhs, 'postfix', tokKey);
              tailClosed = true;
              matched = true;
            }
          } else {
            // A target-requiring infix (`=`/`+=`/…) needs a LeftHandSideExpression LEFT operand
            // (`-x = 1`, `++x = 1`, `x++ = 1` are syntax errors). Fail hard like noUnaryLhs.
            if (info.requireAssignTarget && 'children' in lhs && notAssignTarget(lhs)) return null;
            // A `assignTargetOps` infix (Grammar.assignTargets): its left operand must pass the declared context.
            if (info.assignTargetCtx !== undefined && !tw!.passes(lhs, info.assignTargetCtx, source)) return null;
            // A `noUnaryLhs` op (e.g. `**`) may not take a bare unary-prefix expression
            // (`-x`, `typeof x` — a prefix-op node whose op is NOT also a postfix, i.e.
            // not an update `++`/`--`) as its LEFT operand. Fail the whole expression
            // hard (return null) rather than just declining to bind — otherwise it could
            // reparse another way (left-assoc `(x ** -y) ** z`, or `typeof` as a bare
            // identifier splitting the statement). `(-x) ** y` is unaffected: lhs is then
            // a parenthesized node, not a prefix node.
            if (noUnaryLhsOps.has(tokKey) && 'children' in lhs) {
              if (unaryNodes.has(lhs)) return null;
              const head = lhs.children[0];
              if (head !== undefined && 'tokenType' in head && head.tokenType === '$operator'
                  && prefixOps.has(source.slice(head.offset, head.end)) && !postfixOpValues.has(source.slice(head.offset, head.end))) {
                return null;
              }
            }
            // An operandsAt op (`??`) reads operands of a tighter level: a node a skipped op built
            // (`a || b`) is neither of its operands. The ladder places the skipped ops above it, so
            // such a node is its left operand (`a || b ?? c`) or its right one (`a ?? b || c`); fail
            // hard like noUnaryLhs, at the operator, for either.
            const atOperands = operandsAtOps.has(tokKey);
            if (atOperands && skipNodes.has(lhs)) return null;
            pos += tokKey === tok.text ? 1 : tokKey.length;
            if (pos > maxPos) maxPos = pos;
            const opLeaf: CstLeaf = { tokenType: '$operator', offset: tok.offset, end: tok.offset + tokKey.length };
            const rhs = parsePratt(rule, info.rbp);
            if (rhs && atOperands && skipNodes.has(rhs)) { pos = ledSaved; return null; }
            // CAP PROPAGATION: an operator whose RHS is a capped assignment-level expression
            // (an ArrowFunction) is itself capped — it admits no further led, so a trailing
            // `|| x` / `? :` stays unconsumed (`a = () => {} || x` rejects). `_prattCapped` is
            // still true from the RHS, so an enclosing operator refuses it too (`b = a = arrow`).
            if (rhs && _prattCapped) {
              const capNode: CstNode = { rule: rule.name, children: [lhs, opLeaf, rhs], offset: lhs.offset, end: rhs.end };
              if (skipOps.has(tokKey)) skipNodes.add(capNode);
              builtOp(capNode, 'binary', tokKey);
              return capNode;
            }
            if (rhs) {
              lhs = { rule: rule.name, children: [lhs, opLeaf, rhs], offset: lhs.offset, end: rhs.end };
              if (skipOps.has(tokKey)) skipNodes.add(lhs);
              builtOp(lhs, 'binary', tokKey);
              tailClosed = true;
              matched = true;
            } else {
              pos = ledSaved;
            }
          }
          if (matched) continue;
        }

        if (!matched) { pos = ledSaved; break; }
      }

      // A sub-parse (a parenthesized or argument arrow) may have left the flag set; only the
      // capped returns above make THIS node capped.
      _prattCapped = false;
      return lhs;
    }

    // A sequence ending in a self operand read at `bp` (a chain-rhs led; a NUD of a rule ladder):
    // the items before it as written, then the operand at that bp. A failure leaves `pos` as it was.
    function matchSeqAtBp(items: RuleExpr[], rule: RuleDecl, bp: number): boolean {
      const saved = pos, from = list.length;
      const rhs = matchSeq(items.slice(0, -1)) ? parsePratt(rule, bp) : null;
      if (rhs === null) { pos = saved; cut(from); return false; }
      add(rhs);
      return true;
    }

    // What the match functions below find goes to one list, in the order of the text. A match adds its children and is true,
    // or is false and leaves the list as it found it; whoever builds a node takes what was added since its start.
    // Where the arms are asked for, a choice (CstNode.took) stands in the list before what it took, so that a match given up
    // takes its choices with it.
    const list: (CstChild | number)[] = [];
    function add(child: CstChild): void { list.push(child); }
    function found(child: CstChild | null): boolean { if (child === null) return false; list.push(child); return true; }
    // Back to `from` members. A child left above the mark would be held for as long as the parse runs.
    function cut(from: number): void { while (list.length > from) list.pop(); }
    function taken(from: number): CstChild[] {
      const n = list.length - from;     // most nodes have one or two children
      const children = (n === 1 ? [list[from]!] : n === 2 ? [list[from]!, list[from + 1]!] : list.slice(from)) as CstChild[];
      cut(from);
      return children;
    }
    function childrenAndTook(from: number): CstChild[] {
      const children: CstChild[] = [], took: number[] = [];
      for (let i = from; i < list.length; i++) { const x = list[i]!; if (typeof x === 'number') took.push(x); else children.push(x); }
      if (took.length) tookOf!.set(children, took);
      cut(from);
      return children;
    }

    // A rule's reference
    function matchRule(expr: RuleExpr & { type: 'ref' }): boolean {
      // Skip the rule entirely if the lookahead can't begin it (and it can't
      // match empty) — avoids speculatively parsing+failing rules like
      // DecoratorExpr/TypeParams at every position.
      if (!canBegin(expr.name)) return false;
      const outerPrev = assignTargetPrev; assignTargetPrev = undefined;   // a rule's body starts with no node before it
      const r = enter(expr.name);   // parseRule, without its frame
      const node = isKept(r) ? parseMemo(r.rule) : parseNonRec(r.rule);
      assignTargetPrev = outerPrev;
      if (node && tw) { tw.produced(node, expr); nodeReach = maxPos; }
      return found(node);
    }

    // Match a RuleExpr.
    // How deep a text may nest is how many frames of the native stack a level takes: what only wraps
    // one expression (a group, a sequence of one) is read in place, and the cases that never recurse
    // through a rule are in matchTest, so that their locals are not in every level's frame. A sequence and
    // a rule's reference go past this function where the caller can tell them (isSeq, isRule).
    function matchExpr(expr: RuleExpr | Took): boolean {
      for (;;) switch (expr.type) {
        case 'literal': {
          const leaf = matchLiteral(expr.value);
          return found(leaf);
        }
        case 'ref': {
          if (tokenNames.has(expr.name)) {
            // A template reference (it carries its hole rule): also an interpolated template
            if (expr.hole !== undefined) {
              const tmpl = parseTemplateExpr(expr.hole, expr.cooked);
              return found(tmpl);
            }
            // templateStart: the one token a template begins with (the whole literal, or its head)
            const leaf = matchToken(expr.name) ?? (expr.head ? matchToken('$templateHead') : null);
            return found(leaf);
          }
          return matchRule(expr);
        }
        case 'seq':
          // A commit point (RuleExpr.cutAhead): zero-width; sets cutHit where its `ahead` follows.
          if (expr.cutAhead !== undefined) { const at = pos, from = list.length; fold(); const kept = maxOff; if (matchSeq(expr.cutAhead)) cutHit = true; fold(); maxOff = kept; pos = at; cut(from); return true; }
          if (expr.items.length === 1 && !tw && !isMarker(expr.items[0]!)) { expr = expr.items[0]!; continue; }
          return matchSeq(expr.items);
        case 'alt': {
          const saved = pos;
          for (const item of names === null ? expr.items : branches(expr.items)) {
            pos = saved;
            if (isRule(item) ? matchRule(item) : matchExpr(item)) return true;
          }
          pos = saved;
          return false;
        }
        case 'quantifier':
          return names === null ? matchQuantifier(expr.body, expr.kind) : tookQuantifier(expr.body, expr.kind);
        case 'group': {
          // atLevel(op, R): the Pratt rule R read at op's level (no memo: the memo is keyed by
          // position only, as for every operand parsePratt reads at a binding power).
          const lvl = atLevelBp(expr);
          if (lvl !== null) {
            const r = (expr.body as { name: string }).name;
            if (!canBegin(r)) return false;
            const outerPrev = assignTargetPrev; assignTargetPrev = undefined;
            const node = parsePratt(ruleByName.get(r)!, lvl);
            assignTargetPrev = outerPrev; nodeReach = maxPos;
            return found(node);
          }
          // A `when` group exists only where its condition holds over the word in force.
          if (expr.when !== undefined) { const w = whenOf(expr.when); if ((ctxWord & w.mask) !== w.val) return false; }
          // A `ctx` group parses its body in the word its equations make, then puts back the one in force.
          if (expr.ctx !== undefined) {
            const e = eqOf(expr.ctx);
            const outer = ctxWord; ctxWord = (ctxWord & e.keep) | e.set;
            try { return matchExpr(expr.body); } finally { ctxWord = outer; }
          }
          expr = expr.body; continue;
        }
        case 'sep':
          return names === null ? matchSep(expr.element, expr.delimiter) : tookSep(expr.element, expr.delimiter);
        default:
          return matchTest(expr);
      }
    }
    const isSeq = (e: RuleExpr | Took): e is RuleExpr & { type: 'seq' } => e.type === 'seq' && e.cutAhead === undefined;
    const isRule = (e: RuleExpr | Took): e is RuleExpr & { type: 'ref' } => e.type === 'ref' && !tokenNames.has(e.name);
    // An `op` / `prefix` / `postfix` marker: the Pratt parser reads it, a sequence skips it.
    const isMarker = (e: RuleExpr): boolean => e.type === 'op' || e.type === 'prefix' || e.type === 'postfix';

    // The zero-width tests
    function matchTest(expr: RuleExpr | Took): boolean {
      switch (expr.type) {
        case 'branch': {
          list.push(expr.index);
          if (isRule(expr.body) ? matchRule(expr.body) : matchExpr(expr.body)) return true;
          list.pop();
          return false;
        }
        case 'one': {
          const saved = pos, before = list.length;
          if (!(isRule(expr.body) ? matchRule(expr.body) : matchExpr(expr.body))) return false;
          if (expr.adds === 1 && pos === saved) cut(before);   // a repetition's match that took no token is none
          else (list[expr.at] as number) += expr.adds;
          expr.end = list.length;
          return true;
        }
        case 'not': {
          // Zero-width negative lookahead: succeed (nothing added) iff the body
          // does NOT match here; never consume input either way.
          const kw = SETS ? notKwSet(expr) : null;
          if (kw) {                                              // fast path: one membership test
            if (place && maxPos === HIDDEN) maxOff = Math.max(maxOff, placeOf(pos));
            const tok = peek();
            const hit = !!tok && tok.type !== '' && tokenNames.has(tok.type) && (kw.kw.has(tok.text) || kw.ctxw.some((w) => (ctxWord & w.mask) === w.val && w.text === tok.text));
            return !hit;
          }
          const saved = pos, from = list.length;
          const hit = place ? hiddenIn(expr.body) : matchExpr(expr.body);
          pos = saved; cut(from);
          return !hit;
        }
        case 'sameLine': {
          // Zero-width "no LineTerminator here": succeed (nothing added) iff the
          // next token isn't preceded by a newline. At EOF there's no token to
          // continue onto, so the assertion fails (nothing same-line follows).
          const tok = peek();
          return !!tok && !tok.newlineBefore;
        }
        case 'adjacent': {
          // Zero-width "nothing between": succeed (nothing added) iff the next token begins where the
          // token before it ended (no white space, no comment between). With no token before (the
          // first) or none after (end of input) nothing is adjacent: it fails.
          const tok = peek();
          if (!tok || pos === 0) return false;
          const prev = tokens[pos - 1];
          return prev.offset + prev.text.length === tok.offset;
        }
        case 'noCommentBefore': {
          // Zero-width "no comment was skipped before the next token": succeed (nothing added) iff the
          // next token isn't flagged `commentBefore`. At EOF there is no continuation, so it fails.
          const tok = peek();
          return !!tok && !tok.commentBefore;
        }
        case 'noMultilineFlowBefore': {
          // Zero-width "the flow collection that just closed was single-line": succeed (nothing added)
          // iff the next token isn't flagged `multilineFlowBefore`. At EOF there is no continuation,
          // so it fails (a multi-line flow can't be an implicit block key — yaml-test-suite C2SP).
          const tok = peek();
          return !!tok && !tok.multilineFlowBefore;
        }
        case 'notLeftLeaf':
          // The head-leaf LED gate is applied in the Pratt LED loop (not here); the marker is
          // stripped from the LED arm's items, so it never reaches here. As a leaf-position no-op
          // it consumes nothing and succeeds (nothing added).
          return true;
        default:
          // op / prefix / postfix markers are handled by the Pratt parser.
          return false;
      }
    }

    function matchSeq(items: RuleExpr[]): boolean {
      if (place && ruledOut(items)) return false;
      if (tw) return matchSeqAssignTargets(items);
      const saved = pos, from = list.length;
      for (const item of items) {
        // Skip op/prefix/postfix markers in sequence (handled by Pratt)
        if (item.type === 'op' || item.type === 'prefix' || item.type === 'postfix') continue;
        if (!(isRule(item) ? matchRule(item) : matchExpr(item))) { pos = saved; cut(from); return false; }
      }
      return true;
    }
    // matchSeq in a grammar that declares target contexts (Grammar.assignTargets): a target check
    // reads the last NODE before it, in this sequence or, through an opt / alternation branch /
    // group, in the one enclosing it (`assignTargetPrev`: what the enclosing sequence had matched when
    // it entered the item this sequence belongs to). assign-targets.ts admits a target only
    // where that node is statically one rule's and the portable engine's form register holds it.
    function matchSeqAssignTargets(items: RuleExpr[]): boolean {
      const saved = pos, from = list.length, outer = assignTargetPrev;
      const last = (): CstChild | undefined => {
        for (let k = list.length - 1; k >= from; k--) { const c = list[k]!; if (typeof c === 'object' && !('tokenType' in c)) return c; }
        return outer;
      };
      for (const item of items) {
        if (item.type === 'op' || item.type === 'prefix' || item.type === 'postfix') continue;
        if (item.type === 'assignTarget') {
          if (!tw!.passes(last(), item.ctx, source)) { maxPos = nodeReach; pos = saved; cut(from); return false; }
          continue;
        }
        assignTargetPrev = last();
        const ok = isRule(item) ? matchRule(item) : matchExpr(item);
        assignTargetPrev = outer;
        if (!ok) { pos = saved; cut(from); return false; }
      }
      return true;
    }

    // The markup container arm (`<tag …> content </tag>`), honouring optional end tags.
    // Identical to a plain matchSeq for ordinary elements; for an OPTIONAL-END element
    // (its open-tag name is a key in `optionalEnd`) the content stops at a trigger sibling
    // start tag and the close tag may be omitted. Reproduces the exact flat child list the
    // generic match would (open punctuation + name + attrs + content nodes + close), so the
    // CST — and every test that walks it — is unchanged for already-supported input.
    function matchMarkupContainer(): boolean {
      const c = markupContainer!;
      const saved = pos, from = list.length;

      // The tokens items[i] matched, as the names are compared: one text per token (blanks and comments
      // between them do not count), lowercased where the grammar says so (ElementRegion.ignoreNameCase).
      const name = (first: number) => tokens.slice(first, pos).map((t) => (c.ignoreCase ? t.text.toLowerCase() : t.text));
      // items[from .. to-1] in order; the name read at items[at].
      const read = (first: number, to: number, at: number, want: string[] | null = null): string[] | null => {
        let named: string[] = [];
        for (let i = first; i < to; i++) {
          const item = c.items[i];
          if (item.type === 'op' || item.type === 'prefix' || item.type === 'postfix') continue;
          const start = pos;
          if (i === at) fold();
          const kept = maxOff;
          if (!matchExpr(item)) return null;
          if (i !== at) continue;
          named = name(start);
          // (an end tag of another name: nothing took the name)
          if (want !== null && (named.length !== want.length || !named.every((t, k) => t === want[k]))) { fold(); maxOff = kept; return null; }
        }
        return named;
      };

      // Open tag: items[0 .. contentIdx-1]  (tagOpen, Name, many(Attr), …, tagClose).
      const openName = read(0, c.contentIdx, c.openNameIdx);
      if (openName === null) { pos = saved; cut(from); return false; }

      const triggers = c.optionalEnd.get(openName.join(''));

      // Content: a `*` over the content rule. For an optional-end element, stop the
      // repetition when the next start tag is a trigger sibling (it belongs to the
      // PARENT's content, which resumes once this element closes implicitly). Content
      // already stops at any `</…>` (the content rule can't begin with closeMarker), so
      // an ancestor end tag closes the element too — no extra check needed.
      const { body } = c.items[c.contentIdx] as { body: RuleExpr }, contentBody = names ? oneOf(body, 1) : body;
      while (true) {
        if (triggers && atTriggerStartTag(triggers)) break;
        const before = pos, listedBefore = list.length;
        if (!matchExpr(contentBody)) { pos = before; break; }
        if (list.length === listedBefore && pos === before) break;
      }

      // Close tag: items[closeStart .. end]  (tagOpen, closeMarker, Name, tagClose). Match
      // the whole sequence, but only ACCEPT it when the close-tag name is the open-tag name. A
      // mismatched close belongs to an ANCESTOR, so an optional-end element must not greedily consume
      // it (`<ul><li>a</ul>`: the li must leave `</ul>` for the ul).
      const beforeClose = pos, kept = list.length;
      if (read(c.closeStart, c.items.length, c.closeNameIdx, openName) !== null) return true;
      cut(kept);
      // No (matching) close tag here. Allowed only for an optional-end element (it was closed
      // by a trigger sibling or an ancestor end tag); a normal element still REQUIRES its close.
      pos = beforeClose;
      if (triggers) return true;
      pos = saved; cut(from);
      return false;
    }

    // Is the lookahead a start tag `tagOpen Name…` whose name is in `triggers`? (Used to
    // stop an optional-end element's content at a sibling that implicitly closes it.) A
    // close tag (`tagOpen closeMarker …`) is NOT a trigger — content stops at it anyway.
    function atTriggerStartTag(triggers: Set<string>): boolean {
      const t0 = tokens[pos];
      if (!t0 || t0.type !== '' || t0.text !== markupContainer!.tagOpen) return false;
      const t1 = tokens[pos + 1];
      if (!t1) return false;
      if (t1.type === '' && t1.text === markupContainer!.closeMarker) return false;
      if (!markupContainer!.nameTokens.has(t1.type)) return false;   // not a name token
      return triggers.has(markupContainer!.ignoreCase ? t1.text.toLowerCase() : t1.text);
    }

    // Mixfix operand re-bound (see ledMixfix). The LED shape is
    // `<openLit> $self <sepLit> …rest`; the normal match already failed. Re-parse
    // the inner `$self` operand with a position cap so it stops before a `sepLit`
    // token at the *same* bracket depth as `openLit`, freeing that token for the
    // operator's own separator, then match `sepLit` and the rest uncapped.
    // `pos` is at `openLit` on entry, and again where it fails.
    function matchMixfixLed(led: { items: RuleExpr[] }, ruleName: string, info: MixfixInfo): boolean {
      const parseOperand = (): CstNode | null => {
        if (info.eq === null) return parseRule(ruleName);
        const outer = ctxWord; ctxWord = (ctxWord & info.eq.keep) | info.eq.set;
        try { return parseRule(ruleName); } finally { ctxWord = outer; }
      };
      if (place && ruledOut(led.items)) return false;
      const saved = pos, from = list.length;
      const none = (): boolean => { pos = saved; cut(from); return false; };
      if (info.pre.length > 0 && !matchSeq(info.pre)) return none();
      const openLeaf = matchLiteral(info.openLit);
      if (!openLeaf || (info.mid.length > 0 && !matchSeq(info.mid))) return none();
      cut(from);   // what the retry makes is the opener, the operand, the separator and the rest
      const afterOpen = pos;

      // Greedy parse of the operand, to (a) confirm the separator is missing right
      // after it (otherwise the failure is elsewhere → don't apply) and (b) bound
      // the scan window.
      const operand = parseOperand();
      if (!operand) return none();
      const greedyEnd = pos;
      // If the separator DOES match here, the LED's failure was later in `rest`,
      // not operand over-consumption — re-bounding wouldn't help.
      if (matchLiteral(info.sepLit)) return none();

      // Candidate separator positions: `sepLit` tokens at bracket depth 0 within
      // (afterOpen, greedyEnd). A nested same-shape operator (e.g. a nested
      // ternary) contributes its own depth-0 `sepLit`, so we try candidates in
      // order and accept the first where the capped operand lands exactly on it.
      // A slash form demanded under the scan (in a capped operand or the rest) re-lexes the
      // stream: the scan keeps its candidate, its end and the enclosing cap as offsets and maps
      // them back to indices after each try (the engines' rbScanFrom, rebind.algo.ts `relex`).
      const at = (o: number): number => { let a = 0, b = tokens.length; while (a < b) { const m = (a + b) >> 1; if (tokens[m].offset < o) a = m + 1; else b = m; } return a; };
      const off = (j: number): number => (j < tokens.length ? tokens[j].offset : Infinity);
      const oEnd = off(greedyEnd);
      let depth = 0, end = greedyEnd;
      for (let i = afterOpen; i < end; i++) {
        const t = tokens[i];
        if (t.type !== '') continue;                 // only punctuation carries brackets/sep
        if (t.text === '(' || t.text === '[' || t.text === '{') depth++;
        else if (t.text === ')' || t.text === ']' || t.text === '}') depth--;
        else if (depth === 0 && t.text === info.sepLit) {
          // Re-parse the operand capped so it cannot consume the token at i;
          // accept only if the operand consumes everything up to exactly there.
          const oi = t.offset, prevOff = parseLimit < 0 ? -1 : off(parseLimit);
          pos = afterOpen;
          parseLimit = i;
          const reOperand = parseOperand();
          parseLimit = prevOff < 0 ? -1 : at(prevOff);
          i = at(oi);
          if (reOperand && pos === i) {
            const sepLeaf = matchLiteral(info.sepLit);
            if (sepLeaf) { add(openLeaf); add(reOperand); add(sepLeaf); if (matchSeq(led.items.slice(info.restAt))) return true; cut(from); }
          }
          i = at(oi + 1) - 1;
          end = at(oEnd);
        }
      }

      return none();
    }

    function matchQuantifier(body: RuleExpr | Took, kind: '*' | '+' | '?'): boolean {
      while (body.type === 'seq' && body.cutAhead === undefined && body.items.length === 1 && !tw && !isMarker(body.items[0]!)) body = body.items[0]!;
      const match = (isRule(body) ? matchRule : matchExpr) as (e: RuleExpr | Took) => boolean;
      if (kind === '?') { match(body); return true; }
      if (kind === '+') {   // (a first one that took nothing would be the same again: not tried twice, at each level of a nest)
        const saved = pos, before = list.length;
        if (!match(body)) return false;
        if (list.length === before && pos === saved) return true;
      }
      while (true) {
        const saved = pos, before = list.length;
        if (!match(body)) { pos = saved; break; }
        if (list.length === before && pos === saved) break;
      }
      return true;
    }

    // The same with the choice in the list: the body, or the element, counts its matches there.
    function oneOf(body: RuleExpr, adds: 1 | 2): Took & { type: 'one' } { return { type: 'one', body, adds, at: list.push(0) - 1, end: -1 }; }
    function tookQuantifier(body: RuleExpr, kind: '*' | '+' | '?'): boolean {
      const one = oneOf(body, 1);
      if (matchQuantifier(one, kind)) return true;
      cut(one.at);
      return false;
    }
    function tookSep(element: RuleExpr, delimiter: string): boolean {
      const one = oneOf(element, 2);
      matchSep(one, delimiter);   // (a list of none matches)
      if (one.end >= 0 && list.length > one.end) (list[one.at] as number)++;   // a delimiter after the last element
      return true;
    }

    function matchSep(element: RuleExpr | Took, delimiter: string): boolean {
      // sep = (element (delimiter element)*)?
      const saved = pos;
      if (!matchExpr(element)) { pos = saved; return true; }
      while (true) {
        const delimSaved = pos;
        if (!found(matchLiteral(delimiter))) { pos = delimSaved; break; }
        if (!matchExpr(element)) break;   // trailing delimiter OK
      }
      return true;
    }

    // Entry
    const entry = opts?.entry ?? findEntryRule(grammar);
    // (an entry that needs a token fails below, as on any text it does not derive)
    if (tokens.length === 0 && entryDerivesEmpty(nullableRules, entry)) {
      const empty: CstNode = { rule: entry, children: [], offset: 0, end: 0 };
      if (names) {
        // The empty text is no arm's match: the entry's one arm, with the choices it comes to where nothing stands, or no decision to record.
        const alts = armsOf.get(ruleByName.get(entry)!)!;
        if (alts.length !== 1) fail(`the empty ${entry} has ${alts.length} arms to choose from`);
        matchExpr(alts[0]!);
        empty.children = childrenFrom(0);
        built(empty, alts[0]!);
      }
      return empty;
    }
    let result: CstNode | null;
    try { result = parseRule(entry); } catch (e) { if (!isOverflow(e)) throw e; fold(); throw tooDeep(Math.floor(Math.max(placeOf(pos), maxOff)), e); }
    if (!place) {
      if (total) tokenize(source, new Map(log), startWord);   // the forms the parse demanded must lex (throws the lexer's error)
      if (result && pos === tokens.length) return result;
      stop = { off: tokens[pos]?.offset ?? 0, text: tokens[pos]?.text ?? null, whole: result !== null, escape: escapeAt() };
      return null;
    }
    if (result && pos === tokens.length) throw new Error('a text that its first parse refused has a parse');
    fold();
    // `after successful parse`: what stands before the place is a whole text, and nothing went on from there.
    const far = Math.max(placeOf(pos), maxOff), at = Math.floor(far), tok = tokens.find((t, i) => t.offset >= at && placeOf(i) >= far), rest = result !== null && far === placeOf(pos);
    const where: Stop = exact ? { off: at, text: tok?.text ?? null, whole: rest, escape: escapeAt() } : stop;
    const error = parseError(`${stopText(where)}${at > where.off && tok ? ` [farthest: offset ${at} near '${tok.text.slice(0, 20)}']` : ''}`, where.off);
    // (an escape is the parse's error, its cause the place it stopped at)
    throw Object.assign(where.escape < 0 ? error : parseError(escapeText(where.escape), where.escape, { cause: error }), { at, stopped: stop.escape < 0 ? stopText(stop) : escapeText(stop.escape) });
  }

  // API parity with the emitted engine's handle surface: edit() re-parses and
  // updates the SAME tree object in place (the handle is the document's tree —
  // edit returns nothing, exactly like the emitted engine; no reuse here), and
  // both are TOTAL: input errors land in the errors field, never a throw. The
  // interpreter has no recovery machinery, so an invalid text degrades to a
  // zero-width $error root plus the strict diagnostic.
  type Cst = { rule: string; children: unknown[]; offset: number; end: number; errors?: { offset: number; end: number; message: string }[] };
  const parseTotal = (source: string, opts?: { goal?: string }): Cst => {
    if (opts) { checkOptions('parseTotal', opts, TOTAL_OPTIONS); goalWord(grammar, opts.goal); }   // a mistake in the call is no error of the text
    try {
      const t = parse(source, opts) as Cst;
      t.errors = [];
      return t;
    } catch (e) {
      return { rule: '$error', children: [], offset: 0, end: 0, errors: [{ offset: 0, end: 0, message: (e as Error).message }] };
    }
  };
  const edit = (cst: Cst, source: string): void => {
    const next = parseTotal(source);
    cst.rule = next.rule; cst.children = next.children;
    cst.offset = next.offset; cst.end = next.end;
    cst.errors = next.errors;
  };
  return { parse, parseTotal, edit, tokenize, profCounts };
}

// ── Helpers ──

function childOffset(child: CstChild): number {
  return child.offset;
}

function childEnd(child: CstChild): number {
  return child.end;
}
