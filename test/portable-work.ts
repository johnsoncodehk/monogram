// Gate: the WORK a portable parser does per token does not grow with nesting depth.
//
// The portable parsers choose a rule's alternative by longest match: every candidate its Guard
// admits is tried, and one that matches without ending past the best so far is thrown away. When
// two candidates of one list both parse the same construct in full, that construct is parsed
// twice — and when it nests in itself, every level doubles the work again (2^depth). Parity
// cannot see this (the tree is the same); a wall-clock check on a shared runner cannot hold a
// bound. A work count can: it is deterministic and the same number in every target.
//
// The count is taken through the public Builder API of each emitted parser (TS `parseWith`, Go
// `ParseWith`, Rust `parse_with`) with a builder that forwards to the CST builder and counts the
// nodes it is asked to build — nodes of attempts that lose included. It is taken for the
// typescript grammar, the javascript grammar and yaml, each with its own constructs (the
// javascript list has no type syntax), and for unclosed texts (UNCLOSED) in those and a tag-name
// fixture. Per construct, the input is one statement nested in the construct 1 and DEEP times:
//   • nodes built per token at depth DEEP is at most GROWTH × the same at depth 1;
//   • every target reports the same token and node counts.
// A construct in KNOWN_GROWTH is still run: it is an existing site that grows, listed with the
// two candidates that parse it, and the gate fails when it stops growing until its entry is
// removed. Missing go / rustc → logged + skipped.
//
//   node test/portable-work.ts
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emitParser } from '../src/targets/target.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { exactPlace } from '../src/grammar/grammar-analysis.ts';
import { portableIR } from '../src/ir/parser-ir.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { goTarget } from '../src/targets/target-go.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { scratchDir } from './scratch.ts';
import { cachedGoBuild, cachedRustc, RUSTC_LINTS } from './build-cache.ts';

const DEEP = 8, GROWTH = 2;

const stmt = 'const v = f(1, [a, b], { k: 2 });';
const nest = (d: number, open: (i: number) => string, close: string, inner = stmt): string => {
  let s = inner;
  for (let i = 0; i < d; i++) s = `${open(i)}\n${s}\n${close}`;
  return s + '\n';
};
// JavaScript's module items stand only at the top level (16.2 ModuleItem), so an exported construct
// nests as itself below its outermost level: `e` is `'export '` there and `''` below.
const nestExported = (d: number, open: (i: number, e: string) => string, close: string): string => nest(d, (i) => open(i, i === d - 1 ? 'export ' : ''), close);
const wrap = (d: number, open: string, close: string, inner: string): string => `${open.repeat(d)}${inner}${close.repeat(d)}`;
const TS_CONSTRUCTS: Record<string, (d: number) => string> = {
  'export namespace': (d) => nest(d, (i) => `export namespace N${i} {`, '}'),
  'namespace': (d) => nest(d, (i) => `namespace N${i} {`, '}'),
  'module': (d) => nest(d, (i) => `module M${i} {`, '}'),
  'declare namespace': (d) => 'declare ' + nest(d, (i) => `namespace N${i} {`, '}', 'const v: number;'),
  'export function': (d) => nest(d, (i) => `export function f${i}() {`, '}'),
  'export async function': (d) => nest(d, (i) => `export async function f${i}() {`, '}'),
  'function declaration': (d) => nest(d, (i) => `function f${i}(a: number) {`, '}'),
  'async function': (d) => nest(d, (i) => `async function f${i}() {`, '}'),
  'function expression': (d) => nest(d, (i) => `const g${i} = function () {`, '};'),
  'arrow function, block body': (d) => nest(d, (i) => `const g${i} = (a, b) => {`, '};'),
  'arrow function, expression body': (d) => `const z = ${'(a) => '.repeat(d)}1;\n`,
  'callback argument': (d) => nest(d, (i) => `f${i}(() => {`, '});'),
  'class method': (d) => nest(d, (i) => `class C${i} { m${i}() {`, '} }'),
  'class static method': (d) => nest(d, (i) => `class C${i} { static m${i}() {`, '} }'),
  'class modified method': (d) => nest(d, (i) => `class C${i} { public async m${i}(): void {`, '} }'),
  'class accessor': (d) => nest(d, (i) => `class C${i} { get m${i}() {`, '} }'),
  'class field': (d) => nest(d, (i) => `class C${i} { m${i} = () => {`, '} }'),
  'class constructor': (d) => nest(d, (i) => `class C${i} { constructor() {`, '} }'),
  'class expression': (d) => nest(d, (i) => `const K${i} = class { m${i}() {`, '} };'),
  'export class': (d) => nest(d, (i) => `export class C${i} { m${i}() {`, '} }'),
  'abstract class': (d) => nest(d, (i) => `abstract class C${i} { m${i}() {`, '} }'),
  'export abstract class': (d) => nest(d, (i) => `export abstract class C${i} { m${i}() {`, '} }'),
  'decorated class': (d) => nest(d, (i) => `@dec class C${i} { @dec m${i}() {`, '} }'),
  'decorated abstract class': (d) => nest(d, (i) => `@dec abstract class C${i} { m${i}() {`, '} }'),
  'decorated export class': (d) => nest(d, (i) => `@dec export class C${i} { m${i}() {`, '} }'),
  'export decorated class': (d) => nest(d, (i) => `export @dec class C${i} { m${i}() {`, '} }'),
  'object method': (d) => nest(d, (i) => `const o${i} = { m${i}() {`, '} };'),
  'object accessor': (d) => nest(d, (i) => `const o${i} = { get m${i}() {`, '} };'),
  'object property function': (d) => nest(d, (i) => `const o${i} = { m${i}: function () {`, '} };'),
  'object property arrow': (d) => nest(d, (i) => `const o${i} = { m${i}: () => {`, '} };'),
  'object literal': (d) => `const o = ${wrap(d, '{ a: ', ' }', '1')};\n`,
  'object computed key': (d) => `const o = ${wrap(d, '{ [k]: ', ' }', '1')};\n`,
  'object modified async method': (d) => nest(d, (i) => `const o${i} = { public static async m${i}() {`, '} };'),
  'array literal': (d) => `const o = ${wrap(d, '[', ']', '1')};\n`,
  'array of objects': (d) => `const o = ${wrap(d, '[{ a: ', ' }]', '1')};\n`,
  // Lists: each kind nested in itself, with its last element right before the close (where an
  // element parsed by a repetition that then wants a separator would be parsed again).
  'array, last of two': (d) => `const o = ${wrap(d, '[0, ', ']', '1')};\n`,
  'array, trailing comma': (d) => `const o = ${wrap(d, '[', ',]', '1')};\n`,
  'array, elisions': (d) => `const o = ${wrap(d, '[, ', ', ,]', '1')};\n`,
  'array, spread': (d) => `const o = ${wrap(d, '[0, ...', ']', 'x')};\n`,
  'array destructuring assignment': (d) => `${wrap(d, '[', ']', 'a')} = x;\n`,
  'array binding pattern': (d) => `const ${wrap(d, '[b, ', ']', 'a')} = x;\n`,
  'var array binding pattern': (d) => `var ${wrap(d, '[b, ', ']', 'a')} = x;\n`,
  'arrow array parameter': (d) => `const f = (${wrap(d, '[', ']', 'a')}) => 1;\n`,
  'arrow default parameter': (d) => `const f = ${wrap(d, '(a = ', ') => 1', '1')};\n`,
  // A parenthesized expression that is not an arrow's parameter list: the arrow arm is refused at
  // its `(` (the token after the matching `)` begins no arrow), so the contents are parsed once.
  'assignment in parentheses': (d) => `E = ${wrap(d, '(E = ', ')', 'E')};\n`,
  'object default in parentheses': (d) => `x = ${wrap(d, '({a = ', '} = o)', '1')};\n`,
  'array default in parentheses': (d) => `x = ${wrap(d, '([a = ', '] = o)', '1')};\n`,
  'call of async': (d) => `x = ${wrap(d, 'async(a = ', ')', '1')};\n`,
  'angle-bracket assertion of an assignment': (d) => `x = ${wrap(d, '<T>(a = ', ')', '1')};\n`,
  'object pattern': (d) => `const ${wrap(d, '{ b, a: ', ' }', 'a')} = x;\n`,
  'call, last of two': (d) => `${wrap(d, 'f(0, ', ')', '1')};\n`,
  'call, trailing comma': (d) => `${wrap(d, 'f(', ',)', '1')};\n`,
  'parentheses': (d) => `const o = ${wrap(d, '(', ')', '1')};\n`,
  'call arguments': (d) => `${wrap(d, 'f(', ')', '1')};\n`,
  'generic call': (d) => `${wrap(d, 'f<T>(', ')', '1')};\n`,
  'new expression': (d) => `const o = ${wrap(d, 'new A(', ')', '1')};\n`,
  'conditional expression': (d) => `const o = ${wrap(d, 'a ? ', ' : 2', '1')};\n`,
  'as expression': (d) => `const o = ${wrap(d, '(', ' as any)', '1')};\n`,
  'angle-bracket assertion': (d) => `const o = ${wrap(d, '<any>(', ')', '1')};\n`,
  'template literal': (d) => `const o = ${wrap(d, '`a${', '}`', '1')};\n`,
  'block': (d) => nest(d, () => '{', '}'),
  'if': (d) => nest(d, () => 'if (a) {', '}'),
  'if else': (d) => nest(d, () => 'if (a) { b(); } else {', '}'),
  'for': (d) => nest(d, () => 'for (let i = 0; i < n; i++) {', '}'),
  'for of': (d) => nest(d, () => 'for (const x of xs) {', '}'),
  'while': (d) => nest(d, () => 'while (a) {', '}'),
  'try': (d) => nest(d, () => 'try {', '} catch (e) { g(); }'),
  'switch': (d) => nest(d, () => 'switch (a) { case 1: {', '} }'),
  'labelled block': (d) => nest(d, (i) => `l${i}: {`, '}'),
  'type literal': (d) => `type T = ${wrap(d, '{ a: ', ' }', 'number')};\n`,
  'type arguments': (d) => `type T = ${wrap(d, 'A<', '>', 'number')};\n`,
  'tuple type': (d) => `type T = ${wrap(d, '[', ']', 'number')};\n`,
  'tuple, last of two': (d) => `type T = ${wrap(d, '[0, ', ']', 'number')};\n`,
  'named tuple': (d) => `type T = ${wrap(d, '[a?: ', ']', 'number')};\n`,
  'rest tuple': (d) => `type T = ${wrap(d, '[0, ...', ']', 'number')};\n`,
  'type arguments, last of two': (d) => `type T = ${wrap(d, 'A<0, ', '>', 'number')};\n`,
  'union, leading pipe': (d) => `type T = ${wrap(d, '| (', ')', 'number')};\n`,
  'function type': (d) => `type T = ${wrap(d, '(a: ', ') => void', 'number')};\n`,
  'conditional type': (d) => `type T = ${wrap(d, 'A extends B ? ', ' : 2', '1')};\n`,
};

// EXPECTED-FAIL: constructs whose work per token grows with depth today, each with the candidates
// that parse it more than once. Each is owed its own change (a grammar decision, or an engine
// mechanism that shares a sub-parse between candidates).
// The engine's mechanism for two candidates of one longest match that parse one rule at one
// position is RECOGNIZE, THEN BUILD (parser-ir.ts markPicks: yaml's nested flow collections). It
// covers an alternation only where recognizing builds nothing, so the family it leaves is the
// alternations whose candidates reach a Pratt rule (python's nested `try`, its Block reaches
// Expression, once python is portable). A Pratt rule has no form that recognizes without building
// (parser-ir.ts "Forms"), so recognize-then-build there would parse every winner twice on ordinary
// input. At a bracket the BRACKET CHECK (parser-ir.ts) decides instead: the arrow arm is refused
// where the token after the matching `)` begins no arrow's rest, and the parenthesized arm is not
// tried where the arrow already ended past it, so `(a = (a = 1) => 1) => 1` and `E = (E = …)` are
// parsed once per level. It cannot refuse where the token after `)` may begin the arrow's rest.
// Where the token after `)` may begin the arrow's rest (`c ? (a = …) : 1`, the `:` may begin its
// return type), both arms parse the contents; and a candidate that fails deep inside (a decorated
// class expression, a computed key `{ [ … ]: 1 }` read first as a pattern, `a < (…)` read first as
// type arguments) was parsed again at each level by the candidates around it. The FAILURE MEMO
// (candmemo-family.ts) keeps a candidate's failure at its start for the rest of the parse, so a
// candidate that failed there is not run again: per level the work is linear in the depth, and
// these are measured as the re-bind chains below (MEMO_CHAINS).
// A chain of re-bind leds (parser-ir.ts PrattRule.ledRebind, rebind-family.ts rbLed) whose greedy
// operand swallows the rest of the chain and fails at its L2: the re-bind's scan retries the
// operand capped, and the first, greedy parse of each level is kept (rbLed's memo) so that no level
// parses the rest of the chain again: n^2 work for n levels, where re-parsing it cost 3^n. Work per
// token is then linear in the depth: these are measured at CHAIN_DEPTH and twice that, against
// CHAIN_GROWTH (a quadratic doubles, an exponential multiplies by thousands).
// The failure memo's families (the paragraph before the re-bind's), in both ECMAScript grammars: each was exponential before it.
const MEMO_CHAINS: Record<string, (d: number) => string> = {
  'conditional with a parenthesized consequent': (d) => `x = ${wrap(d, 'c ? (a = ', ') : 1', 'a')};\n`,
  'decorated class expression': (d) => `x = ${wrap(d, '@d(', ') class {}', 'a')};\n`,
  'computed key': (d) => `x = ${wrap(d, '{ [', ']: 1 }', 'a')};\n`,
  'computed method key': (d) => `x = ${wrap(d, '{ [', ']() {} }', 'a')};\n`,
  'computed key in a destructuring assignment': (d) => `x = ${wrap(d, '({ [', ']: x } = o)', 'a')};\n`,
  'computed key in a for-of head': (d) => `for ({ [${wrap(d - 1, '({ [', ']: x } = o)', 'a')}]: x } of y);\n`,
};
const TS_MEMO_CHAINS: Record<string, (d: number) => string> = {
  ...MEMO_CHAINS,
  // Type arguments that MATCH and fail behind their last token, read by every reader of the `<` (two leds, the comparison; after `new` and
  // `extends` also the tagged template's): 3 to 4 times per level where the leds are no sites (parser-ir.ts THE RULE: a rival).
  'less-than before an object with a computed key': (d) => `x = ${wrap(d, '{ [a < ', ']: 1 }', 'q')};\n`,
  'less-than before an accessor': (d) => `x = ${wrap(d, 'a < { get a() { ', ' } }', '')};\n`,
  'less-than after new': (d) => `x = new ${wrap(d, 'a < { [new ', ']: 1 }', 'q')};\n`,
  'less-than after typeof in type arguments': (d) => `x = ${wrap(d, 'a < typeof b < { [', ']: 1 } >', 'q')};\n`,
  'type arguments of a base class': (d) => `x = ${wrap(d, 'class extends a<{ [', ']: 1 }> {}', 'q')};\n`,
  'less-than before a parenthesized array pattern': (d) => `x = ${wrap(d, 'a < ([a = ', '] = o)', 'a')};\n`,
};
const CHAIN_DEPTH = 4, CHAIN_GROWTH = 2.5;
// A chain whose total work is cubic in the depth, not quadratic: its bound is the cubic law's,
// work per token ×4 when the depth doubles (master's exponential re-parse measured ×8.70 here).
// Why cubic: the memo keeps a failure only as a fact at the nesting budget it ended with or more
// (candmemo.algo.ts), since a candidate's outcome depends on the levels left under the nesting
// limit. In this TypeScript chain the `(a = …)` candidate is re-tried one level deeper than where
// its failure was kept, so the kept failure does not answer and the candidate runs again. Exact
// tracking (keep the deepest level the candidate reached, its dip, and answer wherever that dip
// still fits) brings it back to quadratic; it is owed. The gate is here to catch exponential
// growth, which this bound still does.
const CUBIC_CHAIN_GROWTH = 4;
const TS_CHAIN_BOUND: Record<string, number> = { 'conditional with a parenthesized consequent': CUBIC_CHAIN_GROWTH };
const TS_CHAINS: Record<string, (d: number) => string> = {
  'conditional types, infer with a constraint': (d) => `type T = ${'A extends infer X extends number ? X : '.repeat(d)}never;\n`,
  'conditional, arrow function with a return type': (d) => `x = ${'c ? (a) : x => '.repeat(d)}1;\n`,
  ...TS_MEMO_CHAINS,
};
const TS_KNOWN_GROWTH: Record<string, string> = {};

// Unclosed texts: `<open>` repeated and never closed, what an editor holds while the text is typed. The
// innermost construct fails at the end of input, and every level's failure was found again by each
// candidate around it: work doubled per level. The failure memo (candmemo-family.ts) keeps one
// attempt on every cycle where that can happen (parser-ir.ts planFailMemo), so the nodes built grow no faster than the square of the depth. Counted on the rejected parse
// at UNCLOSED_DEPTH and twice that, in total nodes (not per token: a text may end in a lex error).
// Each row is a place the memo must cover, or a part of its key, alone: an optional or repeated body
// (`await(`); a statement's committed alternative (`declare module`); a template and its hole (`` new a`x${ ``); a slash
// read in two forms, so the log of demands (`{} / (`); an open element, so the element register (`<ul><li>`).
const UNCLOSED: Record<string, [prefix: string, open: string]> = {
  'await call': ['x = ', 'await('],
  'template after new': ['x = ', 'new a`x${'],
  'division after an object literal': ['x = ', '{} / (1) + {} / ('],
};
const TS_UNCLOSED: typeof UNCLOSED = { ...UNCLOSED, 'type arguments': ['x = ', 'f<T>('], 'ambient module': ['', 'declare module "m" {'] };
const UNCLOSED_DEPTH = 8, UNCLOSED_GROWTH = 4.5;   // (the square of the depth is x4; without the memo's sites x254)

// The javascript grammar's constructs: what is JavaScript (no type syntax), each nested in itself.
// An `export` or a decorator nests too: the grammar reads a declaration in a function body as in a
// module, so nesting is what shows a declaration parsed twice.
const JS_CONSTRUCTS: Record<string, (d: number) => string> = {
  'function declaration': (d) => nest(d, (i) => `function f${i}(a, b) {`, '}'),
  'async function': (d) => nest(d, (i) => `async function f${i}() {`, '}'),
  'generator function': (d) => nest(d, (i) => `function* f${i}() {`, '}'),
  'async generator function': (d) => nest(d, (i) => `async function* f${i}() {`, '}'),
  'function expression': (d) => nest(d, (i) => `const g${i} = function () {`, '};'),
  'named function expression': (d) => nest(d, (i) => `const g${i} = function h${i}() {`, '};'),
  'generator expression': (d) => nest(d, (i) => `const g${i} = function* () {`, '};'),
  'immediately invoked function': (d) => nest(d, () => '(function () {', '})();'),
  'arrow function, block body': (d) => nest(d, (i) => `const g${i} = (a, b) => {`, '};'),
  'arrow function, expression body': (d) => `const z = ${'(a) => '.repeat(d)}1;\n`,
  'async arrow function': (d) => nest(d, (i) => `const g${i} = async (a) => {`, '};'),
  'callback argument': (d) => nest(d, (i) => `f${i}(() => {`, '});'),
  'class method': (d) => nest(d, (i) => `class C${i} { m${i}() {`, '} }'),
  'class static method': (d) => nest(d, (i) => `class C${i} { static m${i}() {`, '} }'),
  'class async method': (d) => nest(d, (i) => `class C${i} { async m${i}() {`, '} }'),
  'class static async method': (d) => nest(d, (i) => `class C${i} { static async m${i}() {`, '} }'),
  'class generator method': (d) => nest(d, (i) => `class C${i} { *m${i}() {`, '} }'),
  'class async generator method': (d) => nest(d, (i) => `class C${i} { async *m${i}() {`, '} }'),
  'class accessor': (d) => nest(d, (i) => `class C${i} { get m${i}() {`, '} }'),
  'class setter': (d) => nest(d, (i) => `class C${i} { set m${i}(v) {`, '} }'),
  'class private method': (d) => nest(d, (i) => `class C${i} { #m${i}() {`, '} }'),
  'class computed method': (d) => nest(d, (i) => `class C${i} { [k${i}]() {`, '} }'),
  'class field': (d) => nest(d, (i) => `class C${i} { m${i} = () => {`, '} }'),
  'class static field': (d) => nest(d, (i) => `class C${i} { static m${i} = () => {`, '} }'),
  'class private field': (d) => nest(d, (i) => `class C${i} { #m${i} = () => {`, '} }'),
  'class static block': (d) => nest(d, (i) => `class C${i} { static {`, '} }'),
  'class constructor': (d) => nest(d, (i) => `class C${i} { constructor() {`, '} }'),
  'class extends': (d) => nest(d, (i) => `class C${i} extends B { constructor() { super();`, '} }'),
  'class expression': (d) => nest(d, (i) => `const K${i} = class { m${i}() {`, '} };'),
  'named class expression': (d) => nest(d, (i) => `const K${i} = class C${i} { m${i}() {`, '} };'),
  'decorated class': (d) => nest(d, (i) => `@dec class C${i} { @dec m${i}() {`, '} }'),
  'decorated class, called decorator': (d) => nest(d, (i) => `@dec(1) class C${i} { m${i}() {`, '} }'),
  'decorated method': (d) => nest(d, (i) => `class C${i} { @dec m${i}() {`, '} }'),
  'decorated field': (d) => nest(d, (i) => `class C${i} { @dec m${i} = () => {`, '} }'),
  'decorated class expression': (d) => nest(d, (i) => `const K${i} = @dec class { m${i}() {`, '} };'),
  'decorated export class': (d) => nestExported(d, (i, e) => `@dec ${e}class C${i} { m${i}() {`, '} }'),
  'export decorated class': (d) => nestExported(d, (i, e) => `${e}@dec class C${i} { m${i}() {`, '} }'),
  'export default decorated class': (d) => nestExported(d, (i, e) => `${e && 'export default '}@dec class C${i} { m${i}() {`, '} }'),
  'decorated export default class': (d) => nestExported(d, (i, e) => `@dec ${e && 'export default '}class C${i} { m${i}() {`, '} }'),
  'export class': (d) => nestExported(d, (i, e) => `${e}class C${i} { m${i}() {`, '} }'),
  'export default class': (d) => nestExported(d, (i, e) => `${e && 'export default '}class C${i} { m${i}() {`, '} }'),
  'export function': (d) => nestExported(d, (i, e) => `${e}function f${i}() {`, '}'),
  'export async function': (d) => nestExported(d, (i, e) => `${e}async function f${i}() {`, '}'),
  'export default function': (d) => nestExported(d, (i, e) => `${e && 'export default '}function f${i}() {`, '}'),
  'export const': (d) => nestExported(d, (i, e) => `${e}const g${i} = () => {`, '};'),
  'object method': (d) => nest(d, (i) => `const o${i} = { m${i}() {`, '} };'),
  'object async method': (d) => nest(d, (i) => `const o${i} = { async m${i}() {`, '} };'),
  'object generator method': (d) => nest(d, (i) => `const o${i} = { *m${i}() {`, '} };'),
  'object accessor': (d) => nest(d, (i) => `const o${i} = { get m${i}() {`, '} };'),
  'object computed method': (d) => nest(d, (i) => `const o${i} = { [k${i}]() {`, '} };'),
  'object property function': (d) => nest(d, (i) => `const o${i} = { m${i}: function () {`, '} };'),
  'object property arrow': (d) => nest(d, (i) => `const o${i} = { m${i}: () => {`, '} };'),
  'object literal': (d) => `const o = ${wrap(d, '{ a: ', ' }', '1')};\n`,
  'object computed key': (d) => `const o = ${wrap(d, '{ [k]: ', ' }', '1')};\n`,
  'object spread': (d) => `const o = ${wrap(d, '{ ...', ' }', 'x')};\n`,
  'array literal': (d) => `const o = ${wrap(d, '[', ']', '1')};\n`,
  'array of objects': (d) => `const o = ${wrap(d, '[{ a: ', ' }]', '1')};\n`,
  // Lists: each kind nested in itself, with its last element right before the close (where an
  // element parsed by a repetition that then wants a separator would be parsed again).
  'array, last of two': (d) => `const o = ${wrap(d, '[0, ', ']', '1')};\n`,
  'array, trailing comma': (d) => `const o = ${wrap(d, '[', ',]', '1')};\n`,
  'array, elisions': (d) => `const o = ${wrap(d, '[, ', ', ,]', '1')};\n`,
  'array, spread': (d) => `const o = ${wrap(d, '[0, ...', ']', 'x')};\n`,
  'array destructuring assignment': (d) => `${wrap(d, '[', ']', 'a')} = x;\n`,
  'array binding pattern': (d) => `const ${wrap(d, '[b, ', ']', 'a')} = x;\n`,
  'var array binding pattern': (d) => `var ${wrap(d, '[b, ', ']', 'a')} = x;\n`,
  'arrow array parameter': (d) => `const f = (${wrap(d, '[', ']', 'a')}) => 1;\n`,
  'arrow default parameter': (d) => `const f = ${wrap(d, '(a = ', ') => 1', '1')};\n`,
  // A parenthesized expression that is not an arrow's parameter list: the arrow arm is refused at
  // its `(` (the token after the matching `)` begins no arrow), so the contents are parsed once.
  'assignment in parentheses': (d) => `E = ${wrap(d, '(E = ', ')', 'E')};\n`,
  'object default in parentheses': (d) => `x = ${wrap(d, '({a = ', '} = o)', '1')};\n`,
  'array default in parentheses': (d) => `x = ${wrap(d, '([a = ', '] = o)', '1')};\n`,
  'call of async': (d) => `x = ${wrap(d, 'async(a = ', ')', '1')};\n`,
  'object pattern': (d) => `const ${wrap(d, '{ b, a: ', ' }', 'a')} = x;\n`,
  'call, last of two': (d) => `${wrap(d, 'f(0, ', ')', '1')};\n`,
  'call, trailing comma': (d) => `${wrap(d, 'f(', ',)', '1')};\n`,
  'parentheses': (d) => `const o = ${wrap(d, '(', ')', '1')};\n`,
  'call arguments': (d) => `${wrap(d, 'f(', ')', '1')};\n`,
  'optional call': (d) => `${wrap(d, 'f?.(', ')', '1')};\n`,
  'new expression': (d) => `const o = ${wrap(d, 'new A(', ')', '1')};\n`,
  'conditional expression': (d) => `const o = ${wrap(d, 'a ? ', ' : 2', '1')};\n`,
  'template literal': (d) => `const o = ${wrap(d, '`a${', '}`', '1')};\n`,
  'tagged template': (d) => `const o = ${wrap(d, 'tag`a${', '}`', '1')};\n`,
  'block': (d) => nest(d, () => '{', '}'),
  'if': (d) => nest(d, () => 'if (a) {', '}'),
  'if else': (d) => nest(d, () => 'if (a) { b(); } else {', '}'),
  'else if': (d) => nest(d, () => 'if (a) { b(); } else if (c) {', '}'),
  'for': (d) => nest(d, () => 'for (let i = 0; i < n; i++) {', '}'),
  'for of': (d) => nest(d, () => 'for (const x of xs) {', '}'),
  'for in': (d) => nest(d, () => 'for (const k in o) {', '}'),
  'while': (d) => nest(d, () => 'while (a) {', '}'),
  'do while': (d) => nest(d, () => 'do {', '} while (a);'),
  'try': (d) => nest(d, () => 'try {', '} catch (e) { g(); }'),
  'try finally': (d) => nest(d, () => 'try {', '} finally { g(); }'),
  'switch': (d) => nest(d, () => 'switch (a) { case 1: {', '} }'),
  'labelled block': (d) => nest(d, (i) => `l${i}: {`, '}'),
  'labelled loop': (d) => nest(d, (i) => `l${i}: for (;;) {`, '}'),
};

// EXPECTED-FAIL, as TS_KNOWN_GROWTH.
const JS_KNOWN_GROWTH: Record<string, string> = {};

let ok = 0, fail = 0;
const check = (label: string, cond: boolean, detail = '') => {
  if (cond) ok++;
  else { fail++; console.log(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
};
const have = (cmd: string, arg: string) => { try { execFileSync(cmd, [arg], { stdio: 'pipe' }); return true; } catch { return false; } };
const haveGo = have('go', 'version'), haveRust = have('rustc', '--version');
if (!haveGo) console.log('  go: (toolchain not found — skipped)');
if (!haveRust) console.log('  rust: (toolchain not found — skipped)');

type Count = { toks: number; nodes: number };   // toks 0: the input was rejected (its nodes: the attempts')
const accepted = (c: Count | undefined): Count | null => (c !== undefined && c.toks > 0 ? c : null);
// A consumer binary prints one line per input file: `<tokens>\t<nodes>` (Count).
const readCounts = (out: string): Count[] => out.trim().split('\n').map((l) => {
  const [toks, nodes] = l.split('\t').map(Number);
  return { toks: toks!, nodes: nodes! };
});

// Every target's counts for one grammar's inputs, in their order.
async function measure(grammar: Parameters<typeof emitParser>[0], dir: string, inputs: string[]): Promise<Map<string, Count[]>> {
  const files = inputs.map((src, i) => { const f = join(dir, `in${i}.txt`); writeFileSync(f, src); return f; });
  const counts = new Map<string, Count[]>();

  // ── TS ──
  {
    const file = join(dir, 'parser.ts');
    writeFileSync(file, emitParser(grammar, tsTarget));
    const m = await import(file);
    counts.set('ts', inputs.map((src): Count => {
      let nodes = 0;
      let ok = true;
      try { m.parseWith(src, {
        leaf: (tt: string, kid: number, lid: number, off: number, end: number) => m.cstBuilder.leaf(tt, kid, lid, off, end),
        node: (rule: string, children: unknown[], off: number, end: number) => { nodes++; return m.cstBuilder.node(rule, children, off, end); },
      }); } catch { ok = false; }
      return { toks: ok ? m.tokenize(src).length : 0, nodes };
    }));
  }

  // ── Go ──
  if (haveGo) {
    const gdir = join(dir, 'go');
    mkdirSync(join(gdir, 'parser'), { recursive: true });
    writeFileSync(join(gdir, 'go.mod'), 'module consumer\n\ngo 1.21\n');
    writeFileSync(join(gdir, 'parser', 'parser.go'), emitParser(grammar, goTarget));
    writeFileSync(join(gdir, 'main.go'), `package main

import (
	"fmt"
	"os"

	"consumer/parser"
)

// Not a *parser.CstBuilder, so ParseWith drives it through the Builder interface.
type counting struct {
	*parser.CstBuilder
	nodes int
}

func (c *counting) Finish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []parser.Tok) (int32, uint32, bool) {
	c.nodes++
	return c.CstBuilder.Finish(scratch, sb, ruleId, fallbackOff, tokStart, tokEnd, toks)
}

func main() {
	for _, f := range os.Args[1:] {
		b, err := os.ReadFile(f)
		if err != nil {
			panic(err)
		}
		src := string(b)
		c := &counting{CstBuilder: &parser.CstBuilder{}}
		if _, err := parser.ParseWith(src, c); err != nil {
			fmt.Printf("0\\t%d\\n", c.nodes)
			continue
		}
		toks, err := parser.Tokenize(src)
		if err != nil {
			panic(err)
		}
		fmt.Printf("%d\\t%d\\n", len(toks), c.nodes)
	}
}
`);
    cachedGoBuild(['-o', 'consumer', '.'], { cwd: gdir });
    counts.set('go', readCounts(execFileSync(join(gdir, 'consumer'), files, { encoding: 'utf8' })));
  }

  // ── Rust ──
  if (haveRust) {
    const rfile = join(dir, 'work.rs');
    const rsrc = emitParser(grammar, rustTarget);
    writeFileSync(rfile, rsrc + `
#[derive(Default)]
struct Counting { inner: CstBuilder, nodes: u64 }
impl Builder for Counting {
    type H = i32;
    fn dummy_h() -> i32 { 0 }
    fn checkpoint(&self) -> (usize, usize) { self.inner.checkpoint() }
    fn restore(&mut self, ck: (usize, usize)) { self.inner.restore(ck) }
    fn leaf(&mut self, scratch: &mut Vec<i32>, tt: u16, ti: u32, off: u32, end: u32) -> bool { self.inner.leaf(scratch, tt, ti, off, end) }
    fn finish(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, fallback_off: u32, tok_start: u32, tok_end: u32, toks: &[Tok]) -> (i32, u32, bool) {
        self.nodes += 1;
        self.inner.finish(scratch, sb, rule_id, fallback_off, tok_start, tok_end, toks)
    }
    fn node(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, off: u32, end: u32, tok_start: u32, tok_end: u32) {
        self.inner.node(scratch, sb, rule_id, off, end, tok_start, tok_end)
    }
    fn span_of(&self, h: i32, toks: &[Tok]) -> (u32, u32) { self.inner.span_of(h, toks) }
    fn head_span(&self, h: i32, toks: &[Tok]) -> (u32, u32) { self.inner.head_span(h, toks) }
    fn tok_range(&self, h: i32) -> (u32, u32) { self.inner.tok_range(h) }
    fn toks(&self) -> Option<&Vec<Tok>> { self.inner.toks() }
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { self.inner.toks_mut() }
}
fn main() {
    for f in std::env::args().skip(1) {
        let src = std::fs::read_to_string(&f).unwrap();
        let mut c = Counting::default();
        match parse_with(&src, &mut c) {
            Ok(_) => println!("{}\\t{}", tokenize(&src).unwrap().len(), c.nodes),
            Err(_) => println!("0\\t{}", c.nodes),
        }
    }
}
`);
    cachedRustc([...RUSTC_LINTS, rfile, '-o', join(dir, 'work')], { stdio: 'pipe' });
    counts.set('rust', readCounts(execFileSync(join(dir, 'work'), files, { encoding: 'utf8' })));
  }
  return counts;
}

// yaml's nested flow collections: FlowSeqEntry's key and value candidates both enter the nested
// collection (2^depth before recognize-then-build, parser-ir.ts markPicks). The same constructs
// pin the interpreter (INTERP_CONSTRUCTS). Their bound is YAML_GROWTH, and the TS parser's token
// reads are counted too (READS_GROWTH): the nodes built do not see a recognition that repeats.
const YAML_CONSTRUCTS: Record<string, (d: number) => string> = {
  'flow sequence': (d) => wrap(d, '[ ', ' ]', 'x') + '\n',
  'flow mapping': (d) => wrap(d, '{ ', ' }', 'x') + '\n',
  'flow sequence of mappings': (d) => wrap(d, '[ { ', ' } ]', 'x') + '\n',
  'flow sequence keys': (d) => '[ '.repeat(d) + 'x' + ' ] :'.repeat(d) + '\n',
  'flow keys with properties': (d) => '[ &a !<a> '.repeat(d) + 'x , *a' + ' ] :'.repeat(d - 1) + ' ]\n',
  'block value flow sequence': (d) => 'a: ' + wrap(d, '[ ', ' ]', 'x') + '\n',
};
const YAML_GROWTH = 1.5;
const GRAMMARS: { name: string; constructs: Record<string, (d: number) => string>; known: Record<string, string>; growth: number; chains?: Record<string, (d: number) => string>; chainBound?: Record<string, number>; chainDepth?: number; unclosed?: typeof UNCLOSED }[] = [
  { name: 'exactnames', constructs: {}, known: {}, growth: GROWTH, unclosed: { 'list items': ['', '<ul><li>'] } },
  { name: 'operandonce', constructs: {}, known: {}, growth: GROWTH, unclosed: { 'an operator without its operand': ['', 'k=l+{'] } },
  // (deep enough that the engine keeps what its calls came to at both depths: before that a text is read up to 9 times)
  { name: 'pairlist', chainDepth: 8, constructs: {}, known: {}, growth: GROWTH, chains: { 'a list as the element or the key of a list': (d) => `${wrap(d, '[', ']', 'a')};` } },
  { name: 'pairops', chainDepth: 8, constructs: {}, known: {}, growth: GROWTH, chains: { 'the same with an operator before and after': (d) => `${wrap(d, '[- ', ' + b, c : [a]]', 'a')};` } },
  { name: 'readagain', chainDepth: 12, constructs: {}, known: {}, growth: GROWTH, chains: { 'a nest the caller reads again': (d) => `${wrap(d, 'a(', ')', 'a')};`, 'the same, token by token': (d) => `^${' a'.repeat(d)};` } },
  // (the ends a pick keeps lend the levels back that a kept call needs spent: pick.algo.ts pickLend)
  { name: 'picklevels', chainDepth: 12, constructs: {}, known: {}, growth: GROWTH, chains: { 'frames, each read twice to its end': (d) => `${wrap(d, '<|', '|}', '[a].')}` } },
  { name: 'yaml', constructs: YAML_CONSTRUCTS, known: {}, growth: YAML_GROWTH },
  { name: 'typescript', constructs: TS_CONSTRUCTS, known: TS_KNOWN_GROWTH, growth: GROWTH, chains: TS_CHAINS, chainBound: TS_CHAIN_BOUND, unclosed: TS_UNCLOSED },
  { name: 'javascript', constructs: JS_CONSTRUCTS, known: JS_KNOWN_GROWTH, growth: GROWTH, chains: MEMO_CHAINS, unclosed: UNCLOSED },
];
// Which pairs of leds share their start: the second of such a pair is not tried where the first failed inside it. A pair that only looks
// alike (another context word, another rule) must not be one: its texts are in test/portable-cases.ts, wrong there if it were.
{
  const r = portableIR((await import('./fixtures/ledstarts.ts')).default).rules.find((x) => x.name === 'Expr');
  const got = r?.kind === 'pratt' ? r.leds.map((l, i) => `${l.first} ${r.ledAlike?.[i]}`).join(', ') : '';
  check('ledstarts: the leds that share a start', got === 'in 0, < 0, < 3, [ 0, [ 0, { 0, { 0', got);
}
const dir = scratchDir('portable-work');
const summary: string[] = [];
let targets: string[] = [];
for (const { name, constructs, known, growth: bound, chains = {}, chainBound = {}, unclosed = {}, chainDepth = CHAIN_DEPTH } of GRAMMARS) {
  const grammar = (await import(existsSync(new URL(`../${name}.ts`, import.meta.url)) ? `../${name}.ts` : `./fixtures/${name}.ts`)).default;
  const gdir = join(dir, name);
  mkdirSync(gdir);
  const names = Object.keys(constructs), chainNames = Object.keys(chains), openNames = Object.keys(unclosed);
  // Two inputs per construct, in `names` order: depth 1, then depth DEEP; then two per chain, in
  // `chainNames` order: depth chainDepth, then twice that; then two per unclosed text, in `openNames` order:
  // depth UNCLOSED_DEPTH, then twice that.
  const counts = await measure(grammar, gdir, [...names.flatMap((n) => [constructs[n]!(1), constructs[n]!(DEEP)]),
    ...chainNames.flatMap((n) => [chains[n]!(chainDepth), chains[n]!(2 * chainDepth)]),
    ...openNames.flatMap((n) => { const [prefix, open] = unclosed[n]!; return [prefix + open.repeat(UNCLOSED_DEPTH), prefix + open.repeat(2 * UNCLOSED_DEPTH)]; })]);
  targets = [...counts.keys()];
  const growth = (cs: Count[], k: number) => {
    const flat = accepted(cs[2 * k]), deep = accepted(cs[2 * k + 1]);
    return flat && deep ? (deep.nodes / deep.toks) / (flat.nodes / flat.toks) : NaN;
  };

  const [ref, ...others] = [...counts];
  const [refLabel, refCounts] = ref!;
  for (const [label, cs] of others) {
    const diff = [...names, ...chainNames, ...openNames].flatMap((n, k) => (k < names.length ? [1, DEEP] : k < names.length + chainNames.length ? [chainDepth, 2 * chainDepth] : [UNCLOSED_DEPTH, 2 * UNCLOSED_DEPTH]).flatMap((d, j) => {
      // (Rust reads every text it refuses twice where the error names its exact place, and nowhere else: its parser keeps no extents, which tell
      // the others that a second run would find nothing, src/ir/place.algo.ts)
      const twice = label === 'rust' && k >= names.length + chainNames.length && exactPlace(grammar), one = refCounts[2 * k + j], a = twice && one ? { ...one, nodes: 2 * one.nodes } : one, b = cs[2 * k + j];
      return JSON.stringify(a) === JSON.stringify(b) ? [] : [`${n} ×${d}: ${refLabel} ${JSON.stringify(a)} vs ${label} ${JSON.stringify(b)}`];
    }));
    check(`${name} ${label}: token and node counts ≡ ${refLabel}`, diff.length === 0, diff.slice(0, 3).join('; '));
  }
  for (const [label, cs] of counts) {
    names.forEach((n, k) => {
      const flat = accepted(cs[2 * k]), deep = accepted(cs[2 * k + 1]);
      if (flat == null || deep == null) { check(`${name} ${label}: ${n} is accepted at depth 1 and ${DEEP}`, false, flat == null ? 'depth 1 rejected' : `depth ${DEEP} rejected`); return; }
      const g = growth(cs, k);
      const detail = `nodes built per token ${(flat.nodes / flat.toks).toFixed(2)} at depth 1, ${(deep.nodes / deep.toks).toFixed(2)} at depth ${DEEP} (×${g.toFixed(2)})`;
      if (known[n] === undefined) check(`${name} ${label}: ${n} — work per token does not grow with depth`, g <= bound, detail);
      else check(`${name} ${label}: ${n} — KNOWN_GROWTH entry still grows (remove the entry once it does not)`, g > bound, detail);
    });
  }
  for (const [label, cs] of counts) {
    chainNames.forEach((n, c) => {
      const k = names.length + c, half = accepted(cs[2 * k]), deep = accepted(cs[2 * k + 1]);
      if (half == null || deep == null) { check(`${name} ${label}: ${n} is accepted at depth ${chainDepth} and ${2 * chainDepth}`, false, half == null ? `depth ${chainDepth} rejected` : `depth ${2 * chainDepth} rejected`); return; }
      const g = growth(cs, k), cb = chainBound[n] ?? CHAIN_GROWTH;
      check(`${name} ${label}: ${n} — work per token at most ${cb === CHAIN_GROWTH ? 'doubles' : `×${cb}`} with the depth`, g <= cb, `nodes built per token ${(half.nodes / half.toks).toFixed(2)} at depth ${chainDepth}, ${(deep.nodes / deep.toks).toFixed(2)} at depth ${2 * chainDepth} (×${g.toFixed(2)})`);
    });
  }
  for (const [label, cs] of counts) {
    openNames.forEach((n, u) => {
      const k = names.length + chainNames.length + u, half = cs[2 * k]!, deep = cs[2 * k + 1]!;
      check(`${name} ${label}: ${n} is rejected at depth ${UNCLOSED_DEPTH} and ${2 * UNCLOSED_DEPTH}`, half.toks === 0 && deep.toks === 0);
      check(`${name} ${label}: ${n}, never closed — the nodes built grow no faster than the square of the depth`, deep.nodes / half.nodes <= UNCLOSED_GROWTH, `${half.nodes} nodes at depth ${UNCLOSED_DEPTH}, ${deep.nodes} at depth ${2 * UNCLOSED_DEPTH} (×${(deep.nodes / half.nodes).toFixed(2)})`);
    });
  }
  for (const n of Object.keys(known)) check(`${name} KNOWN_GROWTH names a construct: ${n}`, n in constructs);
  for (const n of Object.keys(chainBound)) check(`${name} a chain bound names a chain: ${n}`, n in chains);

  if (openNames.length) summary.push(`${name}: ${openNames.length} unclosed texts, largest growth ×${Math.max(...openNames.map((_, u) => { const k = names.length + chainNames.length + u; return refCounts[2 * k + 1]!.nodes / refCounts[2 * k]!.nodes; })).toFixed(2)} (depth ${UNCLOSED_DEPTH} to ${2 * UNCLOSED_DEPTH})`);
  if (!names.length) continue;
  const free = names.map((n, k) => ({ n, g: growth(refCounts, k) })).filter((x) => !(x.n in known)).sort((a, b) => b.g - a.g)[0]!;
  summary.push(`${name}: ${names.length} constructs, largest growth outside KNOWN_GROWTH ×${free.g.toFixed(2)} (${free.n}), ${Object.keys(known).length} known to grow${chainNames.length ? `; ${chainNames.length} re-bind chains, largest growth ×${Math.max(...chainNames.map((_, c) => growth(refCounts, names.length + c))).toFixed(2)} (depth ${chainDepth} to ${2 * chainDepth})` : ''}`);
}
// ── yaml, the TS parser's token reads ──
// A recognized candidate builds nothing, so the nodes above cannot see recognition that repeats
// (the kept ends of ParserIR.memo lost): the TS parser's token reads (its peek calls: every token
// it examines, building or recognizing) are counted per token at depth DEEP / 2 and DEEP. Depth 1
// holds no live frame (a level costs a recognition and a build from depth 2 on), so the two depths
// compared are both past it: a linear parse reads the same per token, a repeating one doubles.
const READS_GROWTH = 1.5;
{
  const file = join(dir, 'yaml-reads.ts');
  const read = 'function peek(): Tok { peekEnd = pos + 1;';
  const src = emitParser((await import('../yaml.ts')).default, tsTarget);
  if (!src.includes(read)) throw new Error('portable-work: the TS parser\'s peek() is not where the read count expects it');
  writeFileSync(file, `export const reads = { n: 0 };\n${src.replace(read, 'function peek(): Tok { reads.n++; peekEnd = pos + 1;')}`);
  const m = await import(file);
  const perToken = (s: string): number | null => { m.reads.n = 0; try { m.parse(s); } catch { return null; } return m.reads.n / m.tokenize(s).length; };
  let worst = 0;
  for (const [n, make] of Object.entries(YAML_CONSTRUCTS)) {
    const half = perToken(make(DEEP / 2)), deep = perToken(make(DEEP));
    if (half === null || deep === null) { check(`yaml ts: ${n} is accepted at depth ${DEEP / 2} and ${DEEP}`, false, ''); continue; }
    worst = Math.max(worst, deep / half);
    check(`yaml ts: ${n} — token reads per token do not grow with depth`, deep / half <= READS_GROWTH, `${half.toFixed(2)} at depth ${DEEP / 2}, ${deep.toFixed(2)} at depth ${DEEP} (×${(deep / half).toFixed(2)})`);
  }
  summary.push(`yaml ts reads: ${Object.keys(YAML_CONSTRUCTS).length} constructs, largest growth ×${worst.toFixed(2)} (depth ${DEEP / 2} to ${DEEP})`);
}
// ── Total parsing's interpreted steps (recovery-family.ts riMeasure) ──
// A marked frame (RdRule.pick) on a repair's path: a recovering run cannot ask the native pick, and
// interpreting both candidates at every nesting level doubled its steps per level (the fixture
// nestedentry: steps per token ×9.5 from depth 4 to 8 with the closers missing, past the recovery
// gate's step bound from depth 4). It measures, then builds: the TS target's interpreted steps of
// parseTotal per token at depth DEEP / 2 and DEEP, on half-typed nested inputs.
const TOTAL_GROWTH = 1.5;
{
  const NESTED: Record<string, (d: number) => string> = {
    'nested sequences, the closers missing': (d) => '[ '.repeat(d) + 'x',
    'nested keys, the closers missing': (d) => '[ '.repeat(d) + 'a :',
  };
  const file = join(dir, 'nestedentry-total.ts');
  writeFileSync(file, emitParser((await import('./fixtures/nestedentry.ts')).default, tsTarget, { recovery: true }));
  const m = await import(file);
  const perToken = (s: string): number | null => { const t = m.parseTotal(s, m.cstBuilder); return t.root === null || t.errors.length === 0 ? null : m.lastTotalWork().steps / m.tokenizeTotal(s).length; };
  let worst = 0;
  for (const [n, make] of Object.entries(NESTED)) {
    const half = perToken(make(DEEP / 2)), deep = perToken(make(DEEP));
    if (half === null || deep === null) { check(`nestedentry ts: ${n} is recovered at depth ${DEEP / 2} and ${DEEP}`, false, ''); continue; }
    worst = Math.max(worst, deep / half);
    check(`nestedentry ts: ${n} — total parsing's steps per token do not grow with depth`, deep / half <= TOTAL_GROWTH, `${half.toFixed(2)} at depth ${DEEP / 2}, ${deep.toFixed(2)} at depth ${DEEP} (×${(deep / half).toFixed(2)})`);
  }
  summary.push(`nestedentry ts total parsing: ${Object.keys(NESTED).length} shapes, largest growth ×${worst.toFixed(2)} (depth ${DEEP / 2} to ${DEEP})`);
}
// ── Total parsing where every level or sibling doubled the work (recovery-family.ts KEEP_STEPS, riDry, riWinDup) ──
// `<div className=>` typed over a list of elements read every later element twice at each second one, and a file of 5,872 characters
// did not end; the other shapes did the same per level of nesting. The trees were right, so only a count sees it: the parser is
// stopped at the limit, since without the cure the text does not end.
const TOTAL_STEPS = 60_000, TOTAL_SCANNED = 15_000_000;
{
  const file = join(dir, 'typescriptreact-total.ts');
  const step = '  _steps = _steps + 1;';
  const src = emitParser((await import('../typescriptreact.ts')).default, tsTarget, { recovery: true });
  if (src.split(step).length !== 2) throw new Error('portable-work: the interpreter\'s step count is not where the limit expects it');
  writeFileSync(file, src.replace(step, `${step} if (_steps > ${TOTAL_STEPS} || _scanned > ${TOTAL_SCANNED}) throw new Error('past the limit');`));
  const m = await import(file);
  const DOUBLED: [string, string][] = [
    ['32 elements after `<div className=>`', `f(){<div className=>\n${'<a/>\n'.repeat(32)}</div>\n}\n`],
    ['`(a=` 32 deep', `x=${'(a='.repeat(32)}`],
    ['`({a=` 32 deep', `x=${'({a='.repeat(32)}`],
    ['`{[a<` 32 deep', `x=${'{[a<'.repeat(32)}`],
    ['`<a>{(yield` 16 deep', `x=${'<a>{(yield '.repeat(16)}`],
    ['`async` 32 times', `x=${'async '.repeat(32)}`],
    ['`{(a:` 10 deep', `x=${'{(a:'.repeat(10)}${')=>b}'.repeat(10)}`],
    ['`<a b={(c, ` 16 deep', '<a b={(c, '.repeat(16)],
    ['nested JSX with arrows in its attributes, 8 deep', '<A b={(\n  <C d={(e) => (\n'.repeat(8)],
  ];
  for (const [n, text] of DOUBLED) {
    let said = '';
    try { const t = m.parseTotal(text, m.cstBuilder); if (t.root === null || t.errors.length === 0) said = 'not recovered'; } catch (e) { said = (e as Error).message; }
    check(`typescriptreact ts: ${n}, broken — total parsing ends within ${TOTAL_STEPS} steps`, said === '', said);
  }
  summary.push(`typescriptreact ts total parsing: ${DOUBLED.length} shapes that doubled per level or sibling, each within ${TOTAL_STEPS} steps`);
}
// ── Total parsing's re-lexes (trail.algo.ts relexKept) ──
// A demand re-lexes the text, and the attempts of a text with an error undo their demands and make them again: the
// token lists they go between are few and kept. Where they are not found again every answer is the same and only the
// time grows (`{} / (` 8 deep lexed the text 235 times), so no parity gate sees it: the whole lexes are counted.
const TOTAL_LEXES = 4;   // per level of nesting
{
  const file = join(dir, 'total-lexes.ts');
  const lex = 'setToks(lexAll(_src, true)[0]);';
  const src = emitParser((await import('../typescript.ts')).default, tsTarget, { recovery: true });
  if (src.split(lex).length !== 2) throw new Error('portable-work: the total parse\'s re-lex is not where the lex count expects it');
  writeFileSync(file, `export const lexes = { n: 0 };\n${src.replace(lex, `lexes.n++; ${lex}`)}`);
  const m = await import(file);
  const RELEXED: Record<string, string> = { 'a division after `{}`': '({} / ', 'a division before a bracket': '{} / (' };
  for (const [n, unit] of Object.entries(RELEXED)) for (const d of [1, DEEP]) {
    m.lexes.n = 0;
    const t = m.parseTotal(`x = ${unit.repeat(d)};\nlet a = 1;\n`, m.cstBuilder);
    check(`typescript ts: ${n}, unfinished ${d} deep — total parsing lexes the text again at most ${TOTAL_LEXES} times per level`, t.errors.length > 0 && m.lexes.n <= TOTAL_LEXES * d, `${m.lexes.n} lexes, ${t.errors.length} errors`);
  }
  summary.push(`typescript ts total parsing: ${Object.keys(RELEXED).length} shapes of unfinished slashes, whole lexes counted to depth ${DEEP}`);
}
// ── Total parsing past the nesting limit (recovery-family.ts riSkip) ──
// The skip of a DEEP region ran a strict probe from every token that can begin a top-level element, and each probe
// descended to the limit again: work per token = one descent (145 tokens for parens, ~3,000 for an operator ladder),
// 63x and 2,084x a parse of the same constructs under the limit in the TS parser's token reads (deepslow NOTES.md).
// The TS parser's token reads (peek calls, as above) per token of parseTotal on text past the limit are at most
// PAST_READS x those of the same construct under the limit, repeated to a similar size.
const PAST_READS = 10, ARROW_READS = 6;
{
  const file = join(dir, 'javascript-past-reads.ts');
  const read = 'function peek(): Tok { peekEnd = pos + 1;';
  const src = emitParser((await import('../javascript.ts')).default, tsTarget, { recovery: true });
  if (!src.includes(read)) throw new Error('portable-work: the TS parser\'s peek() is not where the read count expects it');
  const slashRun = 'slRan += i - a;';
  if (!src.includes(slashRun)) throw new Error('portable-work: the TS parser\'s slashFrom() is not where the slash count expects it');
  writeFileSync(file, `export const reads = { n: 0 }, slashes = { n: 0 };\n${src.replace(read, 'function peek(): Tok { reads.n++; peekEnd = pos + 1;').replace(slashRun, `${slashRun} slashes.n += Math.min(i + 1, lim) - a;`)}\nexport const slashAsk = (list: Token[] | null, a: number, b: number): boolean => { if (list !== null) { const ts = toks_new(0); for (const t of list) tok_push(ts, t.off, t.end, (t.nl ? 8193 : 8192) | t.kid << 3 | t.lid << 14); setToks(ts); toksNew(); } return slashIn(a, b); };\n`);
  const m = await import(file);
  const perToken = (s: string): [number, number] => { m.reads.n = 0; const t = m.parseTotal(s, m.cstBuilder); return [m.reads.n / m.tokenizeTotal(s).length, t.errors.length]; };
  const ladder = 'a || a && a | a ^ a & a == a < a << a + a * (';
  const PAST: Record<string, (d: number) => string> = {
    parens: (d) => '('.repeat(d) + '1' + ')'.repeat(d) + ';\n',
    'operator ladder': (d) => 'v = ' + ladder.repeat(d) + 'a' + ')'.repeat(d) + ';\n',
  };
  let worst = 0;
  for (const [n, make] of Object.entries(PAST)) {
    const [under, ue] = perToken(make(100).repeat(8)), [past, pe] = perToken(make(800));
    if (ue !== 0 || pe === 0) { check(`javascript ts: ${n} is accepted at 100 levels and rejected at 800`, false, `${ue} and ${pe} diagnostics`); continue; }
    worst = Math.max(worst, past / under);
    check(`javascript ts: ${n} — total parsing past the nesting limit reads each token a bounded number of times`, past / under <= PAST_READS, `${under.toFixed(2)} reads per token at 100 levels (x8), ${past.toFixed(2)} at 800 levels (×${(past / under).toFixed(2)})`);
  }
  // A `(` left open in the inmost of arrow blocks one in the other: an attempt that failed around a block is remembered
  // with the levels it needs, more than the budget its own second try has, and was run again at every level
  // (candmemo.algo.ts cfmLeft): x20.96 the reads per token from 8 blocks to 16, and x4.00 since.
  const arrows = (d: number): string => (d === 0 ? 'h( (q1);' : `f({ a: 1, b: { c: () => { ${arrows(d - 1)} const z = { p: 1, q: 2 }; } } });`);
  const [a8] = perToken(arrows(DEEP)), [a16] = perToken(arrows(2 * DEEP));
  check(`javascript ts: a \`(\` left open in arrow blocks — total parsing remembers what failed around a block`, a16 / a8 <= ARROW_READS, `${a8.toFixed(2)} reads per token in ${DEEP} blocks, ${a16.toFixed(2)} in ${2 * DEEP} (×${(a16 / a8).toFixed(2)})`);
  // Whether a slash stands between two tokens (cursor.algo.ts slashSeek), asked in any order, is what a plain search says. An answer that
  // takes a token for read that was not (between the range asked and the stretch known) gave no other tree in 24,302 fuzzed edits and
  // 1,301 texts made for it, so it is asked here.
  {
    const [name, division] = m.tokenize('a / b') as [unknown, unknown];
    let at = 7, asked = 0, wrong = 0;
    const rnd = (n: number): number => ((at = (at * 1103515245 + 12345) >>> 0) >>> 8) % n;
    for (let r = 0; r < 500; r++) {
      const n = 1 + rnd(60), one = 1 + rnd(12), list = Array.from({ length: n }, () => (rnd(one) === 0 ? division : name));
      for (let q = 0; q < 40; q++) {
        const a = rnd(n), b = a + rnd(n - a + 1);
        asked++;
        if (m.slashAsk(q === 0 ? list : null, a, b) !== list.slice(a + 1, b).includes(division)) wrong++;
      }
    }
    check('javascript ts: a slash between two tokens — found in any order of questions', wrong === 0, `${wrong} of ${asked} answers wrong`);
  }
  // With elements a token is also asked by the tokens before it (a `(` behind `<T>`): the slashes found by index are those the lexer lists.
  // A loop that tested one token and looked before another passed the edit fuzz of all four grammars with a slash. A text a parameter
  // list could begin in counts behind a tag's end alone: behind a hole or a close brace the list of a document had it, the lexer's not.
  {
    const file = join(dir, 'typescriptreact-slashes.ts');
    writeFileSync(file, `${emitParser((await import('../typescriptreact.ts')).default, tsTarget)}\nexport const slashLists = (s: string): number[][] => { const [, ts, , sl] = scanMetaToks(s); _src = s; setToks(ts); toksNew(); slLen(); return [sl, _sl]; };\n`);
    const [lexer, found] = (await import(file)).slashLists('q = <p>{a}(b) => c</p>; let a = b / 2, f = <T>(x: T) => x / 1; a /= (g<T>(a), h(a)); r = /[(]/; e = <p>(a) => b</p>; e = <p>(a / b)</p>; (c);'.repeat(3));
    check('typescriptreact ts: the slashes found by index are those the lexer lists', lexer.length > 20 && lexer.join() === found.join(), `lexer ${lexer.join()}, found ${found.join()}`);
  }
  // The tokens a bracket check asks whether they are a slash (cursor.algo.ts slashSeek), in one key. After an edit it listed the slashes
  // of the whole text, a quarter to two thirds of the key; and arrow heads in each other, which ask from the inside out, are read once,
  // not once a level.
  const slashes = (s: string): number => {
    const d = m.createDoc(s), at = s.indexOf('abc') + 1;
    d.edit([{ start: at, end: at, text: 'q' }]);
    m.slashes.n = 0;
    d.edit([{ start: at, end: at, text: 'q' }]);
    return d.root() === null ? NaN : m.slashes.n;
  };
  const heads = (d: number, n: number): string => `x = ${'(p = '.repeat(d)}abc${') => 1'.repeat(d)};\n${'a = (b);\n'.repeat(n)}`;
  const [short, long, twice] = [slashes(heads(20, 1000)), slashes(heads(20, 4000)), slashes(heads(40, 4000))];
  check('javascript ts: a key in arrow heads — the tokens asked for a slash grow with the heads, not with the text', short > 0 && long === short && twice <= 2.2 * short, `${short} with 1,000 statements behind it, ${long} with 4,000, ${twice} in twice as many heads`);
  summary.push(`javascript ts total parsing past the nesting limit: ${Object.keys(PAST).length} shapes, largest ×${worst.toFixed(2)} the reads per token under the limit`);
}
// ── Total parsing of a text with one error (recovery-family.ts riIter) ──
// A rejected text is parsed again entry by entry; an entry that parses is taken natively (riIter), not by the
// interpreter's attempt 0. Outside a document that native iteration did not exist, and every entry of a file with one
// stray `}` at its end was interpreted: 3.6x (javascript) and 8.1x (typescript) the token reads per token of the strict
// parse of the same statements (strayclose NOTES.md). parseTotal runs the strict parse first, so 2x is the floor.
const ONE_ERROR_READS = 3;
// ── What the lexer reads for one key, whatever the length of the text ──
// A token whose pattern can hold a line end, or look at one, had counted as having read to the end of the file (lex-family.ts lineWalk): in a
// git config file every key read every value of the file once for each value (1,689,279 characters at 10 KB, 95 since), and behind an open
// quote in JavaScript everything from the quote on. Counted: the units read by a second key at one place, and the tokens relexed.
function keyReads(name: string, m: any, make: (lines: number) => [string, RegExp]): void {
  const charCodeAt = String.prototype.charCodeAt;
  const [few, many] = [50, 1000].map((lines) => {
    const [text, last] = make(lines), at = text.search(new RegExp(`${last.source}(?![^]*${last.source})`)) + last.exec(text)![0].length, d = m.createTotalDoc(text);
    d.edit([{ start: at, end: at, text: 'y' }]);
    let units = 0;
    String.prototype.charCodeAt = function (this: string, i: number): number { units++; return charCodeAt.call(this, i); };
    try { d.edit([{ start: at, end: at, text: 'z' }]); } finally { String.prototype.charCodeAt = charCodeAt; }
    return { units, relexed: d.align().relexed as number };
  }) as [{ units: number; relexed: number }, { units: number; relexed: number }];
  check(`${name} — the characters read and the tokens relexed do not grow with the text`, few.units > 0 && many.relexed === few.relexed && many.units <= few.units + 40, `${few.units} characters and ${few.relexed} tokens at 50 lines, ${many.units} and ${many.relexed} at 1,000`);
}
{
  const file = join(dir, 'gitconfig-key-reads.ts');
  writeFileSync(file, emitParser((await import('../gitconfig.ts')).default, tsTarget, { recovery: true }));
  const m = await import(file);
  keyReads('gitconfig ts: a key in a section of values', m, (n) => [`[a]\n${'\tb = c\n\tdef\n'.repeat(n)}`, /b = c/]);
  keyReads('gitconfig ts: a key behind an open quote', m, (n) => [`[a]\n\tb = "c\n${'\tb = c\n'.repeat(n)}`, /b = c/]);
  keyReads('gitconfig ts: a key in a value with an open quote', m, (n) => [`[a]\n${'\tb = c\n'.repeat(n)}\td = "e\n`, /d = "e/]);
}
{
  const read = 'function peek(): Tok { peekEnd = pos + 1;';
  let worst = 0;
  for (const g of ['javascript', 'typescript']) {
    const file = join(dir, `${g}-one-error-reads.ts`);
    const src = emitParser((await import(`../${g}.ts`)).default, tsTarget, { recovery: true });
    if (!src.includes(read)) throw new Error('portable-work: the TS parser\'s peek() is not where the read count expects it');
    writeFileSync(file, `export const reads = { n: 0 };\n${src.replace(read, 'function peek(): Tok { reads.n++; peekEnd = pos + 1;')}`);
    const m = await import(file);
    const text = 'x; '.repeat(400);
    m.reads.n = 0; let ok = true; try { m.parse(text); } catch { ok = false; } const strict = m.reads.n / m.tokenize(text).length;
    m.reads.n = 0; const t = m.parseTotal(text + '}', m.cstBuilder); const total = m.reads.n / m.tokenizeTotal(text + '}').length;
    if (!ok || t.errors.length !== 1) { check(`${g} ts: 400 statements are accepted, and with a stray '}' after them recovered with one diagnostic`, false, `${t.errors.length} diagnostics`); continue; }
    if (g === 'javascript') keyReads('javascript ts: a key behind an open quote', m, (n) => [`a = 'b;\n${'f(x);\n'.repeat(n)}`, /f\(x/]);
    worst = Math.max(worst, total / strict);
    check(`${g} ts: total parsing of a text with one error reads each token a bounded number of times`, total / strict <= ONE_ERROR_READS, `${strict.toFixed(2)} reads per token strict, ${total.toFixed(2)} total with one stray '}' (×${(total / strict).toFixed(2)})`);
  }
  summary.push(`total parsing with one error: javascript, typescript, largest ×${worst.toFixed(2)} the strict parse's reads per token`);
}
// ── The interpreter ──
// The interpreter is the oracle: every parity gate runs it on every input, and total parsing's
// step bound is a multiple of its work. Its work is counted in rule entries (its PROF counter). A grammar
// that reads a rule twice at one place doubles them per level, unless the parse keeps what it reads again (interpreter.ts isKept).
// So each construct, however deep, takes at most INTERP_MOST entries a token (the most today is 5.5, of Python's parenthesized
// pattern); one that passes it is stopped there.
// (No deeper than 100: the interpreter reads about 190 levels of the first of them before the stack is full, and how many exactly changes from run to run.)
const INTERP_MOST = 7, INTERP_DEPTHS = [1, DEEP, 32, 100];
const INTERP_CONSTRUCTS: Record<string, Record<string, (d: number) => string>> = {
  'test/fixtures/readtwice': {
    'a list of pairs or values': (d) => `${wrap(d, '[', ']', 'a')};`,
    'an optional value before a value': (d) => `${wrap(d, '(', ')', 'a')};`,
    'an assignment or its first half': (d) => `${wrap(d, '{', '}', 'a')};`,
    'all three': (d) => `${wrap(d, '[({', '})]', 'a')};`,
    'two alternatives that part behind a second value': (d) => `${wrap(d, '^', ':b', 'a')};`,
  },
  yaml: YAML_CONSTRUCTS,
  // A `/` after the object is re-lexed as a division in each reading of the brackets (parameters, then a group): with the
  // memo emptied at a re-lex every level was read three times. One level more than the depth: the innermost reads nothing twice.
  typescript: { 'slash after an object, in brackets': (d) => `x = ${wrap(d + 1, '(a = {} / 2, b = ', ')', '1')};\n` },
  python: {
    'match pattern, parenthesized': (d) => `match x:\n  case ${wrap(d, '(', ')', 'a')}:\n    pass\n`,
    'match pattern, sequence': (d) => `match x:\n  case ${wrap(d, '[', ']', 'a')}:\n    pass\n`,
    'match pattern, class': (d) => `match x:\n  case ${wrap(d, 'C(', ')', 'a')}:\n    pass\n`,
    'match pattern, mapping': (d) => `match x:\n  case ${wrap(d, '{1: ', '}', 'a')}:\n    pass\n`,
    'try finally': (d) => Array.from({ length: d }, (_, i) => `${'  '.repeat(i)}try:\n`).join('') + `${'  '.repeat(d)}pass\n`
      + Array.from({ length: d }, (_, i) => `${'  '.repeat(d - 1 - i)}finally:\n${'  '.repeat(d - i)}pass\n`).join(''),
  },
};
for (const [name, constructs] of Object.entries(INTERP_CONSTRUCTS)) {
  const grammar = (await import(`../${name}.ts`)).default;
  const prof = process.env.PROF;
  process.env.PROF = '1';   // read when the parser is created
  const parser = createParser(grammar);
  if (prof === undefined) delete process.env.PROF; else process.env.PROF = prof;
  let left = 0;
  const { profCounts } = parser, count = profCounts.set.bind(profCounts);
  profCounts.set = (rule, n) => { if (--left < 0) throw new RangeError('past the bound'); return count(rule, n); };
  let worst = 0;
  for (const [n, make] of Object.entries(constructs)) for (const d of INTERP_DEPTHS) {
    const src = make(d), tokens = parser.tokenize(src).length, bound = INTERP_MOST * tokens;
    left = bound;
    let said = '';
    try { parser.parse(src); } catch (e) { said = (e as Error).message; }
    const most = (bound - Math.max(left, 0)) / tokens;
    worst = Math.max(worst, most);
    check(`${name} interpreter: ${n}, ${d} deep: at most ${INTERP_MOST} rule entries a token`, said === '', said || `${most.toFixed(2)}`);
  }
  summary.push(`${name} interpreter: ${Object.keys(constructs).length} constructs, at most ${worst.toFixed(2)} rule entries a token`);
}
console.log(`portable-work: depth 1 and ${DEEP}, targets ${targets.join(' / ')}\n  ${summary.join('\n  ')}`);
console.log(`\n${ok} ok, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
