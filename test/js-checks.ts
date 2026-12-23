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
import regexp from '../regexp.ts';

const { parse } = createParser(grammar);
const B = String.fromCharCode(92);   // a backslash, for the escaped spellings
export const cases: [string, string, ('module' | 'commonjs' | 'strict')?][] = [
  ['a?.b`c`;', 'optional-chain-template'], ['a?.b.c`d`;', 'optional-chain-template'], ['a.b`c`;', ''], ['(a?.b)`c`;', ''], ['a?.`c`;', 'optional-chain-template'],
  ['const x;', 'declaration-without-initializer'], ['for (const x of y);', ''], ['for (const x;;);', 'declaration-without-initializer'], ['const x = 1, y;', 'declaration-without-initializer'],
  ['let x;', ''], ['for (const x in y);', ''], ['export const x;', 'declaration-without-initializer'], ['{ using x; }', 'declaration-without-initializer'],
  ['super.x;', 'super-new-target'], ['class A extends B { constructor() { super(); } m() { super.x; } }', ''], ['class A { constructor() { super(); } }', 'super-new-target'],
  ['class A extends B { x = () => super(); }', 'super-new-target'], ['({ m() { super.x; }, f: function () { super.x; } });', 'super-new-target'],
  ['({ m() { super.x; }, get g() { return super.y; }, set s(v) { super.z = v; } });', ''],
  ['class A extends B { "constructor"() { super(); } }', ''], ['class A extends B { static constructor() { super(); } }', 'super-new-target'],
  ['class A extends B { constructor(a = super()) { () => super(); } }', ''], ['class A extends B { constructor() { function f() { super(); } } }', 'super-new-target'],
  ['class A { x = super.y; static { super.z; new.target; } }', ''], ['function f() { `${new.target}`; }', ''], ['`${new.target}`;', 'super-new-target'],
  ['new.target;', 'super-new-target'], ['new new A; new A; new A.b(1);', ''], ['function f() { new.target; () => new.target; }', ''], ['() => new.target;', 'super-new-target'], ['new.target; () => new.target;', '', 'commonjs'],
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
  ['import { eval } from "a";', 'strict-mode', 'module'], ['import { eval as a } from "a";', '', 'module'], ['import a, * as arguments from "a";', 'strict-mode', 'module'], ['export { a as eval }; let a;', '', 'module'],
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
  // an operand of an operator that writes to nothing
  ['-{ __proto__: a, __proto__: b };', 'object-literal'], ['a = { __proto__: a, __proto__: b } + c;', 'object-literal'],
  ['({ a = 1 });', 'object-literal'], ['({ a = 1 } = b);', ''], ['({ a = 1 }).b = c;', 'object-literal'], ['[{ a = 1 }] = b; for ({ a = 1 } of b);', ''], ['[{ a = 1 }];', 'object-literal'], ['({ a: { b = 1 } } = c);', ''], ['({ a = 1 }) => a;', ''], ['f({ a = 1 });', 'object-literal'], ['({ [{ a = 1 }]: b } = c);', 'object-literal'],
  ['({ __proto__: a, "__proto__": b });', 'object-literal'], ['({ __proto__: a, ["__proto__"]: b, __proto__() {} });', ''], ['({ __proto__: a, __proto__ });', ''], ['({ __proto__: a, __proto__: b } = c);', ''],
  // duplicate-bindings
  ['import "a" with { b: "c", "b": "d" };', 'duplicate-bindings', 'module'], ['import a from "a" with { b: "c", d: "c" };', '', 'module'], ['export * from "a" with { b: "c", b: "c" };', 'duplicate-bindings', 'module'], ['export { a } from "a" with { b: "c", b: "c" };', 'duplicate-bindings', 'module'],
  ['let a; let a;', 'duplicate-bindings'], ['let a; var a;', 'duplicate-bindings'], ['var a; let a;', 'duplicate-bindings'], ['var a; var a;', ''], ['let a; { let a; var b; }', ''], ['let a; { var a; }', 'duplicate-bindings'],
  ['let a; function f() { var a; }', ''], ['{ var a; } { let a; }', ''], ['class A {} let A;', 'duplicate-bindings'], ['const [a, { b: a }] = c;', 'duplicate-bindings'], ['let a, \\u0061;', 'duplicate-bindings'], ['function a() {} function a() {}', ''],
  ['function a() {} var a;', ''], ['let a; function a() {}', 'duplicate-bindings'], ['function a() {} function a() {}', 'duplicate-bindings', 'module'], ['function a() {} var a;', 'duplicate-bindings', 'module'], ['async function a() {} function* a() {}', ''],
  ['{ function a() {} function a() {} }', ''], ['"use strict"; { function a() {} function a() {} }', 'duplicate-bindings'], ['{ function a() {} function* a() {} }', 'duplicate-bindings'],
  ['{ async function a() {} async function a() {} }', 'duplicate-bindings'], ['{ function a() {} var a; }', 'duplicate-bindings'], ['{ function a() {} { var a; } }', 'duplicate-bindings'], ['{ function a() {} let a; }', 'duplicate-bindings'],
  ['{ l: function a() {} let a; }', 'duplicate-bindings'], ['{ if (b) function a() {} let a; }', ''], ['function f() { function a() {} function a() {} var a; }', ''], ['function f() { let a; function a() {} }', 'duplicate-bindings'],
  ['class A { static { function a() {} function a() {} var a; } }', ''], ['class A { static { let a; var a; } }', 'duplicate-bindings'], ['switch (b) { case 1: let a; default: let a; }', 'duplicate-bindings'],
  ['switch (b) { case 1: let a; case 2: { let a; } }', ''], ['switch (b) { case 1: function a() {} default: function a() {} }', ''], ['switch (b) { case 1: let a; case 2: var a; }', 'duplicate-bindings'],
  ['switch (b) { default: let a; case 2: let a; }', 'duplicate-bindings'], ['switch (a) { case 1: let a; }', ''], ['for (let a, a;;);', 'duplicate-bindings'], ['for (let a of b) { var a; }', 'duplicate-bindings'], ['for (let a of b) { let a; }', ''],
  ['for (let a;;) var a;', 'duplicate-bindings'], ['for (var a of b) { var a; }', ''], ['for (var a;;) { let a; }', ''], ['let a; for (var a in b);', 'duplicate-bindings'], ['let a; for (var a = 1 in b);', 'duplicate-bindings'],
  ['for (let [a, a] of b);', 'duplicate-bindings'], ['async function f() { for await (const a of b) { var a; } }', 'duplicate-bindings'], ['try {} catch (a) { let a; }', 'duplicate-bindings'], ['try {} catch (a) { var a; }', ''],
  ['try {} catch ([a]) { var a; }', 'duplicate-bindings'], ['try {} catch ([a, a]) {}', 'duplicate-bindings'], ['try {} catch (a) { { let a; } }', ''], ['try {} catch (a) { function a() {} }', 'duplicate-bindings'],
  ['try {} catch (a) { for (var a of b); }', ''], ['let a; try { } catch (b) { var a; }', 'duplicate-bindings'], ['try {} catch {} finally { let a; var a; }', 'duplicate-bindings'], ['function f(a, a) {}', ''],
  ['"use strict"; function f(a, a) {}', 'duplicate-bindings'], ['function f(a, a) { "use strict"; }', 'duplicate-bindings'], ['function f(a, [a]) {}', 'duplicate-bindings'], ['function f(a, a = 1) {}', 'duplicate-bindings'],
  ['function f(a, ...a) {}', 'duplicate-bindings'], ['(a, a) => 1;', 'duplicate-bindings'], ['async (a, a) => 1;', 'duplicate-bindings'], ['({ m(a, a) {} });', 'duplicate-bindings'], ['({ set m([a, a]) {} });', 'duplicate-bindings'],
  ['class A { m(a, a) {} }', 'duplicate-bindings'], ['class A { constructor(a, a) {} }', 'duplicate-bindings'], ['function f(a) { let a; }', 'duplicate-bindings'], ['function f(a) { var a; function a() {} }', ''], ['function f(a) { { let a; } }', ''],
  ['a => { let a; };', 'duplicate-bindings'], ['({ a }) => { const a = 1; };', 'duplicate-bindings'], ['class A { m(a) { let a; } }', 'duplicate-bindings'], ['class A { set m(a) { let a; } get b() { let a; } }', 'duplicate-bindings'],
  ['function f() { let f; }', ''], ['if (b) function f(a) { let a; }', 'duplicate-bindings'], ['if (b) function f(a) {} else function g(b) { let a; }', ''], ['import a, { b as a } from "c";', 'duplicate-bindings', 'module'],
  ['import a from "b"; var a;', 'duplicate-bindings', 'module'], ['import a from "b"; { let a; }', '', 'module'], ['export let a; export { a };', 'duplicate-bindings', 'module'], ['export let a; export { a as b };', '', 'module'],
  ['export default 1; export default 2;', 'duplicate-bindings', 'module'], ['export default 1; export { a as default }; let a;', 'duplicate-bindings', 'module'], ['export { a };', 'duplicate-bindings', 'module'], ['export { a }; { var a; }', '', 'module'],
  ['export { a }; import { a } from "b";', '', 'module'], ['export { a } from "b";', '', 'module'], ['export { a }; { let a; }', 'duplicate-bindings', 'module'], ['export { a as "b", c as b }; let a, c;', 'duplicate-bindings', 'module'],
  ['export * as a from "b"; export * as a from "c";', 'duplicate-bindings', 'module'], ['export default function a() {} let a;', 'duplicate-bindings', 'module'], ['export default class a {} export { a };', '', 'module'],
  // labels, static-block-await, module-goal's names
  ['a: a: b;', 'labels'], ['a: { a: b; }', 'labels'], ['a: b; a: c;', ''], ['a: { b: c; }', ''], ['a: { \\u0061: b; }', 'labels'], ['a: { (function () { a: b; }); }', ''], ['a: { () => { a: b; }; }', ''], ['a: { class B { static { a: c; } } }', ''],
  ['a: { ({ b() { a: c; } }); }', ''], ['break;', 'labels'], ['while (a) break;', ''], ['switch (a) { case 1: break; }', ''], ['a: { break; }', 'labels'], ['a: { break a; }', ''], ['a: break a;', ''], ['a: { break b; }', 'labels'],
  ['a: { b: { break a; } break b; }', 'labels'], ['while (a) { (function () { break; }); }', 'labels'], ['while (a) { () => { break; }; }', 'labels'], ['a: { () => { break a; }; }', 'labels'], ['while (a) { class B { static { break; } } }', 'labels'],
  ['a: while (b) { class B { static { break a; } } }', 'labels'], ['function f() { while (a) break; }', ''], ['continue;', 'labels'], ['switch (a) { case 1: continue; }', 'labels'], ['while (a) switch (b) { case 1: continue; }', ''],
  ['do { if (a) continue; } while (b);', ''], ['a: while (b) continue a;', ''], ['a: b: for (;;) continue a;', ''], ['a: { while (b) continue a; }', 'labels'], ['a: for (;;) b: { continue b; }', 'labels'], ['a: for (b of c) { for (;;) { continue a; } }', ''],
  ['a: while (b) { () => { continue a; }; }', 'labels'], ['while (a) b: function c() {}', 'labels'], ['for (;;) a: b: function c() {}', 'labels'], ['do a: function c() {} while (b);', 'labels'], ['if (a) b: function c() {}', 'labels'],
  ['if (a); else b: function c() {}', 'labels'], ['with (a) b: function c() {}', 'labels'], ['a: function c() {}', ''], ['while (a) { b: function c() {} }', ''], ['if (a) function c() {}', ''], ['class A { static { await 0; } }', 'static-block-await'],
  ['async function f() { class A { static { await 0; } } }', 'static-block-await'], ['class A { static { async () => await 0; } }', ''], ['class A { static { async function f() { await 0; for await (a of b); } } }', ''],
  ['class A { static { for await (a of b); } }', 'static-block-await'], ['async function f() { class A { static { class B { [await 0]; } } } }', 'static-block-await'], ['export { "a" as "b" };', 'module-goal', 'module'],
  ['export { "a" as "b" } from "c";', '', 'module'], ['export { a as "\\uD83C" }; let a;', 'module-goal', 'module'], ['export { a as "\\uD83C\\uDF19" }; let a;', '', 'module'], ['export { "\\uD83C" } from "b";', 'module-goal', 'module'],
  ['export * as "\\uDF19" from "b";', 'module-goal', 'module'], ['export * as "a" from "b";', '', 'module'], ['import { "\\uD83C" as a } from "b";', 'module-goal', 'module'], ['import { "a" as b } from "b";', '', 'module'], ['using a = b;', 'module-goal'],
  ['using a = b;', '', 'module'], ['using a = b;', '', 'commonjs'], ['{ using a = b; }', ''], ['function f() { using a = b; }', ''],
  // private-names
  ['({ #a() {} });', 'private-names'], ['class A { #a; m() { ({ get #a() {} }); } }', 'private-names'], ['({ async *#a() {} });', 'private-names'], ['class A { #a; m() { #a in #a in this; } }', 'private-names'], ['class A { #a; m(b) { #a in b in b; } }', ''],
  ['class A { #a; m() { this.#a; } }', ''], ['class A { m() { this.#a; } }', 'private-names'], ['a.#b;', 'private-names'], ['class A { m() { this.#a; } #a; }', ''], ['class A { #a; m() { class B { n(x) { x.#a; } } } }', ''], ['class A { m() { class B { #a; } this.#a; } }', 'private-names'],
  ['class A { #a; m(x) { #a in x; x?.#a; x?.b.#a; new x.#a(); } }', ''], ['class A { m(x) { #a in x; } }', 'private-names'], ['class A { m(x) { x?.#a; } }', 'private-names'], ['class A { m(x) { new x.#a(); } }', 'private-names'], ['class A { #a; m() { `${this.#a}`; } }', ''],
  ['class A extends B.#a { #a; }', 'private-names'], ['class A { #a; m(B) { class C extends B.#a {} } }', ''], ['class A { #a; [B.#a]; }', ''], ['class A { a = this.#b; #b; static { this.#b; } }', ''], ['class A { #\\u0061; m() { this.#a; } }', ''],
  ['class A { #a; #a; }', 'private-names'], ['class A { #a; #\\u0061() {} }', 'private-names'], ['class A { #a; static #a; }', 'private-names'], ['class A { #a; a; "#a"; }', ''], ['class A { get #a() {} set #a(b) {} }', ''], ['class A { static get #a() {} static set #a(b) {} }', ''],
  ['class A { get #a() {} static set #a(b) {} }', 'private-names'], ['class A { get #a() {} get #a() {} }', 'private-names'], ['class A { get #a() {} #a; }', 'private-names'], ['class A { get #a() {} set #a(b) {} get #a() {} }', 'private-names'], ['class A { async #a() {} *#a() {} }', 'private-names'],
  ['class A { #a; } class B { #a; }', ''], ['export default class { #a; #a; }', 'private-names', 'module'], ['(class { #a; #a; });', 'private-names'], ['class A { @(b.#a) c; #a; }', ''], ['@(b.#a) class A { #a; }', 'private-names'], ['class A { accessor #a; get #a() {} }', 'private-names'],
  // module-goal
  ['function f() { var await; }', 'module-goal', 'module'], ['function f() { var await; }', ''], ['a.await; ({ await: 1 });', '', 'module'], ['with (a) b;', 'strict-mode', 'module'],
];
// regexp-pattern: near-misses of regexp.ts and regexp.checks.ts that test262's `language` tests do not hold, a text and
// whether it is no regular expression. (Checked against V8's RegExp when written; not on every run: it is Node's.)
const patterns: [string, boolean][] = [
  // the same text under other flags: a goal lost or mixed up
  ['/\\u{61}/', false], ['/\\u{61}/u', false], ['/]/', false], ['/]/u', true], ['/x{/', false], ['/x{/u', true], ['/\\-/', false], ['/\\-/u', true], ['/[\\-]/u', false], ['/(?=a)*/', false], ['/(?=a)*/v', true], ['/[(]/u', false], ['/[(]/v', true], ['/\\p{Foo}/', false], ['/\\p{Foo}/u', true],
  // whitespace is a character: skipped, `(? :` would open a group and `{1, 2}` be a quantifier
  ['/(? :a)/', true], ['/{1, 2}/', false], ['/{1,2}/', true], ['/[ -!]/', false], ['/[!- ]/', true], ['/[ -\u00a0]/', false],
  // a pair of surrogates is one character only with a flag: written or escaped
  ['/[😀-😁]/', true], ['/[😀-😁]/u', false], ['/[😁-😀]/u', true], ['/[\\uD83D\\uDE00-\\uD83D\\uDE01]/u', false], ['/[\\uD83D\\uDE00-\\uD83D\\uDE01]/', true],
  // the value of an escape at the end of a range: \n is 10, \cZ 26, \b 8, \101 65; `[\c-a]` is `\`, then c to a
  ['/[\\n-\\cZ]/', false], ['/[\\cZ-\\n]/', true], ['/[\\b-\\t]/', false], ['/[\\t-\\b]/', true], ['/[A-\\101]/', false], ['/[B-\\101]/', true], ['/[\\c-a]/', true], ['/[\\c1-a]/', false], ['/[\\d-a]/', false], ['/[\\d-a]/u', true],
  // group names: alternatives may share one, a group after them may not; `\k` is a letter until a group has a name
  ['/(?<a>x)|(?<a>y)/', false], ['/(?:(?<a>x)|(?<a>y))z/', false], ['/(?:(?<a>x)|(?<a>y))(?<a>z)/', true], ['/(?<a>(?<a>x))/', true], ['/(?<a>x)(?<\\u0061>y)/', true], ['/(?=(?<a>x))\\k<a>/', false],
  ['/\\k<a>/', false], ['/\\k<1>/', false], ['/\\k<a>/u', true], ['/[\\k]/', false], ['/(?<a>.)[\\k]/', true], ['/(?<$𝒜\\u{1d49c}>.)/', false],
  // numbers: groups are counted wherever they stand, with u only; a leading zero is decimal
  ['/\\2(a)/', false], ['/\\2(a)/u', true], ['/\\2(a(?<b>c))/u', false], ['/\\1(?:a)/u', true], ['/a{010,9}/', true], ['/a{08,9}/', false], ['/a{2}{3}/', true], ['/a??/', false], ['/a???/', true], ['/\\b*/', true],
  // flags and modifiers
  ['/a/dgimsuy', false], ['/a/uv', true], ['/(?i-:a)/', false], ['/(?-:a)/', true], ['/(?i-ms:a)/', false],
  // v: strings in a negated class, an intersection holds one only if both sides may
  ['/[^\\q{ab}]/v', true], ['/[^\\q{a|b}]/v', false], ['/[^\\q{a|}]/v', true], ['/[^\\q{ab}&&a]/v', false], ['/[^[\\q{ab}]--a]/v', true], ['/[^a--\\q{ab}]/v', false], ['/[a--b&&c]/v', true], ['/[a&&&b]/v', true], ['/[a&b]/v', false], ['/[a&&b]/u', false],
  ['/\\p{RGI_Emoji}/v', false], ['/\\p{RGI_Emoji}/u', true], ['/\\P{RGI_Emoji}/v', true], ['/[^\\p{RGI_Emoji}]/v', true],
  // properties: a script Unicode may add later is not ours to refuse
  ['/\\p{Lu}\\p{gc=Lu}\\p{Any}\\p{sc=Greek}/u', false], ['/\\p{Script=NotYetAdded}/u', false], ['/\\p{gc=Foo}/u', true], ['/\\p{Lu=Lu}/u', true], ['/\\p{Script}/u', true],
];
// The comma after the rest of an object: an error of a pattern alone, and of the rest alone
cases.push(['({ ...a, } = b);', 'assignment-target'], ['({ c, ...a, } = b);', 'assignment-target'], ['({ d: { ...a, } } = b);', 'assignment-target'], ['({ ...a } = b);', ''], ['({ c, } = b);', ''], ['({ ...a, });', ''], ['({ c: d = { ...a, } } = b);', '']);
cases.push(...patterns.map(([src, wrong]): [string, string] => [`x = ${src};`, wrong ? 'regexp-pattern' : '']));
// The place a diagnostic names, and the earlier one that makes it an error.
export const places: [string, string][] = [
  ['a: { b; a: c; }', 'a@8 <- a@0'], ['a: { break b; }', 'b@11'], ['a: { break; }', 'break;@5'],
  ['let a; b; let a;', 'a@14 <- a@4'], ['let a, a, a;', 'a@7 <- a@4, a@10 <- a@4'], ['{ let f; function f() {} }', 'f@18 <- f@6'], ['{ function f() {} let f; }', 'f@22 <- f@11'], ['function g(a) { let a; }', 'a@20 <- a@11'],
  ['class A { #a; b; #a() {} }', '#a@17 <- #a@10'], ['class A { get #a() {} static set #a(b) {} }', '#a@33 <- #a@14'], ['class A { static set #a(b) {} get #a() {} }', '#a@34 <- #a@21'], ['class A { m() { this.#a; } }', '#a@21'],
  // inside a regular expression: the offset is the file's
  ['a = /(?<b>c)(?<b>d)/;', 'b@15 <- b@8'], ['a; `${/x(?<=y)*/}`;', '*@14'], ['a = /b/gig;', 'g@9 <- g@7'], ['a = /(?q:b)/;', 'q@7'], ['a = /[b-a]/ + /[c-b]/;', 'b-a@6, c-b@16'],
];
let bad = 0;
for (const [src, want] of places) {
  const got = checkTree(checks, parse(src, { arms: true }), src).map((d) => `${src.slice(d.offset, d.end)}@${d.offset}${d.related ? ` <- ${src.slice(d.related.offset, d.related.end)}@${d.related.offset}` : ''}`).join(', ');
  if (got !== want) { bad++; console.log(`✗ ${JSON.stringify(src)}: want ${want}, got ${got}`); }
}
for (const [src, want, context] of cases) {
  let got: string;
  try { got = [...new Set(checkTree(checks, parse(src, { goal: context === 'strict' ? undefined : context, arms: true }), src, context === 'strict' ? { strict: true } : { goal: context ?? 'script' }).map((d) => d.id))].join(','); }
  catch (e) { got = `threw ${String((e as Error).message).slice(0, 200)}`; }
  if (got !== want) { bad++; console.log(`✗ ${JSON.stringify(src)}: want ${want || '(none)'}, got ${got || '(none)'}`); }
}
// A pattern is parsed in time linear in its length: twice the nesting is about twice the rule calls. Every bracket opens
// arms that begin alike (`(`, `(?:`, `(?=`; the three forms of a `v` class), so one more arm read twice per level
// would double the work at each.
// Nested deeper than the stack: an error of its own, not a verdict and not a bare RangeError.
for (const src of [`a = /${'('.repeat(9000)}b${')'.repeat(9000)}/;`, `${'('.repeat(9000)}b${')'.repeat(9000)};`]) {
  let got = 'no error';
  try { checkTree(checks, parse(src, { arms: true }), src); } catch (e) { got = (e as { tooDeep?: true }).tooDeep ? '' : String(e).slice(0, 80); }
  if (got) { bad++; console.log(`✗ 9,000 nested brackets: ${got}, want a TooDeepError`); }
}
process.env.PROF = '1';
const calls = (n: number, open: string, close: string, flags: string, goal: string): number => {
  const p = createParser(regexp);
  p.parse(`/${open.repeat(n)}a${close.repeat(n)}/${flags}`, { goal });
  return [...p.profCounts.values()].reduce((a, b) => a + b, 0);
};
for (const [open, close, flags, goal] of [['(a|', ')*', '', 'legacy'], ['(?:b|(?=c', '))', '', 'legacy'], ['(?<=a|', ')', 'u', 'unicode'], ['[a', ']', 'v', 'unicodeSets'], ['[[a]&&', ']', 'v', 'unicodeSets'], ['[', '--b]', 'v', 'unicodeSets']] as const) {
  const [a, b] = [calls(20, open, close, flags, goal), calls(40, open, close, flags, goal)];
  if (b > 2.2 * a) { bad++; console.log(`✗ ${open}…${close} nested 20 and 40 deep: ${a} and ${b} rule calls, not linear`); }
}
if (bad) { console.log(`✗ js-checks: ${bad} of ${cases.length + places.length} texts wrong`); process.exit(1); }
console.log(`✓ js-checks: ${cases.length + places.length} texts as expected`);
