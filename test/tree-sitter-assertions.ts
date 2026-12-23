// tree-sitter-assertions.ts — the zero-width assertions (`not`, `sameLine`, `noCommentBefore`,
// `noMultilineFlowBefore`, `notLeftLeaf`) of every token-stream grammar, and what its generated
// tree-sitter grammar does with each. A CFG has no lookahead: gen-tree-sitter renders an assertion
// exactly only where a rewrite exists (`lowered`) and otherwise drops it to `blank()`. The drop is
// exact when FIRST/FOLLOW prove the assertion always holds where the CFG reaches it (`vacuous`); every
// other class is a place where the generated grammar may accept MORE than the grammar. The ledger
// comes from the generator itself (`generateTreeSitter(...).assertions`, decided beside the
// rendering), so nothing is dropped without a record.
//
// The pinned counts are the record: a change that raises a dropped or inexact count fails; a change that
// lowers one must lower the pinned number in the same commit (the record moves with the generator).
// Exact counts (`lowered`, `vacuous`) are pinned too, so a reclassification is visible.
//   node test/tree-sitter-assertions.ts           check against the pinned counts
//   node test/tree-sitter-assertions.ts --rules   also print the per-rule table
//   node test/tree-sitter-assertions.ts --list    also print every assertion with its class
// With GITHUB_STEP_SUMMARY set, the per-grammar and per-rule tables go to the job summary.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateTreeSitter, EXACT_ASSERTION_CLASSES, type AssertionClass, type AssertionRecord } from '../src/editor/gen-tree-sitter.ts';
import type { Grammar } from '../src/grammar/types.ts';

const CLASSES: AssertionClass[] = ['lowered', 'vacuous', 'reserved-set', 'scanner', 'reserved', 'lookahead1', 'lookahead', 'left-context'];
// Rendered into grammar.js (every other class is dropped to blank()).
const RENDERED: AssertionClass[] = ['lowered', 'reserved-set'];

// Pinned on master 5a6c557 (editor lane, tree-sitter item 1a: the ledger made visible; no rendering change).
// Item 1b: reserved-word guards before the word token render as tree-sitter reserved word sets
// (js / jsx 41 of 43, ts / tsx 63 of 65; the two left are `not("new")` / `not("super")`, sets that
// are no subset of the chain).
// Item 2: the line-end alternatives (`asi()`: its `not(sameLine)` and `not(not("}"))` arms) and the
// `sameLine` items render as zero-width external tokens (planZeroWidth): js 41, jsx 43, ts 131, tsx 133
// lowered (every scanner-class assertion of js / jsx); the 6 `sameLine` left in ts / tsx are the ones
// whose AFTER meets their CONT.
// `new` callees take every MemberExpression form (land/shape-newtarget): NewTarget's identifier arm
// carries the expression NUD's guards (`not('super')`, `not('new')`: reserved +2; the reserved-word
// guard: reserved-set +5, rendered) and its async function arms their `sameLine` (lowered +2); in
// TypeScript a plain decorator is not `@new` (`not('@new')`: lookahead1 +1).
// A class heritage is a LeftHandSideExpression with NewTarget as its base (land/shape-class-heritage):
// the heritage's own reserved-guarded identifier arm is NewTarget's (reserved-set -1); JavaScript's
// six `not('extends')` list guards are gone with its list (lookahead1 -6); in TypeScript one
// `sameLine` moves from lowered to scanner (lowered -1, scanner +1).
// Positive lookaheads render as FIRST-filtered copies (planFirstFilters): TypeScript's `not(not(Decorator))`
// is exact (lookahead1 -1, lowered +1); `export`'s declaration start and the decorated `export default?
// class` render too, but leave out the expression statement's Pratt corner, so they stay inexact.
// The expression identifier refuses every reserved word (land/shape-ident-reserved): the
// `not('super')` / `not('new')` beside its reserved-word guard (Expr and NewTarget) are gone, those
// words now in the guard's set (reserved -4; the set stays rendered).
// JavaScript's phase imports (land/shape-test262-valid): the phase call's `( AssignmentExpression ,opt )` has
// ImportCall's two `not('...')` (lookahead1 +2), and `import source x` / `import defer * as x` bind a
// BindingIdentifier (reserved-set +2). A LegacyNumber is a MemberName but no member start (`memberStart`, shared
// with TypeScript; in a class, strict code, it is an early error anyway), so ClassMember's two member-start
// lookaheads are no longer vacuous (vacuous -2, lookahead1 +2).
// A negative lookahead at an alternative's start renders as a zero-width start marker before the
// other alternatives that can start as it excludes (planStartMarkers: the expression statement's,
// the concise body's, the for heads', TypeScript's `constructor` member and module reference string):
// js / jsx lowered +10 (lookahead1 -6, lookahead -4), ts / tsx lowered +12 (lookahead1 -8, lookahead -4).
// `[no LineTerminator here]` after `yield` (both arms) and in the `using` / `await using` declarations
// (the statement's, and the for heads' ForDeclaration, used by `for` and `for await`): each a `sameLine`
// tree-sitter does not express: js / jsx lowered +8, ts / tsx lowered +10 (TypeScript's decorated
// declaration has its own `using` arm).
// Decorators (land/grammar-decorators): a `@` that trivia separates from its name takes a reserved-guarded
// name (`@ a`; JavaScript an IdentifierReference, TypeScript not a reserved word): reserved-set +1 in each.
// Statement / Declaration split (land/grammar-statement-declaration): `export` reads the declaring
// productions themselves, so their assertions get a second site (the `asi()` arms and `sameLine`s:
// lowered +3 js / jsx, +6 ts / tsx; TypeScript's `using` guard `not('[' | '{')`: lookahead1 +1) and
// the `not(not(declaration word))` before a Stmt leaves (lookahead1 -1 js / jsx, lookahead -1 ts /
// tsx). JavaScript's Statement holds the plain FunctionDeclaration of an `if` clause (Annex B) and
// of a LabelledItem: three copies of the function name's reserved-word guard (reserved-set +3). Its
// expression statement's `not('{' | 'function' | 'class' | '@' | Decorator)` is no longer beside
// the declarations (they are Stmt's, one rule up): start markers do not reach it, lookahead1 +1
// (owed to the tree-sitter lane: plan the marker across a rule that is an alternative of another).
// TypeScript's TypeMember: the named-member alternative starts with `not(['new', alt('(', '<')])` (`new (` / `new <`
// is a construct signature, as in tsc): one more dropped lookahead in ts / tsx (lookahead 64 -> 65); the generated
// grammar.js is unchanged.
// TypeScript's conditional type takes `sameLine` before `extends` (land/ts-extends-same-line): a new
// assertion tree-sitter does not express (its marker would preempt `extends` of `<T extends U>`'s type
// parameter, planZeroWidth's RIVAL): scanner +1 in ts / tsx, dropped; the generated grammars unchanged.
// TypeScript's type operators (land/ts-operator-words): the operand of `keyof` / `readonly` / `unique` begins no `|` / `&`
// (`not('|' | '&')`, as the intersection's constituents): three more dropped one-token lookaheads in ts / tsx
// (lookahead1 81 -> 84); the operator words' guard on the type name sits on the parser side of its treeSitterRelax.
// The generated grammar.js is unchanged.
// JavaScript's binding rest element is last (land/test262-rest-element-shape): the rest arms of Param,
// ArrayBindingElement and BindingProperty end with `not(',')`, three dropped one-token lookaheads in js / jsx
// (lookahead1 15 -> 18): tree-sitter's grammars keep accepting `(...a, b)`, `[...a, b]`, `{...a, b}`.
// A spread is an argument or array element only (land/spread-positions, SpreadElement): ImportCall's
// `not('...')` guards, which refused the expression-level spread, are gone (four sites, the call and the
// phase call: lookahead1 -4 in js / jsx: 20 -> 16 with the for-in head guards below).
// A for-in / for-of head's binding has no initializer (land/test262-for-in-of-initializer): JavaScript's ForBinding
// ends its initializer with `&(',' | ';')` and Annex B's `var x = 1 in` branch starts its binding with
// `not('[' | '{')`, two dropped one-token lookaheads in js / jsx (lookahead1 18 -> 20): tree-sitter's grammars keep
// accepting `for (let x = 1 of y)`.
// JavaScript's restricted forms (land/test262-using-accessor-linebreak): `throw`, the arrows' `=>` and the
// object-literal async method gain `sameLine` (lowered 64 -> 71 js, 66 -> 73 jsx; the async arrow's marker
// after `async` is not rendered, treeSitterRelax); TypeScript's bare async arrow one (lowered +1 ts / tsx); a `using` binding is a BindingIdentifier (reserved-set
// +1 js / jsx); a setter's parameter is no rest (`not('...')` in Prop and ClassMember) and a class member's
// `get` / `set` are two member words with a follower test each (lookahead1 +3 js / jsx): tree-sitter's
// grammars keep accepting `set a(...p) {}`.
// A reserved word is no Decorator token (land/lexer-word-set-lookahead): TypeScript's `not('@new')` and its
// `'@new'` arm are gone (lookahead1 -1 ts / tsx); the `@ word` head's guard on `super` / `import` and the
// tail each needs (`not(alt(['super', not(alt('(', '.'))], ['import', not(…)]))`) reads past one token
// (lookahead +1); and the three `not(not('@' | Decorator | …))` follower tests after a decorator run are
// vacuous now that no decorator begins with `@new` (lookahead1 -3, vacuous +3 ts / tsx).
// A TypeScript decorator is `@` and tsc's LeftHandSideExpression in a [Decorator] context: the `@ word` head's
// reserved-word guard (reserved-set -1) and its `super` / `import` guard (lookahead -1) go; the head's one-token
// test that no unary operator or `<` begins it comes (lookahead1 +1 ts / tsx). Its `await` name head (`@await!.x`
// outside [Await]) is `@`, the word as a lookahead (lowered +1) and the context-word guard (reserved-set +1).
// TypeScript's declaration words (land/tsc-declaration-words): `declare` prefixes a statement only when `var`, `let`,
// `const` or a using declaration follows, one dropped lookahead (lookahead 65 -> 66 ts / tsx): tree-sitter's grammars keep
// reading `declare` before any statement as a prefix, and a lone `declare` is not theirs (treeSitterRelax). Exact ones: the
// `asi()` of `module "x"` (lowered +2) and the string it starts with (vacuous +1).
// The arms of the lone `declare` and of `global { }` without `declare` stand in a treeSitterRelax each, behind a look at their
// first word that the parsers' statement dispatch reads (`not(not('declare'))`, `not(not('global'))`): two dropped one-token
// lookaheads (lookahead1 81 -> 83 ts / tsx), whose arms repeat what grammar.js has already.
// The JSX names of a namespace's local part and of a member carry their own hyphens (`a:b-c`, `a.b-c`), each with
// `sameLine`, and stand twice, after a plain first word and after a hyphenated one: lowered +6 jsx / tsx. `declare` before a declaration that is not `global`:
// no declaration of the tree-sitter grammar begins with `global` (the relaxation of that arm), so the test is vacuous (+1 ts / tsx).
// YAML's node of several plain lines (Node twice, IndentedValueNode) has a `noCommentBefore` before each further line: scanner +3, dropped;
// tree-sitter's grammar reads a line after a comment as more of the scalar there, as in the folds it had.
const PINNED: Record<string, Partial<Record<AssertionClass, number>>> = {
  javascript:      { lowered: 71,  vacuous: 4,  'reserved-set': 52, scanner: 0,  reserved: 0, lookahead1: 21, lookahead: 4 },
  typescript:      { lowered: 165, vacuous: 65, 'reserved-set': 68, scanner: 10, reserved: 0, lookahead1: 83, lookahead: 66, 'left-context': 2 },
  javascriptreact: { lowered: 79,  vacuous: 4,  'reserved-set': 52, scanner: 0,  reserved: 0, lookahead1: 21, lookahead: 4 },
  // (lookahead: two more than typescript's, the arrow arms' `not(<Name>)`, jsx.ts noLoneName)
  typescriptreact: { lowered: 173, vacuous: 65, 'reserved-set': 68, scanner: 10, reserved: 0, lookahead1: 83, lookahead: 68, 'left-context': 2 },
  yaml:            { lowered: 1,  scanner: 19, lookahead1: 6 },
};

const count = (rs: AssertionRecord[]) => {
  const out: Partial<Record<AssertionClass, number>> = {};
  for (const r of rs) out[r.cls] = (out[r.cls] ?? 0) + 1;
  return out;
};
const dropped = (c: Partial<Record<AssertionClass, number>>) => CLASSES.filter(k => !RENDERED.includes(k)).reduce((s, k) => s + (c[k] ?? 0), 0);
const inexact = (c: Partial<Record<AssertionClass, number>>) =>
  CLASSES.filter(k => !EXACT_ASSERTION_CLASSES.includes(k)).reduce((s, k) => s + (c[k] ?? 0), 0);

const showRules = process.argv.includes('--rules');
const showList = process.argv.includes('--list');
const summary: string[] = ['### tree-sitter: zero-width assertions per grammar', '',
  '`lowered` and `reserved-set` are rendered; `lowered` and `vacuous` are exact. Every other class is dropped and the generated grammar may accept more than the grammar (the class names the lowering that would make it exact); `reserved-set` is exact except in parse states shared with a less reserved word position. Gate: `test/tree-sitter-assertions.ts`.', '',
  `| grammar | ${CLASSES.join(' | ')} | dropped | inexact |`, `|---|${CLASSES.map(() => '---:').join('|')}|---:|---:|`];
const perRule: string[] = [];
let bad = 0;
for (const [name, pinned] of Object.entries(PINNED)) {
  const grammar = (await import(resolve(`${name}.ts`))).default as Grammar;
  const records = generateTreeSitter(grammar, name).assertions;
  const got = count(records);
  const diffs = CLASSES.filter(k => (got[k] ?? 0) !== (pinned[k] ?? 0));
  const ok = diffs.length === 0;
  if (!ok) bad++;
  const fmt = (c: Partial<Record<AssertionClass, number>>) => CLASSES.map(k => `${k} ${c[k] ?? 0}`).join(', ');
  console.log(`${ok ? '✓' : '✗'} ${name}: ${records.length} assertion(s), ${dropped(got)} dropped, ${inexact(got)} inexact (${fmt(got)})`);
  if (!ok) {
    const rose = inexact(got) > inexact(pinned) || dropped(got) > dropped(pinned) || diffs.some(k => !EXACT_ASSERTION_CLASSES.includes(k) && !RENDERED.includes(k) && (got[k] ?? 0) > (pinned[k] ?? 0));
    console.log(`    pinned: ${fmt(pinned)}${rose ? ' (a change ADDED inexact drops)' : ' (update the pinned counts)'}`);
  }
  if (showList) for (const r of [...records].sort((a, b) => CLASSES.indexOf(a.cls) - CLASSES.indexOf(b.cls))) console.log(`    ${r.cls.padEnd(12)} ${r.rule}: ${r.text}`);
  summary.push(`| ${name} | ${CLASSES.map(k => got[k] ?? 0).join(' | ')} | ${dropped(got)} | ${inexact(got)} |`);
  const byRule = new Map<string, AssertionRecord[]>();
  for (const r of records) { const k = `${r.rule} (${r.kind})`; if (!byRule.has(k)) byRule.set(k, []); byRule.get(k)!.push(r); }
  const rows = [...byRule].map(([k, rs]) => ({ k, c: count(rs) })).sort((a, b) => inexact(b.c) - inexact(a.c) || a.k.localeCompare(b.k));
  perRule.push('', `<details><summary>${name}: per rule</summary>`, '', `| rule (assertion) | ${CLASSES.join(' | ')} |`, `|---|${CLASSES.map(() => '---:').join('|')}|`);
  for (const { k, c } of rows) {
    perRule.push(`| ${k} | ${CLASSES.map(x => c[x] ?? 0).join(' | ')} |`);
    if (showRules) console.log(`    ${k}: ${CLASSES.filter(x => c[x]).map(x => `${x} ${c[x]}`).join(', ')}`);
  }
  perRule.push('', '</details>');
}
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [...summary, ...perRule, ''].join('\n') + '\n');
console.log(bad ? `\n${bad} grammar(s) differ from the pinned record` : '\nassertion ledger matches the record ✓');
if (bad) process.exit(1);
