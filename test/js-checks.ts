// js-checks: javascript.checks.ts (the early errors written so far) on inline texts, through the
// reference evaluator (src/shape/checks.ts) over the interpreter's tree. Each row: a text the grammar
// parses, and the check ids it must raise (none: the text is valid JavaScript).
//
// What it catches that no other gate does in the inner loop: a change to a rule, or to the calculus it
// is written in (autocopy, a template hole's context, the recorded arms, a fold), that breaks a rule
// is otherwise seen only by test262 (CI tier, the corpus is not on a dev box); and the near-misses
// test262 does not hold (a constructor named by a string, `new.target` in a template hole inside a
// function, a declaration named `yield` in a generator).
//
// Run: node test/js-checks.ts
import { createParser } from '../src/interpreter/interpreter.ts';
import { checkTree } from '../src/checks.ts';
import grammar from '../javascript.ts';
import checks from '../javascript.checks.ts';

const { parse } = createParser(grammar);
const B = String.fromCharCode(92);   // a backslash, for the escaped spellings
const cases: [string, string][] = [
  ['a?.b`c`;', 'optional-chain-template'], ['a?.b.c`d`;', 'optional-chain-template'], ['a.b`c`;', ''], ['(a?.b)`c`;', ''], ['a?.`c`;', 'optional-chain-template'],
  ['const x;', 'declaration-without-initializer'], ['for (const x of y);', ''], ['for (const x;;);', 'declaration-without-initializer'], ['const x = 1, y;', 'declaration-without-initializer'],
  ['let x;', ''], ['for (const x in y);', ''], ['export const x;', 'declaration-without-initializer'], ['{ using x; }', 'declaration-without-initializer'],
  ['super.x;', 'super-new-target'], ['class A extends B { constructor() { super(); } m() { super.x; } }', ''], ['class A { constructor() { super(); } }', 'super-new-target'],
  ['class A extends B { x = () => super(); }', 'super-new-target'], ['({ m() { super.x; }, f: function () { super.x; } });', 'super-new-target'],
  ['({ m() { super.x; }, get g() { return super.y; }, set s(v) { super.z = v; } });', ''],
  ['class A extends B { "constructor"() { super(); } }', ''], ['class A extends B { static constructor() { super(); } }', 'super-new-target'],
  ['class A extends B { constructor(a = super()) { () => super(); } }', ''], ['class A extends B { constructor() { function f() { super(); } } }', 'super-new-target'],
  ['class A { x = super.y; static { super.z; new.target; } }', ''], ['function f() { `${new.target}`; }', ''], ['`${new.target}`;', 'super-new-target'],
  ['new.target;', 'super-new-target'], ['function f() { new.target; () => new.target; }', ''], ['() => new.target;', 'super-new-target'],
  ['class A extends (class extends B { constructor() { super(); } }) { constructor() { super(); } }', ''],
  ['function f(a = 1) { "use strict"; }', 'use-strict-with-non-simple-parameters'], ['function f(a) { "use strict"; }', ''], ['(a, ...b) => { "x"; "use strict"; };', 'use-strict-with-non-simple-parameters'],
  ['function f(a = 1) { x; "use strict"; }', ''], ['function f({a}) { "use\\u0020strict"; }', ''], ['({ set s([a]) { "use strict"; } });', 'use-strict-with-non-simple-parameters'],
  ['class A { m(a = 1) { "use strict"; } }', 'use-strict-with-non-simple-parameters'], ['class A { set s(a) { "use strict"; } }', ''], ['async (a = 1) => { "use strict" }', 'use-strict-with-non-simple-parameters'],
  ['var v' + B + 'u0061r;', 'escaped-keyword'], ['({ bre' + B + 'u0061k });', 'escaped-keyword'], ['a.v' + B + 'u0061r;', ''], ['var ' + B + 'u0061;', ''], ['({ v' + B + 'u0061r: 1 });', ''],
  ['async function f() { var aw' + B + 'u0061it; }', 'escaped-keyword'], ['function f() { var aw' + B + 'u0061it; }', ''], ['function* g() { yi' + B + 'u0065ld; }', 'escaped-keyword'],
  ['async function f() { () => aw' + B + 'u0061it; }', ''], ['async function f() { (aw' + B + 'u0061it) => 1; }', 'escaped-keyword'], ['class A { static { aw' + B + 'u0061it; } }', 'escaped-keyword'],
  ['function* g() { function yi' + B + 'u0065ld() {} }', 'escaped-keyword'], ['function g() { function yi' + B + 'u0065ld() {} }', ''], ['(function* yi' + B + 'u0065ld() {});', 'escaped-keyword'], ['label: { break l' + B + 'u0061bel; }', ''], ['n' + B + 'u0065w: ;', 'escaped-keyword'],
  // arguments-in-class-field
  ['class A { x = arguments; }', 'arguments-in-class-field'], ['class A { x = function () { arguments; }; }', ''], ['class A { x = () => arguments; }', 'arguments-in-class-field'],
  ['class A { x = { m() { arguments; } }; }', ''], ['class A { x = ({ arguments }); }', 'arguments-in-class-field'], ['class A { static { arguments; } }', 'arguments-in-class-field'],
  ['class A { x = class { y = arguments; }; }', 'arguments-in-class-field'], ['class A { x = class { m() { arguments; } }; }', ''], ['class A { m() { arguments; } }', ''], ['function f() { class A { [arguments] = 1; } }', ''],
  ['class A { x = ar' + B + 'u0067uments; }', 'arguments-in-class-field'], ['class A { x = arguments1; }', ''],
  // class-element-names
  ['class A { get constructor() {} }', 'class-element-names'], ['class A { static get constructor() {} }', ''], ['class A { *constructor() {} }', 'class-element-names'], ['class A { async constructor() {} }', 'class-element-names'],
  ['class A { constructor = 1; }', 'class-element-names'], ['class A { static constructor = 1; }', 'class-element-names'], ['class A { static constructor() {} }', ''], ['class A { "constructor" = 1; }', 'class-element-names'],
  ['class A { ["constructor"] = 1; }', ''], ['class A { static prototype() {} }', 'class-element-names'], ['class A { static prototype = 1; }', 'class-element-names'], ['class A { prototype() {} }', ''],
  ['class A { static get prototype() {} }', 'class-element-names'], ['class A { static "prototype"() {} }', 'class-element-names'], ['class A { accessor constructor; }', 'class-element-names'],
  ['class A { constructor() {} constructor() {} }', 'class-element-names'], ['class A { constructor() {} "constructor"() {} }', 'class-element-names'], ['class A { constructor() {} static constructor() {} }', ''],
  ['class A { constructor() {} ["constructor"]() {} }', ''], ['(class { constructor() {} constructor() {} });', 'class-element-names'], ['export default class { constructor() {} constructor() {} }', 'class-element-names'],
  ['@d class A { constructor() {} constructor() {} }', 'class-element-names'], ['class A { constructor() {} m() {} }', ''],
  ['class A { #constructor; }', 'class-element-names'], ['class A { static #constructor() {} }', 'class-element-names'], ['class A { #constructo; }', ''],
  // await-yield-in-parameters
  ['function* g(a = yield) {}', 'await-yield-in-parameters'], ['function* g() { yield; }', ''], ['async function f(a = await 1) {}', 'await-yield-in-parameters'], ['async function f() { await 1; }', ''],
  ['function* g() { (a = yield) => 1; }', 'await-yield-in-parameters'], ['function* g() { (a) => { x = 1; }; yield; }', ''], ['async function f() { (a = await 1) => 1; }', 'await-yield-in-parameters'],
  ['function* g(a = function* () { yield; }) {}', ''], ['function* g(a = function () { function* h() { yield; } }) {}', ''], ['({ *m(a = yield) {} });', 'await-yield-in-parameters'], ['({ async m(a = await 1) {} });', 'await-yield-in-parameters'],
  ['class A { *m(a = yield) {} }', 'await-yield-in-parameters'], ['class A { async m(a = await 1) {} }', 'await-yield-in-parameters'], ['class A { async m() { await 1; } }', ''], ['class A { static async *m(a = await 1) {} }', 'await-yield-in-parameters'],
  ['async function f() { async (a = await 1) => 1; }', 'await-yield-in-parameters'], ['async (a = () => 1) => { await 1; };', ''], ['function* g(a = class { [yield]() {} }) {}', 'await-yield-in-parameters'], ['function* g(a = class { x = 1; m() { yield; } }) {}', ''],
  ['export default function* (a = yield) {}', 'await-yield-in-parameters'], ['export default function* () { yield; }', ''],
  // let-as-lexical-name
  ['let let = 1;', 'let-as-lexical-name'], ['const let = 1;', 'let-as-lexical-name'], ['var let = 1;', ''], ['let [a, let] = x;', 'let-as-lexical-name'], ['const [a, {let: b}] = c;', ''], ['const [a, {b: let}] = c;', 'let-as-lexical-name'],
  ['let a, let;', 'let-as-lexical-name'], ['let { let } = x;', 'let-as-lexical-name'], ['let [...let] = x;', 'let-as-lexical-name'], ['let { ...let } = x;', 'let-as-lexical-name'], ['let l' + B + 'u0065t;', 'let-as-lexical-name'], ['let letter;', ''],
  ['for (let let of x);', 'let-as-lexical-name'], ['for (var let of x);', ''], ['for (const let in x);', 'let-as-lexical-name'], ['for (let a, let;;);', 'let-as-lexical-name'], ['for (let [let] = x;;);', 'let-as-lexical-name'],
  ['for (using let of x);', 'let-as-lexical-name'], ['async function f() { for await (const let of x); }', 'let-as-lexical-name'], ['async function f() { for await (using let of x); }', 'let-as-lexical-name'], ['for (let a of x);', ''],
  ['export let let;', 'let-as-lexical-name'], ['export var let;', ''], ['{ using let = x; }', 'let-as-lexical-name'], ['let a = { let: 1 };', ''], ['let a = function () { var let; };', ''],
  // using-placement
  ['switch (a) { case 1: using x = y; }', 'using-placement'], ['switch (a) { case 1: { using x = y; } }', ''], ['switch (a) { default: using x = y; }', 'using-placement'], ['switch (a) { case 1: let x = y; }', ''],
  ['async function f() { switch (a) { case 1: await using x = y; } }', 'using-placement'], ['switch (a) { case 1: x; case 2: using y = z; }', 'using-placement'], ['{ using x = y; }', ''],
];
let bad = 0;
for (const [src, want] of cases) {
  let got: string;
  try { got = [...new Set(checkTree(checks, parse(src, { arms: true }), src).map((d) => d.id))].join(','); }
  catch (e) { got = `threw ${String((e as Error).message).slice(0, 200)}`; }
  if (got !== want) { bad++; console.log(`✗ ${JSON.stringify(src)}: want ${want || '(none)'}, got ${got || '(none)'}`); }
}
if (bad) { console.log(`✗ js-checks: ${bad} of ${cases.length} texts wrong`); process.exit(1); }
console.log(`✓ js-checks: ${cases.length} texts as expected`);
