// Gate class of the portable targets (test/portable-harness.ts): TOTAL PARSING.
import type { Grammar } from '../src/grammar/types.ts';
import { mutationEdits, type Mutant } from './mutation-corpus.ts';
import { CURATED_TS } from './emit-corpus.ts';
import { ECMASCRIPT, canon, finish, gate, parityCorpus, prepareAll, selectedCases, primaryLexMsg, type Case, type DiagRow, type Outcome, type Runner, type Total } from './portable-harness.ts';
import { checkContract, damage, slashLexOf, summarize, withOperandSamples, type ContractRow } from './recovery-contract.ts';
import { MEMO_KINDS, RI_LEVELS, RM_MAX_BARS } from '../src/ir/recovery-family.ts';
import type { Tok } from './parity-corpus.ts';
import { DEPTH_LIMIT, buildArenaIdPlan, buildLexIdPlan, portableIR, recoveryTables, type PortableFacts } from '../src/ir/parser-ir.ts';
import { FACTS as TS_FACTS, tsTarget } from '../src/targets/target-ts.ts';
import { emitParser } from '../src/targets/target.ts';
import { scratchDir } from './scratch.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { FACTS as GO_FACTS } from '../src/targets/target-go.ts';
import { FACTS as RS_FACTS } from '../src/targets/target-rust.ts';


// ── The recovery class: total parsing, `parseTotal` (the emit option `recovery`) ──
// On the parity corpus, the hand-written lists and a seeded MUTATION corpus (test/mutation-corpus.ts:
// each accepted list input with one token deleted, inserted or replaced), for every runner:
//   - the verdict (a tree and no diagnostic) is the oracle's and parse()'s, and an accepted text's
//     root is parse()'s CST byte for byte (P2, P3);
//   - a text is lexed totally (lex-family.ts openForm): an unterminated token is a token of its kind
//     with one diagnostic ("unterminated <Kind>", the lexer's, no repair), a character no token
//     begins with a token the repairs skip; such a text gives a tree, and its strict error is
//     parse()'s: the oracle lexer's message where the oracle's lexer refuses it (a message, whose
//     text holds a byte offset, is compared on ASCII inputs only in Go and Rust). A lexer error a
//     total lex does not continue past (a template's invalid escape) gives no tree and that one diagnostic;
//   - a parser reject gives a tree (P1) that keeps the contract (test/recovery-contract.ts: P4
//     lossless, P5 one diagnostic per repair node, P10 repair validity where it is checkable: GATED
//     for repairs that are only `$missing`, COUNTED for repairs with an `$error`: blanking a skipped
//     span changes what a lookahead or an automatic semicolon of the entry before it saw);
//   - termination: the interpreted steps of a recovery are at most TOTAL_K × attempts × (tokens + 1)
//     × rules, and no scope (one top-level entry, a look-back over two, or the whole input) takes
//     more than RM_MAX_BARS + 1 attempts (riAttempts: one strict, one per bar); the attempts of an
//     input are the sum over its scopes;
//   - the strict error (`strict`: where the strict parse stopped, stage 1) is the interpreter's
//     primary error without its farthest hint, exactly (P7); its related location (the farthest
//     token the parse examined) is COUNTED against the hint, not pinned: the interpreter counts only
//     tokens a match advanced past, the engine also those a guard read (recovery-family.ts);
//   - the FIRST repair's offset is compared with the strict error's: equal / earlier / later,
//     counted (a repair is placed where the fix goes: a missing ')' before the '{' the strict parse
//     stopped at is equal; a look-back repair inside the entry before is earlier);
//   - Go and Rust give the TS target's tree and diagnostics (P6), their byte offsets mapped to
//     UTF-16 units over the input itself; the TS target gives the same outcome twice.
// The measurements the coordinator asked for (fallback share, `$error` spans, attempts, the steps
// of a recovery against a strict interpretation of the same input, P10's checkable share, each
// mutant's DAMAGE and STABILITY against its original: recovery-contract.ts damage) are printed for
// the TS target; docs/TARGETS.md records them. Not gated: they are shares over the whole draw.
// SINGLE (SINGLE_RECORD) is the exception, a ratchet per mutant: it is the one measure shown to tell a
// good repair from a bad one, so a change that loses one must say so in the record. The draw is per
// input (test/mutation-corpus.ts: an input's mutants depend on its own text, its tokens and the
// grammar's literals only), so a row added to a list adds its own mutants and moves no other.
const RECOVERY_MUTANTS = 3, RECOVERY_SEED = 20261123;
// 3 -> 4 (the NUD, list and choice repairs): measured max 3.07 (typescript, `export @aa  true`: a
// short input, where the attempts' fixed work dominates); javascript 1.11.
// 4 -> 7 (no repair inside a passed lookahead's window): measured max 6.57 (typescript, `export @@a
// default true`: the repairs the windows refuse leave the attempts searching further); javascript 0.99.
// 7 -> 3 (a token-set test refuses only the repairs that flip its verdict): measured max 2.67
// (typescript), javascript 1.20.
const TOTAL_K = 3;
// Inputs of the recovery class beyond the lists, under the same properties and the bound above: independent
// damage repeated, where one attempt interpreted each following copy again once per route through the copies
// before it (the steps doubled per copy). Without the memo of failed rule entries (recovery-family.ts riMemo),
// 13 copies of `if (x { y(); }` take 4.38 M steps, K 3.68 over TOTAL_K.
const RECOVERY_INPUTS: Record<string, string[]> = { javascript: ['if (x { y(); }\n'.repeat(13)] };
// The farthest-hint agreement is a floor per grammar (the count of rejects whose related location
// is the interpreter's farthest token): it may rise, never drop below what is recorded here.
// A row added only adds inputs (the draw is per input), so it cannot lower this count; until the
// per-input draw (land/recovery-gate-stable-draw) a list entry added or removed drew another set and the
// floor was re-measured then (typescript 5946 → 5925 when the cap-propagation accepts
// came; the same run without them gives 5951; 5950 with the re-bind's accepts).
// javascript 5441 -> 5439 (land/shape-ident-reserved): `undefined` is no grammar literal any more, so the
// mutation corpus (which substitutes grammar literals) holds other inputs (`with  undefined ) { }` mutants
// become others): the disagreements fall 186 -> 182, the agreements 5,441 -> 5,439 (of 5,621 rejects now).
// typescript 5950 -> 5946 (land/sound-cap-tail): the cap-through-a-trailing-operand accepts
// (`a ? b : () => {};`, `[...() => {}];`, …) draw another mutant set: 5,946 of 6,842 rejects agree.
// javascript 5439 -> 5412 (land/shape-test262-valid): the literals `defer` and `source` join the grammar,
// and the mutation corpus picks literals from the sorted list by a seeded index, so it is another
// population (javascript: 5,412 of 5,901 rejects agree; typescript's rises 5946 -> 5994). Most of javascript's new
// disagreements are one pattern, `import` and a token neither `(` nor `.` (`import ?. ;`): the
// interpreter's farthest is `import` itself (no hint), the engine's the token its form guard read. The
// interpreter's message on these inputs is master's. Re-measured on master 6cf16d04 (land/recovery-stage3)
// merged in: javascript 5,412 of 5,902 rejects agree, typescript 6,051 of 6,868.
// javascript 5412 -> 5349, typescript 6051 -> 6388 (land/grammar-decorators-2, on master 3587831d): `@`
// joins the grammar's literals and typescript's decorator list gains accepts, so both mutant sets are
// drawn again: javascript 5,349 of 5,850 rejects agree (91.4%, was 91.7%), typescript 6,388 of 6,845 (93.3%).
// javascript 5349 -> 5329, typescript 6388 -> 6372 (land/grammar-statement-declaration): no literal
// changes, but the mutants' verdicts do (a declaration in a sub-statement position, `export` and a
// statement that begins with a declaration word, no longer parse): javascript 5,329 of 5,991 rejects
// agree (88.9%, was 91.4% of 5,850), typescript 6,372 of 6,847 (93.1%). The javascript share falls
// (owed to the recovery lane): of the 662 disagreements 355 begin with `import` (the pattern above),
// 207 with `const` / `var` / `let` / `export` and 40 with `for` / `if`: inputs whose statement now
// nests (Stmt -> Statement) or whose `export` reads the declaring production itself, where one side
// names no related location (`let }aa ;`: the interpreter's farthest 5, the engine none; `export  ,aa ;`:
// the interpreter none, the engine 8).
// javascript 5329 -> 5672, typescript 6372 -> 6785 (land/recovery-gate-stable-draw): the per-input draw, once; the
// same counts on typescript, go and rust (lane job 49032272001). From here a row added cannot lower them.
const RECOVERY_FARTHEST_FLOOR: Record<string, number> = { javascript: 5672, typescript: 6785 };
// SINGLE, the repair-cost measure (scratch recovery-q, NOTES.md section 4): a mutant made by ONE edit
// that a single repair inverts (a token deleted: one `$missing` puts it back; a token inserted: one
// `$error` over it takes it out) is SINGLE when its tree has exactly one diagnostic and no `$error`
// holds more than one token: the repair costs no more than the edit. SINGLE = 0 means the engine chose
// a costlier repair than the inverse edit, which always exists (`if (x { y(); }` read as an arrow
// `x $missing(=>) {…}` and then a fallback over the statement). Unlike the bench's diagnostic counts,
// STABLE and DAMAGE (N = 1), it told ten repairs judged good by reading the trees from ten judged bad,
// 10 / 10 against 0 / 10 (SINGLE_CASES below pins those twenty).
// Its denominator is decided by construction (singleEdit): the rejected mutants whose edit is a
// deletion or an insertion of exactly one token of the oracle lexer, the other tokens unchanged.
// Not counted: a REPLACEMENT (mutationEdits' third kind: its inverse is two repairs, an `$error` and a
// `$missing`), an edit that joins or splits tokens (a literal glued to its neighbour: `a+b` with a
// `+` inserted lexes `++`), an edit the oracle lexer refuses, and a mutant of a text the oracle rejects.
// A RATCHET per MUTANT, every target: test/recovery-single.json lists, per grammar, the mutants that are
// SINGLE (the record). A recorded mutant in today's denominator that is not SINGLE fails (a repair that
// cost no more than the edit became a costlier one); a recorded mutant no longer in the denominator fails
// too (its row was removed, the oracle accepts it now, or its edit is no longer one token), so a protection
// leaves the record only by an edit of it; a SINGLE mutant not in the record (a new row's, or a repair made
// better) is printed, and the landing that makes it adds it. The failure prints the entries to delete and to
// add; `node test/portable-recovery.ts --write` rewrites the file from the TS target. Since the draw is per
// input (test/mutation-corpus.ts), an accept row added adds only its own mutants: it never moves another
// mutant's verdict, so the record is edited for what changed and nothing else. (The share k / n is printed;
// its history while it was a share ratchet over a redrawn set is in git log of this file.)
const SINGLE_RECORD_FILE = new URL('./recovery-single.json', import.meta.url);
const SINGLE_RECORD: Record<string, string[]> = JSON.parse(readFileSync(SINGLE_RECORD_FILE, 'utf8'));
const SINGLE_WRITE = process.argv.includes('--write');
const singleMeasured: Record<string, string[]> = {};
// P10 EXPECTED-FAIL on `$missing`-only repairs, by class. GREEDY CAPTURE: the repair is right by
// position (each supplied token is where the derivation needs it), but the substituted token is
// read by an operator loop that ended before it: in `for (() of x);` the parse supplies '=>'
// (an arrow, its body `of` ended at `x`) and then 'in' (a for-in over x); in the substituted text
// `for (() => of in x);` the arrow body's operator loop takes `in x` (a binary `in`), so the
// for-in has nothing left. Still run and counted; when one holds again the gate fails until it is
// removed.
// The mutants are drawn per input (seeded by its text), so the list is re-measured when a row's mutants change.
// typescript 'for ((async) from y);' -> 'for (() of y);' (master 54c58d2a: two accept rows added at
// the front of the typescript list drew another mutant set). With the NUD repairs (an operand
// supplied or an extra token before it skipped) the parse repairs these inputs another way, and
// the greedy captures are the arrows it now builds: `for (of  y);` gets `of => y` and then 'in'
// supplied, and `of => y in x` is again the arrow body taking the `in`. The LOOKAHEAD BYPASS of
// stage 3 (`async { class C {}`: a supplied 'function' that the statement's
// `[lookahead ∉ { async function }]` refuses) is repaired another way now and no longer drawn.
// typescript + 'for (x = (y = (a in b)) declare c);' (master 69b46fa0, #199: its new literals draw
// another set): the parse supplies '=>' twice and 'in'; in `… =>  declare =>  c in  x` the arrow
// body takes the `in`. Re-measured on that merge: javascript unchanged.
// typescript, land/sound-lt-compose-row (its `<` composite accept rows draw another mutant set):
// the `asserts` and `declare` entries are no longer drawn; drawn instead, the same class:
// 'for (x = () => { for (accessor a in b); } in c);' (`accessor => a in b in x`) and
// 'for (global of of x);' (`global => of => of => x in x`).
// land/grammar-decorators-2 (`@` joins the literals: both sets drawn again): javascript draws neither
// 'for (from x = function () { return a in b; } in c);' nor 'for (of of async y);' and draws
// 'for (of of as y);' (`of => of => as => y in x`); typescript no longer draws 'for (global of of x);'
// and draws 'for (x = (y = (a in b)) constructor c);' (`… => constructor => c in x`) and
// 'for (get of of x);' (`get => of => of => x in x`): the same class, an arrow body taking the `in`.
// land/recovery-guard-1 (an rd rule no candidate matched may follow an extra token): typescript's
// 'for (x = () => { for (accessor a in b); } in c);' holds now (the extra `accessor` is skipped).
// land/contexts-3 ([In] a context parameter): an arrow body keeps the head's [~In]
// (ConciseBody[?In]), so it no longer takes the `in`: every entry of both grammars holds.
const P10_GREEDY_CAPTURE: Record<string, string[]> = {
  javascript: [],
  typescript: [],
};
// LOOKAHEAD BYPASS: a lookahead passed on the real tokens, and a repair then supplied a token among
// the tokens it read, so the substituted text is not the one it judged. `class C { default class)
// {} }`: `default` is a class-member modifier only where `class` (or `function`, `interface`, ...)
// follows (typescript.ts defaultAhead): that lookahead read the real `class`; the member's form then
// supplied '*' before it (a generator method `*class() {}`), and `default *class() {}` has no parse
// (with the second-token waiver of riGuardIn off, the same repair: it is not the waiver).
// `f(class extends a?.b{ () {});`: the heritage element's `not(['{', '}', not(heritageFollowers)])`
// read `{ (` (no `}`: it passes), then the element `{` gets a supplied '}' and the call `()`: in the
// substituted text `{ } ()` is the `{}` the lookahead refuses there. Owed: a lookahead that passed
// seals the tokens it matched against later repairs. Measured and not taken (scratch recovery-9):
// sealing every token a passed lookahead READ (its examined extent; a negative one only its furthest
// token) fixes both but costs typescript 1.7 points of damage (more than 3 tokens in `$error`: 12.7%
// -> 14.4%; stable 76.8% -> 76.6%; 39 mutants worse, 3 better; javascript 14.0% -> 14.1%): the
// member-start lookaheads read past what they match, so the extent seals the member. The seal must
// be the span the lookahead MATCHED, which the native lookahead functions do not report.
// land/grammar-decorators-2's draw holds none of them (`f(class extends a?.b{ () {});` is not drawn).
// The same class (land/recovery-guard-1, traced, not drawn): `class C { static export case type\nx = 1 }`
// is repaired to `static export * case ( type , x = 1 ) }`: the modifier run's lookahead admitted
// `export` before the real name `case`, then the member's form supplied '*' between them, and
// `static export *case(...)` has no parse.
const P10_LOOKAHEAD_BYPASS: Record<string, string[]> = {};
// (Classified, land/recovery-guard-1: `export await using from x = y;` and `export await using meta
// x = y;`, once expected-fail with no reason, hold on both grammars: typescript repairs them to
// `… from ; x = y;`, javascript to `export * from "s"; await: using: from: x = y;`, each accepted.)
// SUPPLIED INTO RAW TEXT: a repair supplies an end tag where the lexer reads raw text, so the substituted text
// does not hold the token. `<div v-pre><script>a < b {{ c }}</ /script>…</i>` (a `/` inserted after `</`): the script's
// raw text runs to the end of input (`</ /script>` ends no script), and the one repair is `$missing(</div>)` at the end,
// which in the substituted text is raw text of the script again; a valid repair closes the script first. Drawn by the
// per-input draw (land/recovery-gate-stable-draw), on master's engine too; owed to the markup recovery (open-ancestor).
const P10_RAW_TEXT: Record<string, string[]> = {
  vuetpl: ['<div v-pre><script>a < b {{ c }}</ /script><style>.a{}</style></div><i :a="b">{{ z }}</i>'],
};
const P10_EXPECTED: [string, Record<string, string[]>][] = [['greedy captures', P10_GREEDY_CAPTURE], ['lookahead bypasses', P10_LOOKAHEAD_BYPASS], ['repairs supplied into raw text', P10_RAW_TEXT]];
// EXPECTED-FAIL, still run and counted: mutants on which the portable parsers' verdict (parse and
// parseTotal alike) is not the oracle's. Not total parsing's property (parseTotal's verdict is its
// own parse()'s, checked below); found by the mutation corpus, each owed as its own fix. When one
// agrees again the gate fails until it is removed.
const RECOVERY_VERDICT_EXPECTED_FAIL: Record<string, string[]> = {};
// The UTF-16 offset of each UTF-8 byte offset of src that starts a character.
function utf16Of(src: string): (b: number) => number {
  const at = new Map<number, number>();
  let b = 0, u = 0;
  for (const ch of src) { at.set(b, u); b += Buffer.byteLength(ch); u += ch.length; }
  at.set(b, u);
  return (x) => { const y = at.get(x); if (y === undefined) throw new Error(`byte offset ${x} splits a character`); return y; };
}
// A CST JSON's offsets mapped by u.
const mapTree = (x: unknown, u: (b: number) => number): unknown => {
  if (Array.isArray(x)) return x.map((y) => mapTree(y, u));
  if (x === null || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'offset' || k === 'end' ? u(y as number) : mapTree(y, u)]));
};
// SINGLE's denominator (SINGLE_RECORD): whether the mutant is one token deleted from, or one
// token inserted into, its original, every other token unchanged (the oracle lexer's tokens with a
// width; a layout token of none is the indent lexer's, not the text's).
function singleEdit(m: Mutant, tokenize: (s: string) => Tok[]): boolean {
  if (m.del > 0 && m.ins > 0) return false;
  let o: Tok[], t: Tok[];
  try { o = tokenize(m.orig).filter((x) => x.text.length > 0); t = tokenize(m.src).filter((x) => x.text.length > 0); } catch { return false; }
  // The longer stream holds the edited token at `at`, of the edit's length; without it the two are one.
  const [long, short, len] = m.ins > 0 ? [t, o, m.ins] : [o, t, m.del];
  if (long.length !== short.length + 1) return false;
  const k = long.findIndex((x) => x.offset === m.at);
  if (k < 0 || long[k]!.text.length !== len) return false;
  return short.every((x, j) => x.text === long[j < k ? j : j + 1]!.text);
}
type CstNode = { rule?: string; tokenType?: string; offset: number; end: number; children?: CstNode[] };
// SINGLE of one outcome: exactly one diagnostic (a repair, or a total lex's), its node no `$error` over
// more than one token with a width.
function isSingle(t: Total): boolean {
  if (t.errors.length !== 1 || t.cst === undefined) return false;
  const width = (x: CstNode): number => x.children ? x.children.reduce((a, y) => a + width(y), 0) : x.end > x.offset ? 1 : 0;
  const over = (x: CstNode): boolean => x.rule === '$error' ? width(x) > 1 : (x.children ?? []).some(over);
  return !over(JSON.parse(t.cst) as CstNode);
}
async function recoveryClass(c: Case, grammar: Grammar, runners: Runner[], oracleOut: (src: string) => Outcome, base: string[], tokenize: (s: string) => Tok[]): Promise<void> {
  const edits = mutationEdits(grammar, (s) => tokenize(s).map((t) => ({ offset: t.offset, text: t.text })), [...c.accept, ...(c.grammar === 'typescript' ? CURATED_TS : [])], RECOVERY_MUTANTS, RECOVERY_SEED);
  const mutants = edits.map((m) => m.src);
  // (a mutant drawn twice: its first edit)
  const editOf = new Map<string, Mutant>();
  for (const m of edits) if (!editOf.has(m.src)) editOf.set(m.src, m);
  const srcs = [...new Set([...base, ...mutants, ...edits.map((m) => m.orig)])].filter((s) => !s.includes('\0'));
  const index = new Map(srcs.map((s, i) => [s, i]));
  const want = srcs.map((s) => oracleOut(s));
  const ascii = srcs.map((s) => /^[\x00-\x7f]*$/.test(s));
  const nRules = portableIR(grammar).rules.length;
  const lex = runners.find((r) => r.lexToks)!.lexToks!;
  // The tokens total parsing reads (the TS target's total lex), for every runner's bound.
  const lexTotal = runners.find((r) => r.lexTotal)?.lexTotal;
  const slashLex = slashLexOf(grammar);
  // A sample token of each kind that is no literal, for P10's `expected <Kind>` repairs, and a
  // minimal operand of each Pratt rule, for its `expected <Rule>` (withOperandSamples).
  const kindSamples = new Map<string, string>();
  for (const a of c.accept) for (const t of lex(a) ?? []) if (t.kind !== '' && t.lid === 0 && !kindSamples.has(t.kind)) kindSamples.set(t.kind, t.text);
  const samples = withOperandSamples(portableIR(grammar), kindSamples);
  // A plan whose scope is the whole input (recovery-contract.ts checkContract `whole`).
  const pir = portableIR(grammar), lids = buildLexIdPlan(pir), whole = recoveryTables(pir, lids, buildArenaIdPlan(pir, lids)).whole;
  const mutantSet = new Set(mutants);
  // SINGLE's denominator (singleEdit), of the mutants whose original the oracle accepts.
  const oneEdit = new Set([...editOf.values()].filter((m) => want[index.get(m.orig) ?? -1]?.ok === true && singleEdit(m, tokenize)).map((m) => m.src));
  let ref: Total[] | null = null;
  for (const r of runners) {
    const raw = r.total(srcs);
    const own = r.batch(srcs);
    const known = RECOVERY_VERDICT_EXPECTED_FAIL[c.grammar] ?? [];
    let knownHits = 0;
    const got = r.utf8Edits ? raw.map((t, i): Total => {
      const u = utf16Of(srcs[i]!);
      const row = ([o, e, m, ro, re, rm]: DiagRow): DiagRow => [u(o), u(e), m, ro < 0 ? ro : u(ro), re < 0 ? re : u(re), rm];
      return { ...t, cst: t.cst === undefined ? undefined : canon(mapTree(JSON.parse(t.cst), u)), errors: t.errors.map(row), strict: t.strict ? row(t.strict) : null };
    }) : raw;
    let primary = 0, farEq = 0, farN = 0, firstEq = 0, firstBefore = 0, firstAfter = 0, farFirstEq = 0, farFirstBefore = 0, farFirstAfter = 0;
    const p10Lists = P10_EXPECTED.map(([name, l]): [string, string[]] => [name, l[c.grammar] ?? []]);
    const greedy = p10Lists.flatMap(([, l]) => l);
    const p10Hits = p10Lists.map(() => 0);
    const p10Failing = new Set<string>();
    const bad: string[] = [];
    let singleN = 0, singleK = 0, mutRec = 0;
    const singles = new Set<string>(), denom = new Set<string>();
    let acc = 0, rec = 0, lexEq = 0, lexTot = 0, maxK = 0, maxAtt = 0, maxScope = 0;
    const rows: (ContractRow | null)[] = [];
    const at = (i: number) => JSON.stringify(srcs[i]!.length > 90 ? srcs[i]!.slice(0, 90) + '…' : srcs[i]);
    got.forEach((g, i) => {
      const w = want[i]!;
      if ((w.err ?? '').includes('Maximum call stack')) return;
      if (g.ok !== own[i]!.ok) { bad.push(`parse ${own[i]!.ok ? 'accepts' : 'rejects'}, parseTotal ${g.ok ? 'accepts' : 'rejects'} — ${at(i)}`); return; }
      if (g.ok !== w.ok) {
        if (known.includes(srcs[i]!)) { knownHits++; return; }
        bad.push(`oracle ${w.ok ? 'accepts' : 'rejects'}, parseTotal ${g.ok ? 'accepts' : 'rejects'} — ${at(i)}`); return;
      }
      if (w.ok) {
        acc++;
        if (g.cst !== undefined && r.lexToks) {
          const p = r.run(srcs[i]!);
          if (!p.ok || p.cst !== g.cst) bad.push(`parseTotal's root is not parse()'s — ${at(i)}`);
        }
        return;
      }
      const werr = w.err ?? '';
      // The lexer's diagnostics of a total lex (an unterminated token) are no repairs.
      const repairs = g.errors.filter((e) => !LEX_DIAG.test(e[2]));
      const lexed = werr.startsWith('Parse error') && repairs.length === g.errors.length;
      if (!werr.startsWith('Parse error') && !g.root) {
        // A lexer error a total lex does not continue past (a template's invalid escape): no tree, and
        // parse()'s error, the oracle lexer's message.
        if (g.errors.length !== 1) { bad.push(`a lexer error gave no tree and ${g.errors.length} diagnostics — ${at(i)}`); return; }
        if (!r.utf8Edits || ascii[i]) {
          if (primaryLexMsg(werr) !== primaryLexMsg(g.errors[0]![2])) bad.push(`lexer error ${JSON.stringify(g.errors[0]![2])}, the oracle's ${JSON.stringify(werr)} — ${at(i)}`);
          else lexEq++;
        } else lexEq++;
        return;
      }
      rec++;
      if (!g.root || g.cst === undefined) { bad.push(`P1: a reject gave no tree — ${at(i)}`); return; }
      if (g.strict === null) { bad.push(`a reject gave no strict error — ${at(i)}`); return; }
      if (!werr.startsWith('Parse error')) {
        // A total lex of a text the oracle's lexer refuses: parse()'s error is the oracle lexer's.
        lexTot++;
        if (!r.utf8Edits || ascii[i]) {
          if (primaryLexMsg(werr) !== primaryLexMsg(g.strict[2])) bad.push(`lexer error ${JSON.stringify(g.strict[2])}, the oracle's ${JSON.stringify(werr)} — ${at(i)}`);
          else lexEq++;
        } else lexEq++;
      } else {
        if (!lexed) lexTot++;
        const [off, , msg, relOff] = g.strict;
        const mine = `Parse error at offset ${off}: ${msg}`;
        if (mine !== w.stopped) bad.push(`P7: strict error ${JSON.stringify(mine)}, the interpreter's ${JSON.stringify(w.stopped)} — ${at(i)}`);
        else primary++;
        // (the related location against the place of the interpreter's error, where that is past the stop and not the end)
        const far = w.at !== undefined && w.at < srcs[i]!.length && w.at > Number(/ at offset (\d+)/.exec(mine)![1]) ? w.at : -1;
        farN++;
        if (far === relOff) farEq++;
        const first = repairs[0]?.[0] ?? -1;
        if (first === off) firstEq++; else if (first < off) firstBefore++; else firstAfter++;
        // The strict parse stops at the failing entry's start; where it got farthest is its related location.
        const fo = relOff >= 0 ? relOff : off;
        if (first === fo) farFirstEq++; else if (first < fo) farFirstBefore++; else farFirstAfter++;
      }
      if (mutantSet.has(srcs[i]!)) mutRec++;
      if (oneEdit.has(srcs[i]!)) { singleN++, denom.add(srcs[i]!); if (isSingle(g)) singleK++, singles.add(srcs[i]!); }
      if (g.maxAttempts > RM_MAX_BARS + 1) bad.push(`recovery: a scope took ${g.maxAttempts} attempts, over ${RM_MAX_BARS + 1} — ${at(i)}`);
      let nTok = lexTotal?.(srcs[i]!, [])?.length ?? 0;
      if (!lexTotal) try { nTok = tokenize(srcs[i]!).length; } catch { /* counted as no token */ }
      const bound = g.attempts * (nTok + 1) * nRules;
      maxK = Math.max(maxK, g.steps / Math.max(1, bound));
      if (g.steps > TOTAL_K * bound) bad.push(`recovery: ${g.steps} steps, over the bound ${TOTAL_K} × ${g.attempts} attempts × (tokens + 1) × ${nRules} rules — ${at(i)}`);
      maxAtt = Math.max(maxAtt, g.attempts);
      maxScope = Math.max(maxScope, g.maxAttempts);
      if (r.lexToks) {
        // The tokens the tree is made of (a total lex's); P5 over the repairs' diagnostics. P10 is not
        // checkable on a text a total lex found an error in: a repaired text is still no lexer's.
        const lexd = (r.lexTotal ?? r.lexToks)(srcs[i]!, [])!, toks = slashLex === null ? lexd : slashLex.toks(srcs[i]!, lexd, JSON.parse(g.cst) as CstNode, r.lexTotal!);
        const strict = r.interp([srcs[i]!], INTERP_ALL)[0]!.steps;
        const row = checkContract(srcs[i]!, toks, JSON.parse(g.cst), repairs.map((e) => [e[0], e[1], e[2]]), g.steps, g.attempts, strict, samples,
          (s) => oracleOut(s).ok, grammar.newline ? /[\n\r]/ : /[\n\r\u2028\u2029]/, bad, (k) => lexed && k === 'missing-only' && !greedy.includes(srcs[i]!), whole, r.lexToks);
        if (greedy.includes(srcs[i]!)) { if (row && row.p10 === 'missing-only' && !row.p10ok) p10Failing.add(srcs[i]!), p10Lists.forEach(([, l], j) => { if (l.includes(srcs[i]!)) p10Hits[j]!++; }); }
        const m = editOf.get(srcs[i]!), o = m && got[index.get(m.orig) ?? -1];
        if (row && m && o?.ok && o.cst !== undefined) Object.assign(row, damage(JSON.parse(g.cst), JSON.parse(o.cst), toks, m.at, m.del, srcs[i]!.length - m.orig.length));
        if (mutantSet.has(srcs[i]!)) rows.push(row);
      }
    });
    if (r.lexToks) for (const [orig, src, at0, del, want] of DAMAGE_CASES[c.grammar] ?? []) {
      const [t, ot] = r.total([src, orig]), toks = r.lexToks(src);
      const got = t!.cst !== undefined && ot!.cst !== undefined && toks !== null ? damage(JSON.parse(t!.cst), JSON.parse(ot!.cst), toks, at0, del, src.length - orig.length).stable : undefined;
      if (got !== want) bad.push(`damage: ${JSON.stringify(src)} (from ${JSON.stringify(orig)}) is ${got === undefined ? 'unmeasured' : got ? 'stable' : 'unstable'}, its repair ${want ? 'keeps' : 'changes'} the tree outside the damaged region`);
    }
    for (const [src, diags] of REPAIR_CASES[c.grammar] ?? []) {
      const got = r.total([src])[0]!.errors.map((e) => [e[0], e[1], e[2]]);
      if (JSON.stringify(got) !== JSON.stringify(diags)) bad.push(`repair: ${JSON.stringify(src)} gives ${JSON.stringify(got)}, expected ${JSON.stringify(diags)}`);
    }
    const deep = DEPTH_CASES[c.grammar] ?? [];
    if (deep.length) r.total(deep.map(([src]) => src)).forEach((t, j) => {
      const [src, strict, diags] = deep[j]!, what = `depth: ${JSON.stringify(src.slice(0, 12))}… (${src.length} chars)`;
      const errs = t.errors.map((e) => [e[0], e[1], e[2]]), st = t.strict === null ? null : [t.strict[0], t.strict[1], t.strict[2]];
      if (t.ok !== (strict === null) || JSON.stringify(st) !== JSON.stringify(strict) || JSON.stringify(errs) !== JSON.stringify(diags)) bad.push(`${what} gives ${t.ok ? 'accepted' : 'rejected'}, strict ${JSON.stringify(st)}, ${JSON.stringify(errs)}; expected ${JSON.stringify(strict)}, ${JSON.stringify(diags)}`);
      if (r.lexToks && strict !== null && t.cst !== undefined) checkContract(src, (r.lexTotal ?? r.lexToks)(src, [])!, JSON.parse(t.cst), errs as [number, number, string][], t.steps, t.attempts, r.interp([src], INTERP_ALL)[0]!.steps,
        samples, (s) => oracleOut(s).ok, grammar.newline ? /[\n\r]/ : /[\n\r\u2028\u2029]/, bad, () => false, whole, r.lexToks);
    });
    const scale = SCALE_CASES[c.grammar] ?? [];
    if (scale.length) r.total(scale.map(([, src]) => src)).forEach((t, j) => {
      const [what, src, att, nd, k, sk] = scale[j]!, toks = tokenize(src).length, perTok = t.steps / (toks + 1), scanTok = t.scanned / (toks + 1);
      const top = t.cst === undefined ? [] : (JSON.parse(t.cst) as CstNode).children ?? [];
      const scanOver = sk !== undefined && scanTok > sk;
      console.log(`  ${c.grammar}/${r.label}: scale ${what} (${toks} tokens): ${t.attempts} attempts, ${t.errors.length} diagnostics, ${t.steps} steps = ${perTok.toFixed(3)} per token (record ${k}; the gate's bound ${INTERP_K * t.attempts * portableIR(grammar).rules.length}); ${t.scanned} records scanned = ${scanTok.toFixed(3)} per token${sk === undefined ? '' : ` (bound ${sk})`}`);
      if (t.attempts !== att || t.errors.length !== nd || perTok > k || scanOver || top.some((x) => x.rule === '$error')) bad.push(`scale ${what}: ${t.attempts} attempts, ${t.errors.length} diagnostics, ${perTok.toFixed(3)} steps per token, ${scanTok.toFixed(3)} records scanned per token${top.some((x) => x.rule === '$error') ? ', a top-level $error' : ''}; pinned ${att}, ${nd}, at most ${k}${sk === undefined ? '' : ` and ${sk}`}`);
    });
    const sc = SINGLE_CASES[c.grammar] ?? [];
    if (sc.length) r.total(sc.map(([src]) => src)).forEach((t, j) => {
      const [src, want] = sc[j]!, got = isSingle(t);
      if (got !== want) bad.push(`single: ${JSON.stringify(src)} is ${got ? '' : 'not '}SINGLE, pinned ${want ? '' : 'not '}SINGLE`);
    });
    if (r.lexToks) {
      const again = r.total(srcs);
      got.forEach((g, i) => { if (JSON.stringify(g) !== JSON.stringify(again[i])) bad.push(`a second parseTotal differs — ${at(i)}`); });
      ref = got;
    } else if (ref !== null) {
      got.forEach((g, i) => {
        const t = ref![i]!;
        const lexNonAscii = !ascii[i] && !(want[i]!.err ?? '').startsWith('Parse error');
        const rows = (x: Total) => JSON.stringify(lexNonAscii ? x.errors.map((e) => [e[0], e[1]]) : x.errors);
        if (g.ok !== t.ok || rows(g) !== rows(t) || g.cst !== t.cst || g.maxAttempts !== t.maxAttempts || (!lexNonAscii && JSON.stringify(g.strict) !== JSON.stringify(t.strict)) || g.steps !== t.steps && JSON.stringify(FACTS_OF[r.label]) === JSON.stringify(FACTS_OF.typescript)) bad.push(`P6: tree or diagnostics differ from the TS target's: ${JSON.stringify(g.errors)} vs ${JSON.stringify(t.errors)} — ${at(i)}`);
      });
    }
    interpCheck(c, grammar, r, srcs, own, tokenize, bad);
    if (knownHits !== known.length) bad.push(`expected-fail: ${knownHits} of ${known.length} listed verdict divergences remain: remove the ones that agree now`);
    if (r.lexToks) p10Lists.forEach(([name, l], j) => { if (p10Hits[j] !== l.length) bad.push(`P10 expected-fail: ${p10Hits[j]} of ${l.length} listed ${name} remain: remove the ones that hold now (${JSON.stringify(l.filter((x) => !p10Failing.has(x)))})`); });
    if (farEq < (RECOVERY_FARTHEST_FLOOR[c.grammar] ?? 0)) bad.push(`farthest agreement ${farEq} dropped below its recorded floor ${RECOVERY_FARTHEST_FLOOR[c.grammar]}`);
    console.log(`  ${c.grammar}/${r.label}: recovery ${bad.length ? `${bad.length} MISMATCH` : 'ok'} over ${srcs.length} inputs (${mutants.length} mutants): ${acc} accepted with no errors, ${rec} rejected and recovered (lexer ≡ oracle ${lexEq}; with a total lex's error ${lexTot}; strict error ≡ interpreter ${primary}, farthest ≡ its hint on ${farEq}/${farN} (counted); the first repair at the strict error ${firstEq}, before it ${firstBefore}, after it ${firstAfter}; at its farthest token ${farFirstEq}, before ${farFirstBefore}, after ${farFirstAfter}); steps ≤ ${maxK.toFixed(3)} × attempts × (tokens + 1) × rules; attempts per input ≤ ${maxAtt}, per scope ≤ ${maxScope}`);
    // SINGLE (SINGLE_RECORD), every target from its own trees; the ratchet per mutant.
    const pctS = (k: number, n: number) => `${(100 * k / Math.max(1, n)).toFixed(1)}%`;
    const recS = SINGLE_RECORD[c.grammar];
    const lost = (recS ?? []).filter((x) => denom.has(x) && !singles.has(x)), stale = (recS ?? []).filter((x) => !denom.has(x));
    const added = [...singles].filter((x) => !recS?.includes(x)).sort();
    if (r.label === 'typescript') singleMeasured[c.grammar] = [...singles].sort();
    console.log(`  ${c.grammar}/${r.label}: SINGLE (one repair of at most one token) on ${singleK} of ${singleN} one-token deletions / insertions recovered = ${pctS(singleK, singleN)} (${recS === undefined ? 'no record' : `record ${recS.length}: ${lost.length} lost, ${stale.length} no longer drawn, ${added.length} new`}; of the ${mutRec} recovered mutants the other ${mutRec - singleN} are replacements, edits that join or split tokens, or texts the oracle lexer refuses)`);
    if (added.length) console.log(`      SINGLE not in the record (add to test/recovery-single.json "${c.grammar}"): ${JSON.stringify(added)}`);
    if (!SINGLE_WRITE && recS === undefined) { gate.failures++; console.log(`      SINGLE has no record for ${c.grammar} in test/recovery-single.json: add it (--write)`); }
    if (!SINGLE_WRITE && (lost.length || stale.length)) {
      gate.failures += lost.length + stale.length;
      if (lost.length) console.log(`      SINGLE LOST (recorded SINGLE, now a costlier repair): ${JSON.stringify(lost)}`);
      if (stale.length) console.log(`      SINGLE record entries no longer drawn (delete from test/recovery-single.json "${c.grammar}" if that is intended): ${JSON.stringify(stale)}`);
    }
    // A grammar whose every recovered mutant is the totality fallback alone ran no repair: its
    // attempts recorded no failure to place a bar at (a plan whose scope is the whole input did so
    // before its entry's leftover token was a failure: recovery-family.ts riUnitOf).
    const mrows = rows.filter((x): x is ContractRow => x !== null);
    if (r.lexToks && mrows.length > 0 && mrows.every((x) => x.fallbacks > 0 && x.missing === 0 && x.errors === x.fallbacks)) bad.push(`recovery: all ${mrows.length} recovered mutants are the totality fallback alone (no repair ran)`);
    if (r.lexToks) console.log(summarize(`  ${c.grammar}/${r.label} on the mutants`, rows).split('\n').map((l, j) => (j ? `    ${l}` : l)).join('\n'));
    // What is recorded as failing (KNOWN_FAILING): taken out where it is exactly the record, else a failure of its own.
    for (const k of r.label === 'typescript' ? KNOWN_FAILING[c.grammar] ?? [] : []) {
      const hits = bad.filter((b) => k.is.test(b)), n = hits.length;
      const same = typeof k.record === 'number' ? n === k.record : n === k.record.length && k.record.every((t) => hits.some((b) => b.endsWith(` — ${JSON.stringify(t)}`)));
      console.log(`      KNOWN FAILING, ${k.what}: ${n} (recorded ${typeof k.record === 'number' ? k.record : k.record.length})`);
      if (same) for (const b of hits) bad.splice(bad.indexOf(b), 1);
      else bad.push(`KNOWN_FAILING ${c.grammar}, ${k.what}: ${n} now, not the record: fewer: lower or delete the entry; more: a new failure, or a case was added to its lists`);
    }
    // The mismatches by property (the text before a message's first ':'), so a sample of ten is not
    // read as the whole: a class the samples do not show is counted here.
    if (bad.length) {
      const by = new Map<string, number>();
      for (const b of bad) { const key = b.split(/:| — /)[0]!.slice(0, 40); by.set(key, (by.get(key) ?? 0) + 1); }
      console.log(`      by property: ${[...by].sort((a, b) => b[1] - a[1]).map(([k, x]) => `${k} ${x}`).join(', ')}`);
    }
    for (const smp of bad.slice(0, 10)) console.log(`      ${smp}`);
    gate.failures += bad.length;
  }
  await verifyMemo(c, grammar, srcs);
}

// The memo of interpreted rule entries (recovery-family.ts riMemo: every grammar's failures, and a
// measure pass's outcomes): every outcome it reads back is interpreted again and compared (the TS
// target's verifying emission, EmitOptions.recovery 'verify', which throws on a difference), on every
// input of the recovery class. A difference is a key input the memo misses. Whatever that parser throws is a failure: a list of the words of its
// messages stood here, and the check added after it was not in the list.
// With slash forms, SLASH_LEFT too. There an attempt fails (an arrow head) and leaves its slash a division, so the token
// list its caller goes on with has another count (trail.algo.ts HELD EXTENTS); one edited token of a valid text does not
// make that. In the last three texts, which are valid, the strict parse
// re-lexes once, twice side by side, and inside a stretch already re-lexed; each is also a document that a character is typed into and deleted from.
const SLASH_LEFT = ['/>/;export default<a.b/a={({}/[]()</', '<a b={({}/f/>()}`', 't=({[k({}/[]()</);', 'function{<a a={({}/ /(/}>{/*c}', 'y = (({} / 1) / 2);',
  'y = (({} / 1) / 2) + (({} / 3) / 4);', 'f((({} / (({} / 1) / 2)) / 3) / 4, ({} / 5)) / 6;',
  // (a `<` before a statement with tags: a regex is demanded at each `/` behind it and none can be read, until a second `/` stands on the line)
  '<a = c(<g><p d="a" /></g>, p);\nb = 1;'];
// Texts whose kept outcomes were once wrong, always taken: a rule that ends without an operand left the operator state
// (word form, tail, capped) of its last operator, and the outcome was kept without it. An outcome is kept from a
// scope's 8th bar on: in TypeScript these texts stay below it.
const OPERATOR_STATE: Record<string, string[]> = {
  javascript: ['if (x { y(); }\n'.repeat(32)],
  javascriptreact: ['if (x { y(); }\n'.repeat(32)],
  typescriptreact: ['enum <=aa { <= aa , , <<aa , << aa } function <<=aa ( this ) { }', 'enum <=aa { <= aa , <<aa , , << aa } function <<=aa ( this ) { }'],
};
// A native call asked again at a token under another context word: `yield` and `await` read as in the body of a function of
// their kind, then as in a plain block, by attempts of one scope. An answer remembered without the context is wrong there.
const NATIVE_CONTEXT = ['async m() { await (1, 2, 3, 4, 5, 6, 7, 8, 9 0; yield /a/g + (1, 2, 3, 4, 5, 6, 7, 8, 9 1; [ } ', 'async { 2 , 3 , 4 , 5 , 6 , 7 , yield /', 'async { ; yield 1 , 2 , 3 , 4 , 5 , 6 ,'];
// A class with ten good methods and twelve that each leave a call open: thirteen attempts of one scope, which read the good ones from what was kept.
const KEPT_KINDS = [`class A { ${'m() { return a; } '.repeat(10)}${'m() { foo( ; } '.repeat(12)}}`];
// With elements in code, half-typed tags too: one to three fragments typed into HALF_TAG_DOC. The lexer that closes what such a text leaves
// open (mend-family.ts) reads it again for every slash form the parser demands, and may change no token in front of that slash. Fails when
// it does: it once decided again, with each demand, which hole ends with its line (one text in 25 here, one in 10,000 of real files).
const HALF_TAG_DOC = 'const a = (p) => (\n  <p b="c" d={(e / 2) / f}>\n    <i g={/h/.test(p) ? <u /> : {}}>j / k</i>\n    {l.map((m) => (\n      <A n={m}>{m / 2} / {m}</A>\n    ))}\n    <b {...q} />\n    {r && <s>{/t<\\/s>/g}</s>}\n  </p>\n);\nconst v = 1 / 2;\n';
const HALF_TAGS = ['<', '<i', '<A ', '<i a', '<i a=', '<i a="', '<i a="x"', '<i>', '<i>t</', '<A /', '{', '{f(a', '{a && ', '{a && <b', '{m((x) => ', '</i>', '</A>', '<a b={'];
const halfTagged = (count: number): string[] => {
  let seed = 1; const rnd = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 4294967296 * n); };
  const at = [...HALF_TAG_DOC.matchAll(/[<{/}]/g)].map((x) => x.index);
  return Array.from({ length: count }, () => {
    let text = HALF_TAG_DOC;
    for (let k = 1 + rnd(3); k > 0; k--) { const o = at[rnd(at.length)]!; text = text.slice(0, o) + HALF_TAGS[rnd(HALF_TAGS.length)]! + text.slice(o); }
    return text;
  });
};
// A strict document's text whose lexing stops early (relex-family.ts THE CUT: more than 128 tokens to read again, in a text that had no tree): a
// comment opened in front of its statements takes them, and goes again. The checked parser threw there and called the stop a wrong lexer error.
const CUT_UNDO = `x = 1;${' b;'.repeat(65)} /**/`;
// The grammars whose checked parser is also built and run in Go and Rust here (the others': the nightly edit fuzz, native job): one with slash forms,
// an early stop and a failure memo, one with elements and none of them. No gate built those before, and Rust's no longer compiled.
const CHECKED_NATIVE = new Set(['javascript', 'html']);
async function verifyMemo(c: Case, grammar: Grammar, srcs: string[]): Promise<void> {
  const file = `${scratchDir(`recovery-verify-${c.grammar}`)}/lib.ts`;
  writeFileSync(file, emitParser(grammar, tsTarget, { recovery: 'verify' }));
  const lib = await import(file) as { memoKinds: { stored: number[]; hit: number[] }; parseTotal(src: string, b: unknown): { root: unknown; errors: unknown }; cstBuilder: unknown; createDoc(src: string): { edit(e: { start: number; end: number; text: string }[]): unknown }; createTotalDoc(src: string): { edit(e: { start: number; end: number; text: string }[]): unknown; root(): unknown; errors(): unknown } };
  const bad: string[] = [];
  const texts = [...srcs, ...(slashLexOf(grammar) === null ? [] : SLASH_LEFT), ...(OPERATOR_STATE[c.grammar] ?? []), ...(ECMASCRIPT.has(c.grammar) ? [...NATIVE_CONTEXT, ...KEPT_KINDS] : []), ...(/^(type|java)scriptreact$/.test(c.grammar) ? halfTagged(600) : [])];
  for (const src of texts) {
    try { lib.parseTotal(src, lib.cstBuilder); } catch (e) { bad.push(`${String(e).slice(0, 200)}: ${JSON.stringify(src.length > 90 ? src.slice(0, 90) + '…' : src)}`); }
  }
  // (what a run keeps of its re-lexes ends with it: after an edit the next run must not find it)
  for (const src of slashLexOf(grammar) === null ? [] : SLASH_LEFT) for (let p = 0; p <= src.length; p++) {
    try {
      const doc = lib.createTotalDoc(src);
      for (const [end, text] of [[p, '/'], [p + 1, '']] as const) {
        doc.edit([{ start: p, end, text }]);
        const now = text === '' ? src : src.slice(0, p) + text + src.slice(p), t = lib.parseTotal(now, lib.cstBuilder);
        if (JSON.stringify([doc.root(), doc.errors()]) !== JSON.stringify([t.root, t.errors])) bad.push(JSON.stringify(now) + ' (as a document)');
      }
    } catch (e) { bad.push(`${String(e).slice(0, 200)}: ${JSON.stringify(src)} edited at ${p}`); }
  }
  if (ECMASCRIPT.has(c.grammar)) try {
    const doc = lib.createDoc(CUT_UNDO);
    doc.edit([{ start: 4, end: 4, text: '/*' }]);
    if (doc.edit([{ start: 4, end: 6, text: '' }]) === null) bad.push(`${JSON.stringify(CUT_UNDO)}: no tree after a comment typed at 4 and taken back`);
  } catch (e) { bad.push(`${JSON.stringify(CUT_UNDO)}, a comment typed at 4 and taken back: ${String(e)}`); }
  if (CHECKED_NATIVE.has(c.grammar)) for (const r of (await prepareAll([c], 'verify'))[0]!.runners.slice(1)) {
    let stopped: string[] = [];
    try { r.total(texts); } catch (e) {
      // (one process for all of them: which text is asked again, one by one)
      stopped = texts.flatMap((src) => { try { r.total([src]); return []; } catch (x) { return [`${String(x).slice(0, 300)}: ${JSON.stringify(src.slice(0, 90))}`]; } });
      if (stopped.length === 0) stopped.push(String(e).slice(0, 300));
    }
    if (ECMASCRIPT.has(c.grammar)) {
      const d = r.edit(JSON.stringify({ init: CUT_UNDO, batches: [[[4, 4, '/*']], [[4, 6, '']]] }), true);
      if (!d.ok) stopped.push(`${JSON.stringify(CUT_UNDO)}, a comment typed at 4 and taken back: ${(d.err ?? 'no tree').slice(0, 300)}`);
    }
    console.log(`  ${c.grammar}/${r.label}: the checked parser ${stopped.length ? `stopped on ${stopped.length}` : 'ok'}: ${texts.length} inputs`);
    bad.push(...stopped.map((x) => `${r.label}: ${x}`));
  }
  for (const b of bad.slice(0, 10)) console.log(`      the checked parser stopped (its words), or a document of it differs from a fresh parse — ${b}`);
  console.log(`  ${c.grammar}/typescript: rule memo ${bad.length ? `${bad.length} MISMATCH` : 'ok'}: every kept outcome read back ≡ its rule interpreted again, over ${texts.length} inputs`);
  gate.failures += bad.length;
  if (ECMASCRIPT.has(c.grammar)) memoKindsRead(c.grammar, lib.memoKinds);
}
// A kind of outcome that is stored and never read back costs its storing and gives nothing, and no comparison can see it, for the trees are right:
// what a native call matched was stored under a level nothing looked up, 295 methods of one class at each of 26 attempts.
// (Counted in the grammars that have KEPT_KINDS below: the texts of another one need not read back every kind.)
function memoKindsRead(name: string, m: { stored: number[]; hit: number[] }): void {
  const dead = MEMO_KINDS.filter((_, k) => (m.stored[k] ?? 0) > 0 && !m.hit[k]);
  console.log(`  ${name}/typescript: rule memo, outcomes stored / read back by kind: ${MEMO_KINDS.map((x, k) => `${x} ${m.stored[k] ?? 0} / ${m.hit[k] ?? 0}`).join('; ')}`);
  for (const x of dead) console.log(`      rule memo: a kind of outcome is stored and never read back: ${x}`);
  gate.failures += dead.length;
}

// ── The strict interpreter (recovery-family.ts, stage 2) ≡ the native parse ──
// FORCED: every rule level interpreted (INTERP_ALL: as many as the recovery interpreter ever runs,
// RI_LEVELS, below them native as there), so the equality is not that of the native
// functions with themselves, and at INTERP_MIXED levels, where interpreted frames call native ones
// and native ones nothing interpreted. On every input of the recovery class (valid and rejected):
// the same verdict and the same tree; in the TS target the same leaves offered to the builder (the
// candidates tried are the native ones: the interpreter takes them in declaration order where
// their guards admit the token; the nodes a longest match finishes depend on that order, so they
// are reported, not compared). The targets interpret alike: two targets whose parse plans are one
// (the same PortableFacts, so the same table) take the same step count on every input (a plan with
// more guards takes fewer steps). Termination (recovery-1/DESIGN.md): the steps of a run are at most
// INTERP_K × (tokens + 1) × rules, with k recorded here from the measurement, for every grammar.
const INTERP_ALL = RI_LEVELS, INTERP_MIXED = 2;
const INTERP_K = 3;
// The template language (land/template-grammars, test/fixtures/vuetpl.ts, vuesfc.ts) measures 2.000 /
// 2.056 (`<a v-if v-if v-if/>` 144 steps over 8 tokens x 9 rules); tplattr, which it replaces, was 3.071
// (`<a v-if v-if v-if> < a`, 172 steps over 8 x 7: two rules fewer, and its container read optional end
// tags). The steps a directive costs are still about 15 per Element arm that reaches the attributes
// (self-closing, container, raw text to EOF each run `'<' Name many(Attr)` again: the native frames do
// the same, and the interpreter mirrors them). OWED (performance, not the bound): candidates of a
// longest match that share a prefix keep the prefix's result, in the native frames and the
// interpreter alike (scratch tpl3/NOTES.md "B: EXPECTATION"); trigger: a grammar measured over INTERP_K
// for that reason, or a profile input where the re-parse shows.
const interpRef = new Map<string, number[]>();
const FACTS_OF: Record<string, PortableFacts> = { typescript: TS_FACTS, go: GO_FACTS, rust: RS_FACTS };
function interpCheck(c: Case, grammar: Grammar, r: Runner, srcs: string[], own: Outcome[], tokenize: (s: string) => Tok[], bad: string[]): void {
  const at = (i: number) => JSON.stringify(srcs[i]!.length > 90 ? srcs[i]!.slice(0, 90) + '…' : srcs[i]);
  const nRules = portableIR(grammar).rules.length, slashLex = slashLexOf(grammar);
  for (const depth of [INTERP_ALL, INTERP_MIXED]) {
    const got = r.interp(srcs, depth);
    const key = `${c.grammar}/${depth}/${JSON.stringify(FACTS_OF[r.label])}`;
    const ref = interpRef.get(key);
    if (!ref) interpRef.set(key, got.map((g) => g.steps));
    let ok = 0, rej = 0, leafEq = 0, maxK = 0;
    got.forEach((g, i) => {
      const o = own[i]!;
      if (g.ok !== o.ok) { bad.push(`interpreter (depth ${depth}) ${g.ok ? 'accepts' : 'rejects'}, the native parse ${o.ok ? 'accepts' : 'rejects'} — ${at(i)}`); return; }
      if (g.ok && g.cst !== o.cst) { bad.push(`interpreter (depth ${depth}): a tree other than the native parse's — ${at(i)}`); return; }
      if (g.ok) ok++; else rej++;
      if (g.leaves) { if (g.leaves[0] === g.leaves[1]) leafEq++; else bad.push(`interpreter (depth ${depth}): ${g.leaves[1]} leaves offered, the native parse ${g.leaves[0]} — ${at(i)}`); }
      if (ref && ref[i] !== g.steps) bad.push(`interpreter (depth ${depth}): ${g.steps} steps, a target of the same plan ${ref[i]} — ${at(i)}`);
      let nTok = 0;
      // (a lexer error: the interpreter takes no step, but with slash forms it runs on the tokens before the error)
      try { nTok = tokenize(srcs[i]!).length; } catch (e) { nTok = slashLex?.lexed(srcs[i]!, e) ?? 0; }
      const bound = (nTok + 1) * nRules;
      maxK = Math.max(maxK, g.steps / bound);
      if (g.steps > INTERP_K * bound) bad.push(`interpreter (depth ${depth}): ${g.steps} steps, over the bound ${INTERP_K} × (tokens + 1) × ${nRules} rules — ${at(i)}`);
    });
    console.log(`  ${c.grammar}/${r.label}: interpreter ${depth === INTERP_ALL ? `forced (${RI_LEVELS} levels)` : `${depth} levels`} ≡ native: ${ok} accepted, ${rej} rejected${r.label === 'typescript' ? `, leaves equal on ${leafEq}` : (ref ? ', steps ≡ the target of the same plan' : ', the first of its plan')}; steps ≤ ${maxK.toFixed(3)} × (tokens + 1) × rules (bound ${INTERP_K})`);
  }
}

// The STABILITY measure itself (recovery-contract.ts damage), pinned on mutants whose verdict is
// read by hand: [original, mutant, edit offset, the original's length edited (Mutant.del), stable].
const DAMAGE_CASES: Record<string, [string, string, number, number, boolean][]> = {
  javascript: [
    // Stable: the repair is the original statement, then the edit skipped. A `$missing` at the region's
    // edge is the region's (`;` before `else`), as is the original's edited `;`.
    ['x = a ? b : c => d || e;', 'x = a ? b : c => d || e:', 23, 1, true],
    // Stable: `stmt; $error(case) stmt`: the first statement's `;` and the second's `(` are their own.
    ['(function () {})(); (() => {})();', '(function () {})(); case (() => {})();', 20, 0, true],
    // Stable: the literal glued to `b` makes one token `bdebugger`, the edit's: `a ?? bdebugger $missing(;)`.
    ['a ?? b; a?.b?.c;', 'a ?? bdebugger a?.b?.c;', 6, 1, true],
    // Unstable: the arguments leave `new` (`new T ; asyncy(1);`, `new T ; get();`); a repair keeping
    // them (`new T $error(get) ()`) exists.
    ['new `x${1 + 1}`.y(1);', 'new `x${1 + 1}`asyncy(1);', 15, 1, false],
    ['new tag`x${1 + 1}`();', 'new tag`x${1 + 1}`get ();', 18, 0, false],
    // Unstable: `?.` skipped, the template is no tag's any more (the node that held `a?.` is gone).
    ['a?.`x`;', '?.`x`;', 0, 1, false],
    // Unstable: `x` becomes `super`'s member name (`super $missing(.) x`): a `$missing` next to the
    // mutant's own edited text is not the original's (the edit `super` needs no `.`).
    ['import a from "m"\nx', 'import a from super\nx', 14, 3, false],
    // Unstable, OWED (was stable: `new \`abc\` $missing(;) $error(else)`): a class is invented, `new $missing(class)
    // $missing({) $error(\`abc\`) ClassMember(else) $missing(})`, 4 diagnostics. Since an ASI `not(sameLine)` look-ahead is
    // a gap test in the recovery plan (land/recovery-bar-at-failure), `class` and `{` may be supplied at the template,
    // and of a longest match's candidates a repaired one beats a less-repaired one by ending farther (the defect owed
    // as step 2 of the recovery bar). Back to stable when that is fixed.
    ['new `abc`;', 'new `abc`else', 9, 1, false],
    // Unstable: the edit's `}` closes the switch and the switch's own `}` lands in `$error`; a repair
    // as cheap keeps it (`test(x) $error(}) }`): an unedited token changed owner.
    ['switch (a) { default: /re/.test(x); }', 'switch (a) { default: /re/.test(x)} }', 34, 1, false],
  ],
};

// The nesting limit (parser-ir.ts DepthPlan: DEPTH_LIMIT levels, a level an active call made at a
// counted call site), for every runner: [text, the strict error [offset, end, message] (null:
// accepted), the total parse's diagnostics]. What fails here: a target that overflows its stack again
// (TS RangeError, a Rust abort, a Go fatal error: the runner's batch dies), a target that counts
// levels otherwise than the others (another first rejected depth or error token), and an over-limit
// total parse that breaks the contract (P1-P5, P10: checkContract, TS). Each grammar's deepest valid
// text accepted and the shallowest rejected: a level of parentheses or an html element is one level
// (javascript's parse holds one more level than typescript's around them: 144 parentheses against 145).
const DEEP = `unexpected nesting: deeper than ${DEPTH_LIMIT} levels`;
const nest = (pre: string, mid: string, suf: string, n: number): string => pre.repeat(n) + mid + suf.repeat(n);
const DEPTH_CASES: Record<string, [string, [number, number, string] | null, [number, number, string][]][]> = {
  javascript: [
    [nest('(', '1', ')', 144), null, []],
    [nest('(', '1', ')', 145), [145, 146, DEEP], [[0, 291, DEEP]]],
    // a broken text past the limit (unclosed): one `$error` over the deep region, the rest parsed
    [nest('(', '1', '', 300), [145, 146, DEEP], [[0, 300, DEEP]]],
    [`(${nest('[', '', ']', 144)}) => 1;`, null, []],
    [`(${nest('[', '', ']', 145)}) => 1;`, [146, 147, DEEP], [[0, 295, DEEP]]],
  ],
  typescript: [
    [nest('(', '1', ')', 145), null, []],
    [nest('(', '1', ')', 146), [146, 147, DEEP], [[0, 293, DEEP]]],
    [nest('(', '1', '', 300), [146, 147, DEEP], [[0, 300, DEEP]]],
    // the limit is passed at the end of the text: no token is there (Go and Rust panicked reading it)
    [nest('(', '', '', 146), [146, 146, DEEP], [[0, 146, DEEP]]],
    // array patterns, the innermost empty: whether its element is tried at the `]` decides what is counted (countsFirst; Rust
    // did not try it, and accepted a level more)
    [`(${nest('[', '', ']', 145)}) => 1;`, null, []],
    [`(${nest('[', '', ']', 146)}) => 1;`, [147, 148, DEEP], [[0, 297, DEEP]]],
    // a failure the parse remembers (candmemo.algo.ts) used with fewer levels left than its run reached: the text was
    // refused at its first `{`, with a `}` missing 103 times, and not at the limit
    [nest('{ ', `(b = (g(\`\${${nest('[', 'y q', ']', 38)}}\`))) => 1`, ' }', 103), [255, 256, DEEP], [[0, 304, DEEP], [307, 512, "unexpected '}'"]]],
  ],
  html: [
    [nest('<b>', 'x', '</b>', 145), null, []],
    // (146 elements: the limit is passed at the innermost element's end tag, after its text)
    [nest('<b>', 'x', '</b>', 146), [439, 440, DEEP], [[0, 1023, DEEP]]],
    [nest('<b>', 'x', '</b>', 600), [438, 439, DEEP], [[0, 4201, DEEP]]],
    [nest('<b>', 'x', '', 600), [438, 439, DEEP], [[0, 1801, DEEP]]],
  ],
};

// What this gate finds wrong and nobody has fixed yet, exactly: the gate fails when a number falls as when it rises, so an
// entry goes with its cause. Found when typescriptreact first ran here (land/recovery-gate-complete); on the lists of that
// day's master it was 555, 550 + 5 (the 5: `x << <a/>` was rejected, no longer).
// - leaves: the recovery interpreter, run without repairs, offers the builder more leaves than the native parse (verdict and
//   tree are the same): it tries the arrow `<T>(…) =>` at an element, which the native parse rules out by up to four tokens
//   (Guard.paths; the recovery tables do not carry it). Work, no wrong result. 54 of them come with rows of JSX names
//   (portable-cases.ts: 26 with JSX_NAMES, 3 with a name that ends in `extends`, 24 with a part that begins with a digit,
//   1 with `--` before a digit).
const KNOWN_FAILING: Record<string, { what: string; is: RegExp; record: number | string[] }[]> = {
  typescriptreact: [
    { what: 'leaves', is: /^interpreter \(depth 125\): \d+ leaves offered, the native parse \d+ — /, record: 516 },
  ],
};
// The repairs of inputs read by hand, for every runner: [input, its diagnostics [offset, end, message]].
// The contract (recovery-contract.ts) measures whether a repair is valid, not whether a better one
// was there; these pin the better one where a cheaper valid repair once won.
const REPAIR_CASES: Record<string, [string, [number, number, string][]][]> = {
  typescript: [
    // The repairs of `a*b` in place of `a/b`: a bracket check refuses the arrow head `(x:T, …]` (no `=>` after a `)`),
    // which was run all the same for the slash inside it, and its failure at the end drew the repairs there: the
    // whole statement was one `$error` (recovery-family.ts riListOf).
    ['[(x:T, a/b]; b', [[3, 3, "expected ')'"], [3, 3, "expected ']'"], [3, 3, "expected ';'"], [3, 11, "unexpected ':'"]]],
  ],
  // An end tag of a region entered from code (recovery-family.ts riEndName): a name that is not the start tag's is one
  // `$error` over the name, and the end tag stays its element's.
  javascriptreact: [
    ['x = <a>t</b>;', [[10, 11, "expected '</a>'"]]],
    ['x = <a.b></a.c>;', [[11, 14, "expected '</a.b>'"]]],
    ['x = <a><b></c></a>;', [[12, 13, "expected '</b>'"]]],
    // no name, or no end tag at all: one `$missing`, the text after it kept
    // (a damaged name is a wrong one)
    ['x = <a.b></a.>;', [[11, 13, "expected '</a.b>'"]]],
    // (half typed: one repair, no tie with `<a/> > b`)
    ['<a></b', [[5, 6, "expected '</a>'"]]],
    ['x = <a></>;', [[9, 9, "expected '</a>'"]]],
    ['x = <a></;\nfunction g() {}', [[9, 9, "expected '</a>'"]]],
    ['x = <a><b></b>', [[14, 14, "expected '</a>'"]]],
  ],
  // The tag repairs (recovery-family.ts "Repairs scoped by a tag"): each was the whole text one `$error` before them.
  html: [
    // (a) a tag that does not parse is one `$error` in its element's place (an end tag of it is then stray: (c))
    ['<div><i =x</i><p>b</p></div>', [[5, 10, "unexpected '<'"], [10, 14, "unexpected '<'"]]],
    // (b) a missing end tag is supplied at the end of input, one `$missing` each, named as the grammar writes it
    ['<div><span>x', [[12, 12, "expected '</span>'"], [12, 12, "expected '</div>'"]]],
    // (c) an end tag naming no open element is one `$error`; (b) at the end of input
    ['<a>x</b>', [[4, 8, "unexpected '<'"], [8, 8, "expected '</a>'"]]],
    ['<div>a</i>b</div>', [[6, 10, "unexpected '<'"]]],
    // The close tag of a raw element, typed or without its `>` (lex-family.ts cutFns): the body ends there, what is behind it is kept
    ['<div><textarea>a</te<p>b</p><i>c</i></div>', [[15, 20, "unterminated RawText"]]],
    ['<div><textarea>a</<p>b</p></div>', [[15, 18, "unterminated RawText"]]],
    ['<div><title>a</titles><p>b</p></div>', [[12, 22, "unterminated RawText"]]],
    // (the `</` in a string is none; the longest name is)
    ['<div><script>"</b>" + "</"</script\n<p>b</p></div>', [[13, 34, "unterminated RawText"]]],
    // What fits nowhere in a start tag, up to the next attribute or the tag's end, is one `$error` in it: a lone `/` with it
    ['<div><i =x>z</i><p>a</p></div>', [[8, 10, "unexpected '='"]]],
    ['<div><i a/="x">z</i><p>a</p></div>', [[9, 14, "unexpected '/'"]]],
    // (at two places: a repair for each, and the tag is still its element's)
    ['<div><i a "=" x "y">z</i><p>a</p></div>', [[10, 13, "unexpected '\"=\"'"], [16, 19, "unexpected '\"y\"'"]]],
    // A quote without its second one (lex-family.ts lexQuoteCut) ends its value at the tagClose, the line break, or the next attribute
    ['<div class=">x</div><p id="a">b</p>', [[11, 12, 'unterminated AttrValue']]],
    ['<div class="q\n  id=\'a\'>x</div>', [[11, 13, 'unterminated AttrValue']]],
    ['<div class="q id="a" b>x</div>', [[11, 13, 'unterminated AttrValue']]],
    // (a whole value in a tag that is wrong elsewhere keeps its `>` and its line break)
    ['<p a="x > y" ="b">t</p>', [[13, 17, "unexpected '='"]]],
    ['<div><p style="a:b;\n  c:d" ="b">t</p></div>', [[27, 31, "unexpected '='"]]],
  ],
  vuesfc: [
    ['<template><textarea>a</te<p>b</p><i>c</i></template>', [[20, 25, "unterminated RawText"]]],
    ['<template><a></a></template><docs>a</docs <x/>', [[34, 41, "unterminated BlockText"]]],
    // (a tag that ends itself still does behind them: what follows is not its content)
    ['<template><C a="x"=y /><p>a</p></template>', [[18, 20, "unexpected '='"]]],
    ['<template><C a/ /><p>a</p></template>', [[14, 15, "unexpected '/'"]]],
  ],
  xml: [
    // names compare exactly in a repair too: `</A>` names no open `a`, and closes an outer `A`
    ['<a>x</A>', [[4, 8, "unexpected '<'"], [8, 8, "expected '</a>'"]]],
    ['<A><a></A>', [[6, 6, "expected '</a>'"]]],
    // (`/ >` ends no tag here, XML's empty-element tag has nothing between the two)
    ['<a><b x="1" "2" "3"/><c/></a>', [[12, 19, "unexpected '\"'"]]],
    ['<a><b x="1" / ><c/></a>', [[12, 13, "unexpected '/'"], [19, 19, "expected '</b>'"]]],
  ],
  vuetpl: [
    // (b) at an end tag naming an open ancestor
    ['<div><p>a<b>u</div>', [[13, 13, "expected '</b>'"], [13, 13, "expected '</p>'"]]],
    // a directive's damage stays in its tag
    ['<div><p v-if= :a.="x">{{ a + b }}</p><b>u</b></div>', [[17, 21, "unexpected '='"]]],
  ],
  wholeentry: [
    // The entry matches `a:` short and leaves `(b`; the attempt that stops there recorded a failure
    // farther on, the missing ')' at the end: that is the repair, not `(b` as a trailing `$error`
    // (recovery-family.ts riTailOk).
    ['a: (b', [[5, 5, "expected ')'"]]],
    ['a: b, c: (d', [[11, 11, "expected ')'"]]],
    // No failure past the tokens left: they are one trailing `$error`.
    ['a: b )', [[5, 6, "unexpected ')'"]]],
  ],
  yaml: [
    // An unclosed flow collection at the end: its closer is missing (a closer is supplied where no
    // token with a width follows it), not the collection a trailing `$error`.
    ['a: [1', [[5, 5, "expected ']'"]]],
    ['[1, 2', [[5, 5, "expected ']'"]]],
    ['a: {b: 1', [[8, 8, "expected '}'"]]],
    ['x: 1\ny: [1', [[10, 10, "expected ']'"]]],
    // A layout token (Dedent, Indent, Newline) is never supplied: the indent stack decides it, so no
    // text put in its place is that token (supplied, the repair
    // here was `expected Num`, `expected Dedent`, then ` x: ]` extra).
    ['- a\n- b\n\n x: ]', [[10, 14, "unexpected 'x'"]]],
  ],
};

// The tag repairs at scale (recovery-family.ts "Repairs scoped by a tag"), for every runner: [what, input, attempts,
// diagnostics, steps per token]. Each catches a cost that grows with the damage where it must not: (stray) every stray
// end tag needing a bar of its own again (the prototype: 34 stray end tags, 33 attempts and 5,152 steps, then the
// whole text one `$error`); (unclosed) a supplied end tag per level of nesting costing more than its level (attempts
// multiplying, or the open-container lookup turned into steps); (malformed) more malformed tags than bars ending in the
// totality fallback again, or the eager last attempt (riMkLast) growing faster than the tags. The attempts and the
// diagnostics are exact; the steps per token ((tokens + 1) of the oracle lexer) may not rise above the record (measured
// on land/tag-scoped-repair, every target alike), which lies far under the gate's bound INTERP_K x attempts x rules;
// none of them may end in a top-level `$error`. The depth of the unclosed shape is one every target parses without
// exhausting its native stack (the TS target's recovery overflows between 100 and 200 levels: owed, docs/REGIONS.md).
const SCALE_CASES: Record<string, [string, string, number, number, number, number?][]> = {
  // Many repairs (scanbase NOTES.md): [..., records the window scans walk per token]. One scan bound for n = 256 and
  // n = 1,024, so their work per token stays flat: a scan that walks every repair of the parse so far again (before the
  // scan base, at master 7ed99c0a: callParen 578 / 2,306 per token, brace 809,828 / 3,840,359) fails at once.
  // Measured on land/recovery-scan-base after master 7ed99c0a, TS and Go alike (Rust: brace steps and scans 11% lower).
  // brace (the missing `}`, recovery-family.ts riAttempts "one kept bar per chain"): a scope takes at most 4 attempts and
  // steps per token stay flat (30.9 at both n; 36.5 at f3fb7772). From cecda30f to land/recovery-missing-brace-steps
  // every kept extent placed a bar: each copy's kept bar let the block take in the next copy, so every scope ran 34
  // attempts over up to 32 copies (3,589 / 3,934 steps per token, 7,717 / 33,829 attempts): a chain of kept bars
  // fails these pins at once.
  // callParen 9.7 -> 10.2, brace 31 -> 31.3 (land/spread-positions: an argument is `alt(SpreadElement, Expr)`): the same
  // attempts, diagnostics and scans; steps 14,848 -> 15,616 (n = 256) and 59,392 -> 62,464 (n = 1,024) for callParen,
  // 79,175 -> 79,942 and 316,871 -> 319,942 for brace (TS and Go; Rust brace 70,860 -> 71,627): three steps more per copy,
  // the choice step and its branch list where the argument was one rule step; per token still flat in n.
  // callParen 10.2 -> 10.5, brace 31.3 -> 32.1 (land/test262-using-accessor-linebreak: an arrow's `=>` stays on its line,
  // a `sameLine` step in each arrow arm): the same attempts, diagnostics and scans; steps 15,616 -> 16,128 (n = 256) and
  // 62,464 -> 64,512 (n = 1,024) for callParen, one step per attempt; 79,942 -> 81,989 and 319,942 -> 328,133 for brace,
  // about four per attempt (TS and Go; Rust brace 71,627 -> 73,674, inside its pin). The inputs hold no accessor, `using`, `throw` or object
  // `async`, so of that landing's grammar changes only the arrow arms' step is walked (lane job 49055588579).
  // brace 32.1 -> 32.4 (land/test262-switch-optchain-import: a switch clause owns its statements, `CaseClause*
  // (DefaultClause CaseClause*)?`): the same attempts, diagnostics and scans; steps 81,989 -> 82,884 (n = 256) and
  // 328,133 -> 331,716 (n = 1,024), TS and Go (Rust 73,674 -> 74,569 at n = 256; lane job 49058854687): the
  // statement-level repairs the attempts walk try the switch's clause lists. With the switch change alone reverted the
  // steps were master's (lane job 49050018931), so it is that change, not the optional chain's; per token flat in n.
  // brace, records scanned 168 -> 178.2 (land/recovery-measure-first): the memo's key holds the open windows as a set, and looking for a
  // window that stands in the list twice walks the windows before it. 425,218 -> 453,407 (n = 256) and 1,823,903 (n = 1,024): flat in n.
  // The same attempts, diagnostics and steps; the whole counted work of these texts rises by 0.46 %.
  javascript: [
    ['callParen 256', 'f(a, b;\n'.repeat(256), 512, 256, 10.5, 10.1],
    ['callParen 1024', 'f(a, b;\n'.repeat(1024), 2048, 1024, 10.5, 10.1],
    ['brace 256', 'g(() => { x; );\n'.repeat(256), 514, 1151, 32.4, 178.2],
    ['brace 1024', 'g(() => { x; );\n'.repeat(1024), 2050, 4607, 32.4, 178.2],
    // methods: each damaged method doubled the work of one attempt (5,833,734 steps, 905,020 records scanned per token) until a scope kept
    // its matches from the 8th bar on (recovery-family.ts KEEP_AT): the text is short because the failure is exponential.
    ['methods 14', `{\n${'a(p) { b; }\n'.repeat(14)}z(max;`, 31, 72, 175.3, 4190],
  ],
  html: [
    ['stray', '<div>' + 'x</i>'.repeat(340) + '</div>', 2, 340, 1.42],
    // unclosed 3 -> 2 attempts, 17.06 -> 10.53 (land/recovery-bar-at-failure): the first bar goes to the strict parse's
    // examined extent (token 126) and the first repaired attempt matches; master's first bar was at token 0 (the strict
    // attempt recorded no ordinary failure past it), its second at 124; 2,200 -> 1,358 steps. 11.17 since a list of attributes asks
    // where it ends whether a self-closing end stands there (REC_S_SHUT, two steps a tag).
    ['unclosed', '<main>' + '<b>'.repeat(40) + 'x</main>', 2, 40, 11.17],
    // malformed 14.81 -> 15.51 (the same landing): the same 33 attempts and 200 diagnostics; the first tag's bar is
    // its own failure (bars 5, 6, 15, 16, ..., 156), not a bar at token 0 that repairs nothing first (master: 0, 5, 6, ...,
    // 155), so the 32 bars reach one tag position further and every attempt from the second on carries one bar more: each costs what master's next
    // one cost (attempt 32: 779 steps, master's 747); 14,923 -> 15,629 steps.
    // 200 -> 168 diagnostics, 15.51 -> 25.31 (land/start-tag): the 32 tags that get a bar keep their elements, one diagnostic each, so an
    // attempt interprets their attributes and content and not one `$error`.
    ['malformed', '<div>' + '<a ="1">x</a>'.repeat(100) + '</div>', 33, 168, 25.31],
  ],
};

// SINGLE itself (isSingle), pinned on one-edit inputs whose repair was judged by reading the tree
// (scratch recovery-q measure2.ts), for every runner: [input, SINGLE, why]. typescript: the ten judged
// good are SINGLE and the ten judged bad were not (three of those, repaired since land/recovery-bar-at-failure by
// the one repair a reader expects, are SINGLE now and pinned so); the measure is checked here, not claimed. yaml and
// html: inputs where a reader expects a local repair, pinned at what the engine gives today, so the
// day one improves its pin moves on purpose.
const SINGLE_CASES: Record<string, [string, boolean, string][]> = {
  typescript: [
    ['function g(a b) { return a; }', true, "good: the missing ','"],
    ['function g(a, b { return a; }', true, "good: the missing ')'"],
    ['var o = { a: 1 b: 2 };', true, "good: the missing ','"],
    ['a.b.;\nc();', true, 'good: the missing member name'],
    ['switch (x) { case 1 f(); }', true, "good: the missing ':'"],
    ['interface I { a: number b: string }', true, 'good: the missing separator'],
    ['type T = { a:  };', true, 'good: the missing type'],
    ['enum E { A B }', true, "good: the missing ','"],
    ['x = ;', true, 'good: the missing operand'],
    ['return return;', true, 'good: the extra `return` skipped'],
    ['if (x { y(); } z();', false, "bad: the missing ')', then `{` and `}` skipped as extra; tsc: ')' expected alone"],
    ['f(1 + );', true, "good: the missing operand alone (was a ';' supplied after `f` beside it; the first repair point is now where the strict parse failed)"],
    ['const a = ;', false, 'bad: `const $missing(enum) a $missing({) $missing(})`, `=` skipped: the first branch of an ordered choice that matched with repairs'],
    ['class C { m() { if (a { b(); } } n() {} }', false, "bad: `a $missing(=>) { b(); }` (an arrow), then five more repairs; tsc: ')' expected"],
    ['let a = [1, 2;\nf();', true, "good: the missing ']' alone, tsc's reading (was a label `let:` supplied and `[` skipped)"],
    ['class C { f() { this.x = new A[]; } g() { return 1; } }', false, 'bad: a fallback over the class, its closers then skipped one by one'],
    ['for (let i = 0; i < n i++) {}', false, "bad: `=>` and `>` supplied before the missing ';'"],
    ['let s = `a${x + }b`;', false, 'bad: no repair inside a template hole: five repairs around it'],
    ['bar(a,b\nreturn;', true, "good: the missing ')' alone (was a label `bar:` supplied and `(` skipped; tsc: ',' expected)"],
    // A replacement (`klass` -> `class`): its inverse is two repairs, so it is outside the gate's
    // denominator, but it was one of the ten judged bad.
    ['var class;', false, "bad: a fallback over the statement; tsc: '{' expected"],
  ],
  yaml: [
    ['k: v\n- x\nm: n', false, 'expected local: `- x` is extra; today a trailing `$error` over `- x m: n`'],
    ['a: 1\nb: ]\nc: 3', false, 'expected local: `]` is extra; today a trailing `$error` over `] c: 3`'],
  ],
  html: [
    ['<p>a</p><div <p>b</p>', false, "expected local: the missing '>' of `<div`; today `<div $error(<) Attr(p)>` (the lexer's one tag), `</p>` stray, `</div>` supplied: 3 diagnostics"],
    // The two below are the local repair a reader expects since the tag repairs (the stray end tag one `$error`, the
    // only diagnostic), not SINGLE by the measure: the `$error` holds the end tag's four tokens.
    ['<a href=x>t</b></a><p>c</p>', false, 'local: the stray `</b>` one `$error` (was a fallback over `<a href=x>` and three repairs after it)'],
    ['<div><p>a</p></span></div>', false, 'local: the stray `</span>` one `$error` (was a fallback over `<div>` and four repairs after it)'],
  ],
};

// ── A total lex, where each kind ends (lex-family.ts openForm) ──
// Each input alone and inside a larger valid text, for every runner: a tree; exactly one
// "unterminated <Kind>" diagnostic per unterminated token, its span the token's, which ends where
// its declaration says (a string before the line terminator, a block comment at the end of input;
// an unclosed regex stays the strict lex's division, lex-family.ts openTokens); between them, the
// leaves are the tokens a fresh lex of that text gives. A character no token begins with is a token
// the repairs skip, with its diagnostic. (ASCII inputs: byte offsets are UTF-16 units.)
type LexCase = { src: string; unterm: [number, number][]; skip: [number, number][]; esc: [number, number][]; only: boolean };
const eol = (s: string, a: number): number => { const m = /[\n\r\u2028\u2029]/.exec(s.slice(a)); return m ? a + m.index : s.length; };
// An unterminated token by where it opens ('eol': it ends before the line terminator, 'end': at the
// end of input), or by its span; `esc`, the tokens with an invalid escape ("invalid escape in
// <Kind>"); `only`: the lexer's diagnostics are the text's only ones (the rest parses).
type Open = [string, 'eol' | 'end'] | [number, number];
const lexCase = (src: string, opens: Open[], skip: [number, number][] = [], esc: [number, number][] = [], only = false): LexCase =>
  ({ src, unterm: opens.map((o): [number, number] => { if (typeof o[0] === 'number') return o as [number, number]; const a = src.indexOf(o[0]); return [a, o[1] === 'eol' ? eol(src, a) : src.length]; }), skip, esc, only });
// The lexer's diagnostics of a total lex (no repairs).
const LEX_DIAG = /^(unterminated|invalid escape in) /;
const LEX_TOTAL: LexCase[] = [
  lexCase('"abc', [['"abc', 'eol']]),
  lexCase("'abc\n x", [["'abc", 'eol']]),
  lexCase('/* x', [['/* x', 'end']]),
  lexCase('x = /abc', []),
  lexCase('let y = 1;\nlet a = "abc\nlet b = 2;', [['"abc', 'eol']]),
  lexCase('let y = 1;\n/* x\nlet b = 2;', [['/* x', 'end']]),
  lexCase('let y = 1;\nx = /abc\nlet b = 2;', []),
  lexCase("let a = 'x' + 'abc\nlet c = /re/g; /* a */ /** b", [["'abc", 'eol'], ['/** b', 'end']]),
  lexCase('let a = 1;\n\u0001 let b = 2;', [], [[11, 12]]),
  // A template: an unterminated piece runs to the end of input; an open hole at the end of input is
  // closed by a zero-width tail there (its one diagnostic), after the hole's expression.
  lexCase('`abc', [['`abc', 'end']], [], [], true),
  lexCase('let y = 1;\nx = `abc\nlet b = 2;', [['`abc', 'end']], [], [], true),
  lexCase('let y = 1;\nx = `a ${y} b\nlet b = 2;', [['} b', 'end']], [], [], true),
  lexCase('`a ${x', [[6, 6]], [], [], true),
  lexCase('let y = 1;\nx = `a ${y + 1', [[25, 25]], [], [], true),
  lexCase('let y = 1;\nx = `a ${`b ${y', [[26, 26], [26, 26]], [], [], true),
  // An identifier whose escape spells no IdentifierName: the identifier, with its diagnostic.
  lexCase('let \\u0020x = 1;', [], [], [[4, 11]], true),
  lexCase('let y = 1;\nlet \\u0020x = 1;\nlet b = 2;', [], [], [[15, 22]], true),
];
// An indent grammar's total lex: a character no token begins with is a token of its line like any
// other, so the layout tokens after it are those of the old JS target's recovering lexer (the users' total
// lex before the portable one; these streams are its output). It catches a soft token that is no content
// of its line: the Newline, Indent and Dedent after it move (`@- - x⏎  - x`), and no other check
// compares a total indent stream. ('' : a punctuation token, or the token of no kind.)
const INDENT_LEX_TOTAL: Record<string, [string, [string, number, number][]][]> = {
  yaml: [
    ['@\n-', [['', 0, 1], ['Newline', 2, 2], ['', 2, 3]]],
    ['@- - x\n  - x', [['', 0, 1], ['', 1, 2], ['', 3, 4], ['Plain', 5, 6], ['Indent', 9, 9], ['Plain', 9, 12], ['Dedent', 12, 12]]],
    ['a:\n  @b: 1\n  c: 2', [['Key', 0, 1], ['', 1, 2], ['Indent', 5, 5], ['', 5, 6], ['Key', 6, 7], ['', 7, 8], ['Num', 9, 10], ['Newline', 13, 13], ['Key', 13, 14], ['', 14, 15], ['Num', 16, 17], ['Dedent', 17, 17]]],
    ['- a\n@- b', [['', 0, 1], ['Plain', 2, 3], ['Newline', 4, 4], ['', 4, 5], ['', 5, 6], ['Plain', 7, 8]]],
  ],
};
// ── Templates with invalid escapes (a `cooked` reference's pieces; recovery-family.ts DK_BADESC, a repair record) ──
// Every backslash below begins an invalid escape in an untagged template. For every runner: a tree,
// and no backslash lost silently: each has its diagnostic `invalid escape in Template` at [q, q + 1),
// or lies in a span a diagnostic `unexpected …` skipped. A scope accepts one piece per attempt, so
// more invalid pieces in ONE top-level entry than the attempts allow (RM_MAX_BARS) fall back to a
// skipped span: the counts are printed (docs/TARGETS.md records them).
const tplRuns = (n: number, f: (i: number) => string, sep: string): string => Array.from({ length: n }, (_, i) => f(i)).join(sep);
const TPL_TOTAL: [string, string][] = [
  ['one', 'a = `\\u`;'],
  ['pieces', 'a = `\\u${b}c\\x1${d}\\u{110000}`;'],
  ['probe starts', 'f(`\\u`, [`\\x`]);\n`\\u`;'],
  ['40 in one statement', `x = [${tplRuns(40, () => '`\\u`', ', ')}];`],
  ['40 statements', tplRuns(40, (i) => `a${i} = \`\\u\`;`, '\n')],
  ['40 statements in one function body', `test("x", () => {\n${tplRuns(40, (i) => `  a${i} = \`\\u\`;`, '\n')}\n});\nok();`],
];
function tplTotalClass(c: Case, runners: Runner[]): void {
  for (const r of runners) {
    const got = r.total(TPL_TOTAL.map(([, src]) => src));
    const bad: string[] = [], counts: string[] = [];
    got.forEach((g, i) => {
      const [name, src] = TPL_TOTAL[i]!;
      if (!g.root || g.cst === undefined) { bad.push(`no tree — ${name}`); return; }
      let esc = 0, skipped = 0;
      for (let q = src.indexOf('\\'); q >= 0; q = src.indexOf('\\', q + 1)) {
        if (g.errors.some((e) => e[0] === q && e[1] === q + 1 && e[2] === 'invalid escape in Template')) esc++;
        else if (g.errors.some((e) => e[0] <= q && q < e[1] && e[2].startsWith('unexpected'))) skipped++;
        else bad.push(`the invalid escape at ${q} has no diagnostic — ${name}`);
      }
      counts.push(`${name}: ${esc} escapes${skipped ? `, ${skipped} skipped` : ''}`);
    });
    gate.failures += bad.length;
    for (const b of bad.slice(0, 10)) console.log(`  ${c.grammar}/${r.label}: TEMPLATE ESCAPES ${b}`);
    console.log(`  ${c.grammar}/${r.label}: template escapes ${bad.length ? `${bad.length} MISMATCH` : 'ok'} (${counts.join('; ')})`);
  }
}
function lexTotalClass(c: Case, runners: Runner[], tokenize: (s: string) => Tok[]): void {
  type J = { tokenType?: string; rule?: string; offset: number; end: number; children?: J[] };
  const leavesOf = (n: J, out: [number, number][] = []): [number, number][] => { if (n.children) n.children.forEach((k) => leavesOf(k, out)); else if (n.tokenType !== undefined) out.push([n.offset, n.end]); return out; };
  for (const r of runners) {
    const got = r.total(LEX_TOTAL.map((l) => l.src));
    const bad: string[] = [];
    got.forEach((g, i) => {
      const { src, unterm, skip, esc, only } = LEX_TOTAL[i]!;
      const at = JSON.stringify(src);
      if (!g.root || g.cst === undefined) { bad.push(`no tree — ${at}`); return; }
      const un = g.errors.filter((e) => e[2].startsWith('unterminated ')).map((e): [number, number] => [e[0], e[1]]);
      if (JSON.stringify(un) !== JSON.stringify(unterm)) bad.push(`unterminated tokens ${JSON.stringify(un)}, by their declarations ${JSON.stringify(unterm)} — ${at}`);
      const es = g.errors.filter((e) => e[2].startsWith('invalid escape in ')).map((e): [number, number] => [e[0], e[1]]);
      if (JSON.stringify(es) !== JSON.stringify(esc)) bad.push(`invalid escapes ${JSON.stringify(es)}, expected ${JSON.stringify(esc)} — ${at}`);
      if (only && g.errors.some((e) => !LEX_DIAG.test(e[2]))) bad.push(`repairs beside the lexer's diagnostics: ${JSON.stringify(g.errors)} — ${at}`);
      for (const [a, b] of skip) if (!g.errors.some((e) => e[0] <= a && e[1] >= b && e[2].startsWith('unexpected'))) bad.push(`no diagnostic skips [${a}, ${b}) — ${at}`);
      const leaves = leavesOf(JSON.parse(g.cst) as J);
      // Between the unterminated tokens (and the skipped characters) lies text a fresh lex reads: each
      // leaf there is one of its tokens and each of its tokens is a leaf. With the unterminated spans exact, the
      // input is covered: by those spans, and by stretches of tokens, whitespace and comments.
      const stops = [...unterm, ...skip, ...esc].sort((x, y) => x[0] - y[0]);
      [[0, 0] as [number, number], ...stops].forEach(([, b], k) => {
        const next = k < stops.length ? stops[k]![0] : src.length;
        const fresh = tokenize(src.slice(b, next)).map((t) => JSON.stringify([b + t.offset, b + t.offset + t.text.length]));
        const mine = new Set(leaves.filter(([o]) => o >= b && o < next).map((l) => JSON.stringify(l)));
        const all = new Set(fresh);
        const stray = [...mine].filter((l) => !all.has(l)), lost = fresh.filter((f) => !mine.has(f));
        if (stray.length || lost.length) bad.push(`in [${b}, ${next}): leaves no fresh lex has ${stray.join(' ')}; its tokens no leaf is ${lost.join(' ')} — ${at}`);
      });
    });
    gate.failures += bad.length;
    for (const b of bad.slice(0, 10)) console.log(`  ${c.grammar}/${r.label}: TOTAL LEX ${b}`);
    console.log(`  ${c.grammar}/${r.label}: total lex ${bad.length ? `${bad.length} MISMATCH` : 'ok'} on ${LEX_TOTAL.length} inputs (each kind ends where its declaration says; the rest lexes fresh)`);
  }
}

// Beyond ECMAScript, the grammars whose plan has a recovery encoding of its own (a capped prefix's
// cap on a REC_N_SEQ entry: recovery-family.ts riNudOf), and calc, whose Ident declares a label (a
// missing token is named by it: `expected a name`, recovery-family.ts diagMessage), envspec, a plan
// whose scope is the whole input (recovery-family.ts riUnitOf), envtpl, the same with a template and
// a line comment that can end where a Newline token begins (P10's insertion point,
// recovery-contract.ts), html (a markup container's register: REC_S_MK), and wholeentry / prattentry,
// whose whole-scope entry needs a token (an rd and a Pratt rule: the entry's node holds an extra
// token before it), and indentframe / outline / menu / card / leaf / stage / yaml (an indent lexer: zero-width layout tokens, token flags
// (REC_S_FLAG), state kinds never supplied), and nestedentry (measure, then build), and javascriptreact /
// typescriptreact / tagtokdialect (a container whose names are a rule's: riEndName, with and without slash forms), and xml
// (html's repairs with names compared exactly), on their lists.
const RECOVERY_GRAMMARS = new Set([...ECMASCRIPT, 'cappedcalc', 'calc', 'envtpl', 'envspec', 'html', 'wholeentry', 'prattentry', 'emptyentry', 'emptyrepeat', 'failsempty', 'limits', 'unfinished', 'indentframe', 'outline', 'menu', 'card', 'leaf', 'stage', 'yaml', 'nestedentry', 'vuetpl', 'vuesfc', 'javascriptreact', 'typescriptreact', 'tagtokdialect', 'xml']);
for (const p of await prepareAll(selectedCases((c) => RECOVERY_GRAMMARS.has(c.grammar)))) {
  if (!RECOVERY_GRAMMARS.has(p.c.grammar)) continue;
  const { c, grammar, runners, oracleOut, tokenize } = p;
  // The expected-fail inputs are run whatever the seeded mutants are (a new grammar literal reshuffles them).
  // The total-lex inputs are ECMAScript's; every grammar recovers on them too (in cappedcalc, which has
  // no templates, they are odd token sequences: they found a TS / Go+Rust divergence of its repairs).
  const ecma = c.grammar === 'javascript' || c.grammar === 'typescript';
  await recoveryClass(c, grammar, runners, oracleOut, [...parityCorpus(p).map((i) => i.src), ...c.accept, ...c.reject, ...(c.grammar === 'typescript' ? CURATED_TS : []), ...(RECOVERY_VERDICT_EXPECTED_FAIL[c.grammar] ?? []), ...LEX_TOTAL.map((l) => l.src), ...(RECOVERY_INPUTS[c.grammar] ?? [])], tokenize);
  if (ecma) lexTotalClass(c, runners, tokenize);
  if (ecma) tplTotalClass(c, runners);
  for (const r of runners) if (r.lexTotal) for (const [src, want] of INDENT_LEX_TOTAL[c.grammar] ?? []) {
    const got = r.lexTotal(src)?.map((t) => [t.kind, t.off, t.end]);
    if (JSON.stringify(got) !== JSON.stringify(want)) { gate.failures++; console.log(`  ${c.grammar}/${r.label}: TOTAL LEX ${JSON.stringify(src)} gives ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); }
  }
}

if (SINGLE_WRITE) {
  const out = { ...SINGLE_RECORD, ...singleMeasured };
  writeFileSync(SINGLE_RECORD_FILE, JSON.stringify(Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]])), null, 1) + '\n');
  console.log(`  SINGLE record written: ${Object.entries(singleMeasured).map(([k, v]) => `${k} ${v.length}`).join(', ')}`);
}
finish('total parsing (parseTotal) on the corpus, the lists and the mutation corpus');
