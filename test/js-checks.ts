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
