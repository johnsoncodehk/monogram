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
const cases: [string, string, ('module' | 'commonjs' | 'strict')?][] = [
  ['a?.b`c`;', 'optional-chain-template'], ['a?.b.c`d`;', 'optional-chain-template'], ['a.b`c`;', ''], ['(a?.b)`c`;', ''], ['a?.`c`;', 'optional-chain-template'],
  ['const x;', 'declaration-without-initializer'], ['for (const x of y);', ''], ['for (const x;;);', 'declaration-without-initializer'], ['const x = 1, y;', 'declaration-without-initializer'],
  ['let x;', ''], ['for (const x in y);', ''], ['export const x;', 'declaration-without-initializer'], ['{ using x; }', 'declaration-without-initializer'],
  ['super.x;', 'super-new-target'], ['class A extends B { constructor() { super(); } m() { super.x; } }', ''], ['class A { constructor() { super(); } }', 'super-new-target'],
  ['class A extends B { x = () => super(); }', 'super-new-target'], ['({ m() { super.x; }, f: function () { super.x; } });', 'super-new-target'],
  ['({ m() { super.x; }, get g() { return super.y; }, set s(v) { super.z = v; } });', ''],
  ['class A extends B { "constructor"() { super(); } }', ''], ['class A extends B { static constructor() { super(); } }', 'super-new-target'],
  ['class A extends B { constructor(a = super()) { () => super(); } }', ''], ['class A extends B { constructor() { function f() { super(); } } }', 'super-new-target'],
  ['class A { x = super.y; static { super.z; new.target; } }', ''], ['function f() { `${new.target}`; }', ''], ['`${new.target}`;', 'super-new-target'],
  ['new.target;', 'super-new-target'], ['function f() { new.target; () => new.target; }', ''], ['() => new.target;', 'super-new-target'], ['new.target; () => new.target;', '', 'commonjs'],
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
  ['async function f() { async (a = await 1) => 1; }', 'await-yield-in-parameters'], ['async (a = () => 1) => { await 1; };', ''], ['function* g(a = class { [yield]() {} }) {}', 'await-yield-in-parameters'], ['function* g(a = class { x = 1; *m() { yield; } }) {}', ''], ['function* g(a = class { m() { yield; } }) {}', 'strict-mode'],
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
  // strict-mode: where strict code begins and ends
  ['"use strict"; with (a) b;', 'strict-mode'], ['with (a) b;', ''], ['"x"; \'use strict\'; with (a) b;', 'strict-mode'], ['x; "use strict"; with (a) b;', ''], ['("use strict"); with (a) b;', ''], ['with (a) b;', 'strict-mode', 'strict'],
  ['function f() { "use strict"; with (a) b; }', 'strict-mode'], ['function f() { "use strict"; } with (a) b;', ''], ['() => { "use strict"; with (a) b; };', 'strict-mode'], ['({ m() { "use strict"; with (a) b; } });', 'strict-mode'],
  ['if (a) function f() { "use strict"; } else function g(eval) { with (a) b; }', ''], ['if (a) function f() { } else function g(eval) { "use strict"; }', 'strict-mode'], ['l: function f(eval) { "use strict"; }', 'strict-mode'],
  ['class A extends function () { with (a) b; } { }', 'strict-mode'], ['class A { m() { with (a) b; } }', 'strict-mode'], ['@(yield) class A {}', ''], ['@(yield) class A { @(yield) a; }', 'strict-mode'], ['(class { [function () { with (a) b; }]; });', 'strict-mode'], ['export default function () { "use strict"; }', '', 'module'],
  // strict-mode: names
  ['"use strict"; static;', 'strict-mode'], ['static; let; yield; implements;', ''], ['"use strict"; st' + B + 'u0061tic;', 'strict-mode'], ['"use strict"; ({ static: 1 }).static;', ''], ['"use strict"; ({ static });', 'strict-mode'], ['"use strict"; ({ static() {} });', ''],
  ['"use strict"; package: ;', 'strict-mode'], ['"use strict"; var { a: public } = b;', 'strict-mode'], ['"use strict"; var { public: a } = b;', ''], ['class let {}', 'strict-mode'], ['(class yield {});', 'strict-mode'], ['new class static {};', 'strict-mode'],
  ['"use strict"; eval; arguments; eval(1);', ''], ['"use strict"; var eval;', 'strict-mode'], ['var eval, arguments;', ''], ['"use strict"; let [eval] = a;', 'strict-mode'], ['"use strict"; ({ eval: 1 }).eval;', ''], ['"use strict"; try {} catch (eval) {}', 'strict-mode'],
  ['function eval() { "use strict"; }', 'strict-mode'], ['(function eval() { "use strict"; });', 'strict-mode'], ['(function eval() { });', ''], ['function f(eval) { "use strict"; }', 'strict-mode'], ['function f(eval) { function g() { "use strict"; } }', ''],
  ['eval => { "use strict"; };', 'strict-mode'], ['async eval => { "use strict"; };', 'strict-mode'], ['eval => 1;', ''], ['(eval) => { "use strict"; };', 'strict-mode'], ['({ set a(eval) { "use strict"; } });', 'strict-mode'], ['({ eval() { "use strict"; } });', ''],
  ['import { eval } from "a";', 'strict-mode', 'module'], ['import { eval as a } from "a";', '', 'module'], ['import a, * as arguments from "a";', 'strict-mode', 'module'], ['export { a as eval };', '', 'module'],
  // strict-mode: statements, literals, delete
  ['"use strict"; for (var a = 1 in b);', 'strict-mode'], ['for (var a = 1 in b);', ''], ['"use strict"; for (var a in b);', ''],
  ['"use strict"; if (a) function f() {}', 'strict-mode'], ['if (a) function f() {}', ''], ['"use strict"; if (a) ; else function f() {}', 'strict-mode'], ['"use strict"; if (a) { function f() {} }', ''], ['"use strict"; l: function f() {}', 'strict-mode'], ['l: function f() {}', ''],
  ['"use strict"; 010;', 'strict-mode'], ['010; 09;', ''], ['"use strict"; 09.5;', 'strict-mode'], ['"use strict"; 0; 0.5; 0o10;', ''], ['"use strict"; ({ 010: 1 });', 'strict-mode'], ['"use strict"; var { 010: a } = b;', 'strict-mode'],
  ['"use strict"; "' + B + '1";', 'strict-mode'], ['"' + B + '1";', ''], ['"' + B + '01"; "use strict";', 'strict-mode'], ['"use strict"; "' + B + '0";', ''], ['"use strict"; "' + B + '0a' + B + B + '1";', ''], ['"use strict"; "' + B + '00";', 'strict-mode'], ['"use strict"; "' + B + '8";', 'strict-mode'], ['function f() { "' + B + '07"; "use strict"; }', 'strict-mode'],
  ['"use strict"; delete a;', 'strict-mode'], ['delete a;', ''], ['"use strict"; delete ((a));', 'strict-mode'], ['"use strict"; delete (a, b);', ''], ['"use strict"; delete a.b; delete a[b]; delete a();', ''],
  ['class A { #b; m() { delete this.#b; } }', 'strict-mode'], ['class A { #b; m() { delete ((this?.a.#b)); } }', 'strict-mode'], ['class A { #b; m() { delete this.#b.c; delete a?.#b.c; } }', ''], ['class A { #b; m() { delete a?.#b; } }', 'strict-mode'],
  // assignment-target
  ['1 = a;', 'assignment-target'], ['a = 1; a.b = 1; a[b] = 1; (a) = 1; ((a.b)) = 1;', ''], ['this = 1;', 'assignment-target'], ['(a, b) = 1;', 'assignment-target'], ['(a = b) = 1;', 'assignment-target'], ['(a + b) = 1;', 'assignment-target'], ['new.target = 1;', 'super-new-target,assignment-target'],
  ['a?.b = 1;', 'assignment-target'], ['a?.b.c = 1;', 'assignment-target'], ['a?.b().c = 1;', 'assignment-target'], ['(a?.b).c = 1;', ''], ['a?.b[c]++;', 'assignment-target'], ['({ m() { super.x = 1; } });', ''], ['import.meta = 1;', 'assignment-target', 'module'], ['import.meta.a = 1;', '', 'module'],
  ['f() = 1; f() += 1; f()++; for (f() of a);', ''], ['f() = 1;', 'assignment-target', 'strict'], ['f() &&= 1;', 'assignment-target'], ['[f()] = a;', 'assignment-target'], ['f().a &&= 1; [f().a] = b;', ''], ['--f();', 'assignment-target', 'strict'],
  ['1++;', 'assignment-target'], ['++1;', 'assignment-target'], ['-1; !a; a ? b : c;', ''], ['for (1 of a);', 'assignment-target'], ['for (a.b in c);', ''], ['async function f() { for await (1 of a); }', 'assignment-target'], ['for (1;;);', ''],
  ['[a, b.c, , [d], { e, f: g, h: i.j }] = k;', ''], ['[a = 1, { b = 2, c: d = 3 }] = e;', ''], ['[a + 1] = b;', 'assignment-target'], ['[(a)] = b;', ''], ['[(a = 1)] = b;', 'assignment-target'], ['[([a])] = b;', 'assignment-target'], ['({ a: ({ b }) } = c);', 'assignment-target'],
  ['({ a }) = b;', 'assignment-target'], ['[a] += b;', 'assignment-target'], ['[a] ??= b;', 'assignment-target'], ['[a]++;', 'assignment-target'], ['[1]; ({ a: 1 }); [f()] == a;', ''], ['[a += 1] = b;', 'assignment-target'],
  ['[...a] = b;', ''], ['[...a, b] = c;', 'assignment-target'], ['[...a,] = c;', 'assignment-target'], ['[a, ...b,] = c;', 'assignment-target'], ['[...a, b,];', ''], ['[...[a, b]] = c;', ''], ['[...a = 1] = b;', 'assignment-target'], ['[...(a)] = b;', ''], ['[, ...a] = b;', ''],
  ['({ ...a } = b);', ''], ['({ ...a, b } = c);', 'assignment-target'], ['({ ...{ a } } = b);', 'assignment-target'], ['({ ...a.b } = c);', ''], ['({ ...a, b });', ''], ['({ a() {} } = b);', 'assignment-target'], ['({ get a() {} } = b);', 'assignment-target'], ['({ a: b.c = 1 } = d);', ''],
  ['"use strict"; eval = 1;', 'strict-mode'], ['eval = 1;', ''], ['"use strict"; (arguments)++;', 'strict-mode'], ['"use strict"; [eval] = a;', 'strict-mode'], ['"use strict"; ({ eval } = a);', 'strict-mode'], ['"use strict"; ({ a: eval = 1 } = b);', 'strict-mode'], ['"use strict"; ({ eval: a } = b);', ''], ['"use strict"; ({ arguments }); eval.a = 1; arguments[0] = 1;', ''],
  // object-literal
  ['({ a = 1 });', 'object-literal'], ['({ a = 1 } = b);', ''], ['({ a = 1 }).b = c;', 'object-literal'], ['[{ a = 1 }] = b; for ({ a = 1 } of b);', ''], ['[{ a = 1 }];', 'object-literal'], ['({ a: { b = 1 } } = c);', ''], ['({ a = 1 }) => a;', ''], ['f({ a = 1 });', 'object-literal'], ['({ [{ a = 1 }]: b } = c);', 'object-literal'],
  ['({ __proto__: a, "__proto__": b });', 'object-literal'], ['({ __proto__: a, ["__proto__"]: b, __proto__() {} });', ''], ['({ __proto__: a, __proto__ });', ''], ['({ __proto__: a, __proto__: b } = c);', ''],
  // module-goal
  ['function f() { var await; }', 'module-goal', 'module'], ['function f() { var await; }', ''], ['a.await; ({ await: 1 });', '', 'module'], ['with (a) b;', 'strict-mode', 'module'],
];
let bad = 0;
for (const [src, want, context] of cases) {
  let got: string;
  try { got = [...new Set(checkTree(checks, parse(src, { goal: context === 'strict' ? undefined : context, arms: true }), src, context === 'strict' ? { strict: true } : { goal: context ?? 'script' }).map((d) => d.id))].join(','); }
  catch (e) { got = `threw ${String((e as Error).message).slice(0, 200)}`; }
  if (got !== want) { bad++; console.log(`✗ ${JSON.stringify(src)}: want ${want || '(none)'}, got ${got || '(none)'}`); }
}
if (bad) { console.log(`✗ js-checks: ${bad} of ${cases.length} texts wrong`); process.exit(1); }
console.log(`✓ js-checks: ${cases.length} texts as expected`);
