// The grammars the portable-targets gates run (test/portable-harness.ts) and their hand-written
// accept / reject lists: each grammar is checked on its lists (test/portable-lists.ts) and on the
// PARITY CORPUS (test/portable-corpus.ts). A hand-written list holds the inputs someone thought
// of; the corpus holds the ones the grammar derives.
//
//   - calc:   operator precedence/associativity, prefix unary, nested grouping.
//   - minijs: a real JavaScript SUBSET — a string/comment lexer, the full operator ladder,
//             call/member/index chains, arrays, and statement forms (the grammar the Go/Rust
//             output is benchmarked against oxc with).
//
// The javascript case also runs a Unicode corpus (non-ASCII accept/reject with lexer messages,
// edits next to multi-byte characters) on the same three parsers.
//

import { CTX_CASES } from './context-cases.ts';
import { HTML_MALFORMED, HTML_WELL_FORMED } from './html-cases.ts';
import { XML_NAMES, XML_NOT_NAMES, XML_NOT_WELL_FORMED, XML_WELL_FORMED } from './xml-cases.ts';
import { GITCONFIG_ACCEPTED, GITCONFIG_REJECTED } from './gitconfig-cases.ts';
import { INERT_SFC, INERT_TEMPLATE } from './inert-cases.ts';

// the sources of test/inert-cases.ts a grammar accepts, or rejects
// (a raw element whose close tag is not finished, in a component body and in a page)
const TYPED_RAW = ['component C() { <style></style x }', 'component C() { <style></sty }', 'component C() { <a><style></styl <b/></a> }', 'component C() { <style>a</style x }'];
// (the last of the page's: more than 64 tokens in one element before the cut, the first number of tokens its strict verdict is asked over)
const TYPED_PAGE = ['<div><textarea></textarea <p>a</p></div>', '<div><textarea>a</texta<p>b</p></div>', '<div><style>a</style <b>c</b></div>', `<div>${'<p>x</p>'.repeat(12)}<textarea>x</textare\n</div>`];
// (a quote open to the end of its line, and over escaped line ends: the next character may close it further on)
const TYPED_QUOTE = ['a = "b;\nc(d);\ne = "f";\n', 'a = "b\\\nc(d);\ne = f;\n', "a = 'b\\\r\nc(d);\\\ne = f;\n", 'a = "b\\\\\\\n\\\nc = d;\n'];
const inertRows = (rows: [string, string][], accepted: boolean): string[] => rows.filter(([, reading]) => (reading !== 'reject') === accepted).map(([src]) => src);

// `parts`: the module's `textDialect(parts)` builds the grammar (a stage of the text dialect)
// instead of its default export.
// entries: per rule the texts that parse and those that do not when a caller parses them as that rule (the parsers are then
// emitted with EmitOptions.entries).
// timed: a parser may not end on these texts, so the lists gate first gives each target's a process of its own and a time limit.
// goals: per goal the grammar declares (Grammar.goals), the texts that parse and those that do not when a caller names
// it; accept / reject are the reading with no goal named.
// typed: texts while a person types them, broken at one place and valid up to it: one raw session in four of the edit fuzzer
// (test/fuzz-edits.ts) starts from one. Its other texts are accepted ones, whose first broken place is wherever an edit falls.
export type Case = { grammar: string; path: string; parts?: Record<string, boolean>; accept: string[]; reject: string[]; typed?: string[]; goals?: Record<string, { accept: string[]; reject: string[] }>; entries?: Record<string, { accept: string[]; reject: string[] }>; timed?: true;
  /** Texts past the nesting limit, which the interpreter has not: every target names the limit. */ tooDeep?: string[] };
// A for-head's no-`in` region (`ctx({ in: false }, Expr)`, the [~In] parameter): it holds for what
// the expression reaches but brackets (parentheses, arguments, an object, array or template, a
// function or arrow block body), which set `in` again, and every alternative of the head that fails
// inside or after it backs out of it. Each verdict is tsc's parser's too.
// Cap propagation (the interpreter's, interpreter.ts): an ArrowFunction is an AssignmentExpression,
// so it admits no operator after it, and an operator whose right operand is an arrow admits none
// either (`x = () => {} || a` is no derivation); a parenthesized or nested arrow (an argument, an
// element) does not cap what holds it. Each verdict is the productions'. The cap also passes up
// through any construct whose rightmost child is the arrow as a full operand: the conditional's
// last branch, a spread (`ConditionalExpression : … ? AssignmentExpression : AssignmentExpression`,
// `SpreadElement : ... AssignmentExpression`), so `a ? b : () => {} || x` is no derivation, and
// after a line break the `+` begins the next statement. tsc rejects each reject; acorn accepts
// `a ? b : () => {} ? c : d` (its defect: the arrow is the conditional's last AssignmentExpression).
// The demand form's rows (test/fixtures/patterndemand.ts), for it and its eager twin: nested
// containers re-parsed by their own twins (`[[[a]]]`), an `=` child (ASSIGNED), an inner demand
// operator inside a twin's child (`[[a] = b] = x`), a container that is no `=` operand.
const PATTERN_DEMAND = {
  accept: ['a = 1;', 'a.b = 1;', '(a) = 1;', 'f() = 1;', '1 = x;', '[a, b] = x;', '[a = 1] = x;', '[...a] = x;', '[a,] = x;', '[[a], {b}] = x;',
    '({a, b: c} = x);', '({...a} = x);', '({a: [b, ...c]} = x);', '[...[a, b]] = x;', '({a: b.c = 1} = x);', '[f(), 1] = x;', '({a: 1} = x);',
    '[[[a]]] = x;', '[[a] = [b]] = x;', '[a = [b + c]] = x;', 'x = [a] = y;', '[a] + 1;', '[a + b];', '[...a, b];', 'a = b = c;', '([a + b]) = x;', '[a].b = x;'],
  reject: ['[a + b] = x;', 'a + b = 1;', '[...a, b] = x;', '[...a,] = x;', '({...a, b} = x);', '({a: b + c} = x);', '[[a + 1]] = x;',
    '[[[a + 1]]] = x;', '[[a + b] = c] = x;', '({a: [b + 1]} = x);', '[a, [b, [c + d]]] = x;', 'x = [a + b] = y;', '[[...a, b]] = x;'],
};
const CAP_PROPAGATION = {
  accept: ['x = (() => {}) || a;', 'x = f(() => {}) || a;', 'x = a || f(() => {}) || c;', 'x = [() => {}] || a;', 'x = a ? () => {} : b || c;', 'x = () => {}, y;',
    'a ? b : () => {};', 'x = a ? b : () => {}, y;', 'x = a ? b : c => d || e;', '[...() => {}];', 'a ? b : () => {}\n+x;', 'function* g() { a ? b : yield; }'],
  reject: ['x = () => {} || a;', 'x = y => {} || a;', 'x = async () => {} || a;', 'x = () => {} ? a : b;', 'b = a = () => {} || c;',
    'a ? b : () => {} || x;', 'a ? b : () => {} ? c : d;', 'x = a ? b : c ? d : () => {} || e;', '[...() => {} || x];', 'f(...() => {} || x);',
    'function* g() { a ? b : yield || x; }'],
};
// The mixfix operand re-bind (the interpreter's matchMixfixLed, PrattRule.ledRebind): a led
// `<L1> $ <L2> …` whose greedy operand took the L2 it needs is retried with the operand capped at
// each depth-0 L2 inside it. TypeScript: an `infer` constraint takes the conditional's `?`
// (`infer U extends string ? U : never`, TS 4.7), a parenthesized arrow with a return type takes the
// ternary's `:` (`b ? (c) : d => e`), a postfix `T?` takes the conditional's `?` before a word that
// begins no type (`? if :`). The rejects miss the rest after the re-bound operand.
const REBIND = {
  ts: {
    accept: ['type X<T> = T extends infer U extends string ? U : never;', 'type X<T> = T extends (infer U extends number ? 1 : 0) ? U : never;',
      'type C<T> = T extends number ? if : "o";', 'type C<T> = T extends number[] ? if : "o";', 'let v = b ? (c) : d => e;', 'let v = a ? (b) => (c): d => e;',
      'let v = x ? y => ({ y }) : z => ({ z });', 'let v = a ? b ? c : (d) : e => f;', 'let v = a ? (b) : c => (d) : e => f;', 'let v = a ? (b) : c => {};'],
    // The last: the re-bound conditional ends in a block-bodied arrow, so it is capped (CAP_PROPAGATION).
    reject: ['type X<T> = T extends infer U extends string ? U;', 'type X<T> = T extends infer U extends string ? : never;', 'let v = b ? (c) : d =>;', 'let v = a ? (b) : c => {} || x;'],
  },
};
const NO_IN_HEADS = {
  accept: [
    'for (var a = (b in c) in d);', 'for (a = (b in c) in d);', 'for (x = (y = (a in b)) in c);',
    'for (x = () => { a in b; } in c);', 'for (x = function () { return a in b; } in c);',
    'for (var a = f(b in c) in d);', 'for (x = () => { for (a in b); } in c);',
    'for (var a = () => { for (b in c) d in e; } in f);', 'for (var a = (b, c in d) in e);',
    'for (let [a = b in c] of d);', 'for (var a = { b: c in d } in e);', 'for (var a = `${b in c}` in d);',
    'for (x = (() => a in b);;);', 'for (x = (a in b) in c in d);',
  ],
  // A for-in left side that is no LeftHandSideExpression (14.7.5: `for ( LeftHandSideExpression in
  // Expression )`): no derivation in JavaScript, which reads `accept` without them and rejects them;
  // tsc's parser reads any expression there (its checker reports it), so TypeScript's grammar, whose
  // oracle that parser is, accepts them.
  nonLhsLeft: [
    'for (a = (b in c) in d);', 'for (x = (y = (a in b)) in c);',
    'for (x = () => { a in b; } in c);', 'for (x = function () { return a in b; } in c);',
    'for (x = () => { for (a in b); } in c);', 'for (x = (a in b) in c in d);',
  ],
  // The same brackets, in a left side that is one (JavaScript).
  jsLhsLeft: [
    'for (x[() => { a in b; }] in c);', 'for (x[function () { return a in b; }] in c);',
    'for (x[(a in b)].y in c);', 'for (x[`${a in b}`] of c);',
    // a prefix operator inside a member's object or under a name `await` (no operator outside [Await])
    'for ((!x).y in z);', 'for ((typeof x)[0] of y);', 'function f() { for (await of y); }', 'function f() { for (await.x in y); }',
  ],
  // A left side that begins with a prefix operator: a UnaryExpression / UpdateExpression, no
  // LeftHandSideExpression, so JavaScript has no derivation (a level read refuses the prefix
  // operators: grammar-analysis levelCaps); tsc's parser reads an expression there (TypeScript accepts).
  prefixLeft: [
    'for (!x in y);', 'for (~x of y);', 'for (+x in y);', 'for (-x of y);', 'for (typeof x in y);', 'for (void x of y);',
    'for (delete x.y in z);', 'for (++x of y);', 'for (--x in y);', 'async function f() { for (await x of y); }',
    'async function f() { for await (await x of y); }',
  ],
  jsNonLhsLeft: ['for (a = x in b) c;', 'for (a = x + y in b) c;', 'for (a + b in x);', 'for (a = b ? x in c : y in d) e;', 'for (a ? b : c in d);', 'for (x => x in y);', 'for (x++ of y);', 'for (x-- in y);'],
  reject: ['for (var a = b in c;;);', 'for (var a = b in c in d;;);', 'for (var a = b, c = d in e;;);'],
};
// The restrictions of a `for` head (14.7.4, 14.7.5), the same in both grammars: the C-style head's
// first expressions are Expression[~In] and do not begin with `let [`; a for-in left side does not
// begin with `let [`, a for-of one with `let` or `async of`, a `for await` one with `let`; a
// declaration before `in` / `of` has one binding, a `using` one no pattern and no `in`; `for await`
// has only the `of` forms. Each verdict
// is the productions'; test/js-conformance.ts lists where tsc's parser departs from them.
const FOR_HEADS = {
  accept: [
    'for (a = (b in c);;);', 'for (f(a in b), [c in d];;);', 'for (a; b in c; d in e);', 'for (x = a ? b in c : d;;);',
    'for (let;;);', 'for (let = 1;;);', 'for (let.x;;);', 'for ((let)[0] = 1;;);', 'for (let[a] = 1;;);',
    'for (let in x);', 'for (let.x in x);', 'for (let [a] in x);', 'for ((let) of x);', 'for (let of of x);',
    'for (async of => 1;;);', 'for (async.x of y);', 'for ((async) of y);', 'for (async in y);', 'for (of of y);',
    'for (using of x);', 'for (using [a] of x);', 'for (using [a] in x);', 'for (var a = 1 in b);', 'for (var a of b); for (var [a] in b);',
    'async function f() { for await (async of x); for await (x.y of z); for await (const [a] of b); for await ((let) of c); }',
    'async function f() { for await (var a of b) for await (using x of y) for await (await using x of y); }',
  ],
  reject: [
    'for (a = b in c;;);', 'for (a in b in c;;);', 'for (a in b;;);', 'for (a, b in c;;);', 'for (x = y = a in b;;);',
    'for (x = a, b in c;;);', 'for (let[0] = 1;;);', 'for (let[0] in x);', 'for (let.x of y);', 'for (let of x);',
    'for (let[0] of x);', 'for (async of x);', 'for (async of => 1 of x);', 'for (var a, b of c);',
    'for (let a, b in c);', 'for (const a, b of c);', 'for (using a, b of c);', 'for (using a in b);', 'for (using {a} of b);',
    'async function f() { for await (a in b); }', 'async function f() { for await (;;); }',
    'async function f() { for await (var a in b); }', 'async function f() { for await (let a = 1;;); }',
    'async function f() { for await (let.x of y); }', 'async function f() { for await (let of y); }',
  ],
};
// A repetition whose element is one Pratt call and whose next step refuses every token a dirty
// failure of the call stops at (parser-ir.ts, `doomed`: an argument list `(` sep(Expr) `)`)
// takes no mark per element: an element that fails after its NUD matched (an operator that needs a
// target) leaves the list to fail at `)`, and the call's frame undoes it. Each verdict is the
// productions'; the rejected ones are each such a failure, in one argument or a later one.
const CALL_ARGS = {
  accept: [
    'f();', 'f(a,);', 'f(a, b,);', 'f(a = b, c += d);', 'f(a)(b)(c, d);', 'new C(a, ...b);', 'f(...a, b);',
    'f(a ? b : c, d => e, [f] = g);', 'f((a + b));', 'f(a)[b] = c;',
  ],
  reject: [
    'f(a + b = c);', 'f(a, b + c = d);', 'f(a++ = b);', 'f(a, b * c = d);', 'f(-a ** b);', 'new C(a + b = c);',
    'f(a, b, c + d += e);', 'f(a)(b + c = d);', 'f(a, b++ ++);', 'f(a + b = c,);',
  ],
};
// An IdentifierReference is no reserved word: a reserved word with no expression form of its own
// is no expression, in both grammars (`notReservedExpr`).
const RESERVED_EXPRS = {
  accept: [
    'a in b;', 'a instanceof B;', 'x = function () {};', 'export default x;', 'f(this, null, true);',
    'var [a] = b;', 'var[a] = 1;', 'var [a, ...b] = c;', 'for (var [a] of b);', 'for (var a in b);', 'for (var of of y);',
  ],
  reject: [
    'in;', 'x\nin;', 'instanceof;', 'x = default;', 'f(export);', 'extends;', 'a\nextends;', 'x = function;',
    'x = const;', 'f(if);', 'x = a ? in : b;',
    // `var` begins only a variable statement or a for-head declaration, never an expression
    'x = var;', 'var.x;', 'f(...[var]);', 'for (var of X) {}', 'for (var of of) {}', 'for (var of of.x);', 'for (var in X) {}', 'for (var;;);',
    'var [...x = a] = a;', 'for (var [...x = a] of b);',
  ],
};
// A binding rest element is last in its list, nothing follows it (not even `,`), and a rest parameter
// has no initializer (javascript.ts, restIsLast; test262's rest-not-final / rest-params-trailing-comma /
// dflt-params-rest files). JavaScript only: tsc's parser accepts these and its checker reports them.
const JS_REST_LAST = {
  accept: [
    'function f(a, ...b) {}', '(a, ...[b, c]) => a;', 'var [a, , ...{ length }] = b;', 'var { a, ...b } = c;', 'f = ([...a]) => a;',
  ],
  reject: [
    'function f(...a, b) {}', 'function f(...a,) {}', 'function f(...a = 1) {}', '(...a,) => a;', 'async (...a, b) => a;',
    'class C { m(...a,) {} }', 'var [...a, b] = c;', 'var [...a,] = c;', 'f = ([...[a], b]) => a;', 'var { ...a, b } = c;', 'var { ...a, } = c;',
  ],
};
// SpreadElement stands only in an argument list or an array literal (an object literal's `...` is the
// property's), in both grammars (tsc: TS1109 / TS1135 elsewhere): never an operand of an operator, a
// parenthesised expression, an initializer, a template hole, an index or a conditional branch. The
// valid positions are in the lists already (`f(...a, b);`, `new C(a, ...b);`, `[...a, b] = x;`).
const SPREAD_POSITIONS = {
  reject: [
    '...x;', 'var af = ...x => x;', 'a + ...b;', '(...a);', '(a, ...b);', 'x = ...a;', 'f(a + ...b);', '[a + ...b];',
    'f(......a);', 'a ? ...b : c;', 'a[...b];', '`${...a}`;', 'typeof ...a;', 'if (...a) {}', '({a: ...b});',
  ],
};
// A for-in / for-of head's binding has no initializer (14.7.5 ForBinding; javascript.ts ForBinding), Annex
// B's `for (var x = 1 in o)` aside (it is in FOR_HEADS). JavaScript only: tsc's parser accepts these.
const JS_FOR_INITIALIZER = {
  reject: ['for (let x = 1 of y);', 'for (var [a] = 0 in o);', 'for (let a = 0 in o);', 'for (using x = o of y);', 'async function f() { for await (const x = 1 of y); }'],
};
// A binding pattern has an initializer outside a for-in / for-of head (14.3.2 `VariableDeclaration :
// BindingPattern Initializer`, 14.7.4 for a C-style head; javascript.ts Binding, ForBinding). JavaScript only:
// tsc's parser accepts them (its checker reports "A destructuring declaration must have an initializer").
const JS_PATTERN_INITIALIZER = {
  reject: ['var [];', 'let {};', 'var a, {b};', 'export let [a];', 'for (var [];;);', 'for (let a = 1, {b};;);'],
};
// CoalesceExpression's operands are BitwiseORExpressions (13.13 `CoalesceExpressionHead ?? BitwiseORExpression`):
// JavaScript's `??` takes no unparenthesised `||` / `&&` on either side (javascript.ts operandsAt). tsc's parser
// reads `??` below `||` with any operands (its checker reports TS5076), so TypeScript accepts the mixing.
const COALESCE_MIX = {
  accept: ['a ?? b ?? c;', '(a || b) ?? c;', 'a ?? (b && c);', 'a | b ?? c | d;', '!a ?? b + c;', 'a ?? b ? c : d || e;', 'x = a ?? b;', 'a || b ? c ?? d : e && f;', 'a in b ?? c;'],
  mixed: ['a ?? b || c;', 'a || b ?? c;', 'a ?? b && c;', 'a && b ?? c;', 'a ?? b ?? c || d;', 'x = a ?? b || c;', 'f(a, b ?? c && d);', 'a ? b : c ?? d || e;', 'a || b && c ?? d;'],
};
// [Await] and [Return] with no goal named, and SuperProperty (JavaScript). `await using`, a for head's `await
// using` and `for await` are [+Await] forms (LexicalDeclaration, ForDeclaration, ForInOfStatement), so a
// non-async function body has none of them, as it has no `await` operator; ClassStaticBlockStatementList is
// StatementList[~Return], so `return` in a static block has no parse whatever encloses the class;
// SuperProperty is `super . IdentifierName` or `super [ Expression ]`, so `super.#x` has none (`super.y.#x`
// is a MemberExpression's `. PrivateIdentifier`). With no goal the top level keeps both readings (`return;`,
// `await using x = null;`, `for await (x of y);`). tsc's parser reads every row (its checker reports the
// rejected ones): TypeScript keeps them.
const JS_AWAIT_RETURN_SUPER = {
  accept: ['async function f() { await using x = null; }', 'async function f() { for (await using x of y); }', 'async function f() { for await (x of y); }', 'class C { static { await using x = null; } }',
    'class C { static { function f() { return; } } }', 'class C { static { () => { return; }; } }', 'class C { m() { return; } }', 'class C extends B { m() { super.x; super[x]; } }', 'class C extends B { #x; m() { super.y.#x; } }',
    'return;', 'await using x = null;', 'for await (x of y);'],
  jsReject: ['function f() { await using x = null; }', 'function* g() { await using x = null; }', 'class C { m() { await using x = null; } }', 'function f() { for (await using x of y); }', 'function f() { for await (x of y); }',
    'class C { static { return; } }', 'function f() { class C { static { return; } } }', 'class C extends B { #x; m() { super.#x; } }', 'class C extends B { #x; m() { super.#x(); } }'],
};
// JavaScript's goals (docs/GRAMMAR.md "Goals"): a Script has no `return` at its top, no module item, no
// `import.meta` (anywhere in it) and `await` as an identifier; a Module has the module items and `await` as
// the operator at its top, and no `return` there; CommonJS (Node's wrapper: a function body) is a Script with
// `return`. No goal named is the `accept` reading above (all of them). Each verdict is acorn's for its
// sourceType (commonjs: 'script' with allowReturnOutsideFunction).
const JS_GOAL_TEXTS = {
  ret: ['return;', 'if (a) return 1;'],
  mod: ['export {};', 'export const x = 1;', 'export default 1;', 'export * from "m";', 'import x from "m";', 'import "m";', 'import.meta;', 'x = import.meta.url;', 'new import.meta.x();', 'function f() { return import.meta.url; }'],
  topAwait: ['await 0;', 'await using x = null;', 'for await (x of y);'],
  all: ['function f() { return; }', 'import("m");', 'await(0);', 'async function f() { await 0; }', 'using x = null;', 'a <!--b;'],
  // Annex B.1.1's comments, a script's alone: `<!--` anywhere, `-->` first on its line. (`a <!--b;` above parses in every goal,
  // to `a` or to `a < !--b`: a lexer that is not handed the goal gives one tree for both.)
  html: ['a <!-- b c', '--> a b', 'a;\n --> b c', '/* a\n */ /**/ --> b c\nd;', 'a;\u2028--> b c', '<!-- a b\n--> c d'],
  notFirst: ['a --> b c', '/* a */ x --> b c', 'a;\n b --> c d', '`\n` --> b c'],
};
// (`html`: whether the grammar has Annex B.1.1's comments; javascriptreact.ts leaves them out, so it refuses them in every goal)
const jsGoals = (html: boolean) => ({
  script: { accept: [...JS_GOAL_TEXTS.all, ...(html ? JS_GOAL_TEXTS.html : []), 'var await;'], reject: [...(html ? [] : JS_GOAL_TEXTS.html), ...JS_GOAL_TEXTS.notFirst, ...JS_GOAL_TEXTS.ret, ...JS_GOAL_TEXTS.mod, ...JS_GOAL_TEXTS.topAwait, 'class C { static { return; } }'] },
  module: { accept: [...JS_GOAL_TEXTS.all, ...JS_GOAL_TEXTS.mod, ...JS_GOAL_TEXTS.topAwait], reject: [...JS_GOAL_TEXTS.html, ...JS_GOAL_TEXTS.ret, 'var await;', 'export {}; return;'] },
  commonjs: { accept: [...JS_GOAL_TEXTS.all, ...JS_GOAL_TEXTS.ret, ...(html ? JS_GOAL_TEXTS.html : []), 'var await;'], reject: [...(html ? [] : JS_GOAL_TEXTS.html), ...JS_GOAL_TEXTS.notFirst, ...JS_GOAL_TEXTS.mod, ...JS_GOAL_TEXTS.topAwait, 'export {}; return;'] },
});
const JS_NO_GOAL = [...JS_GOAL_TEXTS.ret, ...JS_GOAL_TEXTS.mod, ...JS_GOAL_TEXTS.topAwait, ...JS_GOAL_TEXTS.all, 'var await;', 'export {}; return;'];
// An object binding pattern's rest is `... BindingIdentifier` (13.3.3 BindingRestProperty), never a
// pattern, in both grammars (tsc's parser reads a property name after `...`); an array binding
// pattern's rest may be one (`var [...{a}] = b;`: test262's valid dstr `ary-ptrn-rest-obj-*` files).
const BINDING_REST_PROPERTY = {
  reject: ['var {...{a}} = b;', 'var {...[a]} = b;', 'function f({...{a}}) {}', 'for (const {...[a]} of b);'],
};
// A switch's statements stand inside a clause (14.12 CaseBlock), in both grammars (tsc's parser:
// TS1130); JavaScript has at most one `default`, tsc's parser takes any number (its checker reports a
// second). An optional chain's computed member takes an Expression (`?. [ Expression ]`), in both.
const SWITCH_AND_CHAIN = {
  accept: ['switch (v) { case 0: default: }', 'a?.[0, 1];'],
  reject: ['switch (v) { a = 2; case 0: }', 'switch (v) { a; }', 'a?.[0,];'],
  jsReject: ['switch (v) { default: default: }', 'switch (v) { default: case 1: default: }'],
  tsAccept: ['switch (v) { default: default: }'],
};
// A decimal literal is the longest one (12.9.3): an integer part followed by `.` takes the fraction, and
// the unit after the literal is no IdentifierStart (`1.` then `_5`, `toString`, `n`: no token), in both
// grammars (tsc's scanner: TS6188 / TS1351). A space or a second `.` ends the literal first.
const NUMERIC_FRACTION = {
  accept: ['x = 1..toString();', 'x = 1 .toString();', 'x = 1.;', 'x = 1.e1;', 'x = 1.0_1;', 'x = .1._x;', 'x = 1.5e1.x;', 'x = 0..a;'],
  reject: ['x = 10._1;', 'x = 10._e1;', 'x = 10._;', 'x = 1.toString();', 'x = 0.n;', 'x = 0.a;'],
  jsReject: ['x = 08._5;', 'x = 08.x;'],
};
// TypeScript's `import` is an expression only where tsc's parser reads one: before `(` (any argument
// list), `<` or `.` (any name: `import.foo` is the checker's error). Nowhere else is it an identifier.
const TS_IMPORT_EXPRS = {
  accept: ['x = import(...a);', 'x = import(a, b, c,);', 'x = import.foo;'],
  reject: ['import;', 'x = import;', '(import);', 'import => 1;', 'x = import`x`;', 'x = import[0];', 'x = import?.(a);', 'x = new import(a);', 'x = import!;'],
};
// A `using` binding is a BindingIdentifier (BindingList[~Pattern]); a getter takes no parameter and a
// setter exactly one FormalParameter (15.4); `throw`, an arrow's `=>` and the `async` of an async arrow
// or method are restricted productions ([no LineTerminator here]). TypeScript keeps tsc's parser, which
// rejects only the `async` ones. The accept rows are the near misses: the same forms where nothing is
// restricted (a `using` that is an object, a setter's default value, a line break where one is allowed).
const RESTRICTED_FORMS = {
  accept: [
    'using[0] = 1;', '({ set a(p = 1) {} });', '({ get a() {}, set a(p) {} });', 'class C { async\nfoo() {} }', 'async\nfunction f() {}',
    'x =>\nx;', 'throw (\n1);',
  ],
  js: [
    '{ using [] = b; }', '{ using x = null, {} = null; }', 'async function f() { await using {a} = b; }',
    '({ get a(p) {} });', '({ set a() {} });', '({ set a(...p) {} });', '({ set a(p, q) {} });', 'class C { set a(p,) {} }', 'class C { get a(p = 1) {} }',
    'throw\n1;', 'f = x\n=> x;', 'f = ()\n=> 1;', 'f = async (a)\n=> a;', 'f = async x\n=> x;', 'x = { async\nm() {} };',
  ],
  ts: ['async\n(a) => a;', 'f = async x\n=> x;', 'x = { async\nm() {} };'],
};
// A `(` after a line break continues the expression (`foo⏎(a)` is a call, no ASI before it), so an
// `=>` after the call has no parse, in both grammars. The recovering parse repairs it; it once found
// `foo;` then the arrow `(a) => a;` with no repair, a reading no strict parse has (recovery-family.ts
// riFrame: a recovering frame that keeps no repair has the native outcome).
const CALL_THEN_ARROW = { reject: ['foo\n(a) => a;', 'x = foo\n(a, b) => a;'] };
// `export` takes a declaration (16.2.3), never another statement, in both grammars
// (`exportDeclaration`); TypeScript's also takes `using`, as tsc's parser does.
// JavaScript decorators (the decorators proposal): a DecoratorList belongs to a class, a
// declaration or an expression, and an exported class takes it before `export` or after it,
// not both. No other declaration takes one.
// A decorator's name is an IdentifierReference[?Yield, ?Await] (tsc: parseDecoratorExpression,
// 1109): `@await` / `@yield` name nothing where the context makes the word an operator, in both
// grammars; elsewhere they are names.
const DECORATOR_CTX_WORDS = {
  accept: ['function f() { @await class C {} }', '@yield class C {}', 'function g() { @yield.x() class C {} }', 'async function f() { @awaitx class C {} }'],
  reject: [
    'async function f() { @await class C {} }', 'function* g() { @yield class C {} }', 'async function f() { @await.x class C {} }',
    'async function f() { class C { @await m() {} } }', 'function* g() { x = @yield class {}; }',
  ],
};
// OptionalChainingPunctuator :: `?.` [lookahead ∉ DecimalDigit] (tsc's scanner agrees, both
// grammars): before a digit `?.` is the conditional's `?` and a number (`a ?.5 : b`); elsewhere,
// a space included, it is the optional chain (`a ?. 5` has no parse).
const OPTIONAL_CHAIN_DIGIT = {
  accept: ['x = true ?.30 : false;', 'a ?.5:1;', 'a ?.0e1 : b;', 'a?.b ?.5 : c;', 'a ?. b;'],
  reject: ['a?.5;', 'a ?. 5;', 'a ?.5'],
};
const JS_DECORATORS = {
  accept: [
    '@d class C {}', '@a @b() class C {}', 'export @d class C {}', '@d export class C {}', '@a @b export class C {}',
    '@d\nexport class C {}', 'export default @d class {}', '@d export default class {}', '@d export default class C {}',
    'x = @d class {};', 'x = @a @b class C {};', 'f(@a @b class {});',
  ],
  reject: [
    '@d function f() {}', '@d async function f() {}', '@d var x;', '@d export var x;', '@d export function f() {}',
    '@d export { a };', '@d export * from "m";', '@d export default x;', '@d export default function () {}',
    '@d import x from "m";', '@d export @e class C {}', '@d export default @e class {}', '@d export x;',
    'export @d default class {}', '@d default class C {}', 'x = @d function () {};',
    // DecoratorMemberExpression begins with an IdentifierReference: no reserved word
    '@import class C {}', '@this class C {}', '@class class C {}', '@import.meta class C {}',
  ],
};
// A template token referenced outside a Pratt NUD / postfix position (a `tok` step that carries
// its hole rule: an optional-chain tail `?.` template, TypeScript's decorator tail) is matched with
// its `${…}` holes, as the interpreter does, in every target: with no hole, with several, nested.
const TEMPLATE_STEPS = {
  js: {
    accept: ['a?.`x${y}`;', 'a?.`x${y}m${z}t`;', 'a?.`x${`y${z}`}`;', 'a?.`x`;', 'a?.b`x${y}`;', 'a?.`x${y}`();', 'a?.`${a?.`${b}`}`;'],
    reject: ['a?.`x${`;', 'a?.`x${y`;', 'a?.`x${}`;', 'new a?.`x${y}`;', '@x`a${b}c` class C {}', 'a!`x${y}`;'],
  },
  ts: {
    accept: ['@x`a${b}c` class C {}', 'a?.`x${y}`;', 'a!`x${y}`;', 'a?.`x${y}m${z}t`;', 'a?.`x${`y${z}`}`;', '@x`${`a${b}`}` class C {}',
      '@x`a` class C {}', 'a?.`x`;', '@x.y`a${b}` class C {}', '@x`a${b}`.y class C {}', 'a?.b`x${y}`;', 'a?.`x${y}`();',
      'x = @d`${a}` class {};', 'a!?.`x${y}`;'],
    reject: ['a?.`x${`;', '@x`a${}` class C {}', 'a?.`x${y`;', 'new a?.`x${y}`;', '@x`a${b` class C {}', '@x`${}` class C {}'],
  },
};
// A template's hole is an Expression (ECMAScript 13.2.8 `TemplateSpans : ${ Expression[+In] } …`), so a
// comma list stands in it unparenthesised, in every position a template stands (an argument, a tagged or
// nested template, a for-init where `in` is otherwise excluded); TypeScript's template literal TYPE holds
// one Type, so a comma there has no parse (tsc 5.9.3).
const TEMPLATE_HOLES = {
  js: {
    accept: ['x = `${a, b}`;', '`${a, b}`;', 'f(`${a, b}`, c);', 'x = `a${a, b, c}b${d, e}c`;', 'x = tag`${a, b}`;',
      'x = `${`${a, b}`, c}`;', 'x = `${a = 1, () => b}`;', 'function f(a = `${b, c}`) {}', 'for (x = `${a, b in c}`;;);'],
    reject: ['x = `${a,}`;', 'x = `${,a}`;', 'x = `${a, }`;', 'f(`${a,`);'],
  },
  ts: {
    accept: ['x = f<T>`${a, b}`;', 'x = `${a as B, c}`;', 'x = `${<T>a, b}`;', 'x = `${a!, b satisfies C}`;'],
    reject: ['type T = `${A, B}`;', 'let x: `a${A, B}b`;', 'type T = A extends `${infer U, V}` ? 1 : 2;'],
  },
};
// A template's escapes (ECMAScript 13.15 / 12.9.6; TypeScript-only rows: tsc 5.9.3's parser): an
// UNTAGGED template (NoSubstitutionTemplate, TemplateHead / Middle / Tail outside a tag) has a cooked
// value, so a NotEscapeSequence (`\u` without hex digits, `\x1`, `\u{110000}`, legacy octal `\01`, `\8`,
// `\9`) is a syntax error in it, in every piece; a TAGGED one allows them. Tagged-ness is the grammar's
// (what precedes the template: a member / call / `new` operand, a TypeScript `!` or type arguments),
// never a guess from the previous token. A type-level template is checked as tsc checks it: its
// pieces when it has a substitution, not at all when it has none.
const TEMPLATE_ESCAPES = {
  js: {
    accept: [
      // a backslash takes the next unit (an escaped closer, an escaped hole opener)
      'a = `\\``;', 'a = `\\${b}`;', 'a = `${b}\\`${c}\\``;',
      'tag`\\u`;', 'tag`\\u${b}`;', 'tag`${b}\\u${c}`;', 'tag`${b}\\u`;', 'tag`\\x1`;', 'tag`\\x1${b}`;',
      'tag`${b}\\x1${c}`;', 'tag`${b}\\x1`;', 'tag`\\u{110000}`;', 'tag`\\u{110000}${b}`;',
      'tag`${b}\\u{110000}${c}`;', 'tag`${b}\\u{110000}`;', 'tag`\\01`;', 'tag`\\01${b}`;', 'tag`${b}\\01${c}`;',
      'tag`${b}\\01`;', 'tag`\\8`;', 'tag`\\8${b}`;', 'tag`${b}\\8${c}`;', 'tag`${b}\\8`;', 'a = `\\u0041`;',
      'tag`\\u0041`;', 'a = `\\u0041${b}`;', 'tag`\\u0041${b}`;', 'a = `${b}\\u0041${c}`;', 'tag`${b}\\u0041${c}`;',
      'a = `${b}\\u0041`;', 'tag`${b}\\u0041`;', 'a = `\\x41`;', 'tag`\\x41`;', 'a = `\\x41${b}`;',
      'tag`\\x41${b}`;', 'a = `${b}\\x41${c}`;', 'tag`${b}\\x41${c}`;', 'a = `${b}\\x41`;', 'tag`${b}\\x41`;',
      'a = `\\u{10FFFF}`;', 'tag`\\u{10FFFF}`;', 'a = `\\u{10FFFF}${b}`;', 'tag`\\u{10FFFF}${b}`;',
      'a = `${b}\\u{10FFFF}${c}`;', 'tag`${b}\\u{10FFFF}${c}`;', 'a = `${b}\\u{10FFFF}`;', 'tag`${b}\\u{10FFFF}`;',
      'a = `\\0`;', 'tag`\\0`;', 'a = `\\0${b}`;', 'tag`\\0${b}`;', 'a = `${b}\\0${c}`;', 'tag`${b}\\0${c}`;',
      'a = `${b}\\0`;', 'tag`${b}\\0`;', 'a = `\\q`;', 'tag`\\q`;', 'a = `\\q${b}`;', 'tag`\\q${b}`;',
      'a = `${b}\\q${c}`;', 'tag`${b}\\q${c}`;', 'a = `${b}\\q`;', 'tag`${b}\\q`;', 'a = `${tag`\\u`}`;',
      'a = `${tag`${b}\\u`}`;', 'tag`${`${b}`}\\u`;', 'tag`${ {b} }\\u`;', 'a.b`${c}\\u`;', 'f()`${c}\\u`;',
      'new Foo`${c}\\u`;', 'x = {}`\\u`;', 'yield`\\u`;', 'this`\\u`;', 'x = /r/`\\u`;', 'x = 1`\\u`;',
      'x = `a``\\u`;', 'a = `\\0a`;', 'a?.`\\u`;', 'x = a\n`\\u`;', 'a = `\\\n`;',
    ],
    reject: [
      // the error at the backslash of an escape that is neither the first nor at the piece's start
      'a = `${b}c\\x41\\u{110000}`;',
      'a = `\\u`;', 'a = `\\u${b}`;', 'a = `${b}\\u${c}`;', 'a = `${b}\\u`;', 'a = `\\x1`;', 'a = `\\x1${b}`;',
      'a = `${b}\\x1${c}`;', 'a = `${b}\\x1`;', 'a = `\\u{110000}`;', 'a = `\\u{110000}${b}`;',
      'a = `${b}\\u{110000}${c}`;', 'a = `${b}\\u{110000}`;', 'a = `\\01`;', 'a = `\\01${b}`;',
      'a = `${b}\\01${c}`;', 'a = `${b}\\01`;', 'a = `\\8`;', 'a = `\\8${b}`;', 'a = `${b}\\8${c}`;',
      'a = `${b}\\8`;', 'if (a) `\\u`;', 'if (a) `${b}\\u`;', 'tag`${`\\u`}`;', 'tag`${`${b}\\u`}`;',
      'a = `${tag`${b}`}\\u`;', 'a = `${ {b} }\\u`;', '{}`\\u`;', 'function* g() { yield `\\u`; }',
      'function* g() { yield `${b}\\u`; }', 'async function g() { await `\\u`; }', 'a = `\\00`;', 'new `\\u`;',
      'class C extends `\\u` {}', 'a = `\\\n\\u`;',
    ],
  },
  ts: {
    accept: [
      'tag`\\u`;', 'tag`\\u${b}`;', 'tag`${b}\\u${c}`;', 'tag`${b}\\u`;', 'tag`\\x1`;', 'tag`\\x1${b}`;',
      'tag`${b}\\x1${c}`;', 'tag`${b}\\x1`;', 'tag`\\u{110000}`;', 'tag`\\u{110000}${b}`;',
      'tag`${b}\\u{110000}${c}`;', 'tag`${b}\\u{110000}`;', 'tag`\\01`;', 'tag`\\01${b}`;', 'tag`${b}\\01${c}`;',
      'tag`${b}\\01`;', 'tag`\\8`;', 'tag`\\8${b}`;', 'tag`${b}\\8${c}`;', 'tag`${b}\\8`;', 'a = `\\u0041`;',
      'tag`\\u0041`;', 'a = `\\u0041${b}`;', 'tag`\\u0041${b}`;', 'a = `${b}\\u0041${c}`;', 'tag`${b}\\u0041${c}`;',
      'a = `${b}\\u0041`;', 'tag`${b}\\u0041`;', 'a = `\\x41`;', 'tag`\\x41`;', 'a = `\\x41${b}`;',
      'tag`\\x41${b}`;', 'a = `${b}\\x41${c}`;', 'tag`${b}\\x41${c}`;', 'a = `${b}\\x41`;', 'tag`${b}\\x41`;',
      'a = `\\u{10FFFF}`;', 'tag`\\u{10FFFF}`;', 'a = `\\u{10FFFF}${b}`;', 'tag`\\u{10FFFF}${b}`;',
      'a = `${b}\\u{10FFFF}${c}`;', 'tag`${b}\\u{10FFFF}${c}`;', 'a = `${b}\\u{10FFFF}`;', 'tag`${b}\\u{10FFFF}`;',
      'a = `\\0`;', 'tag`\\0`;', 'a = `\\0${b}`;', 'tag`\\0${b}`;', 'a = `${b}\\0${c}`;', 'tag`${b}\\0${c}`;',
      'a = `${b}\\0`;', 'tag`${b}\\0`;', 'a = `\\q`;', 'tag`\\q`;', 'a = `\\q${b}`;', 'tag`\\q${b}`;',
      'a = `${b}\\q${c}`;', 'tag`${b}\\q${c}`;', 'a = `${b}\\q`;', 'tag`${b}\\q`;', 'a = `${tag`\\u`}`;',
      'a = `${tag`${b}\\u`}`;', 'tag`${`${b}`}\\u`;', 'tag`${ {b} }\\u`;', 'a.b`${c}\\u`;', 'f()`${c}\\u`;',
      'new Foo`${c}\\u`;', 'x = {}`\\u`;', 'yield`\\u`;', 'this`\\u`;', 'x = /r/`\\u`;', 'x = 1`\\u`;',
      'x = `a``\\u`;', 'a = `\\0a`;', 'f<T>`\\u`;', 'f<T>`${b}\\u`;', 'a!`${b}\\u`;', 'a!`\\u`;', 'new Foo<T>`\\u`;',
      'a.b<T>`\\u`;', 'x = a < b > `\\u`;', 'a?.`\\u`;', 'x = a\n`\\u`;', 'a = `\\\n`;', 'type A = `\\u`;',
      'let a: `\\u`;', 'type A = `\\01`;', 'type A = `\\8`;', 'type A = `\\u{110000}`;', 'let a: `\\x1`;',
      'type A = `${`\\u`}`;', 'type A = `\\u0041${B}\\x41`;',
    ],
    reject: [
      // the error at the backslash of an escape that is neither the first nor at the piece's start
      'a = `${b}c\\x41\\u{110000}`;',
      'a = `\\u`;', 'a = `\\u${b}`;', 'a = `${b}\\u${c}`;', 'a = `${b}\\u`;', 'a = `\\x1`;', 'a = `\\x1${b}`;',
      'a = `${b}\\x1${c}`;', 'a = `${b}\\x1`;', 'a = `\\u{110000}`;', 'a = `\\u{110000}${b}`;',
      'a = `${b}\\u{110000}${c}`;', 'a = `${b}\\u{110000}`;', 'a = `\\01`;', 'a = `\\01${b}`;',
      'a = `${b}\\01${c}`;', 'a = `${b}\\01`;', 'a = `\\8`;', 'a = `\\8${b}`;', 'a = `${b}\\8${c}`;',
      'a = `${b}\\8`;', 'if (a) `\\u`;', 'if (a) `${b}\\u`;', 'tag`${`\\u`}`;', 'tag`${`${b}\\u`}`;',
      'a = `${tag`${b}`}\\u`;', 'a = `${ {b} }\\u`;', '{}`\\u`;', 'function* g() { yield `\\u`; }',
      'function* g() { yield `${b}\\u`; }', 'async function g() { await `\\u`; }', 'a = `\\00`;', 'new `\\u`;',
      'class C extends `\\u` {}', 'a = `\\\n\\u`;', 'type A = `\\u${B}`;', 'type A = `${B}\\u${C}`;',
      'type A = `${B}\\u`;', 'type A = `${B}\\01`;', 'type A = `${B}\\8`;', 'let a: `${B}\\u`;',
    ],
  },
};

// keptstate's texts, behind a nest that is read again often enough. The last ones nest up to the limit (145 levels) and past it: `(` n times.
const KEPT_STATE = ((): { accept: string[]; reject: string[]; tooDeep: string[] } => {
  const on = (x: string) => `${'[- '.repeat(10)}a${', a]'.repeat(10)} ;\n${x}`, at = (n: number, x: string) => `${'('.repeat(n)}${x}${')'.repeat(n)}`;
  const five = '[a, a, a, a, a]', far = Array.from({ length: 60 }, (_, i) => `[a${', [b]'.repeat(i % 3)}${', a'.repeat((i * 7) % 11)}]`).join(', ');
  return {
    accept: ['', '[- - [b, b] + [b, b], a];', `[- ${five} + b, a];`, '% [a, a, a, a] %;', `% [${five}] %;`, `% [${five}] | %;`, `< [${five}] | >;`, `< [${five}] >;`, `% [${far}] | %;`, `[- [${far}] + a, a];`,
      'for [[a in b], a, a, a];', 'for - [a, a, a, a] in b!', 'a = x => {[a, a, a, a]};', '++ % [a, a, a, a] % ;', '++ [a, a, a, a] . a ;', 'a ? [a, a, a, a] : {a} |;', 'a ? [a, a, a, a] : a;',
      `- - ${at(138, `[- [- ${five}, a], a]`)};`, `[- ${at(140, '[[[a, a, a, a], a], a]')}];`].map(on),
    reject: ['for [a in b, a, a] in c!', '[[- x => {[a, a, a, a]} + a]];', '% [{a}, a, a, a] | %;', '< [a, a, {a}, a] | >;', 'b = x => {[a, a, a, a]} ? a : b;', '[a, [a, a]] = x => {[a, a]} + a;', 'a = x => {[a, a, a, a]} + a;',
      '++ - [a, a, a, a] ;', '- [a, a, a, a] = b;', '[a, a, a, a] . a = - [a, a, a, a] = b;'].map(on)
      // (without the first statement: keeping begins inside the nest, and the calls it begins in have used more levels than are counted from there on)
      .concat(`[${'[- '.repeat(8)}${'x => {'.repeat(3)}${at(131, 'a')}${'}'.repeat(3)}${', a]'.repeat(8)}];`),
    tooDeep: [`- ${at(138, '- [- - [- ([a, a, a, a, [a]])]]')};`, `- - ${at(139, `[- [- ${five}, a], a]`)};`, `[- - ${at(140, '[[[a, a, a, a], a], a]')}, a];`].map(on),
  };
})();

// TypeScript decorators and modifiers before a declaration or a class expression, as tsc's
// parser reads them (parseModifiers): decorators, modifier words, and a second decorator run
// only after `export` / `default` (the two words a `@` may follow); every word is a modifier
// only where tsc's nextTokenCanFollowModifier says so, and a run holds one `static` at most.
const TS_DECORATORS = {
  accept: [
    // `@` and the name are two tokens when trivia or a character beyond ASCII separates them
    '@ a class C {}', '@a . b class C {}', '@℘ class C {}', '@a.℘ class C {}', '@ new Foo class C {}', '@(a, b) class C {}',
    '@d class C {}', '@d export class C {}', '@d export @e class C {}', 'export @d class C {}', 'public export @d class C {}',
    '@d export default @e class {}', '@d export {a};', '@d export = x;', '@d interface I {}', '@d enum E {}', '@d const enum E {}',
    '@d declare class C {}', '@d declare override class C {}', '@d export override class C {}', '@d override class C {}',
    '@d in class C {}', '@d out class C {}', '@d public static abstract class C {}', 'static\nclass C {}',
    'public\nclass C {}', '@d var x;', '@d function f() {}',
    'x = @d class {};', 'x = @d @e class C {};', 'x = @d export @e class {};', 'x = @d abstract class {};', 'x = @d async class {};',
    'x = @d default class {};', 'x = @d declare class {};', 'x = @d public static class {};', 'x = @d export default @e class {};',
    'x = @d in out class {};',
    // `async` before a declaration is a modifier word: the declaration follows on its line.
    'declare var x;', 'declare let x: T;', 'declare const enum E {}', 'declare using x = f();', 'declare await using x = f();',
    'async\nclass C {}', 'async class C {}',
    'export default @d function f() {}', 'export default @d var x;', 'export default @d interface I {}', 'export default @d public class {}',
    // tsc's parser reads `declare` before no declaration as an expression statement and skips the
    // error for its missing `;` (parseErrorForMissingSemicolonAfter), so these are two statements.
    'declare x;', 'declare @d class C {}', 'declare if (a) {}',
    'export @d default function f() {}', 'export @d default abstract class C {}', 'export default @d class C {}',
    '@new Foo() class C {}', '@new Foo class C {}', 'class C { @new Foo() m() {} }',
    // a reserved word is no Decorator token: `@` and the word, read as tsc's primary expression
    '@ this class C {}', '@this.x class C {}', '@null class C {}', '@import.meta class C {}', '@super.x class C {}',
    // a decorator is tsc's LeftHandSideExpression in its [Decorator] context: any primary head, no plain `[ ]` tail
    '@"s" class C {}', '@1 class C {}', '@`t` class C {}', '@/re/ class C {}', '@[a] class C {}', '@{} class C {}', '@#x class C {}',
    '@function () {} class C {}', '@async function () {} class C {}', '@class {} class C {}', '@@d class {} class C {}',
    '@new.target class C {}', '@new Foo()() class C {}', '@new x().y class C {}', 'class C { @"s" m() {} }', 'class C { @[] [b]() {} }',
    '@ await class C {}', 'class C { @await m() {} }', '@a?.[0] class C {}', '@(a[0]) class C {}', '@[f(a[0])] class C {}',
    '@{[a[0]]: 1} class C {}', '@function () { a[0]; } class C {}', '@class { [a[0]] = 1 } class C {}', '@`${a[0]}` class C {}',
    // below the head `await` is the operator as anywhere; at the head, outside [Await], a name with the tails
    'async function f(){ @[await x] class C {} }', 'async function f(){ @{a: await x} class C {} }',
    'async function f(){ @[async () => await x] class C {} }', 'function f(){ @await!.x class C {} }',
    '@(x++) class C {}', '@ a.b!.c() class C {}',
  ],
  reject: [
    // a postfix `++` / `--` is no LeftHandSideExpression: it ends no decorator
    '@ x++ class C {}', '@ x-- class C {}', '@(x)++ class C {}', '@ x.y!++ class C {}', 'class C { @ x++ m() {} }',
    '@new class C {}', '@a. class C {}', '@ class C {}', '@() class C {}',
    'public @d class C {}', 'abstract @d class C {}', '@d public @e class C {}', '@d export abstract @e class C {}',
    'export abstract @d class C {}', 'static static class C {}', '@d static static class C {}', '@d default x;', '@d default @e @f x;',
    'x = abstract class {};', 'x = @d const class {};', 'x = @d static static class {};', 'x = @d export @e export @f class {};',
    'x = @d public @e class {};',
    'async @d class C {}', 'export @d default x;', 'export @d default @e class C {}',
    '@import class C {}', 'class C { @import m() {} }', '@class class C {}', '@if class C {}', '@typeof class C {}',
    '@super class C {}', '@import! class C {}', '@import?.x class C {}', '@import`x` class C {}',
    '@a[0] class C {}', '@super[x] class C {}', '@!x class C {}', '@typeof x class C {}', '@-1 class C {}', '@++x class C {}',
    '@<T>x class C {}', '@x => x class C {}', '@[a[0]] class C {}', '@{a: b[0]} class C {}', '@class extends a[0] {} class C {}',
    '@new a[0] class C {}', '@class { x = a[0] } class C {}',
  ],
};
// TypeScript decorators and modifiers of a parameter, as tsc's parser reads them
// (parseModifiers: a second decorator run after `export` / `default`, one `static` across both
// runs; a function type's first parameter takes no decorator, isUnambiguouslyStartOfFunctionType),
// of an object-literal member (a second run only: no member starts with `@`), and a class member's
// (`async` a word of its run; the member's second run is owed: see ClassMember in typescript.ts).
const TS_MEMBER_DECORATORS = {
  accept: [
    'function f(@a @b x) {}', 'class C { constructor(@a() @b() private x: T) {} }', 'class C { m(@a @b x) {} }',
    'function f(export @d x) {}', 'function f(@a export @b public x) {}', 'function f(@a default @b x) {}',
    'function f(public { a }) {}', 'function f(readonly ...a) {}', 'function f(export ...a) {}',
    'function f(public public x) {}', 'function f(public: T) {}', 'function f(public) {}',
    'function f(static, x) {}', 'function f(static\nx) {}', 'function f(export @a @b x) {}',
    'class C { export\n@d x() {} }', 'class C { default\n@d x() {} }', 'class C { @a @b x() {} }',
    'class C { @d static x() {} }', 'class C { static static() {} }',
    'class C { export\n@d static x() {} }', 'class C { async export\n@d x() {} }',
    'type T = (x, @a y) => 1;', 'type T = <U>(@a x) => 1;', 'type T = new (@a x) => 1;',
    'type T = (public x) => 1;', 'type T = { (@a x): void };', 'class C { async async x() {} }',
    'class C { static async async *x() {} }', 'class C { async static async x() {} }',
    'class C { async async; }', 'class C { async async get x() {} }',
    'class C { async async [k: string]: 1 }', 'function f(export @d static x) {}',
    'function f(@d export @e static x) {}', 'function f(export @d public static x) {}',
    'class C { constructor(export @d static x) {} }', 'x = { export @d m() {} };',
    'x = { static async export @d m() {} };', 'x = { export @d async static m() {} };',
    'x = { default @d static m() {} };', 'x = { export @d [k]: 1 };', 'x = { export\n@d m() {} };',
    'x = { async export @d async *m() {} };', 'x = { export @d async };', 'x = { export @d static: 1 };',
  ],
  reject: [
    'function f(public @d x) {}', 'function f(@a public @b x) {}', 'function f(static static x) {}',
    'function f(export { a }) {}', 'function f(default x) {}', 'function f(async\nx) {}',
    'function f(public\nx) {}', 'function f(@a export @b export @c x) {}', 'class C { export @d x() {} }',
    'class C { declare export @d x() {} }', 'class C { @d export @e default @f x() {} }', 'class C { static export @d static x() {} }',
    'class C { public @d x() {} }', 'class C { default @d x() {} }', 'class C { async @d x() {} }',
    'class C { @d static static x() {} }',
    'class C { export @d static static x() {} }', 'class C { async export @d x() {} }',
    'type T = (@a x) => 1;', 'type T = (export @a x) => 1;', 'let f: (@a x) => 1;',
    'class C { async static async static x() {} }', 'function f(static export @d static x) {}',
    'function f(export @d static static x) {}', 'x = { @d m() {} };', 'x = { export @d export @e m() {} };',
    'x = { export @d static static m() {} };', 'x = { static export @d static m() {} };',
    'x = { public @d m() {} };', 'x = { export @d };', 'x = { static\n@d m() {} };',
  ],
};
// Module items (16.2): a module specifier and every import attribute value are string literals,
// `with` may follow a line break, and an ImportCall takes one or two AssignmentExpressions. tsc's
// parser takes any expression for both, the legacy `assert`, no `with` past a line break, and
// `import x = …` in JavaScript too (docs/CORRECTNESS.md). TypeScript's specifier `type` is tsc's
// (parseImportOrExportSpecifier, line breaks aside).
const JS_MODULES = {
  accept: [
    'import x from "m" with { type: "json" };', 'import x from "m" with {};',
    'import x from "m" with { type: "json", };', 'import x from "m" with { "type": "json" };',
    'import x from "m" with { if: "x" };', 'import "m" with { type: "json" };',
    'import { a } from "m" with { type: "json" };', 'import x from "m"\nwith { type: "json" };',
    'export * from "m" with { type: "json" };', 'export * as ns from "m" with { type: "json" };',
    'export { a } from "m" with { type: "json" };', 'export * as "s s" from "m";',
    'export * as default from "m";', 'x = import("m");', 'x = import("m",);',
    'x = import("m", { with: { type: "json" } });', 'x = import("m", o,);', 'x = import.meta.url;',
    'x = import((a, b));',
  ],
  reject: [
    // `export Declaration` takes a Declaration, not another module item (16.2.3; no test262 file has one).
    'export import x from "m";', 'export export var x;',
    'import x from "m" with { type: 1 };', 'import x from "m" assert { type: "json" };',
    'import x from "m" with { type };', 'import x from "m" with { type: "json" } with { a: "b" };',
    'export { a } with { type: "json" };', 'import x = require("m");', 'import x = N.y;',
    'export import x = N;', 'import type = require("m");', 'x = import("m", a, b);', 'x = import();',
    'x = import(...a);', 'x = import;', 'import x from y;',
  ],
};
const TS_MODULES = {
  accept: [
    'import x from "m" with { type: "json" };', 'import x from "m" with {};',
    'import x from "m" with { type: "json", };', 'import x from "m" with { "type": "json" };',
    'import x from "m" with { if: "x" };', 'import "m" with { type: "json" };',
    'import { a } from "m" with { type: "json" };', 'import type X from "m" with { type: "json" };',
    'import defer * as ns from "m" with { type: "json" };', 'export * from "m" with { type: "json" };',
    'export * as ns from "m" with { type: "json" };', 'export { a } from "m" with { type: "json" };',
    'export type * from "m" with { type: "json" };', 'export type { a } from "m" with { type: "json" };',
    'import x from "m"\nwith { type: "json" };', 'import x from "m" with { type: "json", type: "css" };',
    'import { type as } from "m";', 'import { type as as as } from "m";', 'import { type as as } from "m";',
    'import { type as b } from "m";', 'import { type\na } from "m";', 'import { type if as x } from "m";',
    'import { type "s" as b } from "m";', 'import { type type } from "m";', 'export { type\na };',
    'export { type as as as };', 'export { type as };', 'export * as "s s" from "m";',
    'import defer from "m";',
  ],
  reject: [
    'import x from "m" with { type: 1 };', 'import x from "m" with { type: a };',
    'import x from "m" assert { type: "json" };', 'import "m" assert { type: "json" };',
    'export * from "m" assert { type: "json" };', 'import x from "m" with { type };',
    'import x from "m" with { [a]: "x" };', 'import x from "m" with { type: "json" } with { a: "b" };',
    'export { a } with { type: "json" };', 'import x = require("m") with { type: "json" };',
    'import x from y;', 'import x from `m`;', 'export { a } from y;',
    'import { type as as as as } from "m";', 'import { type if } from "m";',
    'import { type as as "s" } from "m";', 'import defer x from "m";', 'import defer { a } from "m";',
    'import source x from "m";',
  ],
};
// TryStatement (14.15): a Catch, a Finally or both; a CatchParameter is a BindingIdentifier or a
// BindingPattern (TypeScript adds a type annotation), never a FormalParameter.
const TRY_STATEMENTS = {
  accept: [
    'try {} catch (e) {}', 'try {} catch ({ a }) {}', 'try {} catch ([a]) {}', 'try {} catch {}', 'try {} finally {}',
    'try {} catch ({ a = 1, b: [c] }) {}', 'try {} catch ([a = 1, ...b]) {}', 'try {} catch (e) {} finally {}',
  ],
  reject: [
    'try {}', 'try {} catch (e = 1) {}', 'try {} catch (...e) {}', 'try {} catch (@d e) {}', 'try {} catch (e, f) {}',
    'try {} catch () {}', 'try {} catch (if) {}', 'try {} catch (e) {} catch (f) {}', 'try {} catch (a.b) {}',
  ],
};
const TS_TRY = {
  accept: ['try {} catch (e: unknown) {}', 'try {} catch (e: Error) {}', 'try {} catch ({ a }: T) {}'],
  reject: [
    'try {} catch (e: T = 1) {}', 'try {} catch (e?) {}', 'try {} catch (e?: T) {}', 'try {} catch (this) {}',
    'try {} catch (public e) {}', 'try {} catch (e!: T) {}', 'try {} catch (e: ) {}',
  ],
};
// A type assertion `<T>e` is a UnaryExpression (tsc's parseTypeAssertion): its operand is read at
// the prefix operators' level and the node is prefix-shaped (parser-ir PrattRule.nudSeqForm):
// no assignment target, no `**` left operand, no arrow operand, and tighter tails stay inside.
const TS_TYPE_ASSERTION = {
  accept: ['<T>a;', '<T>a++;', '(<T>a) ** b;', '<T>a.b(c);', '<T>a as U;', 'x = <T>a + b;', '<T>-a;', '(<T>a) = b;', '<T><U>a;', '<T>a!;', 'x = <T>() => 1;', '<T>a`x`;'],
  reject: ['<T>a = c;', 'c != <T>(a) => a;', '++<T>a;', '<T>a ** b;', '<T>a++ = b;', 'x = <T>a => a;'],
};
// TypeScript type forms tsc's parser rejects (each reject is a tsc syntax error, each accept tsc
// parses): a function / constructor type is no union or intersection constituent and no type
// operator's operand; `keyof` / `unique` / `readonly` / `infer` are operators in a type, never a
// type name, and an operator's operand begins no `|` / `&`.
const TS_TYPE_LIMITS = {
  accept: ['type T = A | (() => B);', 'type T = () => A | B;', 'type T = | (() => A);', 'type T = A extends () => B ? C : D;', 'type T = A extends B ? C : () => D;',
    'type T = A extends new () => B ? C : D;', 'let f = x as () => void;', 'type T = keyof A | keyof B;', 'type T = readonly A[] | B;', 'type T = | A | B;',
    'type T = [keyof: A];', 'function f(keyof): keyof is A {}', 'type T = typeof keyof;', 'type T = A extends B\n  ? C\n  : D;', 'type T = A\n| B;',
    'type T = A extends (B extends C ? D : E) ? F : G;', 'type T = A extends { a: B extends C ? D : E } ? F : G;', 'type T = A extends [B extends C ? D : E] ? F : G;',
    'type T = A extends X<B extends C ? D : E> ? F : G;', 'type T = A extends () => B extends C ? D : E ? F : G;', 'type T = A extends B ? C extends D ? E : F : G extends H ? I : J;',
    'type T = A extends `${B extends C ? D : E}` ? F : G;', 'type T = A extends `a${B extends C ? D : E}b${infer U extends X ? Y : Z}` ? F : G;',
    'type T = A extends infer U extends B ? C : D;', 'type T = A extends [infer U extends B ? C : D] ? E : F;', 'type T = A extends infer U extends string ? U : never;',
    'type T = A extends (x = `${y as (B extends C ? D : E)}`) => F ? G : H;',
    // a template after `T ?` is a type start by its first token alone (tsc's isStartOfType), whatever its holes hold
    // (tsc: compiler/recursiveConditionalCrash3.ts); an infer constraint has no conditional re-bind to fall back on
    'type T = K extends S ? `${A extends P ? B : C}` : never;', 'type T = K extends S ? P extends S ? `${K}${"" extends P ? "" : "."}${P}` : never : never;',
    'type T = A extends [infer U extends B ? `${keyof F}` : G] ? 1 : 2;', 'type T = (infer U extends B ? `${F[]}` : G);', 'type T = A extends X<infer U extends B ? `a${infer V}` : G> ? 1 : 2;',
    // a line break after `extends`, before `?` or inside an infer constraint is no line break before a conditional's `extends`
    'type T = A extends\n  B ? C : D;', 'let x: A extends B\n? C : D;', 'type T = A extends infer U\nextends B ? C : D;', 'function f<T\nextends U>() {}',
    'type T = A.keyof | B.infer;', 'type T = keyof [];', 'type T = readonly unique symbol[];', 'let keyof = 1, infer = keyof;', 'type T = [readonly?: A, unique: B];'],
  reject: ['type T = A | () => B;', 'type T = A & () => B;', 'type T = | () => B;', 'type T = & new () => B;', 'type T = A | abstract new () => B;',
    'type T = A | <X>() => B;', 'type T = keyof () => B;',
    'type T = readonly new () => B;', 'type T = keyof (A) => B;',
    'type T = keyof;', 'type T = A | unique;', 'type T = A extends readonly ? B : C;', 'let x: infer;', 'type T = keyof | A;', 'type T = readonly & A;',
    'type T = unique | A;', 'type T = A<infer>;',
    'type T = A extends [infer U extends B ? `${keyof F}`] ? 1 : 2;', 'type T = [A? `${keyof B}`];',
    // tsc's DisallowConditionalTypes context (noCondType): no conditional type in a conditional's
    // `extends` type or an `infer` constraint, except inside brackets, braces, type arguments, a
    // return type and a template type's holes.
    'type T = A extends B extends C ? D : E ? F : G;', 'type T = A extends keyof B extends C ? D : E ? F : G;',
    'type T = A extends B | C extends D ? E : F ? G : H;', 'type T = A extends (x: B extends C ? D : E) => F ? G : H;',
    'type T = A extends <X extends B extends C ? D : E>() => F ? G : H;', 'type T = A extends infer U extends B ? C : D ? E : F;',
    'type T = A extends infer U extends B extends C ? D : E ? F : G;', 'type T = A extends (x = `${y as B extends C ? D : E}`) => F ? G : H;',
    // no line break before a conditional's `extends` (tsc 1128 / 1005)
    'type T = A\nextends B ? C : D;', 'type T = (A\nextends B ? C : D);', 'let x: A\nextends B ? C : D;'],
};
const EXPORT_DECLS = {
  accept: [
    'export var a = 1;', 'export let a\nx;', 'export const a = 1, b = 2;', 'export function f() {}', 'export async function f() {}',
    'export class C {}', 'export { a }', 'export { a }\nx;', 'export { a as b, c }', 'export { a } from "m"',
  ],
  reject: [
    'export if (x) {}', 'export ;', 'export x;', 'export x = 1;', 'export (x);', 'export { a } b', 'export { a }\n.b;',
    'export return;', 'export async\nfunction f() {}', 'export {} {}', 'export while (x) {}',
  ],
};
// A slash's form is the parser's (tsc's reScanSlashToken; the specification's lexical goal): where an
// operator may stand it is division, where an expression begins a regex, whatever the token before
// it guesses. Each accept was rejected on master (the lexer's guess read a regex), each reject was
// accepted on master or stays rejected; verdicts are tsc's and, for JavaScript, acorn's.
const SLASH_FORMS = {
  accept: ['x = {} / 2 / 1;', 'x = a ? b : {} / 2 / 1;', 'x = function(){} / 2 / 1;', 'x = class{} / 2 / 1;', 'var of = 4; of / 2 / 1;',
    'x = (a = {} / 1, b = (2 / 3)) => 0;', 'for (x of {} / 2 / 1);', 'x = [{} / 2 / 1];', 'f({} / 2 / 1);', 'x = `${ {} / 2 / 1 }`;',
    'x = /re/g.test(s) / 2;', 'if (x) /re/g.test(s);', 'x = a\n/re/g;', '{}\n/re/.test(s);',
    // the guess (a regex `/ 2, '/`) leaves a quote no token begins with: the parser's forms lex
    "x = {} / 2, '/';"],
  reject: ["x = {} / 2, '/;", '{} / 2 / 1;', 'x = {}\n/re/.test(s);', 'function* g() { yield / 2 / 1; }', 'x = function(){}\n/re/.test(s);', 'x = {} / 2 /;'],
  // `yield` is an identifier outside a generator (a module's code is strict: acorn rejects it there)
  // parseTotal of a text parse() accepts though its guessed lex fails gives parse()'s root and no errors
  // (the recovery gate: parse accepts, parseTotal rejects; a fuzz-edits find)
  // (and where the guess, a regex over the template's end, lexes strictly but not totally)
  js: ['yield / 2 / 1;', "/=/={}/2,'/'((x)in z)", 'x = `${ {} / 2 }`; y = ({} / 2);'],
  ts: ['x as A<B> / 2 / 3;', 'var of = 4; of / 2 / 1;', 'function f(x)\n/re/.test(s);', 'x as {} / 2 / 1;', 'x = <T>{} / 2 / 1;',
    'x satisfies A<B> / 2 / 3;', 'type T = {}\n/re/g.test(s);', 'type T = A<B>\n/re/g.test(s);',
    // a demand inside a conditional's capped operand: the arrow candidate of `(p = …)` fails after the inner
    // conditional's greedy operand (`(b = …): d => e`) demanded `/`; the expression candidate re-enters it,
    // finds its end in the re-bind memo and reads the slash first in the capped operand
    'x = a ? (p = c ? (b = {} / 1 / 2) : d => e) : z;',
    // a demand in the capped operand itself: the cap must hold in the tokens lexed again, or the operand takes `: c => d` again
    'x = a ? (b = await / 1) : c => d;'],
  tsReject: ['x as A<B>\n/re/.test(s);'],
};
// An end tag spells its start tag's name, token by token as tsc and acorn-jsx compare them (`elements.tagName`, jsx.ts).
const JSX_NAMES = {
  accept: ['x = <a.b></a . b>;', 'x = <a . b>t</a/*c*/.b>;', 'x = <a:b></a : b>;', 'x = <a-b.c></a-b.c>;', 'x = <this.x></this.x>;', 'x = <a\n></a\n>;', 'x = <a><a><b/></a></a>;', 'x = <if></if>;',
    'x = <a b={<c></c>}><d>{<e.f></e.f>}</d></a>;',
    // the forms of a name: hyphens in each part of `ns:name` and of `a.b.c`, blanks and comments around `:` and `.`
    'x = <a-b:c d-e:f="g" h:i-j/>;', 'x = <a:b-c></a/**/:/**/b-c>;', 'x = <a.b-c></a . b-c>;', 'x = <this.x-y/>;', 'x = <a.b.c>t</a.b/*c*/.\nc>;', 'x = <a b : c d/>;',
    // a part after a hyphen that begins with a digit: read over every identifier part, right after the hyphen alone
    'x = <a data-1p-ignore/>;', 'x = <a-1b></a-1b>;', 'x = <a-0x1.b c-1e5="d" e:f-1_a/>;', 'x = <a b-1 c/>;', 'x = <a b={c -1} d={<e f-0b1/>}/>;'],
  reject: ['x = <a></b>;', 'x = <a></A>;', 'x = <a.b></a.c>;', 'x = <a.b></b>;', 'x = <a.b></a>;', 'x = <a></a.b>;', 'x = <a:b></a:c>;', 'x = <a-b></a-c>;', 'x = <this></that>;', 'x = <a></>;', 'x = <></a>;',
    'x = <a><b></a></b>;', 'x = <a><b></a>;', 'x = <a><b><c></a>;', 'x = <a><b></b>;', 'x = <a><a></a>;', 'x = <a></', 'x = <a></;', 'x = <a></b', 'x = <a>t</b>;', 'x = <><b></b></c>;', 'x = <a.b></a.>;', '</a>',
    'x = <a><b></c></a>;', 'x = <a><b></b></>;', 'x = <a>{<b></c>}</a>;', 'x = <ab></a>;',
    // `:` and `.` are not mixed, and a name has one `:` (the JSX specification and tsc)
    'x = <a:b.c/>;', 'x = <a.b:c/>;', 'x = <a:b:c/>;', 'x = <a:b.c></a:b.c>;', 'x = <a.b></a:b>;', 'x = <a:b></a.b>;', 'x = <t a.b/>;', 'x = <t a:b:c/>;', 'x = <t a:b.c/>;',
    'x = <a b-1.5/>;', 'x = <a b- 1/>;', 'x = <a -1/>;', 'x = <a b-1e+5/>;', 'x = <a b:1c/>;', 'x = <a.1b/>;', 'x = <a-1></a-2>;', 'x = <a b="c"-1/>;',
    // `--` is one token, no hyphen of a name: what follows is lexed as after any other token (the error is at the `1`)
    'x = <a b--1p/>;'],
};
export const CASES: Case[] = [
  {
    grammar: 'calc', path: './fixtures/calc.ts',
    accept: [
      '1;', 'a;', '', '1 + 2 * 3;', '1 * 2 + 3;', '1 - 2 - 3;', 'a / b / c;', '1 + 2 + 3 + 4;',
      '-a;', '-(-a);', '- - a;', '-a * b;', '-a + b * c;', '-(a + b) * c;',
      '(1);', '((a));', '(1 + 2) * (3 - 4);', 'a * b + c * d - e / f;',
      'let x = 1; let y = x + 2 * x; (y);', 'let z = -(a * b) / (c - -d);', 'foo; bar; baz;',
    ],
    reject: ['1 +;', '(1;', '1 2;', 'let = 1;', ') ;', '* a;', 'let x 1;'],
  },
  {
    grammar: 'minijs', path: './fixtures/minijs.ts',
    accept: [
      '1;', 'a;', '', 'x = 1 + 2 * 3;', '-a * b + 1;', '(1 + 2) * 3;',
      'foo(a, b);', 'a.b.c;', 'a[0][1];', 'f()()();', 'a.b(c).d[e];',
      'let x = 1; let y = x + 2;', '[1, 2, 3];', '[];', '[a, [b, c]];',
      'if (x < 10) { x = x + 1; } else { y(); }', 'while (i) { i = i - 1; }',
      'function f(a, b) { return a + b; }', 'var s = "hi\\"x"; // c\n s.length;',
      '/* block */ a;', 'a === b !== c;', 'a && b || c;', '!a && -b;',
      'return;', 'return a + b;', 'const PI = 3;', '{ a; b; }',
      'f(g(h(x)), [1, 2], y.z);', 'while (a < b) { if (c) { d(); } e = e + 1; }',
    ],
    // (note: `let = 1;` is VALID minijs — no reserved-word guard, so `let` is an
    // identifier and it's an assignment expression; the oracle accepts it too.)
    reject: ['1 +;', '(1;', 'if x {}', 'foo(a,;', 'a.;', '[1,', 'function (){}'],
  },
  {
    // The general token-pattern matcher (stateless real-JS token tier): \u-escaped
    // identifiers, the decimal/hex number family with a boundary, both-quote strings —
    // compiled to a backtracking-free matcher in all three targets.
    grammar: 'richtokens', path: './fixtures/richtokens.ts',
    typed: ['a "b\nc 1 /* d */\ne "f" g', "a 'b\\\nc\\\\\nd 1 // e\nf", 'a /* b\nc "d"\ne * f'],
    accept: [
      '123', '0xFF', '1_000_000', '3.14', 'foo', 'bar_$x9', '"hi"', "'single'",
      '"esc\\"q\\n"', '123 0xa foo "s" 3.14', '0xDEADbeef 42 _id $x cafe // line\n 7',
      '/* block */ 99 x', 'caf\\u00e9 \\u0041bc', '1_2_3 0X1F 10.5 a1 b2',
    ],
    reject: ['12abc', '0x', '"unterminated', '3.', '#'],   // ($ is a valid identifier start, not a reject)
  },
  {
    // The STATEFUL regex-vs-division lexer: `/` is a regex in expression context, division
    // after a value. Exercises every branch of prevIsValue — after `=`/keyword/`(`-head
    // (regex) vs after value/`)`/`]`/member/call (division), plus regex escapes & classes.
    grammar: 'regexjs', path: './fixtures/regexjs.ts',
    accept: [
      'a / b;', 'var r = /abc/g;', 'return /re/;', 'if (x) /re/;', '(a + b) / c;',
      'a.b / c;', 'foo(x) / y;', '[1, 2] / 3;', 'var x = a / b / c;',
      'var re = /[a-z]+/i; x / y;', 'f(/re/, a / b);', 'var z = /a\\/b/;',
      'var d = /\\d+\\w/g;', 'var k = /[\\]]/;', 'if (a) /x/; else b / c;',
    ],
    // (`var ;` is VALID — `var` is an identifier, so it's the expression statement `var;`.)
    reject: ['a / ;', 'if (x /re/;', '/re/', '* a;', 'a = = b;'],
  },
  {
    // STATEFUL template literals: the `${…}` interpolation split (head/middle/tail) with a
    // brace-depth stack — adjacent/multiple holes, exprs in holes, nested templates, and a
    // nested `{…}` object inside a hole (which must NOT close the hole).
    grammar: 'templatejs', path: './fixtures/templatejs.ts',
    typed: ['f("b\nc);\nvar d = `e`;', 'f("b\\"c);\nvar d = `e${"g}`;\nh;', 'var a = "b\\\nc";\nvar d = e;'],
    accept: [
      'var a = `hello`;', 'var b = `hi ${name}!`;', 'var c = `${x}${y}`;',
      'var d = `a${ x + 1 }b${ y * 2 }c`;', 'var e = `outer ${ `inner ${z}` } end`;',
      'var f = `${ {a} }`;', 'var f2 = `${ {a, b} } and ${ c }`;', 'var g = `no holes $ here`;',
      'f(`${a}`, `${b}`);', 'var h = `${a}${b}${c}`;', 'return `${ {x, y} }`;',
      'tag`hello`;', 'tag`${a}${b}`;', 'String.raw`a${b}c`.length;', 'x.tag`${y}`;',  // tagged (postfix-token LED)
    ],
    reject: ['var x = `${ }`;', 'var y = `${a`;', '`${a} ${}`;'],
  },
  {
    // Newline-only mode (engine-emitted NEWLINE spanning every line break outside flow ( … )).
    grammar: 'envspec', path: './fixtures/envspec.ts',
    accept: [
      'A=1', 'A=1\nB=2', 'A=1\n', 'A=1\n# c\nB=2', 'A=fn(1,\n2)\nB=3',
      'A=1\n\n\nB=2', '\n\nA=1', 'A=fn(1,\n2)',
      '', '\n', 'A=1\n\n', 'A=1\n \t\nB=2', 'A=1\r\n\r\nB=2\r\n', 'A=1\rB=2', 'A=fn(1,\r\n2)\r\nB=3',
    ],
    reject: ['A B', 'A=', 'A=1 B=2', 'A=fn(1,'],
  },
  {
    // Newline mode + template literals: the lexer mode without windowed relex (full re-lex per edit).
    grammar: 'envtpl', path: './fixtures/envtpl.ts',
    accept: ['A=1', 'A=`x`', 'A=`x${B}y`\nC=2', 'A=fn(`a`,\nb)\nB=`q${r}s${t}u`', 'A=`${a + b}`'],
    reject: ['A=`x${B}', 'A=`x', 'A=`${}`', 'a = `\\'],
  },
  {
    // General (non-literal) inline alt: object keys are alt(Ident | Str | Number) — a
    // backtracking alternation of token refs inside a rule sequence.
    grammar: 'altjs', path: './fixtures/altjs.ts',
    accept: [
      '{a: 1};', '{"k": 2};', '{1: x};', '{a: 1, "b": 2, 3: c};', '{x: 1 + 2 * 3};',
      '({nested: {inner: 1}});', '{};', 'a + b;', '{k: (1 + 2)};',
    ],
    reject: ['{a:};', '{: 1};', '{a 1};', '{a: 1,, b: 2};'],
  },
  {
    // A word is lexed as the identifier token: an alternative led by the word does not
    // exclude one led by an identifier (inline alt and rule alternatives alike).
    grammar: 'wordjs', path: './fixtures/wordjs.ts',
    accept: ['let get x;', 'let get = 1;', 'let x = 2;', 'do get x();', 'do get();', 'do x();', 'let get get; do get get();'],
    reject: ['let get;', 'let get x = 1;', 'let = 1;', 'do get x;', 'do get;', 'do ();'],
  },
  {
    // General Pratt NUD sequences: a reserved-word-guarded identifier (`not(kw)… Ident`,
    // a zero-width negative lookahead) and a quantifier-first class expression.
    grammar: 'nudjs', path: './fixtures/nudjs.ts',
    accept: [
      'x;', 'foo + bar;', 'class C {};', 'class {};', 'class C extends B {};',
      '@dec class C { m(){} };', 'new Foo;', 'new C();', 'a.b.c;',
      'class C { @x m(){} n(){} };', 'x + class {} + y;',
    ],
    reject: ['if;', 'class;', 'new;', 'return + 1;'],   // reserved words can't be bare identifiers
  },
  {
    // Postfix-operator LED (`x++`/`x--`) + the access-tail closure: once a postfix binds, the
    // operand is an update expression, so a further postfix or an access tail (`.`/`[`/`(`)
    // can't attach (`a++--`, `a++.b` are ill-formed; `(a++).b` is fine). Closure belongs to
    // the node: an enclosing binary or prefix node is no access-tail base either.
    grammar: 'postjs', path: './fixtures/postjs.ts',
    accept: [
      'x++;', 'x--;', 'a + b++;', '++x;', 'x++ + y;', 'a.b++;', '(x)++;', '--a.b;',
      'x++ * 2;', '(a++).b;', 'x.y.z++;', '(a + b).c;', '-a.b;', 'a + b.c;',
    ],
    reject: ['a++--;', 'a++.b;', 'a++ ++;', '++;', 'a + b++.c;', '-a++.b;'],
  },
  {
    // A led whose connector is also a postfix operator: when the led fails after its connector,
    // the LED loop goes on to the operator table (the reference does), where the postfix binds.
    grammar: 'ledexitjs', path: './fixtures/ledexitjs.ts',
    accept: ['a!;', 'a!(b);', 'a!(b)!;', 'a! + b;', 'a!(b) + c!;', '(a!)!(b);'],
    reject: ['a!!(b);', 'a!(;', '!a;', 'a!b;', 'a!(b;'],
  },
  {
    // A grouped sub-sequence `seq` step: comma lists as `star([',', $])` (e.g. `many(',', $)`),
    // the array/argument-list shape javascript.ts uses.
    grammar: 'seqjs', path: './fixtures/seqjs.ts',
    accept: [
      '[1, 2, 3];', '[];', '[1];', 'f(1, 2);', 'f();', '[a + b, c];',
      'f(g(1, 2), 3);', '(x);', 'f(a)(b, c);', '[[1,2],[3,4]];',
    ],
    reject: ['[1 2];', 'f(1,);', '[, 1];', 'f(1 2);'],
  },
  {
    // The `sameLine` zero-width assertion (no line terminator before the next token):
    // `return` takes a value only on the same line. Also verifies the lexer's newline-before
    // tracking across a block comment that spans a newline.
    grammar: 'sljs', path: './fixtures/sljs.ts',
    accept: [
      'return 1;', 'return;', 'return 1 + 2;', '1 + 2;', 'return /* c */ 1;',
      '(a);', 'return (1);', 'return\t1;',
    ],
    // `\r`, LS, PS are JS line terminators just like `\n` (ASI / "no LineTerminator here"), so a
    // `return` followed by any of them takes no operand — across all four lexers (interpreter,
    // emitted JS, portable ts/go/rust). A `\t` (tab) is whitespace but NOT a terminator → accepted above.
    reject: ['return\n1;', 'return\nx;', 'return /*\n*/ 1;', 'return // c\n 1;', 'return\r1;', 'return\r\n1;', 'return /*\r*/ 1;', 'return\u20281;', 'return\u2029x;'],
  },
  {
    // The `adjacent` zero-width assertion (the next token begins where the previous one ended):
    // a dotted name's parts must touch. White space, a line break or a comment between them makes
    // the `.` not the name's (nothing else takes it: rejected). The test reads the token BEFORE the
    // position, which no other step does.
    grammar: 'adjjs', path: './fixtures/adjjs.ts',
    accept: ['a.b;', 'a;', 'a.b.c;', 'let x = a.b;', 'let x =a.b;', 'a.b ;', 'a.b;c.d;', 'a;.b;'],
    // `.b;` first: no token before it, so nothing is adjacent.
    reject: ['a . b;', 'a .b;', 'a. b;', 'a/**/.b;', 'a.\nb;', 'a.b. c;', 'a; .b;', '.b;'],
  },
  {
    // A template language on HTML (fixtures/vuetpl.ts; Vue's template syntax, each row checked against
    // @vue/compiler-dom 3.5.40 in html mode, errors collected): html's element rules with attributes
    // written as several tokens and rules (a directive's pieces glued by `adjacent`, `v-if` a keyword
    // literal) and `{{ }}` a text token. Every accept row is one Vue reads with no parse error and the
    // same attributes (a directive's name, argument, modifiers, value); every reject row carries Vue's
    // error code. In a tag, after its name, the ordinary scan lexes; the machine's own tokens (text, an
    // unquoted value) carry a keyword's literal id as the interpreter gives it (`v-if` as text, as an
    // unquoted value). Rows Vue reports and we accept: `<p>{{ a </p>` (25: Vue reads text to the
    // end; ours: text up to `</p>`, which closes the p), `<a v->` (26: no directive name; ours a
    // plain attribute `v-`, Vue's reading too) and a quote after a plain name's first unit (`<a a'b>`, 17: ours
    // the name `a'b`, Vue's reading too). Rows Vue reads with no error and we reject: a `<` in a directive's
    // piece (`:[a<b]`) or as a plain name's first unit (`<a <b>`): a name token holding it would take the place of
    // a tag's `<` (owed: the trigger is a report of such a template). Rows
    // Vue reads with no error and we reject because TextMate's attribute lowering has no shape for them
    // (owed, trigger: the lowering drawing an attribute tail that can be empty, and `not(adjacent)`):
    // an empty value (`v-if=`), and a name beginning `[` with no closing `]` (`<a [k>`; `:[k`, error 27,
    // needs `not(adjacent)` to stay rejected).
    grammar: 'vuetpl', path: './fixtures/vuetpl.ts',
    accept: [
      '<a v-if="ok" v-else-if="b" v-else v-for="i in xs"></a>', '<a v-bind:href="u"></a>', '<a :prop="x"></a>', '<a @click.stop.prevent="go()"></a>',
      '<a #default="p"></a>', '<a #></a>', '<a .prop="x"></a>', '<a v-on:[dyn].mod="h"></a>', '<a :id></a>', '<a :id=id></a>',
      '<a class="c" data-x></a>', '<a @update:show.once="open = $event"></a>', '<a v-model:title.trim="title"></a>', '<a :[key]="v"></a>',
      '<a xlink:href="#a"></a>', '<a (e)="x" $x _ngcontent-c0 é=1 *ngIf=y></a>', '<br v-if=ok/>', '<a @click = "x" v-if:x>v-if</a>',
      '<p a=v-if>x</p>', '<script v-if>a</b></script>', '<a\n  @click="x"\n  :a.b>t</a>', '<A V-IF></a>', '<a v-on:click.stop.prevent="go(1)" :xlink:href="u"></a>',
      // an argument spelled like a keyword literal or a long-form name is a name
      '<a :v-if="x"></a>', '<a :v-model.trim="x"></a>', '<a v-bind:v-if="x"></a>',
      // a tag's name runs to a blank, `/` or `>`; void names are case-sensitive
      '<template:foo></template:foo>', '<svg:rect></svg:rect>', '<Input></Input>', '<input>', '<Input><a></a></Input><input/>',
      '<template v-if="a"><template v-if="b"><b></b></template><template #x></template></template>',
      // `{{ }}` ends at the first `}}`; an unterminated `{{` is text
      '<p>{{ a + b }} x</p>', '{{ x }}', '<p>{{ a }}{{ b }}</p>', '<p>{{ a </p>', '<p>a }} b</p>', '<p>{{ "}" }}</p>',
      // a unit beyond ASCII after a name part begins a Generic token; a tag name runs over it
      // (`<scripté>` is no script element: its body is children)
      '<a dataé=1></a>', '<scripté>x<b></b></scripté>',
      // an attribute's name runs to a blank, `/`, `>` or `=`, as Vue reads it: a directive's argument
      // or modifier may be empty or hold `:` `@` `#`; a lone shorthand is a directive with no argument;
      // a closed `[k]` is a plain attribute's name
      '<a @ click="x"></a>', '<a v-model . trim="x"></a>', '<a @click. once></a>', '<a :></a>', '<a #></a>', '<a .></a>', '<a @></a>',
      '<a @="x" :="x" #="x" .="x"></a>', '<a v-if.></a>', '<a :a. :a: v-on: @click.></a>',
      '<a ::a :.a .:a ##a @@a></a>', '<a [k]></a>', '<a [k]="v" ] a[b :a.[b v-x[b :a.b[c]></a>', '<a :[]></a>', '<a #[k]></a>', '<a a.b a@b !x ?y></a>',
      '<a .prop.x="y" :$x.y v-Foo v-my_dir:A.B v-if.x:y v-@x v-[x]></a>', '<a :v-if v-else-if:a :a[b]c :a.[b]></a>', '<a v-></a>', '<a v-="x"></a>',
      '<a a`b `c :[a`b] v-x`y :a.`m></a>',
      // after a dynamic argument's `]` the argument goes on to the next `.` (Vue: one directive, no error)
      '<a :[k]x :[k][j] :[k]:x.y :[k].m #[a]b="v"></a>',
      // a `.` ends an argument and each modifier whatever piece it follows, and a `[` in an argument opens a
      // dynamic `[…]` (Vue: `:$x.y` is argument `$x`, modifier `y`; `:a.$b.c` modifiers `$b` `c`)
      '<a :$x[a.b] :a.$b.c :a.[b.c></a>',
      // an argument is dynamic only when it begins `[`: a closed `[…]` later in it is part of a static name (Vue:
      // `:a[b.c]d` is the static argument `a[b.c]d`)
      '<a :a[b.c]d v-on:a[b]c.d="x"></a>',
      // a modifier is the text after an inner `.` up to the next one, a `[` in it a character (Vue: `:a.[b.c]` has the
      // modifiers `[b` `c]`, `:a.b[c.d]` `b[c` `d]`); a `.` at a name's start, or after a quoted value, is the prop
      // shorthand and what follows it an argument
      '<a :a.[b.c]></a>', '<a :a.b[c.d] :a.b:[c.d] v-x.[a.b] :[a].[b.c] :a.[b.c].d></a>', '<a .[x].[y.z] :a.[.] :a.]b.[c.d]e v-if.[a.b]="x"></a>',
      '<a a="1".[x] .a[b.c]d :.a :a..b a.b[c.d]></a>',
      // the slot directive has no modifiers: a `.x` is part of its argument (Vue: `#a.b` is the slot `a.b`)
      '<a #a.[b.c] #[a].b v-slot:a.b v-slot.x #.a v-slotx:a.b></a>',
      // a quote is a unit of a name (Vue begins a value at a quote only right after `=`): in a dynamic argument
      // (`@['click']`), a static argument, a modifier, a directive's name, a slot's argument, an inert element's
      // attribute, a plain name's first unit; a `.` after a name's quote is a modifier's, after a value's the prop shorthand
      "<div @['click']=\"x\" :[\"a\"]x=\"y\" :['a]'=\"x\" .['a']=\"x\" :[a?'b':'c']=\"x\" v-on:['click'] @['a'].stop=\"x\"></div>",
      "<div :a'b=\"x\" @'click'=\"x\" :\"a\"=\"x\" :c'=\"x\" :d' b=\"y\" @' :'=\"x\" ::'a :[a]'b :e'[b] :f[b']c v-on:click'=\"x\"></div>",
      "<div @click.'a'=\"x\" @click.a'b :a.b\"=\"x\" :a.'[b.c]'=\"x\" @click.' :[a].'b'></div>",
      "<div :a'.b=\"x\" @click.a'.b'=\"x\" @click.'.'=\"x\" @'.b :a\".b.c'd v-on:click\".stop.prevent=\"x\" v-a'.b=\"x\"></div>",
      "<div v-a'b=\"x\" v-'a v-a\"=\"x\" v-a':b v-if'x=\"y\" v-if.a'b v-'></div>",
      "<div 'a=\"x\" ' \"a=b 'c b='c' 'a.b '[a] 'v-if d='1''e 'a:b@c#d></div>",
      "<template #'a' #a.'b' v-slot:['a'] #['a']=\"p\" v-slot:a'b #a'.b></template>",
      "<div v-pre :['a']=\"x\" @'a'=\"x\" 'a=\"x\" :a'b v-a\"b #['a']><p :['a']=\"x\" 'b></p></div>",
      "<div a=\"1\".x c=\"1\".[x] b='2'.y></div>",
      '<div @[\'click\']="{\n\tisActive = false;\n\tframe = 0;\n}" />',
      // `v-pre` (test/inert-cases.ts): an inert element's tags hold HTML's attributes, its text no `{{ }}`
      ...inertRows(INERT_TEMPLATE, true),
    ],
    // Vue's error code on each: a dynamic argument with no `]` before a blank, `/`, `>` or `=` (27); an end tag of another name (23, 24);
    // an unclosed element (24).
    reject: ['<a :[k></a>' /* 27 */, '<a :[k="x"></a>' /* 27 */, '<a v-bind:[k></a>' /* 27 */, '<a :[a b]></a>' /* 27 */, '<a :[a=b]></a>' /* 27 */, '<a :a[b></a>' /* 27 */, '<a :$x[b></a>' /* 27 */, '<a #a[b></a>' /* 27 */, '<a></é>' /* 24 */, '<scripté>x</a>' /* 23, 24 */,
      '<a></b>' /* 23, 24 */, '<Input>' /* 24 */, '<template v-if="a"><template></template>' /* 24 */,
      // a quote in a dynamic argument does not carry it over a blank, `>` or `=`; an unterminated value
      "<a :['a b']></a>" /* 27, 17 */, "<a :[\"a></a>" /* 27 */, "<a b=\"x></a>" /* 9 */, "<a :a'[b></a>" /* 27 */,
      // Vue: no error (see above)
      '<a v-if=></a>', '<a :a=></a>', '<a [k></a>', '<a [></a>',
      // `v-pre` (test/inert-cases.ts): an inert element left open, a close tag with no element
      ...inertRows(INERT_TEMPLATE, false)],
  },
  {
    // A Vue SFC's lexing (fixtures/vuesfc.ts; each row checked against @vue/compiler-sfc 3.5): a
    // tag opened while no element is open has a raw body (the root's own raw list) unless it is a
    // `<template>` whose `lang` is absent, empty or `html`, which ends at its MATCHING close
    // (the root frame counts open elements); void names are case-sensitive (`<Input>` has children).
    grammar: 'vuesfc', path: './fixtures/vuesfc.ts',
    accept: [
      '<script>a < b</script>', '<style>a < b</style>', '<docs>a < b</docs>', '<template lang="pug">a < b</template>',
      '<docs>a</docsx></docs>', '<docs>a</docsx></docs-y></docs>', '<script>"</script" + ">"</script\n>', '<template><textarea>a</textareas></textarea></template>', '<docs>a</docs',
      '<template><template v-if="x"><a></a></template></template>', '<template lang="html"><a>x</a></template>',
      '<template><Input></Input><input></template>', '<docs/>', '<template lang><a></a></template>',
      '<template lang=""><a></a></template>', "<template lang='html'><a></a></template>", '<template lang=html><a></a></template>', "<template lang=''><a></a></template>", "<template lang='pug'>a < b</template>", '<template lang=pug>a < b</template>',
      '<template lang = "pug">a < b</template>', '<template lang="ts">a < b</template>', '<template><script>a < b</script></template>',
      '<template><Comp/></template><docs>a < b</docs>', '<template><input></template><docs>a<b</docs>', '<Template>a < b</Template>',
      '<template :lang="x"><a></a></template>', '<template xlang="pug"><a></a></template>', '<template lang/><x>a<b</x>',
      '<template><input/></template><x>a<b</x>', '<!-- c --><docs>a<b</docs>', '<template><Script>a<b></b></Script></template>',
      '<template><Input><a></a></Input></template>', '<template><div></div></template>\n<script>if (a < b) x()</script>\n<style>a{}</style>',
      // the template body is the template language: directives, `{{ }}`
      '<template><a v-if="ok" :b.c="d" @e="f">{{ g }}</a></template>\n<docs>{{ raw }}</docs>', '<template><template #x="{ y }">{{ y }}</template></template>',
      // `v-pre` in a block's markup, on a block (test/inert-cases.ts)
      ...inertRows(INERT_SFC, true),
    ],
    // an unclosed markup template; a `<` in a markup template's text that opens a tag; a nested
    // template that is not closed
    // (a raw element's close tag without its end)
    reject: ['<template><textarea>a</te<p>b</p><i>c</i></template>', '<template><a></a></template><docs>a</docs <x/>', '<template>', '<template><div>', '<template><template></template>', '<template lang="html">a <b c</template>', '<template><a></b></template>', ...inertRows(INERT_SFC, false)],
  },
  {
    // capBelow (assignment-level) arrow functions: a NUD parsed only when minBp < the
    // connector's bp, admitting NO led once parsed; the `(x) => y` vs `(x)` ambiguity is
    // resolved by longest-match ordering (the arrow is tried first, falls back to grouping).
    grammar: 'arrowjs', path: './fixtures/arrowjs.ts',
    accept: [
      'x => x;', '(a, b) => a + b;', '() => {};', 'x = (() => 1);', 'f(() => 1, 2);',
      '(x);', 'a + b;', 'x => y => x;', '(() => 2);', '(a) => a;', 'x = y => y;', 'foo();',
      '(a,) => b;', '(a, b,) => a;',   // trailing comma in params (sep allows a trailing delimiter)
    ],
    reject: ['=> x;', 'x => ;', '1 + () => 2;', '(,) => b;'],
  },
  {
    // Precedence-gated mixfix LEDs: ternary `? :` (binds below the operators) and the
    // chain-rhs relational leds `in`/`instanceof` (`a in b in c` left-chains).
    grammar: 'ledjs', path: './fixtures/ledjs.ts',
    accept: [
      'a == b ? c : d;', 'a ? b : c ? d : e;', 'a + b ? c : d - e;', 'a in b;',
      'a in b in c;', 'x instanceof Y;', 'a < b in c;', '1 + 2 * 3 ? 4 : 5;',
      '(a ? b : c) + d;', 'a in b ? c : d;', 'a = b ? c : d;',
    ],
    reject: ['a ? b;', 'a ? : c;', 'in b;', 'a instanceof;'],
  },
  {
    // A rule's own ladder (fixtures/typeprec.ts): a type rule's `extends` < `|` < `&` < `keyof`,
    // spelled as its arms' connectors, beside an expression rule whose grammar ladder spells `|` and
    // `&` too. Every engine must nest these as the interpreter does (the trees are compared): an
    // engine that read the rule's levels in another order, or the grammar's, would nest
    // `A & B | C & D`, `keyof A | keyof B` or `T & U extends V ? a : b` another way.
    grammar: 'typeprec', path: './fixtures/typeprec.ts',
    accept: [
      'type U = A & B | C & D;', 'type K = keyof A | keyof B;', 'type C = T & U extends V ? a : b;',
      'type L = | A | B;', 'type M = | A & B | C;', 'type N = & A & B | C;', 'type X = keyof A[];', 'type P = A | B | C;',
      'type E = A extends B ? C : D extends E ? F : G;', 'type F = A extends B | C ? D | E : F & G;',
      'type Q = keyof keyof A[K] | B[];', 'type R = (A | B)[] & C;', 'x as A | B | y;', 'x | y as A & B;', 'a & b | c;',
    ],
    reject: ['type Z = A |;', 'type Y = A extends B ? C;', 'x as;'],
  },
  {
    // The no-`in` (suppress) context: a `for (binding in iterable)` head parses its binding
    // with the `in` led disabled, so `in` belongs to the for-head, not the binding.
    grammar: 'noinjs', path: './fixtures/noinjs.ts',
    accept: [
      'for (x in y) z;', 'x in y;', 'for (a.b in c) d;', 'a in b in c;',
      'for ((x) in y) z;', 'for (x in y) a in b;', 'for (x in a in b) z;',
      '(a in b);', 'for (a in b) for (c in d) e;',
      // a staged suppress set ends with its group, entered or not
      'for (; a in b) z;', 'for (x; a in b) z;', 'for (; a) z;', 'for (;) z;',
    ],
    reject: ['for (x y) z;', 'for x in y;', 'for (in y) z;', 'for (x in) z;', 'for (x in y; a) z;'],
  },
  {
    // Two leds that begin with one literal: which pairs share their start (test/fixtures/ledstarts.ts). In `a[b in c]` and
    // `a{b + c}` the first of the two fails inside a start that only looks like the second's.
    grammar: 'ledstarts', path: './fixtures/ledstarts.ts',
    accept: ['a<b>(c);', 'a<b, c>;;', 'a < b;', 'a < b > c;', 'a<{[b<c]}>(d);', 'a<{[b<c]} + d;', 'a<{[b<{[c]}>(d)]}>;;', 'a[b]!;', 'a[b];', 'a[b in c];', 'a[(b in c)]!;', 'a[b[c]!];',
      'a{b}?;', 'a{b};', 'a{b + c};', 'a{b{c + d}}[e in f] < g;', 'a<b>(c)<d>(e);'],
    reject: ['a<b>(c;', 'a[b in c]!;', 'a[b[c in d]!];', 'a{b + c}?;', 'a<b,>(c d);', 'a[b;', 'a{b'],
  },
  {
    // Longest match among a rule's alternatives, the earliest-declared on a tie
    // (fixtures/longestjs.ts): each pair declares the shorter alternative first, and a prefix
    // operator shares its word with a literal-led NUD. `this is 1;`, `let * a;` and
    // `export default 1;` need the LATER alternative; `yield x++ ++;` is refused because the
    // prefix arm wins the tie on `yield x++` and its node closes the tail.
    grammar: 'longestjs', path: './fixtures/longestjs.ts',
    accept: [
      'this;', 'this is 1;', 'this is this is x;', 'yield;', 'yield x;', 'yield x++;', 'yield a + b;',
      'yield * a;', '(yield x)++;', 'x => x + 1;', 'x => y => 1;', 'let a, b;', 'let;', 'let * a;',
      'let = 1;', 'export let a;', 'export x;', 'export default 1;', 'export default 1 + 2;',
      'export default x => x;', 'export default;',
    ],
    reject: ['yield x++ ++;', 'yield -x++ ++;', 'this is;', 'x =>;', 'export;', 'x++ ++;', 'export default 1'],
  },
  {
    // The Guard and Dispatch a longest-match candidate is tried under (fixtures/guardjs.ts):
    // a tie between candidates reached through different Dispatch sections goes to the
    // earlier-declared one (`go;`, `self;` — the rule skeleton tells them apart), a SECOND guard
    // refuses only what cannot match (`x: y;` vs `x;`), and no SECOND guard sits on an
    // alternative that can match one token (`{x}`). A candidate that repeats an earlier one
    // behind optional steps is still tried wherever one of them begins (`@a emit x;`,
    // `pub emit x;`, `#(x);`).
    grammar: 'guardjs', path: './fixtures/guardjs.ts',
    accept: [
      'go;', 'stop;', 'x;', 'x: y;', 'x: go;', 'a: b: c;', '{x}', '{x!y}', '{x?}', '{[]}', 'self;', 'nil;',
      '(self);', 'self + 1;', '1 + x;', 'go; stop; x;',
      'emit x;', '@a emit x;', 'pub emit x;', '@a @b pub emit x;', '(x);', '#(x);', '#(1 + x) + 2;', '(#(x));',
    ],
    reject: ['x y;', 'x:', 'x: ;', '{}', '{x!}', 'go', '{x', ': x;', '@ emit x;', 'pub x;', '@a pub;', 'pub pub emit x;', '#x;', '##(x);'],
  },
  {
    // Lookahead bodies in recognize form (fixtures/lookrec.ts): a rule reached from a lookahead and
    // from a consuming position (`Head`), one reached only from lookaheads (`Only`), each ending
    // where its longest alternative ends (`on x::1;`, `do x.y;`); a lookahead that runs a Pratt
    // rule, directly (`go`) or through an rd rule (`at`), and one whose Pratt rule is parsed with a
    // connector suppressed (`in a in b;` refused).
    grammar: 'lookrec', path: './fixtures/lookrec.ts',
    accept: [
      '', 'x: 1;', 'x:: a + 1;', 'if a;', 'if a + 1;', 'on x::1;', 'do x;', 'do x.y;', 'go a;', 'go a + b;', 'go a = b;',
      'at [a]!;', 'at [a + b]!;', 'in a;', 'in a + b;', 'x: a in b;', 'x: 1; if b; go c = d; at [e]!; do f.g;',
      // A leftRec continuation ending in a positive lookahead leaves the tail open (the shape of
      // python.ts's t_primary: `a.b.c[1] = x`).
      'set a.x = 1;', 'set a[1] = 1;', 'set a.b.c[1] = x;', 'set a[1].b.c = x;', 'set a.b[2][3].c = x + 1;',
    ],
    reject: ['if x: 1;', 'if x:: 1;', 'on x:1;', 'on x::y;', 'do 1;', 'do (x);', 'do x.;', 'go a = ;', 'at [a];', 'at [a]', 'in a in b;', 'x 1;', 'set a = x;', 'set a.b. = x;', 'set a.b.c = ;'],
  },
  {
    // Literals of every shape a text is looked up by (see the fixture): a token of each must get
    // its literal id from the lexer, on a fresh parse and in a Doc (which keeps the lexer's tokens).
    grammar: 'lidshapes', path: './fixtures/lidshapes.ts',
    accept: [
      '', '@ a;', '@@ a;', 'café a;', '$x a;', '_ a;', 'at a;', 'ate atom;', 'at ate;', '@ café;',
      '@ a; @@ b; café c; $x f; _ g; at h; ate i;', '@a;@@b;$x c;',
    ],
    reject: ['a;', '@;', '@ a', '@@@ a;', '@ @@;', 'caf a;', 'cafe a;', '$ a;', '$xy a;', '__ a;', 'a t;', 'atom a;', 'atea;'],
  },
  {
    // Literals and delimiters beyond ASCII (see the fixture): every length a lexer advances by,
    // or a composed operator is measured by, is in the target's units (UTF-8 bytes in Go / Rust).
    grammar: 'unilits', path: './fixtures/unilits.ts',
    accept: [
      '', '1 → 2;', 'a ≠ b;', 'a ≠= b;', 'a ± b ± c;', 'a 🜂 b;', 'a 🜂= b;', '§ x;', '→→ a → b;', '-→ x;', '> a;', 'a > b;', 'a >→ b;',
      'a→b≠c±d🜂e;', 'a-b→c;', '-a → -b;', '¬a 🜂 ¬b;', '(a → b) ≠ c;', 'let x = a 🜂 ¬b;', '§x;§y;→→a;-→z;',
      '¦str¦ → x;', '¦a\\¦b¦;', '¦é→🜂¦;', 'a ※ comment → 🜂\n→ b;', '« block → » a;', '«é»a«»;',
      '‖tpl‖;', '‖a¤⟨x⟩b‖;', '‖¤⟨‖¤⟨a⟩‖⟩‖;', '‖é¤x¤⟨a → b⟩🜂‖;',
      '^°;', '^°°;', '^°°°;', '^°° ;', '^ ;', '^ °;', 'a° → ^°;', '^°° → b°;',
      '@;', '@ab;', '@abab;', '%ab;', '%ababab;', '#;', '#ab;', '&;', '&𝒳;', '&𝒳𝒳𝒳;', '@abab → &𝒳𝒳;',
    ],
    reject: ['→;', 'a →;', 'a ≠≠ b;', '§;', '§ x', '→ a;', 'a -→ b;', 'a > → b;', 'a ≠ = b;', '🜂 a;', 'a 🜂🜂 b;', 'a ¬ b;', 'a →→ b;',
      '¦unterminated;', '«open a;', '‖a¤⟨x‖;', '^;', '^°°;;', '°;', '^° °° ;',
      '@a;', '@abb;', '%;', '%a;', '%abb;', '#a;', '#abab;', '𝒳𝒳&;'],
  },
  {
    // An identifier token that declares Python's Unicode classes (see the fixture): the lexer's
    // fallback beyond ASCII uses them, not ECMAScript's, in every target.
    grammar: 'xidjs', path: './fixtures/xidjs.ts',
    accept: ['℘ = a;', 'ℕ = a℘;', 'aำ = b;', 'a = bำc;', '_ำ = x;'],
    reject: ['ͺ = a;', 'aͺ = b;', '$ = a;', 'é$ = a;', 'ำ = a;'],
  },
  {
    // A name goes on beyond ASCII in its own match, before a token that could begin there is asked (the file's head).
    // Red in the interpreter before land/name-extension: it read `aé` as a Name and a Text.
    grammar: 'twowords', path: './fixtures/twowords.ts',
    accept: ['aé;', 'a in bé;', 'aéB9 in x;', 'a\u{1d4b3} in x;', 'ae\u0301 in x;', 'iné;', 'a in iné;', 'é;', 'aé é;', 'éa;', 'a +;', 'a+;', ''],
    reject: ['a in é;', 'é in a;', 'aé é é;', 'aé b;', 'a iné b;', 'aé in;'],
  },
  {
    // Free text spelled like a sign of the grammar is not that sign (the file's head): the generated parsers accepted the first two
    // rejects, TypeScript both, Go and Rust the one with `@`.
    grammar: 'freeword', path: './fixtures/freeword.ts',
    accept: ['', 'if 1;', 'do;', 'do x;', 'do = @ if do 1;', 'do if1;', 'do a=b @c;', 'if1;'],
    reject: ['1 = 2;', '1 @ 2;', 'if = ;', '= 1;', '@ 1;', 'do'],
  },
  {
    // A capped prefix (`not`) and atLevel references (see the fixture): `not` is never the operand
    // of a tighter operator, a level-read operand admits only its level and tighter ones.
    grammar: 'cappedcalc', path: './fixtures/cappedcalc.ts',
    accept: [
      'not a;', 'not not a;', 'not a == b;', 'a and not b;', 'a or not b and c;', 'not a or b;', 'not -a;',
      '- -a;', 'a if b else c;', 'a if b or c else d;', 'a if b else c if d else e;', 'not a if b else c;',
      '*a | b;', '*a + b;', '*(a == b);',
    ],
    // `$a;`: `$` is in the identifier classes (ECMAScript's), not in Ident's ASCII pattern; the
    // Unicode fallback begins only beyond ASCII (uni-ident.ts), so `$` starts no token.
    reject: ['a == not b;', '-not a;', 'a + not b;', '*a == b;', '*not a;', 'a if b if c else d else e;', 'a if b else;', '$a;'],
  },
  {
    // Declared target contexts (see the fixture): `=` takes a pattern; an initializer, a property
    // value and a rest element that must be last are read through the context's containers.
    grammar: 'patterncalc', path: './fixtures/patterncalc.ts',
    accept: ['a = 1;', 'a.b = 1;', '(a) = 1;', '[a, b] = x;', '[a = 1] = x;', '[...a] = x;', '[a,] = x;', '[[a], {b}] = x;', '({a, b: c} = x);', '({...a} = x);', '({a: [b, ...c]} = x);', '[...[a, b]] = x;', '({a: b.c = 1} = x);', 'x = [a + b];', 'x = {a: f()};', 'a = b = c;', '[a.b, c.d] = x;', 'f();', '[a + b];', '[...a, b];'],
    reject: ['[a + b] = x;', 'f() = 1;', 'a + b = 1;', '[...a, b] = x;', '[...a,] = x;', '({...a, b} = x);', '({a: b + c} = x);', '[f()] = x;', '1 = x;', '[1] = x;', '({a: 1} = x);', '[[a + 1]] = x;'],
  },
  {
    // A declared context and a prefix-shaped NUD (`<T>e`) in one grammar (see the fixture): the
    // cast passes the pattern context; its FORM_UNARY low bits refuse it to `++` and as `**`'s left.
    grammar: 'patterncast', path: './fixtures/patterncast.ts',
    accept: ['<T>a = x;', '[<T>a] = x;', '<T>a.b;', '(<T>a) ** b;', '++a;', '-a;', '<T>-a;', 'a ** -b;', '++(<T>a);'],
    reject: ['++<T>a;', '<T>a ** b;', '-a ** b;', '<T>a + b = x;', '++-a;', '[<T>a + b] = x;'],
  },
  // The on-demand form (see the fixture) and the same context computed eagerly: one list of rows.
  ...(['patterndemand', 'patterndemand-eager'] as const).map((f) => ({
    grammar: f === 'patterndemand' ? 'patterndemand' : 'patterndemandeager', path: `./fixtures/${f}.ts`, ...PATTERN_DEMAND,
  })),
  {
    // Three declared contexts in one grammar (see the fixture): star targets for `=`, a single
    // target for `+=`, del targets for `del`, each checked by an assignTarget() marker after the head.
    grammar: 'startargets', path: './fixtures/startargets.ts',
    accept: ['a = 1;', 'a, b = x;', 'a, *b = x;', '[a, *b] = x;', '(a, b) = x;', 'a.b, c[0] = x;', 'a += 1;', 'a.b += 1;', '(a) += 1;', 'del a;', 'del a, b.c;', 'del [a, (b)];', 'a + b;', 'f();', '*a, b;', 'a, = x;', 'x = a, *b;', 'a = b.c = x;', 'a, b = [c] = x;'],
    reject: ['a + b = x;', 'f() = x;', '[a, b] += x;', '*a += x;', 'a, b += x;', 'del *a;', 'del a + b;', 'del f();', '1 = x;', '[a + 1] = x;', '(a, f()) = x;', 'del (*a);', 'a = f() = x;', 'a = b += x;', 'a += b = x;'],
  },
  {
    // The REAL javascript.ts grammar — the proof
    // that the target-agnostic emitter handles a full language end-to-end in ts/go/rust.
    // ASCII corpus only (byte-based go/rust use UTF-8 offsets, identical to the JS oracle's
    // UTF-16 offsets for ASCII; non-ASCII offset units differ inherently).
    grammar: 'javascript', path: '../javascript.ts', goals: jsGoals(true),
    typed: TYPED_QUOTE,
    accept: [
      'var x = 1, y = 2;', 'function f(a, b) { return a + b; }', 'const g = (x) => x * 2;',
      'x => x + 1;', 'a ? b : c;', 'a.b.c();', 'f(g(1, 2), 3);', '[1, 2, 3].map(f);',
      'for (let i = 0; i < n; i++) x();', 'for (const k in obj) { y(); }', 'while (x) { z(); }',
      'if (a) b(); else c();', 'class C extends B { m() {} get p() { return 1; } }', 'a++; b--;',
      'typeof x; void 0;', 'new Foo(1, 2); new.target;', 'a ?? b; a?.b?.c;',
      'try { f(); } catch (e) { g(); } finally { h(); }', 'switch (x) { case 1: f(); break; default: g(); }',
      'a instanceof B; a in obj;', '(function () {})(); (() => {})();', 'x = a && b || c;',
      'do { x(); } while (y);', 'function* gen() { yield* o(); }', 'const { a, b: c, ...r } = o;',
      'const [p, , q, ...z] = arr;', 'label: for (;;) { break label; }', 'async function h() { await x; }',
      '(() => {})();', '(() => {})() + 1;', 'f(() => a, () => b);', 'let g = () => x => x + 1;',
      // `export default` heads an expression: a `/` after `default` begins a regex (a division cannot follow it)
      'export default /re/.test(x);', 'export default /=/;', 'switch (a) { default: /re/.test(x); }',
      // ... but as a member name a keyword is a value and a `/` after it divides, as after a private name
      // after a template's tail a `/` divides, as after a template with no substitution
      'x = `${a}` / 2 / 3;', 'x = `a${b}c${d}` / e / f;',
      'x = a.new / 2 / 3;', 'x = a.default / b / c;', 'x = a?.typeof / 2 / 3;', 'x = a.return / 2 / 3;', 'class C { #x = 1; m() { return this.#x / 2 / 3; } }',
      'function f() { return /re/.test(x); }', 'x = typeof /re/;', 'switch (a) { case /re/: break; }',
      'x.y.z++;', '(a++).b;', 'a++ instanceof B;', 'a++\n(x);',
      'for (a in b) c;',
      'for (a in b) { d = c in e; }',
      'new a.b();', '((((x))));',
      ...CAP_PROPAGATION.accept, ...NO_IN_HEADS.accept.filter((c) => !NO_IN_HEADS.nonLhsLeft.includes(c)), ...NO_IN_HEADS.jsLhsLeft, ...FOR_HEADS.accept, ...RESERVED_EXPRS.accept, ...CALL_ARGS.accept, ...EXPORT_DECLS.accept, ...JS_REST_LAST.accept, ...RESTRICTED_FORMS.accept,
      ...CTX_CASES.javascript.accept, ...JS_DECORATORS.accept, ...DECORATOR_CTX_WORDS.accept, ...OPTIONAL_CHAIN_DIGIT.accept, ...TEMPLATE_STEPS.js.accept, ...TEMPLATE_HOLES.js.accept, ...TEMPLATE_ESCAPES.js.accept, ...JS_MODULES.accept, ...TRY_STATEMENTS.accept, ...SWITCH_AND_CHAIN.accept, ...NUMERIC_FRACTION.accept, ...SLASH_FORMS.accept, ...SLASH_FORMS.js, ...COALESCE_MIX.accept, ...JS_AWAIT_RETURN_SUPER.accept, ...JS_NO_GOAL,
      // An assignment / update operand needs only a LeftHandSideExpression's shape; target validity is a consumer's.
      '-x++;', '(a) = 1;', 'a = b = c;', '1 = 2;', '1++;', '++1;', 'f() = 1;', 'f()++;', '++f();', 'this = 1;',
      '(a + b) = c;', '(a, b) = 1;', 'a?.b = 1;', 'a?.b++;', '[a + b] = c;', '({a: 1} = c);', 'new.target = 1;',
      'for (1 of x);', 'for (f() in x);',
      // Postfix `++`/`--` is a restricted production (`LeftHandSideExpression [no LineTerminator
      // here] ++`): after a line break the operator is the prefix of the NEXT statement.
      'x\n++\ny;', 'x\n--\ny;', 'x ++\n++\ny;', 'x\n++y\n--\nz;', 'a = b\n++c;', 'f()\n++\ny.z;',
      'var z =\nx\n++\ny;', 'function f() { return x\n++\ny; }', '{ x\n++\ny }', 'a[0]\n--\ny;',
      // A template is part of the `new` callee (MemberExpression : MemberExpression
      // TemplateLiteral, PrimaryExpression : TemplateLiteral); its holes are expressions.
      'new `a${0}b`;', 'new `abc`;', 'new `abc`(1);', 'new `x${1 + 1}`.y(1);', 'new tag`x`();',
      'new tag`x${1 + 1}`();', 'new a.b`x${y}`(1);', 'new a`x`.b`y`(1);', 'new a[0]`x`();',
      'new (a)`x`();', 'new a`x${new b`y${0}`}`();', 'new a`x`()`y`;', 'new a`x`().b;', 'new a`x`()?.b;',
      'async function f() { new a`x${await b}`(); }',
      // The longest alternative wins, wherever it is declared: `export default …` over
      // `export <statement>`, an expression statement over a `let` with no binding. A
      // YieldExpression is an AssignmentExpression: its operand is one, and it is capped as an
      // arrow is (no operator takes it as an operand, here or after it).
      'export default function () {}', 'export default function f() {}', 'export default class {}',
      'export default 1 + 2;', 'let * aa;', 'let => aa;', 'function* g() { yield a + b; yield; yield* o; yield x++; }',
      'function* g() { x = yield a; f(yield, yield a); a ? yield : yield b; yield yield a; x ||= yield; (yield) ** 2; }',
      // A parameter name is a BindingIdentifier: any identifier but a reserved word. Contextual
      // and strict-mode-only words stay names; a reserved word is fine as a pattern's key or a
      // default's value, and as a prefix of a longer name.
      'function f(yield, await, let, static, of, async, get, set) {}', 'class C { m(implements, package, interface) {} }',
      'x = (let, of) => 1;', 'function f(inx, iff, newer) {}', 'function f({ in: a, if: b }, [c]) {}', 'function f(a = this, b = null) {}',
      // A function, class or import binding name is a BindingIdentifier too; the names an
      // import or export specifier reads from a module, an export's own names and member names
      // are IdentifierNames, where a reserved word is fine.
      'function of() {} class async {} x = class await {};', 'function iff() {} class inx {} import newer from "m";',
      'import let, { yield as static } from "m";', 'import type from "m";', 'import * as from from "m";',
      'import { if as x, default as y } from "m";', 'export { x as if, y as default };', 'export { if } from "m";',
      'export * as if from "m";', 'class C { if() {} static in = 1 }', 'x = { if() {}, in: 1 };',
      // A class heritage is a LeftHandSideExpression: a class expression, a parenthesised
      // expression, an optional chain, an element access or a tagged template is a base. A `new`
      // callee is a MemberExpression, `new MemberExpression Arguments` included. (Inside an
      // argument list, so no reading as several statements can stand in for these.)
      'f(class extends class {} {});', 'f(class extends class Q extends P {} {});', 'f(class extends (a) {});',
      'f(class extends (a ? b : c) {});', 'f(class extends (a, b) {});', 'f(class extends a?.b {});', 'f(class extends a?.b() {});',
      'f(class extends a[0] {});', 'f(class extends a`t` {});', 'f(class extends a.b(c).d {});', 'class A extends (B) {}',
      'f(new new Foo()());', 'f(new new Foo());', 'f(new new Foo().b());', 'f(new new new A()()());',
      // A statement ends at `;`, before a token on a later line, before `}` or at the end of the
      // input (ASI); one that ends in a block needs nothing more, and a do-while also ends at
      // its `)`. `return` takes an expression only on its own line.
      'a\nb', 'var a = 1\nvar b = 2', '{ a }', 'a\n(b)', 'do x; while (y) z', 'do {} while (y) z', 'if (a) b\nelse c',
      'function f() { return\nvar b }', 'function f() { return\nlet\nx = 1 }', 'L: for (;;) { break\nL }',
      'function f() {} g()', 'if (a) {} b', 'import a from "m"\nx', 'export { a }\nx', 'export default a\nb',
      'export default class {} g()', 'export default class C {} g()', 'class C { a\nb }', 'class C { m() {} n() {} }',
      'class C { m() {}; n() {} }', 'class C { get g() {} set s(v) {} }',
      // An expression statement does not begin with `{`, `function`, `async` `function` on one
      // line, `class`, `let [` or a decorator: there it is a block or a declaration, and what
      // follows is the next statement.
      '{}\n(x)', 'function f() {}\n(x)', 'class C {}\n[0]', '@dec class C {}\n(x)', 'async\nfunction f() {}\n(x)',
      'if (a) {}\n(x)', '({}).x;', '({ a: 1 }.x);', '(function () {})();', '(@dec class {}).x;', 'x = () => ({}).y;', 'let = 1;',
    ],
    reject: ['function (', 'a +;', 'if x {}', '{ a: }', 'for (;;', 'a ? b ;',
      '{ a: 1 }.x;', '{} .b;', '{}\n.b;', '{} = b;', '{ function () {} }', 'if (a) {} = b;', 'L: {}.x;', 'do {}\n(x)\nwhile (y)',
      '@dec class {}.x;', '@dec class C {}.x;', 'class C {}.name;', 'let[0] = 1;', '(async\nfunction f() {});',
      // a HashbangComment begins the text only (start()), never a later line
      '//\n#!x', 'a;\n#!x',
      ...JS_DECORATORS.reject, ...DECORATOR_CTX_WORDS.reject, ...OPTIONAL_CHAIN_DIGIT.reject, ...JS_MODULES.reject, ...TRY_STATEMENTS.reject, ...JS_REST_LAST.reject, ...SPREAD_POSITIONS.reject, ...BINDING_REST_PROPERTY.reject, ...CALL_THEN_ARROW.reject, ...JS_FOR_INITIALIZER.reject, ...JS_PATTERN_INITIALIZER.reject, ...RESTRICTED_FORMS.js, ...SWITCH_AND_CHAIN.reject, ...SWITCH_AND_CHAIN.jsReject, ...NUMERIC_FRACTION.reject, ...NUMERIC_FRACTION.jsReject, ...SLASH_FORMS.reject, ...COALESCE_MIX.mixed, ...JS_AWAIT_RETURN_SUPER.jsReject,
      // ... so no parameter list takes a reserved word as a name, `this` included (a `this`
      // parameter is TypeScript's).
      'function f(in) {}', 'function f(if, b) {}', 'x = function (a, while) {};', 'class C { m(in) {} }', 'x = { m(class) {} };',
      'class C { set s(this) {} }', 'function f(this) {}', 'x = (in) => 1;', 'x = async (for) => 1;', 'function* g(new = 1) {}',
      'class C { constructor(true) {} }', 'function f(null) {}', 'function f(...in) {}',
      // ... nor does a function, class or import binding name.
      'function if() {}', 'function* in() {}', 'async function new() {}', 'x = async function* this() {};',
      'x = function while() {};', 'export function var() {}', 'export default function if() {}', 'class while {}',
      'x = class do {};', 'export default class true {}', 'export class const {}', 'x = new class do {}();',
      'import if from "m";', 'import { a as if } from "m";', 'import { if } from "m";', 'import * as do from "m";',
      'import a, * as for from "m";', 'import { "a" as class } from "m";',
      // A `new` with no Arguments is not an optional-chain base, template callee or not.
      'new a`x`?.b;', 'new `x`?.b;', 'new a?.`x`;', 'new `a${}b`;', 'async function f() { new a`x${await}`(); }',
      // … and a YieldExpression is no operand and no assignment target (it is capped): no postfix,
      // `**`, binary operator or `=` takes it, before or after it.
      'function* g() { yield x++ ++; }', 'function* g() { yield x++ --; }', 'function* g() { yield -x ** 2; }',
      'function* g() { yield ** 2; }', 'function* g() { x = yield = 1; }', 'function* g() { a + yield b; }',
      '1 + () => 2;', 'a++.b;', 'f(a, b,',
      // … so nothing after a line break is a postfix operator: `x\n++\n++\ny` is `x; ++ ++y`,
      // `x\n++` is `x; ++`, and `(x\n++)` leaves `++` with no operand.
      'x\n++\n++\ny;', 'x\n++\n++y;', 'x\n--\n--\ny;', 'x\n++\n--\ny;', 'var z =\nx\n++\n++\ny;',
      'function f() { return x\n++\n++\ny; }', 'f()\n++\n++\ny;', 'a[0]\n--\n--y;', '{ x\n++\n++\ny }',
      'x\n++;', 'x\n--', '(x\n++);', 'a = [x\n++];', 'x\n++\n-y;', 'x\n++\ny++;', 'x\n++ ++y;', 'class C { p = x\n++ }', 'class C { p = x\n++\ny }',
      'for (a = (x in b)) c;',
      'new a?.b;', ...CAP_PROPAGATION.reject, ...NO_IN_HEADS.reject, ...NO_IN_HEADS.nonLhsLeft, ...NO_IN_HEADS.jsNonLhsLeft, ...NO_IN_HEADS.prefixLeft, ...FOR_HEADS.reject, ...RESERVED_EXPRS.reject, ...CALL_ARGS.reject, ...EXPORT_DECLS.reject,
      ...CTX_CASES.javascript.reject, ...TEMPLATE_STEPS.js.reject, ...TEMPLATE_HOLES.js.reject, ...TEMPLATE_ESCAPES.js.reject,
      // An assignment / update operand (prefix ++/-- included) without a LeftHandSideExpression's shape has no parse.
      'a + b = c;', 'a++ = 1;', '-a = 1;', '++ -x;', '++x++;', '++ ++x;',
      // … wherever the expression is optional or repeated: a refused operand is not skipped.
      'a = [++ ++y];', '[++-x];', '[++x++];', 'a = [1, ++-x];', 'f(++ ++y);', 'f(a, ++ ++y);', 'new A(++ ++y);',
      '[x++ ++];', 'f(a, x++ --);', '[-x = 1];', 'f(a + b = 1);', '[-x ** 2];', 'f(a, typeof x ** 2);', 'x = { a: ++ ++y };',
      // … but not an operator expression, and a class expression base still needs its body.
      'f(class extends a + b {});', 'f(class extends void a {});', 'f(class extends a = b {});', 'f(class extends typeof a {});',
      'f(class extends a => b {});', 'f(class extends class {});', 'f(class extends if {});', 'f(class extends class extends {} {});',
      'f(new new Foo()?.b);',
      // … so two statements on one line need a `;` between them, and a method has a body.
      'a b', 'a = 1 b = 2', 'var a = 1 var b = 2', 'function f() { return a b }', 'throw a b', 'debugger x',
      'L: for (;;) { break L x }', 'a /* c */ b', 'if (a) b else c', 'do x while (y)', 'import in from "m"',
      'x = function this() {}', 'import "m" x', 'export * from "m" x', 'export default a b', 'export var a = 1 b',
      'class C { a b }', 'class C { m() n() {} }', 'class C { get g() set s(v) {} }', 'class C { m(); }',
      // an update expression is no callee: `a++(x)` is `a++` and `(x)` with nothing between them
      'a++(x);',
      // an `export`ed declaration is not a `using` one (explicit resource management; tsc's parser takes it)
      'export using x = y;'],
  },
  {
    // The real typescript.ts grammar — the second, most complex full language proving the
    // agnostic emitter (types, generics, interfaces, enums, assertions, variance). ASCII.
    grammar: 'typescript', path: '../typescript.ts',
    typed: TYPED_QUOTE,
    accept: [
      'let x = f<A<B>>(c);', 'let x = f<T>;', ...CAP_PROPAGATION.accept, ...NO_IN_HEADS.accept, ...NO_IN_HEADS.prefixLeft, ...FOR_HEADS.accept, ...RESERVED_EXPRS.accept, ...CALL_ARGS.accept, ...EXPORT_DECLS.accept, 'for (let a: T of b); for (var a: T in b); for (var a: T = 1;;);', ...REBIND.ts.accept,
      ...SWITCH_AND_CHAIN.accept, ...SWITCH_AND_CHAIN.tsAccept, ...TS_IMPORT_EXPRS.accept, ...NUMERIC_FRACTION.accept, ...RESTRICTED_FORMS.accept, ...COALESCE_MIX.accept, ...COALESCE_MIX.mixed, ...JS_AWAIT_RETURN_SUPER.accept, ...JS_AWAIT_RETURN_SUPER.jsReject,
      'export default /re/.test(x);', 'export default /=/;', 'switch (a) { default: /re/.test(x); }',
      // ... but as a member name a keyword is a value and a `/` after it divides, as after a private name
      // after a template's tail a `/` divides, as after a template with no substitution
      'x = `${a}` / 2 / 3;', 'x = `a${b}c${d}` / e / f;',
      'x = a.new / 2 / 3;', 'x = a.default / b / c;', 'x = a?.typeof / 2 / 3;', 'x = a.return / 2 / 3;', 'class C { #x = 1; m() { return this.#x / 2 / 3; } }',
      'function f() { return /re/.test(x); }', 'x = typeof /re/;', 'switch (a) { case /re/: break; }',
      ...CTX_CASES.typescript.accept, ...TS_DECORATORS.accept, ...DECORATOR_CTX_WORDS.accept, ...OPTIONAL_CHAIN_DIGIT.accept, ...TEMPLATE_STEPS.ts.accept, ...TEMPLATE_HOLES.js.accept, ...TEMPLATE_HOLES.ts.accept, ...TEMPLATE_ESCAPES.ts.accept, ...TS_MEMBER_DECORATORS.accept, ...TS_MODULES.accept, ...TRY_STATEMENTS.accept, ...TS_TRY.accept, ...TS_TYPE_ASSERTION.accept, ...TS_TYPE_LIMITS.accept, ...SLASH_FORMS.accept, ...SLASH_FORMS.ts,
      // A class heritage is a LeftHandSideExpression (see the JavaScript cases).
      'f(class extends (a, b) {});', 'f(class extends a[0] {});', 'f(class extends a`t` {});', 'f(class extends a?.b() {});',
      // `return` takes an expression only on its own line (a restricted production), so a
      // reserved word after the line break starts the next statement.
      'function f() { return\nvar b }', 'function f() { return\nlet\nx = 1 }',
      'const a: number = 1;', 'let s: string;', 'type Alias = { a: number; b?: string };',
      'type U = "a" | "b" | "c";', 'function gen2<T, U extends T>(x: T, y: U): T { return x; }',
      'interface I<T> extends A<T> { m(x: T): T; }', 'const c = x as const;',
      'function isStr(x: unknown): x is string { return true; }', 'enum E { A, B, C }',
      'const n = maybe!;', 'let arr: number[];', 'type Fn = (x: number) => string;',
      'class C<in out T> { value!: T; }',
      // `<` heads both type-argument LEDs and the relational operator: a type-argument arm
      // that fails must leave `<` to the next arm and to the comparison.
      'a < b;', 'a < b >> c;', 'a < b > c;', 'f(a < b, c > d);', 'x = B<C>;', 'x = B<C>(1);',
      'x = y = 1;', '(a + b) = 1;', 'a.b = 1;', 'x++;', '++x;', '(-x) ** 2;', '++x ** 2;',
      'x ? a : b.c;', 'x as T.y;', 'x = B<C>\n++y;',
      // A bare instantiation `B<C>` ends where tsc's canFollowTypeArgumentsInExpression lets it.
      'x = B<C> as T;', 'x = B<C> satisfies T;', 'x = B<C> instanceof D;', 'x = B<C> <= 1;', 'x = B<C>\ny;',
      // tsc rescans the closing token of expression type arguments: `>>`/`>=`/… never close them.
      'f<A>>(x);', 'x = a<b>>>c;', 'new A<B>>(c);', 'f<A<B>>(x);', 'a < B<C>> c;',
      // Every '>' is its own token; operators compose from adjacent ones.
      'x = a >>>= b >>= c >= d >> e >>> f;', 'let t: A<B<C<D<E>>>> = a >>> b;',
      // Every '<' is its own token too: a type argument may open with `<` (`X<<T>…`, tsc's
      // reScanLessThanToken), and `<<`, `<=`, `<<=` compose from adjacent ones.
      'let x: X<<T>(a: T) => T>;', 'type Y = A<<T>() => T, B>;', 'f<<T>(x: T) => T>(y);', 'x = a <<= b << c <= d;', 'x = a<<b>c;', 'a <<\nb;',
      // A typed call / instantiation is a LeftHandSideExpression: its `<` is not an operator.
      'f<T>() = 1;', 'x = B<C> = 1;', 'x = B<C> += 1;', 'f<T>`x` = 1;', 'f<T>()++;', 'f<T>().x = 1;',
      '++(-x);', '++x.y;', '++f<T>();',
      // Postfix `++`/`--` is a restricted production: after a line break the operator is the
      // prefix of the next statement (ASI), never the postfix of the previous operand.
      'x\n++\ny;', 'x\n--\ny;', 'x ++\n++\ny;', 'x\n++y\n--\nz;', 'a = b\n++c;', 'f<T>()\n++\ny.z;', 'x!\n++\ny;',
      'var z: number =\nx\n++\ny;', 'function f() { return x\n++\ny; }', '{ x\n++\ny }', 'a[0]\n--\ny;',
      // A parenthesized / argument arrow does not cap the operator chain around it.
      'a + f(() => 1) + c;', 'a && (() => 1) && c;', 'x = (a = () => 1) || y;',
      // A modifier word is a modifier only while a member name can still follow it; before
      // `(` `=` `:` `;` `?` `!` `<` `,` `}` it is the member's NAME, whatever precedes it.
      'class C { public static() {} }', 'class C { public static; }', 'class C { readonly static = 1; }',
      'class C { declare public static: T; }', 'class C { abstract static?(): void; }', 'class C { private static<T>() {} }',
      'class C { override static!: T; }', 'class C { public static }', 'class C { static static() {} }', 'class C { public public() {} }',
      'class C { static() {} }', 'class C { static = 1; get = 2; async() {} }', 'class C { public static static() {} }',
      'class C { public static x; static public y; public static { } }',
      'x = { public static() {} };', 'x = { static public: 1 };', 'x = { readonly override<T>() {} };', 'x = { declare abstract?() {} };',
      'x = { async static() {} };', 'x = { async public declare() {} };', 'x = { static, public };',
      // tsc's rule, per word: a member start (a name, `[`, `*`) must follow, on the same line for
      // every word but `static` / `export` / `get` / `set`. Past a line break the word is the name.
      'class C { public static\n@dec x() {} }', 'class C { readonly public\n@dec x() {} }', 'class C { public\n@dec x() {} }',
      'class C { public\nx() {} }', 'class C { static\nx = 1; }', 'class C { export\nx() {} }', 'class C { async\nx() {} }',
      'class C { declare\nx: T; readonly\n[k]: T; }', 'x = { static\nx() {} };', 'x = { export\nx: 1 };',
      'class C { export type\nx() {} }', 'class C { get\nx() { return 1; } }', 'class C { static\n*g() {} }',
      // `async` is a modifier like the others, so it also precedes a field; the line rule holds for it too.
      'class C { async x; }', 'class C { static async x = 1; }', 'class C { async public\nx() {} }', 'class C { static async static\nx = 1; }',
      'x = { static: 1, public() {}, get: 2 };', 'x = { public static x() {}, static get y() { return 1; } };',
      // An object-literal member's run is one list, `async` one of its words, and every member
      // follows every run: an accessor, a `*` method, a method, a value, a shorthand. A method or
      // accessor ends as a function declaration does, with a block or none. An accessor's body
      // is never [Await], a method's is after a run that holds `async`.
      'x = { static async m() {} };', 'x = { static async *g() {} };', 'x = { async static *g() {} };', 'x = { async async m() {} };',
      'x = { public async static m() {} };', 'x = { async x: 1 };', 'x = { async x };', 'x = { static async };', 'x = { async async };',
      'x = { static x };', 'x = { static x = 1 };', 'x = { static x? };', 'x = { static x! };', 'x = { public x?! = 1 };',
      'x = { m() };', 'x = { m(): T };', 'x = { m(); };', 'x = { m();, n: 1 };', 'x = { m()\n, n: 1 };', 'x = { static async m(): T\n};',
      'x = { *g() };', 'x = { get x() };', 'x = { get x<T>() {} };', 'x = { async get x() { await = 1 } };', 'x = { static m() { await = 1 } };',
      // A computed name holds an Expression, a comma list included, in every member list.
      'x = { static [a, b]: 1 };', 'x = { [a, b]() {} };', 'x = { static *[a, b]() {} };', 'x = { get [a, b]() {} };',
      'class C { [1, 2]() {} }', 'interface I { [a.b, c](): T }', 'enum E { [1, 2] = 1 }',
      // `defer` leads the deferred import and is a default import's name (the emitted parsers
      // rejected these while ImportClause's alternatives were dispatched on the word; see wordjs).
      'import defer from "m";', 'import defer, { a } from "m";', 'import defer, * as ns from "m";', 'import defer * as ns from "m";',
      // `default` is a modifier when `class`, `function`, `interface`, or `abstract` / `async` then
      // `class` / `function` on their line follows (line breaks before them allowed); `export` is
      // one before such a `default`, and before `type` only when a member start other than `as` /
      // `*` follows the `type`; `const` before `enum` (any line), and in a class body before any
      // member start on its line. The same in every member list.
      'class C { default class() {} }', 'class C { default function(): T }', 'class C { export default class: T }',
      'declare class C { default interface: T }', '(class { default\nclass() {} })', 'class C { default abstract class() {} }',
      'class C { default async function() {} }', 'class C { static default class = 1 }', 'x = { default class() {} };',
      'x = { export default function: 1 };', 'x = { default\ninterface: 1 };', 'interface I { default class: T }',
      'interface I { export default interface(): T }', 'type A = { default abstract class?: T };',
      'type A = { export\ndefault\nfunction: T };', 'interface I { const enum: T }', 'x = { const enum: 1 };',
      'type A = { const\nenum: T };', 'x = { export const enum() {} };', 'class C { const enum: T }', 'class C { const\nenum: T }',
      'interface I { export type\nx: T }', 'class C { export type\n[k]: T }', 'class C { static export type\nx = 1 }',
      // `this is T` is a TYPE (tsc: parseNonArrayType), so it stands wherever a type does; its
      // target is a whole type. `x is T` exists only as a return type. `is` binds on the same line.
      'var x: this is string;', 'function f(x: this is string) { }', 'declare class W { set p(x: this is string); }',
      'class F { isFSO: this is F; m(): this is F { return true; } get g(): this is F { return true; } }',
      'type A = this is T;', 'type A = U | this is T | V;', 'type A = (this is T)[];', 'type A = G<this is T>;',
      'type A = keyof this is T;', 'type A = { p: this is T };', 'interface I { p: this is T }', 'type A = [a: this is T];',
      'var v = y as this is T;', 'var v = y satisfies this is T;', 'var v = <this is T>y;', 'type A = U extends this is T ? 1 : 2;',
      'var x: this is this is T;', 'var x: asserts y is this is T;', 'function f(x: any): x is this is T { }',
      'function f(x: any): (this is T) { }', 'type F = (x: any) => x is T;', 'var v = (x: any): x is T => true;',
      'var x: this is\n string;', 'class C { p: this\n is: number }', 'class C { m(x): x\n is: string }', 'type A = this[];',
      // An assignment target's shape is decided by the construct that built the node: a class
      // expression named like a connector is a PrimaryExpression, not an `as` / `satisfies` node.
      'x = class as {} = 1;', 'x = class satisfies {} = 1;', 'x = class as extends B {} = 1;',
      // A left-recursive rule's continuations close the access tail as a Pratt rule's LEDs do: an atom
      // ending in a fresh operand (`keyof $`) is no `.`-qualified base, while its operand takes the
      // tail itself (`keyof (T[])`, `keyof (T.x)`); the rejects are below.
      'type A = keyof T[];', 'type A = keyof T.x;', 'type A = keyof typeof x.y;', 'type A = unique symbol.x;',
      // A template's holes are parsed by the rule its reference declares: types in a
      // template-literal type, expressions everywhere else — the `new` callee included.
      'type X = `a${T[]}b`;', 'type X = `a${A | B}b${C["k"]}`;', 'type X = `${infer U extends string}x`;',
      '`a${0}b`;', 'tag`a${1 + 1}b`;', 'x = `a${y as `b${T[]}`}c`;',
      'new `a${0}b`;', 'new `abc`(1);', 'new tag`x${1 + 1}`();', 'new a.b`x${y}`(1);', 'new a<T>`x`();',
      'new `x${y as T[]}`;', 'new a`x${new b`y${0}`}`();',
      // An import-equals right-hand side is an EntityName (non-reserved identifiers joined by
      // `.`) or `require(` a string literal, or else an Expression `)`.
      'import r = m;', 'import r = a.b.c;', 'import r = a\n.b;', 'import r = a.let.async;', 'import r = require;', 'import r = require.x;',
      'import r = require("x");', "import r = require('x');", 'import r = require\n("x");', 'import r = require(x);', 'import r = require(1, 2);',
      'export import r = a.b;', 'import type r = require("x");', 'import type r = a.b;', 'import type = require("x");',
      'namespace N { import r = a.b }', 'declare module "m" {\nexport import r = require("x")\n}',
      // A declaration without a body ends where a statement does (tsc's parseSemicolon): at a
      // `;`, a line break, a `}` or the end of input. One that ends in a block needs nothing.
      'function f(): void\nfunction f() {}', 'function f(): void; g();', 'namespace N { function f(): void }',
      'function f() {} g();', 'function f() {};', 'class C {} g();', 'namespace N {} x;', 'enum E {} x;', 'interface I {} x;',
      'declare module "x" {} x;', 'export default function () {} g();', 'export default class {} g();', 'export default interface I {} x;',
      'export default @dec class {} g();', 'export default abstract class C {} g();', 'export default @dec abstract class C {}',
      'type A = B\nC;', 'namespace N { type A = B }', 'declare module "x"\nfoo();', 'declare function f()\ng();',
      'export = a\nb;', 'import "m"\nfoo();', 'export { a }; b();', 'export * from "m"\nfoo();', 'export as namespace N\nfoo();',
      'namespace N { export * from "m" }', 'declare module "m" { export default a }', 'function w() { type A = B }',
      'import r = a.b\nfoo();', 'import r = require("x")\n(g);', '@dec using x = y\nfoo();', 'type A = B;;',
      // A class member without a body ends as a statement does (a `;`, a line break, a `}`); one
      // with a block needs nothing, and a `;` after it is an empty class element of its own. A
      // type member (and a class index signature) may also end in `,`.
      'class C { m(); n() {} }', 'class C { m()\nn() {} }', 'class C { m() }', 'class C { m() {} n() {} }', 'class C { m() {}; }',
      'class C { m() {} ;; }', 'class C { get g()\nset s(v) {} }', 'class C { constructor()\nx }', 'class C { constructor() {} x }',
      'class C { static {} x }', 'class C { m(): void\nm() {} }', 'declare class C { m()\nn() }', 'class C { [k: string]: T, x }',
      'class C { [k: string]: T\nx }', 'class C { x // c\ny }', '(class { *g()\nh() {} })',
      'interface I { a\nb }', 'interface I { a, b }', 'interface I { a; b }', 'interface I { a: T, }', 'interface I { (): void\nx }',
      'interface I { new (): T, x }', 'interface I { [k: string]: T\nx }',
      'type A = { a\nb }', 'type A = { a, b; c }',
      // An interface member takes tsc's type-member modifiers (one member, not a word of its own).
      'interface I { public a: T }', 'interface I { static m(): void, x }', 'interface I { readonly [k: string]: T }',
      'interface I { private a\nb }', 'interface I { public\na }', 'interface I { readonly a }', 'interface I { static [e]: T }',
      // A type literal's members are an interface body's (tsc's one parseTypeMember): modifiers,
      // get / set with or without a body (after which nothing is needed), in every type position.
      'var x: { private y: string };', 'type X = { public x: T };', 'type A = { readonly a };', 'type A = { static m(): T; declare d: T, export e: T }',
      'function f(p: { protected a: T }): { readonly [k: string]: T } { return p }', 'type A = B<{ override a: T }> | { accessor b };',
      'type A = { get g(): T; set s(v: T) };', 'type A = { get g() {} y: T }', 'type A = { get g<U>(): U }', 'type A = { get\ng(): T }',
      'interface I { get g() { return 1 } set s(v) {} }', 'interface I { get g<U>(): U }', 'var x: { set s(v = 1) {} get [e](): T }',
      'type A = { public;\nget g(): T }', 'type A = { public\nin: T }', 'type A = { export type\nx: T }', 'type A = { f(): x is T }',
      // A mapped type is a type of its own, chosen where it starts; in a member list `[K in T]` is
      // a computed name.
      'type A = { -readonly [K in T]-?: U };', 'type A = { +readonly [K in T as U]+?: V; a: T }', 'type A = { [K in T] }',
      'type A = { readonly [K in T]\na: T }', 'interface I { [K in T]: U }', 'type A = { a: T; [K in T]?: U }', 'interface I { readonly [K in T]?: U }',
      // A property signature may have an initializer (tsc's parsePropertyOrMethodSignature; "an
      // interface property cannot have an initializer" is a checker error), an assignment
      // expression, after which the member ends as any other does. The member must still start
      // as tsc's isTypeMemberStart reads one: after a `?`, a `: T`, a computed name, a line
      // break, or a leading `get` / `set`.
      'interface I { a: T = 1 }', 'type A = { a?: T = f() }', 'var x: { a?: T = f() };', 'type A = { a? = 1 }', 'type A = { [e] = 1; b: T }',
      'type A = { get = 1, set = 2 }', 'type A = { public [e] = 1 }', 'type A = { readonly a: T = x => x, b: U }', "type A = { 's': T = a ? b : c\n}",
      'type A = { a\n= 1 }', 'type A = { public\n= 1 }', 'type A = { #p\n= 1 }', 'type A = { 0?: T = 1, 1n: U = 2 }', 'type A = { a: T = x\n.y }',
      'type A = { [K in T]: U; a: T = 1 }', 'function f(p: { a: T = 1 }): { b?: U = 2 } { return p }', 'type A = B<{ a: () => T = b = c }>;',
      // An index signature is one form in a class and an object type (tsc's isIndexSignature,
      // then parseIndexSignatureDeclaration): after any member modifiers, `async` included, its
      // brackets are a parameter list. A bracket tsc does not read as one is a computed name.
      'class C { async [k: string]: T }', 'declare class C { async [k: string]: T }', 'class C { static async [k: string]: T }',
      'class C { async static readonly [k: string]: T, x }', 'class C { @d async [k: string]: T }', 'class C { const [k: T]: U }',
      'class C { []: T }', 'class C { [a?]: T }', 'class C { [public a]: T }', 'class C { [a: T, b: U]: V }', 'class C { [...k: T[]]: U }',
      'class C { [a, b] }', 'class C { [a,]: T\nx }', 'declare class C { [k: T, ]: U; [a?] }', 'class C { [public: T]: U }',
      'class C { [e]: T; [e]() {} [e] = 1; [public]: T }', 'class C { [async (x) => x]: T }', 'type A = { [async (x) => x]: T }',
      'class C { async\n[k: T]: U }', 'class C { [a = 1]: T }',
      // A parameter name is a binding identifier in every parameter list, value or type: `this`
      // takes its own form, a modifier word before a name is a modifier and one alone is a name,
      // and a JSDoc function type's parameters are types (tsc's parseJSDocParameter).
      'function f(this: T, a) {}', 'type F = (this: T) => U;', 'function f(public a, readonly b: T) {}',
      'class C { constructor(private yield, protected await) {} }', 'type F = (yield: T, await: U, let: V, type: W) => X;',
      'interface I { [out: T]: U }', 'function f(in x) {}', 'function f(declare: T) {}', 'type F = new (inx: T, iff: U) => V;',
      'type F = function (in): U;', 'type F = function (this: T, string): U;', 'class C { [true]: T }',
      // An import, `infer` or mapped-type name is a binding identifier; an import
      // specifier's module-side name, a nested namespace name and an enum member are names.
      'import type { if as x } from "m";', 'import { type if as x } from "m";', 'import type = require("m");',
      'import defer * as async from "m";', 'type T = A extends infer string ? 1 : 0;',
      'namespace A.if {}', 'module A.in {}', 'enum E { if, in }',
      'type T = { [this in K]: 1 };', 'type T = { readonly [K in U]: 1 };',
      // An expression statement does not begin with `{`, `function`, `async` `function` on one
      // line, `class`, `let [` or a decorator (see the JavaScript cases); the TypeScript
      // declaration words stay contextual.
      '{}\n(x)', 'function f() {}\n(x)', 'class C {}\n[0]', '@dec class C {}\n(x)', 'async\nfunction f() {}\n(x)',
      'if (a) {}\n(x)', '({}).x;', '({ b(); }).x;', '(@dec class {}).x;', 'x = () => ({}).y;', 'let = 1;',
      'type = 1;', 'namespace.x;', 'declare(x);', 'abstract(x);', 'export using x = y;', 'export await using x = y;',
      // a `T?` is the postfix nullable only where no type starts after the `?` (tsc's isStartOfType)
      'let x: T?;', 'let x = y as T ? z : w;', 'type A = X extends Y ? T? : Z;', 'type A = [T?];', 'f(a as T?, b);',
      'let x: T?\nconst a = 1;', 'let x = y as T? -0x1 : U;', 'function f(): T?\nreturn {}', 'type A = { a: T?\nif : U };',
      'let x = y as T?\n(-z);', 'let x = y as T ? (-1) : 2;',
      // a union's constituent begins no `|`, an intersection's no `|` / `&` (tsc's type levels)
      'type T = | A | B;', 'type T = | & A;', 'type T = & A & B;', 'type T = A | & B & C;', 'type T = | (| A);', 'type T = [| A, & B];',
      // an arrow's type parameter list starts with a name or `const`; a declaration's may be empty
      'const f = <T,>() => 1;', 'const f = <const T>() => 1;', 'const f = async <out T>(a) => 1;', 'function f<>() {}',
      'type F = <>() => void;', 'class C { m<>() {} }',
      // `async ( ...` commits to an arrow only where an assignment expression starts (a commit point)
      'x = a + async(...b);', 'x = !async(...b);', 'x = new async(...b);', 'x = async<T>(...b);', 'x = async(a, ...b);', 'x = async(...b) => b;',
      // a parameter list then `{` commits to an arrow; a parenthesis that is no parameter list does not
      '(a.b)\n{}', 'x = (a, 1)\n{}', 'x = (a + b)\n{ a; }', 'a + (b)\n{}', 'x = c ? (a): T\n{}', 'class A extends (B)\n{}', 'x = async\n(a)\n{}',
    ],
    // Operators that require an assignment target or forbid a unary left operand.
    // A template tail ending in a backslash: the lexer error is at the end of the input (the
    // closer is missing there), not one past it.
    reject: ['a = `${b}\\', 'interface {}', 'const x: = 1;', 'enum {}', 'a + ;',
      'type A = keyof void.x;', 'type A = keyof null.x;',   // `(keyof void).x`: the atom closed the tail (tsc: ';' expected)
      'type T = | | A;', 'type T = A | | B;', 'type T = A & | B;', 'type T = & & A;', 'type T = & | A;', 'f<| | A>();', 'let x: [| | A];',
      'const f = <>() => 1;', 'const f = async <>(a) => 1;', 'const f = <in T>() => 1;', 'f(<in out T>(a) => a);', ...REBIND.ts.reject, 'let x = f<T>.x;', 'new a?.b;', ...CAP_PROPAGATION.reject, ...NO_IN_HEADS.reject, ...FOR_HEADS.reject, ...RESERVED_EXPRS.reject, ...CALL_ARGS.reject, ...EXPORT_DECLS.reject, ...CTX_CASES.typescript.reject, ...TS_DECORATORS.reject, ...DECORATOR_CTX_WORDS.reject, ...OPTIONAL_CHAIN_DIGIT.reject, ...TEMPLATE_STEPS.ts.reject, ...TEMPLATE_HOLES.js.reject, ...TEMPLATE_HOLES.ts.reject, ...TEMPLATE_ESCAPES.ts.reject, ...TS_MEMBER_DECORATORS.reject, ...TS_MODULES.reject, ...TRY_STATEMENTS.reject, ...TS_TRY.reject, ...TS_TYPE_ASSERTION.reject, ...TS_TYPE_LIMITS.reject, ...SPREAD_POSITIONS.reject, ...BINDING_REST_PROPERTY.reject, ...CALL_THEN_ARROW.reject, ...RESTRICTED_FORMS.ts, ...SWITCH_AND_CHAIN.reject, ...TS_IMPORT_EXPRS.reject, ...NUMERIC_FRACTION.reject, ...SLASH_FORMS.reject, ...SLASH_FORMS.tsReject, 'for (var a!: T;;);', 'for (let a!: T of b);',
      '{ a: 1 }.x;', '{} .b;', '{}\n.b;', '{} = b;', '{ function () {} }', 'if (a) {} = b;', 'L: {}.x;', 'do {}\n(x)\nwhile (y)',
      '{ b(); }.x;', '{ static x }.y;', '{ static x }', '@dec class {}.x;', '@dec class C {}.x;', 'class C {}.name;',
      'let[0] = 1;', '(async\nfunction f() {});',
      'import defer * from "m";', 'import defer * as from "m";',
      'let x: T? !;', 'let x = y as T? -0x1;', 'function f(): T?\n... {}', 'type A = { a: T?\n() };', 'let x: T? string;', 'let x: T?\nin;',
      'a + b = 1;', 'a < b = 1;', 'a in b = 1;', 'a as T = 1;', '-x = 1;', 'x++ = 1;', '++x++;', '++-x;', '++ ++x;', '-x ** 2;', 'typeof x ** 2;', 'm > B<C> >>= 1;',
      'x\n++\n++\ny;', 'x\n++\n++y;', 'x\n--\n--\ny;', 'x\n--\n--y;', 'x\n++\n--\ny;', 'var z =\nx\n++\n++\ny;',
      'function f() { return x\n++\n++\ny; }', 'f()\n++\n++\ny;', 'a[0]\n--\n--y;', '{ x\n++\n++\ny }',
      'x\n++;', 'x\n--', '(x\n++);', 'a = [x\n++];', 'x\n++\n-y;', 'x\n++\ny++;', 'x\n++ ++y;', 'x ++ ++\ny;', 'class C { p = x\n++ }', 'class C { p = x\n++\ny }',
      // Only an access tail extends an access tail.
      'a = x++.y;', '-B<C>.d;', 'x as T (1);', 'x = B<C>.d;', 'x = B<C>?.d;',
      'x = B<C> < 1;', 'x = B<C> >= 1;', 'x = B<C>!;', 'x = B<C> /re/;',
      // A refused operand is not skipped where the expression is optional or repeated.
      'a = [++ ++y];', '[++-x];', '[++x++];', 'a = [1, ++-x];', 'f(++ ++y);', 'f(a, ++ ++y);', 'new A(++ ++y);', 'f<T>(++ ++y);',
      '[x++ ++];', 'f(a, x++ --);', '[-x = 1];', 'f(a + b = 1);', '[-x ** 2];', 'f(a, typeof x ** 2);', 'x = { a: ++ ++y };', 'class C { p = ++ ++y }',
      'f(class extends a + b {});', 'f(class extends void a {});', 'f(class extends class {});', 'f(class extends if {});',
      // A supply inside the tokens a passed lookahead read (P10): `default` is a member modifier only
      // where `class` follows (defaultAhead read the real `class`); a '*' supplied before it is refused.
      'class C { default class) {} }',
      'a > > b;', 'a >> = b;', 'a >\n= b;', 'a >>>>= b;',
      'a < < b;', 'a < = b;', 'a <\n= b;', 'a <<<= b;', 'let x: X< <T>(a: T) => T;',
      // Once a word is the member's name, nothing but the member's own tail may follow it.
      'class C { static static x; }', 'class C { public static<T> x; }', 'class C { public static?!: T; }', 'class C { public static x y; }', 'class C { public static = ; }',
      'x = { public static x y };', 'x = { public static: };', 'x = { public static() x };', 'x = { static public: 1 2 };',
      // `x is T` outside a return type; a predicate subject other than an identifier / `this`;
      // a line break before `is`.
      'var x: y is string;', 'function f(x: y is string) { }', 'class C { p: x is T; }', 'type A = x is T;',
      'type A = (x is T);', 'type A = U | x is T;', 'var v = y as x is T;', 'function f(x: any): (x is T) { }',
      'type A = this[] is T;', 'type A = (this) is T;', 'type A = void is T;', 'type A = this is T is U;',
      'function f(x: any): this is x is T { }', 'function f(x: any): x is y is T { }',
      'var x: this\n is string;', 'function f(): this\n is string { }', 'function f(x: any): x\n is string { }',
      'class C { p: this is }', 'var v = y as this is;', 'function f(x: any): void is T { }', 'function f(x: any): class is T { }',
      // A hole holds what its template's reference declares, nothing else.
      'x = `a${T[]}b`;', 'type X = `a${1 + 1}b`;', 'new `a${T[]}b`;', 'new a`x`?.b;', 'new a<T>`x`?.b;',
      // An import-equals right-hand side is no expression: no literal, `this`, `new`, keyword
      // segment, private name, optional chain or non-null tail.
      'import r = new x;', 'import r = new a.b();', 'import r = this;', 'import r = null;', 'import r = 1;', 'import r = "m";',
      'import r = (a);', 'import r = a.default;', 'import r = a.if;', 'import r = a.#p;', 'import r = a?.b;', 'import r = a!;',
      'export import r = this.x;', 'import type r = new x;', 'namespace N { import r = a.default }',
      // ... nor is a body-less declaration followed by a statement on its line.
      'type A = B C;', 'declare function f() g()', 'declare module "x" foo()', 'export as namespace N foo()',
      'export default a b', 'export * from "m" foo()', 'export type { A } b()', 'export = a b',
      'import a from "m" foo()', 'import "m" foo()', 'function f() g()', 'import r = a.b("x");', 'import rect = module("rect");',
      'export * as ns from "m" foo()', 'export type * from "m" foo()', 'import type A from "m" foo()', 'import type r = require("x") foo()',
      'export { a } from "m" b()', '@dec using x = y foo()', 'public using x = y foo()', 'export default function (): void g()',
      'function f(): void type B = C', 'namespace N { type A = B C }', 'declare module "m" { export = a b }',
      // `export default class` is a declaration, not a class expression with a tail.
      'export default class {}.x', 'export default class C {}\n.x;',
      // A word left alone on its line is a property of its own, so the next member needs a separator.
      'x = { public\nx() {} };', 'x = { public\nx: 1 };', 'x = { async\nx() {} };', 'x = { readonly\n[k]: 1 };', 'x = { static public\nx: 1 };',
      // `export` is no modifier before `*` / `as`; `get` / `set` before a name is the accessor keyword.
      'class C { export *g() {} }', 'class C { export as() {} }', 'class C { get\nx = 1; }', 'class C { async get\nx = 1; }',
      'class C { public @dec x() {} }', 'class C { export @dec x() {} }', 'class C { default x() {} }',
      // One `static` per member, on either side of `async`; a field's `!` sits on its line.
      'class C { static\nstatic x = 1; }', 'class C { static async static x = 1; }', 'class C { async static static x() {} }',
      'x = { static static x: 1 };', 'class C { x\n!: T; }', 'class C { async public\n!: T; }',
      'x = { static async static m() {} };', 'x = { async static static m() {} };', 'x = { static static async m() {} };',
      // An object-literal member: `async` on its line before the name; a shorthand is a
      // non-reserved identifier, alone; a method or accessor without a body ends as a statement
      // does, before a `,` only past a line break; `await` is the operator in an async method.
      'x = { static async\nm() {} };', 'x = { async\nx: 1 };', 'x = { async *g };', 'x = { static class };', 'x = { async class };',
      'x = { static [a, b] };', 'x = { [a, b] };', 'x = { [a,]: 1 };', 'x = { a!? };', 'x = { static a!? };', 'x = { static async x y };',
      'x = { m(), n: 1 };', 'x = { m(); n: 1 };', 'x = { get x(), y: 1 };', 'x = { m() n() };',
      'x = { static async m() { await; } };', 'x = { async static m() { await = 1 } };', 'x = { static async *g() { await; } };',
      'x = { public async m() { await = 1 } };',
      // Two members on one line need a separator: a body-less method, accessor or constructor
      // ends as a statement does; a type member ends in `,`, `;`, a line break or `}`.
      'class C { m() n() }', 'class C { foo() x; }', 'class C { m(): void m() {} }', 'class C { get g() set s(v) {} }',
      'class C { constructor() x }', 'declare class C { m() n() }', 'abstract class C { abstract m() n() }',
      '(class { *g() h() {} })', 'class C { async m() x }', 'class C { m() /* c */ n() }', 'class C { x, y }',
      'interface I { a b }', 'interface I { a: B c: D }', 'interface I { const private; }', 'interface I { p: x is T q: U }',
      'interface I { (): void x }', 'interface I { m(): void n(): void }', 'interface I { [k: string]: T x }',
      'interface I { a: T;; }', 'interface I { a,, }', 'type A = { a b }', 'type A = { a: T;; }',
      'interface I { public a b }', 'interface I { readonly get g(): T }', 'interface I { const a }', 'interface I { static static a }',
      // ... in a type literal as in an interface body. A block-bodied accessor needs nothing after
      // it, and a `;` there is no member; `get` before a name is the accessor keyword; past the
      // modifier words before it (line breaks included) an accessor is no member start.
      'type A = { public a b }', 'type A = { readonly get g(): T }', 'type A = { static static a }', 'var x: { const a };',
      'type A = { get g() {}; }', 'type A = { get g() {}, }', 'type A = { get\nx: T }', 'type A = { get g }',
      'type A = { public\nget g(): T }', 'interface I { public\nget g(): T }', 'interface I { readonly public\nget g(): T }',
      'type A = { export default: T }', 'interface I { export default: T }', 'class C { export default: T }', 'x = { export default: 1 };',
      // `default` before anything but a declaration keyword is the member's name; so is `export`
      // before such a `default`, or before a `type` that no member start other than `as` / `*`
      // follows; `const` outside a class body is no modifier but before `enum`.
      'class C { default abstract\nclass() {} }', 'class C { default async\nfunction() {} }', 'interface I { default default: T }',
      'class C { export default default: T }', 'class C { default static {} }', 'x = { default x: 1 };', 'type A = { default enum: T };',
      'type A = { export type: T };', 'interface I { export type?: T }', 'class C { export type() {} }', 'class C { export type\nas() {} }',
      'class C { export type *g() {} }', 'interface I { export type as: T }', 'x = { export type: 1 };', 'x = { export type\nas: 1 };',
      'interface I { export type x: T }', 'interface I { const x: T }', 'x = { const x: 1 };', 'type A = { const const: T };',
      'x = { const\nx: 1 };', 'interface I { export const x: T }', 'interface I { const enum x: T }',
      // A mapped type ends in a statement end, not a `,`, and takes no other `+` / `-`; a member
      // takes neither.
      'type A = { [K in T]: U, }', 'type A = { -[K in T]: U }', 'type A = { [K in T]-: U }', 'type A = { +readonly [k: string]: T }',
      'interface I { -readonly [K in T]-?: U }', 'type A = { a: T; -readonly [K in T]: U }', 'interface I { static [K in T]-?: U }',
      'type A = { [K in T]: U a: T }', 'type A = { p: x is T }', 'interface I { p: x is T; q: U }',
      // Only a property signature takes an initializer, and only one that starts as a member: a
      // bare name followed on its line by `=` does not; nor does a method, call / construct or
      // index signature, accessor or mapped type. The initializer is one assignment expression.
      'type A = { a = 1 }', "type A = { 's' = 1 }", 'type A = { 0 = 1 }', 'type A = { #p = 1 }', 'type A = { static a = 1 }',
      'type A = { readonly = 1 }', 'type A = { public get = 1 }', 'interface I { a = 1, b: T }', 'type A = { a; b = 1 }',
      'type A = { m(): T = 1 }', 'type A = { (): T = 1 }', 'type A = { new (): T = 1 }', 'interface I { [k: string]: T = 1 }',
      'type A = { get g(): T = 1 }', 'type A = { get a = 1 }', 'type A = { [K in T]: U = 1 }', 'type A = { a: T = }',
      'type A = { a: T = 1 b: U }', 'interface I { a: T == 1 }', 'type A = { a: T = 1 = }', 'type A = { a: T = x\n++y }',
      // A bracket that starts as an index signature is one, in a class as in an object type, so
      // it is neither a computed name (`[async x => x]`) nor a method, field or accessor name, and
      // it ends as a type member does. One that does not start so is no parameter list.
      'class C { [a, b](): T }', 'class C { [a?](): T }', 'class C { [k: T]() {} }', 'class C { async [k: T]() {} }',
      'class C { [a: T] = 1 }', 'class C { [a, b] = 1 }', 'class C { [k: T]!: U }', 'class C { [k: T]?: U }', 'class C { async [k: T]: U x }',
      'class C { [async x => x]: T }', 'class C { async [async x => x]() {} }', 'interface I { [async x => x]: T }', 'type A = { [async x => x](): T }',
      'class C { get [k: T]: U }', 'class C { [{ a }: T]: U }', 'interface I { [{ a }: T]: U }', 'class C { [k: T] {} }', 'class C { [k: T]<U>(): V }',
      // No parameter list takes a reserved word as a name: not a function's, method's, accessor's
      // or constructor's, not a function or constructor type's, not a call, construct, method or
      // index signature's, nor after a modifier or decorator.
      'function f(in) {}', 'function f(if: T) {}', 'class C { m(in) {} }', 'type F = (in: T) => U;', 'type F = (typeof: T) => U;',
      'type F = new (class: T) => U;', 'interface I { [in: T]: U }', 'class C { async [in: T]: U }', 'interface I { (in: T): U }',
      'interface I { new (var: T): U }', 'interface I { m(do?: T): U }', 'class C { [const: T]: U }', 'declare function f(in: T): void;',
      'class C { constructor(readonly default: T) {} }', 'function f(@d if) {}', 'type F = (a: T, delete: U) => V;',
      'abstract class C { abstract m(super: T): void }', 'x = (in: T) => 1;', 'class C { set s(null) {} }',
      // A JSDoc function type's list holds types: no name, annotation, default, decorator or
      // modifier, and a `this` / `new` label takes its `:`.
      'type F = function (a: T): U;', 'type F = function (a = 1): U;', 'type F = function (@d a): U;',
      'type F = function (public a): U;', 'type F = function (this): U;',
      // No import binding, `infer` or mapped-type name is a reserved word.
      'import if from "m";', 'import type in from "m";', 'import * as do from "m";', 'import type * as do from "m";',
      'import { a as if } from "m";', 'import { type a as if } from "m";', 'import { type if } from "m";',
      'import { if } from "m";', 'import type do = require("m");', 'import defer * as in from "m";',
      'import while = require("m");', 'type T = A extends infer if ? 1 : 0;', 'type T = A extends [infer in extends string] ? 1 : 0;',
      'type T = { [if in K]: 1 };',
      // tsc's parser commits to the arrow at `async ( ...` there: '=>' expected
      'async(...b);', 'x = async(...b);', 'f(async(...b));', 'x = async(...b).c;', 'x = [async(...b)];',
      // and to the arrow at a parameter list followed by `{` (parseParenthesizedArrowFunctionExpression)
      '(a)\n{}', 'x = (a, b)\n{ a; }', 'let v = ({ a })\n{}', '<T>(a)\n{}', 'async (a)\n{}', 'x = async()\n{ a; }'],
  },
  // Element regions (docs/REGIONS.md): the portable lexers' frame stack against the interpreter's
  // lexer. Text children, attribute strings, holes, templates in holes, type arguments on a tag,
  // nested elements after `=`, an element as a value for the regex test, and TypeScript's
  // type-parameter vetoes: the head (`<T,>`), and the signature the lexer decides by lexing its
  // group as code (kept: `<T>(x: T) => x`; an element: `<b>(it's)</b>`, a lex error in the group).
  {
    grammar: 'typescriptreact', path: '../typescriptreact.ts',
    accept: [
      ...JSX_NAMES.accept,
      // an element whose head reads as a type-parameter signature up to its `)`: the lexer reads ahead to there and starts
      // again at the `<`. The bracket check of the arrow head after it has to know the slashes in that head (its guessed
      // regex `/ b(1), c = (3 /` hides a bracket), not the one read ahead inside the element, which is no token.
      '<b>(1,1,1,1,1,1,1/2)</b>; (p = {} / b(1), c = (3 / 1)) => p;',
      // a slash after `}` in a group the lexer lexes ahead: an element (its guessed regex hides the group's `)`; the
      // parser's division must not make the group a signature), and a signature whose two slashes are demanded in turn
      'x = <li>({{} / 2}): one</li>;', 'let f: <T>(x: { [{} / (1) + {} / ((2) / 3)]: any }) => T;', 'let f: { <T>(x: { [{} / 2 / 3]: any }): T };',
      // text the lexer takes for a parameter list, and a list it takes for text: the parser demands the other reading. A
      // comment before the bracket is text in the element, so the text token begins before the bracket did
      'x = <li>(a: b), c</li>;', 'x = <li>/* c */ (a: b), c</li>;', 'x = <a.b>(a?: b); c</a.b>;', 'interface I { <T>(x); }',
      // a comment before the bracket is skipped or is text, whole; comments in a list's head; an attribute `extends`
      'x = <b>// (a: b)</b>;', 'x = </* c */T /* </T> */ extends U>(b = "</T>") => 1;', 'x = <const/* c */T, // d\n>(b) => 1;',
      'x = <a extends = "b" />;', 'x = <a extends />;', 'x = <Textends a="b"/>;', 'x = <aextends b>t</aextends>;', 'x = <a extends /* c */ = "b">t</a>;', 'x = <a //,\nb />;',
      // `<<` is two `<`: the second opens no element, the operand after it may
      'x << <a/>;', 'x << / /> y;', '<p>{x << <a>b</a>}</p>;',
      // a template literal type in a tag's type arguments: its closer brings the tag frame back on top
      'x = <C<`a${string}`> />;', 'x = <C<`a${string}b`>>t</C>;', 'x = /b/<c && d>e;', 'type F = A<<T>(x = /b/<c) => d>;', 'x = <C<`a${<T>(x: T) => T}`> b />;', 'x = <C<`${new <T>(x: T) => T}b`> >t</C>;',
      'x = <a b="c" d={e}>t {f} <g/> h</a>;', 'x = <></>;', 'x = a < b > c;', 'x = <a>{`t${<b/>}`}</a>;',
      'f = <T,>(x: T) => x;', 'f = <T extends U>(x: T) => x;',
      "x = <b>(it's)</b>;", 'x = <b>(x) y</b>;', 'type F = <T>(x: T) => T;', 'x = <List<string>>t</List>;',
      'x = <a>{ {} }</a>;', 'x = <a b="\\" />;', 'if (a) <a/>; else <b></b>',
      'x = <a>{/* c */}</a>;', 'x = (<a/>) / 2;', 'x = <a/> / 2 / 3;', 'x = <a>{(<b/>)}</a>;', 'let f: <T>(x: T) => T;',
      'x = <a>text\nmore</a>;', 'let m = new Map</* c */string, X>();', 'const x: number = 1;',
      // children text that spells a literal is text, never that literal (region tokens carry no
      // literal id): each parses differently, or not at all, where the text is taken as the literal
      "x = <a>if (x) {'{'}</a>;", 'x = <a>return</a>;', 'x = <a>function</a>;', 'x = <a>;</a>;', 'x = <a>class</a>;',
      'x = <a>{b}if{c}</a>;', 'x = <a><b>{c};</b>)</a>;', 'x = <a>as</a> as T;', 'x = <a>,</a>, 1;',
      // after a member accessor (`?.`) a name follows, no operand: its `<` opens no element
      'a?.<T>(x);', 'x = a?.<T>(x) < b;', 'x = a?.<T>(<b/>);',
      // an attribute value is also an element or a fragment, nested to any depth
      'x = <a x=<b/> />;', 'x = <a x=<></> y="1"/>;', 'x = <a x=<b<U> y=<c/>>t</b>>u</a>;',
      // a spread child takes its operand; an empty container no `...` (JSXChildExpression)
      'x = <a>{...b}{}</a>;',
      // a parenthesis that is no parameter list, or an element, then `{`: no arrow (tsc alike)
      '(a.b)\n{}', 'a + (b)\n{}', 'x = async\n(a)\n{}', 'x = <T>(a)</T>\n{}',
      // a decorator's name ends an operand: its `<` opens type arguments, no element (tsc alike)
      '@a<T>() class C {}', '@a!<T>() class C {}', 'class C { @a<T>() m() {} }',
      // every hole reads an Expression, a comma list (tsc's parseExpression): child, spread child,
      // attribute value, spread attribute
      'x = <a>{b, c}</a>;', 'x = <a>{...b, c}</a>;', 'x = <a b={c, d} />;', 'x = <a {...b, c} />;',
    ],
    reject: [
      // a type-parameter list of one bare name begins no arrow function in a .tsx file (write `<T,>`), as in tsc
      'f = <T>(x: T) => x;', 'f = <T>(x): T => x;', 'x = <T>(x: <U>() => U) => x;',
      // recovery takes the list `<in>b>` with one `>` more than `<`: the search for its `<` ends at the start of the text
      'interface I{<:<>a=<></>):<in>b>(o',
      ...JSX_NAMES.reject,
      // a parameter list then `{` commits to an arrow: '=>' expected (tsc's parser, TSX)
      '(a)\n{}', 'x = (a, b)\n{ a; }', '<T,>(a)\n{}', 'async (a)\n{}', 'x = async <T,>(a)\n{}',
      'a.<T>(x);', 'x = a?.<b/>;', 'x = <a>=></a>;', 'x = <a b.c="1" />;', 'x = <a x=<b />;', 'x = <a>}</a>;', 'x = <a>></a>;', 'x = <b>{x}</b>\n/re/.test(y);', 'x = <a/>\n<b/>;', 'x = <a>;', 'x = </a>;',
      // lexer errors: at the last character, inside a template hole inside an element hole, inside
      // an undecided type-parameter signature, and inside one nested in another (the outer's verdict)
      'x = <a/>;#', 'x = <a>{`${<b>{`${"}`}</b>}`}</a>;', 'f = <T,>(x: #', 'f = <T,>(x: <U,>(#', 'f = <T,>(x: <U,>(y: `${#',
      'x = <a>{...}</a>;', 'x = <a>{... /* c */}</a>;', 'x = <>{...}</>;',
      'x = <a>{b,}</a>;', 'x = <a>{, b}</a>;', 'x = <a>{b, ...c}</a>;', 'x = <a b={c,} />;', '@a<T> class C {}'],
  },
  {
    grammar: 'javascriptreact', path: '../javascriptreact.ts', goals: jsGoals(false),
    accept: [
      // a regex literal is a value: the `<` behind it compares
      'x = /b/<c && d>e;',
      ...JSX_NAMES.accept,
      'x = <a b="c" d={e}>t {f} <g/> h</a>;', 'x = <></>;', 'x = a < b > c;', 'x = <a>{`t${<b/>}`}</a>;',
      "x = <b>(it's)</b>;", 'x = <a>{ {} }</a>;', 'if (a) <a/>; else <b></b>', 'x = (<a/>) / 2;', 'x = <a/> / 2 / 3;',
      "let a = <><p>It's</p>{`${<b/>}`}</>;\nx</*c*/y;", 'x = <a.b c:d="e" {...f}/>;',
      // children text that spells a literal is text, never that literal (region tokens carry no
      // literal id): each parses differently, or not at all, where the text is taken as the literal
      "x = <a>if (x) {'{'}</a>;", 'x = <a>return</a>;', 'x = <a>function</a>;', 'x = <a>;</a>;', 'x = <a>class</a>;',
      'x = <a>{b}if{c}</a>;', 'x = <a><b>{c};</b>)</a>;', 'x = <a>,</a>, 1;',
      'x = <a x=<b/> />;', 'x = <a x=<></> y="1"/>;', 'x = <a x=<b y=<c/>>t</b>>u</a>;',
      'x = <a>{...b}{}</a>;',
      // a child or attribute-value container reads an Expression, a comma list (acorn-jsx's parseExpression)
      'x = <a>{b, c}</a>;', 'x = <a b={c, d} />;',
    ],
    reject: [
      ...JSX_NAMES.reject,
      // a spread child or attribute takes one AssignmentExpression (JSXSpreadChild; acorn-jsx's spread attribute)
      'x = <a>{...b, c}</a>;', 'x = <a {...b, c} />;', 'x = <a>{b,}</a>;', 'x = <a>{b, ...c}</a>;',
      'x = <a b.c="1" />;', 'x = <a x=<b />;', 'x = <a>}</a>;', 'x = <a>;', 'x = </a>;', 'f = <T,>(x) => x;', 'x = <a>=></a>;', 'x = <a>as</a> as T;',
      'x = <a/>;#', 'x = <a>{`${<b>{`${"}`}</b>}`}</a>;', 'x = <a b={`${#`}/>;',
      'x = <a>{...}</a>;', 'x = <a>{... /* c */}</a>;', 'x = <>{...}</>;'],
  },
  {
    // code children, and the derived entry: every `<` in code opens an element
    grammar: 'elementdialect', path: './fixtures/elementdialect.ts',
    typed: TYPED_RAW,
    accept: [
      'component C(a) {\n  <a k="v">@if (a) { <b/> } @else { "e" } {a}</a> "z" <c/>\n}',
      'component D() { <a><b>{1}</b><{t} id="d">"s"</{t}></a> }\ncomponent E() { "q" }',
      // a raw body is one token whatever it spells (a directive, a keyword, a closer, a hole), next to code children
      'component C() { <style>@if (a) { </style> }', 'component C() { <style>component</style> <a>@if (b) { <c/> }</a> }',
      'component C() { <a><style>}</style>"t"</a> }', 'component C() { <style>{a}</style> }', 'component C() { <style>x</STYLE></style> }', 'component C() { <style>x</styles></style > }',
    ],
    reject: ['component C() { /> }', 'component C() { </a> }', 'component C() { <a> }', 'component C() { <STYLE>x</STYLE> }', 'component C() { <style>x }',
      'component C() { <a><style>a {}</sty<b/></a> <c/> }'], // (a raw element's close tag without its end)
  },
  {
    // two element dialects with a mending lex and no literal `/`: a tag's mark is part of the tokens `</` and `/>` alone
    // (test/fixtures/tagdialect.ts: names no other dialect has; test/fixtures/attrdialect.ts: what a tag holds)
    grammar: 'tagdialect', path: './fixtures/tagdialect.ts',
    accept: ['const a = <@then b="c">d {e} <f-g/></@then>;', 'const a = <:head.row></:head.row>;\nconst b = <$ref><slot/>t</$ref>;', 'const a = <b/* c */ {d} e/>;'],
    reject: ['const a = <b></b;', 'const a = <b;', 'const a = </b>;', 'const a = <@/>;'],
  },
  {
    grammar: 'attrdialect', path: './fixtures/attrdialect.ts',
    accept: ['<a (x, y) @key.up #ref $slot b:=1 c=p.q d=[1, x]>t {u}</a b=1>;', 'const a = <b bind:value={v} x as T ...rest on|click=<c/>/> + 1;', '<{f({r: 1})}>x</{f({r: 1})}>;'],
    reject: ['<a></a;', '<a b=>;', '<a', 'const a = <{b}/>;'],
  },
  {
    // a tag token that fails where the ordinary scan then lexes (`'` with no closing quote on its
    // line): its failed read is a read past the next tokens' ends (test/fixtures/tagtokdialect.ts)
    grammar: 'tagtokdialect', path: './fixtures/tagtokdialect.ts',
    accept: ["<a k='v w' m=n'/>\n<b/>", "<a k=n'>{x}</a>", '<a k="s"><b/>{(y)\'}</a>\n{z\'}', '<a.b><c></c><a></a></a . b>'],
    // (an end tag spells its start tag's name: the region's `tagName`)
    reject: ["<a k='v>", "<a k='v/>", "x'", '<a></b>', '<a.b></a.c>', '<a.b></b>', '<a></a.b>', '<a><b></a></b>'],
  },
  {
    // the text dialect's tag start (`<` opens a tag only before a tagStart unit: in text any other
    // is text, in code the operator) and raw text whose body condition (`unlessBodyStarts`) makes
    // `<style>{a}</style>` an element with a hole (test/fixtures/textdialect.ts, without its text
    // tokens and directives)
    grammar: 'textdialect-tagstart', path: './fixtures/textdialect.ts', parts: { textTokens: false, directives: false },
    typed: [...TYPED_RAW, 'component C(T, s) { const c = T<style></s; }'],
    accept: [
      'component C(a) { <p>1 < 2 > 0</p>; <p>a<9 a <</p>; <p>< b</p>; }', 'component C(a) { <p>1<b/>2<>3</><{a}>x</{a}><_a/><$b/></p> }',
      'component C(a) { const c = a <c; return <p>x</p>; }', 'component C(a) { <p>1 < 2 <b>x</b> a<9 <></> <{a}>y</{a}></p>; }',
      'component C(a) { <p k={<b/>} m={a}/>; }',
      'component C() { <style>.a { b: c } <i></style>; <style>{a}</style>; <style> \n\t{a}</style>; <style>x{a}</style> }',
      'component C() { <style>/* c */{a}</style>; <style>  </style>; <script>{a}</script>; <SCRIPT>if (a<b) x</Script> }',
      'component C() { <STYLE>{a}</STYLE>; <STYLE>.a</STYLE>; <style></style>; <style/>; <p><style>{a}</style></p> }',
    ],
    reject: ['component C(a) { const b = < p/>; }', 'component C(a) { const b = < 1; }', 'component C(a) { <a/> <b/> }', 'component C() { <style>{.a}</style> }', 'component C() { <style>.a{}', 'component C(a) { <p k=< b>x</p> }', 'component C(a) { <p k=<b/>/> }'],
  },
  {
    // and comments in text (`textTokens`): `/* */` anywhere in a run, `//` at a run's start or after
    // a blank; an unterminated `/*` is text (its failed attempt reads to the end: a recorded read)
    grammar: 'textdialect-text', path: './fixtures/textdialect.ts', parts: { textTokens: true, directives: false },
    typed: TYPED_RAW,
    accept: [
      'component C(a) { <p>a/* c */b</p>; <p>hi // note\n x</p>; <p>a//b https://x.dev</p>; }',
      'component C(a) { <p><b>z</b>// n\n</p>; <p>{a}// n\n</p>; <p>a // </p>\n</p>; <p>q /*</p>; }',
      'component C(a) { <p>/* only */</p>; <p>/* a */// b\n</p>; const b = 1; // c\n/* d */ return b; }',
      'component C(a) { <p>hi // note\n a/* c */b <b>z</b>// n\n a//b</p>; <p>1 < 2 /* x */ <b/>a<9</p>; }',
      'component C() { <style>/* c */{a}</style>; }',
    ],
    reject: ['component C(a) { <p>a // </p> }', 'component C(a) { <p>a /* </p> */ }', 'component C() { <p>a<//* c */b>x</b></p> }'],
  },
  {
    // the whole text dialect: and directives (derived openers, heads lexed as code, bodies lexed as
    // children, continuations after a body; a code block): test/fixtures/textdialect.ts
    grammar: 'textdialect', path: './fixtures/textdialect.ts',
    typed: [...TYPED_RAW, 'component C(a) { const b = "c\\\nd; <p>e</p>; }', "component C(a) { f('b\n); <p>c</p>; }"],
    accept: [
      'component C(a) { <p>@if (a) {y}</p>; <p>@if x</p>; <p>@iffy (a)</p>; <p>a@if (a) {y}</p>; <p>x y@if (a) {z}</p>; }',
      'component C(a) { <p>@for await (i of a) {y}</p>; <p>@for awaits (i)</p>; <p>@{ const q = 1; <b/> }</p>; }',
      'component C(a) { <p>@if /* c */ (a) {y}</p>; <p>@if // c\n (a) {y}</p>; <p>a @else {b}</p>; }',
      'component C(a) { <p>@if ({a}.a) { y }</p>; <p>@if ([{a}][0]) { y }</p>; }',
      'component C(a) { <p>@if (a) {y} @else {n}</p>; <p>@if (a) {y} @else if (a) {m} @else {n}</p>; <p>@if (a) {y} @else x</p>; }',
      'component C(a) { <p>@if (a) {y} @elsewhere {n}</p>; <p>@if (a) {y} t @else {n}</p>; <p>@else {n}</p>; }',
      'component C(a) { <p>@for (i of a) {<i>{i}</i>} @empty {none} @try {t} @pending {p} @catch (e) {c} @try {t} @catch (e) {c}</p>; }',
      'component C(a) { <p>@if (a) { <b>@for (i of a) { {i} // n\n }</b> } @else { /* c */ x }</p>; }',
      'component C(a) { <p>@{ const q = 1; <b/> } x</p>; <p>x @if (a) { yes <b/> } @else if (a) {m} @else { no } z</p>; }',
      'component C(a) { <p>@if (a) { <style>.a{}</style><style>{a}</style> } 1 < 2 /* c */ a // d\n</p>; }',
      'component C(a) { <p>@if (a) {y} @else /* {n}</p>; }',
    ],
    // (first: a raw element's close tag without its end)
    reject: ['component S() { <div><style>.x{}</sty<p>b</p></div> }', 'component C(a) { <p>@if (a) {y</p>; }', 'component C(a) { <p>@if (a) { </q> y }</p>; }', 'component C(a) { <p>a } b</p>; }',
      'component C(a) { <p>@if (<b/>) {y}</p>; }'],
  },
  {
    // directives without text tokens: an opener's or a continuation's read through a comment left
    // open in its trivia is the only record of that read (with text tokens the comment is also a
    // text token's failed attempt, recorded as its own)
    grammar: 'textdialect-dir', path: './fixtures/textdialect.ts', parts: { textTokens: false, directives: true },
    typed: TYPED_RAW,
    accept: [
      'component C(a) { <p>@if (a) {y}</p>; <p>@if x</p>; <p>@iffy (a)</p>; <p>a@if (a) {y}</p>; <p>x y@if (a) {z}</p>; }',
      'component C(a) { <p>@for await (i of a) {y}</p>; <p>@for awaits (i)</p>; <p>@{ const q = 1; <b/> }</p>; }',
      'component C(a) { <p>@if /* c */ (a) {y}</p>; <p>@if // c\n (a) {y}</p>; <p>a @else {b}</p>; }',
      'component C(a) { <p>@if ({a}.a) { y }</p>; <p>@if ([{a}][0]) { y }</p>; }',
      'component C(a) { <p>@if (a) {y} @else {n}</p>; <p>@if (a) {y} @else if (a) {m} @else {n}</p>; <p>@if (a) {y} @else x</p>; }',
      'component C(a) { <p>@if (a) {y} @elsewhere {n}</p>; <p>@if (a) {y} t @else {n}</p>; <p>@else {n}</p>; }',
      'component C(a) { <p>@for (i of a) {<i>{i}</i>} @empty {none} @try {t} @pending {p} @catch (e) {c} @try {t} @catch (e) {c}</p>; }',
      'component C(a) { <p>@if (a) { <b>@for (i of a) { {i} // n\n }</b> } @else { /* c */ x }</p>; }',
      'component C(a) { <p>@{ const q = 1; <b/> } x</p>; <p>x @if (a) { yes <b/> } @else if (a) {m} @else { no } z</p>; }',
      'component C(a) { <p>@if (a) { <style>.a{}</style><style>{a}</style> } 1 < 2 /* c */ a // d\n</p>; }',
      'component C(a) { <p>@if (a) {y} @else /* {n}</p>; }',
    ],
    reject: ['component C(a) { <p>@if (a) {y</p>; }', 'component C(a) { <p>@if (a) { </q> y }</p>; }', 'component C(a) { <p>a } b</p>; }',
      'component C(a) { <p>@if (<b/>) {y}</p>; }'],
  },
  {
    // Repetitions whose body can match no token: each parser looped forever at the first such iteration (`timed`: a target
    // that does is stopped and named, and does not hold the gate).
    grammar: 'emptyrepeat', path: './fixtures/emptyrepeat.ts', timed: true,
    accept: ['', ';', ';;a;', 'a b; c', '[];', '[!];', '[!!!]', '();', '(a)', '(a b (c) [!])', '{}', '{a}', '{a,b}', '{a, b c}', '{a,}', '<>', '<#>', '<a # b>', '<# # a>', '=.', '=!!.', '%.', '%a.', '%,.', '%,,a.', '%a b, c,,.',
      '&.', '&a!!b!.', '&!.', '&(a)[!].', '@', '@!', '@!! a', '~.', '~a b.', '~a#.', '~#.', 'a?', 'a?!!', 'a? + b?!;', 'a:.', 'a:!!.', '-a:!. * b', '-[!] + (<#> {a}) * =.', '((a) ((b)))'],
    reject: ['[', '[!', '[a]', '(', '(a', '{,}', '{a', '<', '<!>', '=#.', '=!#.', '%', '%a', '%!.', '&', '&#.', '@#', '@!!#', '~', '~##.', '~a!.', 'a:', 'a:a.', '+', 'a +', '!',
      // (nested, and refused at the innermost: each level is read once)
      ...[['(', '!', ')'], ['<', '!', '>'], ['&', '#', '.']].map(([open, core, close]) => open!.repeat(60) + core + close!.repeat(60))],
  },
  {
    // `many1` of what can match no token and can still fail: a parser that forgets "once" accepts `=a.`, `[\n]`, `< >` and `%a.`.
    grammar: 'failsempty', path: './fixtures/failsempty.ts', timed: true,
    accept: ['', 'a;', '=.;', '[];', '[a b];', '<>;', '<#>;', '<# >;', '<<>;', '<<##>;', '%.;', '%#.;', '%##.;', '();', '(a [b] (=.));', `${'('.repeat(60)}a${')'.repeat(60)};`],
    reject: ['=a.;', '[\n];', '[\na];', '< >;', '<< #>;', '%a.;', '[a\nb];', '<<# #>;', '%#a.;', '(#);', '(a #);', '(', '=.', ...['#', '=a.', ''].map((x) => `${'('.repeat(60)}${x}${')'.repeat(x ? 60 : 0)};`)],
  },
  {
    grammar: 'thirdtoken', path: './fixtures/thirdtoken.ts',
    accept: ['@ + - a ;', '@ + - - ;', '@ a - ;', '@ + + a -', '@ + + + -', '% a - ;', '% + - ;', '% + + ;', '; a @', '; + @'],
    reject: ['', '@', '@ +', '@ + @', '@ + @ @', '@ + ;', '@ + - ;', '@ + + ;', '% -', '% - @ @', '% - - ;', '% - + ;', '% + @', '% a a', '; -', '; a a', '@ a - ; ;'],
  },
  {
    // (what the parser kept while it only looked must not hide the place: the long ones)
    grammar: 'lookedat', path: './fixtures/lookedat.ts',
    accept: ['`${a}`;', '`${((a))}`+;', '`${1}`=a;', '`${((1+1)+(1+1)+1)}`=b;', '`${1+`${(1+1)+1+1}`}`=c;', '`${(((((a)))))}`;'],
    reject: ['', '`${1}`;', '`${1}`+;', '`${a}`=a;', '`${((1+1)+(1+)+1)}`=a;', '`${((1+1)+(1+1a)}`=a;', '`${((1+1)+(1+1)+)}`=a;', '`${1+`${(1+1)+1+}`}`=c;', '`${(((((a))))}`;'],
  },
  {
    grammar: 'lookedpast', path: './fixtures/lookedpast.ts',
    accept: ['', 'a = !', 'a = b(;', 'a(b = !) = !', 'a.b(c = d(;).e = f.g(;', 'a = b(c = !)(;'],
    reject: ['a', 'a = b', 'a =b(c;', 'a=b(c;d', 'a = b(c = !)', 'a.b = c(a = b.).d;', 'a(b = c(;) = d(e = f(;);', 'a = b(c = d(e = f.(;'],
  },
  {
    // Settings whose values are expressions that hold lists of lists: the generator stopped at each of the fixture's five facts
    // (its head), and the interpreter refused every `>=`.
    grammar: 'limits', path: './fixtures/limits.ts',
    accept: ['', 'a = 1;', 'ports = [80, [8000, 8080]];', 'a = [];', 'a = [1, [], [[2]]] + max(b, [3]) >= n;', 'ok = n >= 3; no = n <= 3;', 'a = (b >= [1])(2);', 'a = max(b,);', 'a = b + c + (d <= [[1], 2]);', 'a = 1 when b >= 2 and [3];', 'a = 1 when b and;', 'a = 1 when;', 'and = and when and and and;', 'path = /^a+$/; q = [/b/, 2]; r = n >= /c d/;'],
    reject: ['a = b > 3;', 'a = b > = 3;', '`x${b}y` = 1;', '`x` = 1;', 'a = [1 2];', 'a = [1,];', 'a = 1', 'a = [b];', '= 1;', 'a = 1 when b, c;', 'a = 1 when b and and c;', 'a = 1 and b;', 'a = b /c/;', 'a = /b;\n/;'],
  },
  {
    // A failure kept in one state and met in another: a parser that leaves the context, or how the slashes before it were read,
    // out of the key of its failure memo refuses the first text, or the second.
    grammar: 'triedagain', path: './fixtures/triedagain.ts',
    accept: ['((a b c d e f g h ?) a b c d e f g h ?).', '(a) / (a b c d e f g h) / ((a b c d e f g];', '((a b c d e f g h) a b c d e f g h);', '(a) / b / (b) !;', '(a) / (b) / (c).'],
    reject: ['((a b c d e f g h ?) a b c d e f g h ?);', '(a) / (a b c d e f g h) / ((a b c d e f g);', '((a b c d e f g ?) a b c d e f g h ?).', '(a) / b /;', 'a.'],
  },
  {
    // A language of lines without nesting (fixtures/flatlines.ts).
    grammar: 'flatlines', path: './fixtures/flatlines.ts',
    accept: ['', 'a = 1;', 'a.b = c.d; a.b.c = 2;', 'set my a 1 my b 2 c 3', 'a b c !', 'tags a', 'tags a b: c:, d, 1 - e a = 1;', 'set = my;'],
    reject: ['a = ;', 'a.b = 1', 'a.b.c = d', 'a. = 1;', 'a b c', 'set my 1', 'tags', 'tags a, 1 e', 'a.b 1', '= 1;'],
  },
  {
    // A grammar with a rule that nothing calls yet, and a line whose only list stands in a template's hole (fixtures/unfinished.ts).
    grammar: 'unfinished', path: './fixtures/unfinished.ts',
    accept: ['file a;', 'file a; 1 (2 (3) ())', 'file a; b = `x`; (1) c = `x${(1 (2))}y${3}`; 4'],
    reject: ['file a', 'file a; b(`x`)', 'file a; b = `${c}`;', 'file a; b = `${(1}`;', 'file a; b = `x`', 'file a; (1', 'file a; b'],
  },
  {
    // Brackets that `indent` names and the rules do not close (fixtures/openlist.ts).
    grammar: 'openlist', path: './fixtures/openlist.ts',
    accept: ['', 'a', 'a\n  b\n  c\ne', 'a ['],
    reject: ['a b', 'a\n    b\n  c', '[', 'a ]', 'a [ ['],
  },
  {
    // An entry rule of several alternatives, one of which matches nothing: zero tokens are an
    // empty entry node (the interpreter's rule: ParserIR.entryEmpty); with tokens, an alternative
    // must advance.
    grammar: 'emptyentry', path: './fixtures/emptyentry.ts',
    accept: ['', ' ', '1;', '1', '1 2 3', '12 ;'],
    reject: [';', '1;;', '1; 2', 'x'],
  },
  {
    // An entry rule that is the whole scope of total parsing and is not nullable, an rd rule and a
    // Pratt rule: an extra token before its first token is a repair its own node holds (the
    // recovery gate's P4 / P5 on `:a`, `)1`).
    grammar: 'wholeentry', path: './fixtures/wholeentry.ts',
    accept: ['a:', 'a: b', 'a: (b)', 'a: (b: c)', 'a: b, c: d', 'a:, b: (c)', 'a = b', 'a = b c d'],
    reject: [':a', ':a :(a)', 'a', 'a b', 'a: b c', ':: a', 'a: (b', ':a = b c', ':a = b', 'a = '],
  },
  {
    // yaml's flow-sequence shape without a Pratt rule: an entry's key and value candidates both
    // enter the nested sequence (RdRule.pick); nested deep enough that a mutant's recovery doubling
    // per level would leave the step bound (portable-recovery.ts).
    grammar: 'nestedentry', path: './fixtures/nestedentry.ts',
    accept: ['a', '[]', '[a]', '[a: b]', '[a, b: [c]]', '[[a]: b, c]; d', '[[[[[[a]]]]]]', '[[[[[[a: b] : c] : d] : e] : f] : g]', '[[[[[[a], b], [c: d]]]]]'],
    // (the last two: half-typed at depth 7, past the step bound when each level doubles)
    reject: ['[', '[a', 'a:', '[a b]', '[[a]', '[a: b: c]', '[[[[[[a]]]]]', '[,]', '[[[[[[[a', '[ [ [ [ [ [ [ a :'],
  },
  {
    // A kept end inside a reuse row that used more levels than its frame's winner does (portable-edits.ts LEVEL_EDITS).
    grammar: 'picklevels', path: './fixtures/picklevels.ts',
    accept: ['', '{||}', '<||}', '<|a.|}', '((<|[a].b.|}', '<|[[a]]?[[a]].|}', '<|[a]:b.|:c}', '<|{|a.|}|=b:c}'],
    reject: ['<|a|}', '<|[a.|}', '{|a.|', '(', '<|[a]:.|}', '<||=b}'],
    },
    {
    // Two alternatives that begin with one rule at an identifier, and one that begins with a word (fixtures/pickword.ts): `if (a) b = c` is
    // the third, not a call of `if` with an assignment after it.
    grammar: 'pickword', path: './fixtures/pickword.ts',
    accept: ['', 'a', 'a = b', 'a.b(c) = d', 'if (a) b = c', 'if (a) b', 'if (a) if (b) c.d(e) = f', 'if (a = b) c d', 'if = a', 'if (a) = b', 'a(if (b) c = d)'],
    reject: ['if (a', '(a)', 'a =', 'if (a) = '],
  },
    {
    // A comment prefix beyond ASCII (portable-edits.ts WIDE_EDITS).
    grammar: 'widecomment', path: './fixtures/widecomment.ts',
    accept: ['', 'a;', '//※※ x', 'a //※※ ※/\nb', '//※;', '/ / ※※'],
    reject: ['1', '※※1', '//※※\n1'],
  },
  {
    // An SFC-shaped markup (fixtures/sfc.ts): top-level blocks whose body is raw text, but a `tpl` without `lang` (or
    // `lang=""` / `lang="html"`) whose body is markup ending at its matching `</tpl>` (portable-edits.ts has the edits).
    grammar: 'sfc', path: './fixtures/sfc.ts',
    accept: ['', '<tpl><div><b>a</b><i>c</i></div><u>d</u></tpl>', '<tpl><p v-if="ok" v-bind:a.b="c" @d="e">x</p><img src="a.png"></tpl>',
      '<tpl lang=""><tpl v-if><In a:b></In><input/></tpl>{{ b }}</tpl>\n<docs>a < b</docs><x/>', '<tpl lang="pugish">a < b</tpl>',
      '<sty>a{}</sty>', '<!-- c --><tpl><x/></tpl>', '<tpl><scr>a<b</scr></tpl>', '<tpl><!DOCTYPE html><p></p></tpl>'],
    // no optional end tags; an unclosed markup `tpl`; a mismatched close; `:` alone is no directive here
    reject: ['<tpl><p>a</tpl>', '<tpl>', '<tpl><a></b></tpl>', '<tpl><div><b>a</b><i>c</i></div><u>d</u>', '<tpl><a :x></a></tpl>'],
  },
  {
    // Reuse sites under longest match (fixtures/sitemoves.ts): a candidate that holds site rows is beaten
    // by a longer one, in a rule's longest match and in a shared prefix's (portable-edits.ts has the edits).
    grammar: 'sitemoves', path: './fixtures/sitemoves.ts',
    accept: ['', 'a', 'a ; b', '(a : b c)', '(a : b c)!', '#(a)', '{a : b c}!', '{a b}', '[t a : b c]', '[t a : b c]!', '<t a : b c>!', '<t>', '((a : b)! : [t c : (d)]!)', 'x ; {a : (b)} ; [t <u>]'],
    reject: ['(', '(a', '(a)!', '{a : (b)}!', '[a : b]!', '[]', '<>', '#[t]', 'a : b', '(a : b c)!!'],
  },
  {
    // The rows below an operator rule (fixtures/operatorrows.ts): every place that takes some back, each on an accepted text (portable-edits.ts).
    grammar: 'operatorrows', path: './fixtures/operatorrows.ts',
    accept: ['', 'a {b c} ~', '#({a b}) ;', '#({a b})! ;', '#({a ;', '#[{a} ;', '#@{a}. ;', '#@{a}.! ;', '#x:{a} ;', '#x:{a}: ;', '%-{a}:x: ;', '%-{a} ;', '%x+ ++ ++{a} ;', '%x+ ++{a} ;', '&{a} x+{a} ) ;', '&++ ++{a} ;'],
    reject: ['{', '#', '%a', '(a)', '#~;', '{#a}'],
  },
  {
    grammar: 'prattentry', path: './fixtures/prattentry.ts',
    accept: ['1', '1+2', '1*2+3', '(1)', '((1+2))*3'],
    reject: [')1', ')1+2', '+1', '1 2', ')(1)', '(1', '1+'],
  },
  {
    // Tokens that read before their start (lex-family.ts: lineStart, lookbehind) and a repeat of
    // two widths the pattern backs up into, in every target's string units.
    grammar: 'anchortokens', path: './fixtures/anchortokens.ts',
    typed: ["a 'b\n%c d@1\n#e\nf", "'a''b\n%c ''\n'd' e", "a 'b''\n%é\n'c"],
    accept: [
      '%a', 'a\n%b', 'a\r%b', 'a\u2028%b', 'a\u2029%é', '%a\r\n%b\n\n%c', 'a #note\nb', '#note', 'a\t#n', 'a#b', 'é#あ', 'あ#b#c',
      'a@1', 'é@22', 'あ@3 b@4', "'it''s'", "''", "''''", "'a''b''' c", "'é''あ'", "a 'q' #n", "'#' a#b",
    ],
    reject: ['a %b', '% a', ' @1', '@1', 'a @1', "'a''", "'", "'''", 'a# b', '1'],
  },
  {
    // Alternatives that begin with an engine-emitted kind (Indent) in a rule whose scanned kinds
    // all commit: the longest-match frame stays for the Indent token.
    grammar: 'indentframe', path: './fixtures/indentframe.ts',
    accept: ['a:', 'a: b', 'a:\n  b', 'a:\n  b: c', 'a:\n  b\nc: d', 'a:\n  b: c\nd:\n  e'],
    reject: ['a', 'a:\n  b:', 'a:\n  b c', 'a: b: c'],
  },
  {
    // An entry rule that a rule calls (fixtures/nestedprogram.ts): the edits gate's documents over it.
    grammar: 'nestedprogram', path: './fixtures/nestedprogram.ts',
    accept: ['', 'a;', '{}', '{a; b;} c;', '{a; (b;) c;} (d;) e;', '({a; {b;}} c;)'],
    reject: ['a', '{a;', 'a;}', '{a;)', '(a;}', '{a; b; c;'],
  },
  {
    // An indent grammar with a reuse plan (a `many(Item)` entry) whose items read a token's comment
    // flag (`noCommentBefore`): the edits gate's document over it (test/portable-edits.ts).
    grammar: 'indententries', path: './fixtures/indententries.ts',
    accept: ['', 'a', 'a\nb', 'a\n  b\nc', 'a\n  b\n  c\nd', 'a #\nb', 'a  \n  b'],
    reject: ['a #\n  b', '  a', 'a\n  b\n    c'],
  },
  {
    // An indentation language with brackets and none of YAML's marks (fixtures/outline.ts).
    grammar: 'outline', path: './fixtures/outline.ts',
    accept: ['', 'a', 'a b c', 'a.b.c(x="1" y) t u', 'a(\n  x="1"\n y\n) t\nb', 'a\n  b\n    c\n  //! n\n  // q\nd', '| a.b', 'a(x="(")', 'a(\n x\n)\n  b(\nc)\n', 'a.b=c', '//! x\n//y\na', 'a(x="1\n 2") t', 'a(x = y.z // q\n)\n  |', 'a\n\n  b\n\nc\n'],
    reject: ['a\n  b\n c', 'a(', 'a(x="1', '  a', 'a)', 'a (x)', 'a |', '"a"', 'a\n  |\n    b', 'a(\n'],
    entries: {
      Tag: { accept: ['a.b(x="1" y) t u', 'a\n  b\n  c'], reject: ['', '| a', 'a\nb', '(x)'] },
      Pairs: { accept: ['()', '(x="1" y\n z=w)'], reject: ['', 'a', '(x'] },
    },
  },
  {
    // An indentation language whose names are an identifier token (fixtures/menu.ts): beyond ASCII, beyond U+FFFF, after a prefix, a
    // keyword; a combining mark goes on with a name and begins none.
    grammar: 'menu', path: './fixtures/menu.ts',
    accept: ['', 'a', 'café', 'été: 1', 'entrée 1', 'entréee: 1', 'entrée 𝒳', 'when naïve\n  été(é=1 b=$ñ): [é "x" $a]\n    𝒳\nb', '$é = 1', '$cafe\u0301e = 1', 'a\u0301: 1', '𝒳y𝒵9_: 1',
      'a: 1 # é\né', 'é\n  à\n    ü\n  ö', 'a(\n é=1\n   ñ=\n2)\n  b', 'x9é8: 1', 'whené: 1', 'éÉ\u200d: 1', 'é: [\n à\n]\n\n  b\r\n  ç\r\n'],
    reject: ['\u0301a', 'a: \u0301', '$\u0301 = 1', 'a😀', '😀', '9é', '$', '$9 = 1', 'a\u00a0b: 1', 'entre\u0301e 1', '$a é', 'é\n   à\n  ü', 'when é', 'é: [à', 'é: [\nà]', 'é(à'],
  },
  {
    // An indentation language with template literals (fixtures/card.ts): over lines, in brackets, one in another's hole, braces in a hole.
    grammar: 'card', path: './fixtures/card.ts',
    accept: ['', 'a = `x`', '``', 'a = `x ${b} y`\n  c', 'a = `x\n  y ${b}\nz`\nc', '`x`\n`${a}`', 'a(b=`x${c}` d)\n  e', 'a(\n b=`x${\n c\n}`\n)\nd', 'a = `${b + `y${c}`} ${d}`', 'a = `${ {b: `${ {c: 1} }` d: 2} }`',
      'a = `\\`x\\${b}`', 'a = `\\\\${b}`', 'a = `${b}${c}${d}` + e', 'a\n  b = `x\ny`\n  c\nd', 'a = `$ {b} $`', 'a = `é${b}𝒳`\n  `ü`', 'a = {b: `}`}', 'a = `//`\nb', 'a = `x${b}\r\n${c}`\r\n  d', 'a = {b: 1} + `x`', 'a = `${b}}` // n\n\n  c',
      // a line break in a hole is white space, whatever stands around the template
      'a = `${\nb}`\nc', 'a = `${\n  b\n}`\n  c\nd', 'a\n  b = `${\nc // n\n\n   + d}`\n  e', 'a = `${b\n}`', 'a = `${b\r\n    }`\r\nc', '`${\n{\nb:\n1}}`\n`${`\n${\nc}`\n}`'],
    reject: ['`', 'a = `x', 'a = `x${b', 'a = `x${b}', 'a = `x${b}y\n  c\nd', 'a\n  b = `x\n  c\nd', 'a = `${}`', 'a = `${b c}`', 'a = \\`x`', 'a = `x`y`', 'a = }`', 'a(`x`)', 'a = `${ {b: 1 }`', 'a(b=`${c)}`', 'a = `${`x}`', 'a = `\\', 'a = `${b\\}`', 'a = `x`// n\nb'],
  },
  {
    // An indentation language with raw blocks (fixtures/leaf.ts): what opens one, tabs, CRLF, blank lines, a block that ends the text.
    grammar: 'leaf', path: './fixtures/leaf.ts',
    accept: ['', ':', ':md\n  x', ':md\n  x\n', 'a:', 'a:\n  x', 'a:md\n  x { } é𝒳\n    y\nb', 'a:md  \t\n  x\nb', 'a\n  :md\n    x\n  b\nc', 'a(b "c d" e):\n  x', 'a(b:\n c):\n  x', 'a b:\n  c', 'a: b\n  c', 'a "x y":\n  z',
      'a:\n\n  x\n\n\n  y\n\nb', 'a:\n  x\n\n', 'a:\n  x\n   ', 'a:\n\tx\nb', 'a:\n  \tx\n  y\nb', 'a:\r\n  x\r\n\r\n  y\r\nb\r\n', 'a:\r\n  x', 'a:\nb', 'a:\n\nb', 'a\n  b:\n   x\n  c\nd', 'a\n  b:md\nc', 'a:m-1\n  x',
      'a:md!\n  x', 'a(:md\n  x)', 'a:\n  "\n  (\nb', 'a:\n x\r y\nb', 'a(b) :\n  x', 'a\n:md\n  x\n:css\n  y',
      // a raw block that begins the text is a line as any other
      ':md\n  x\n:css\n  y', ':md\n  x\na', ':\n x\n\n:\n x\nb', ':md\n\n\na'],
    reject: ['a"x y":\n  z', "a'b c':\n  x", "a'b:\n  x", 'a:1\n  x', 'a::\n  x', 'a:b:c\n  x', '  :md\n  x', 'a!b:\n  x', 'a(b:\n c'],
  },
  {
    // A whole small language: identifier tokens, templates, raw blocks, brackets, kept comments and entries together (fixtures/stage.ts).
    grammar: 'stage', path: './fixtures/stage.ts',
    accept: ['', 'Lamp%left+red', 'lamp(size=2 on)\n  bulb\n  Shade > cloth fine\nend', '%a+b > c > D the end', '| free (text) > here = `t`', '~when (a.b > 2 {c: "d"})\n  lamp\n~else\n  | dark',
      '--! kept\nlamp -- silent\n-- gone\nb', '<#! a\n b #>\nlamp <# x\ny #> z', 'lamp:md\n  # Raw `${ {\n\n    deep\nb', 'lamp(a="x"):css\n  y { }\nend', ':md\n  x\nlamp\n:js\n  y',
      'lamp(\n a=`x ${b} y`\n   on\n)\n  c', 'lamp(a=`x ${`in ${c}`} ${d\n}`)\n  e', "lamp(a='q\\'' b=\"\\\"\" c={d(e) {f}})", 'lampé Straße é𝒳', 'lamp(né=é1 on)', 'Été x', 'lamp (a)', 'lamp(a', 'a\r\n  b:md\r\n    c\r\n\r\nd',
      'x(~click.stop="go" :b %c onTap$={() => 1})'],
    // (the last two: Rust's parse_total recovered with what the strict parse had remembered over other tokens)
    reject: ['lamp\n   b\n  c', 'lamp(a="b', 'a + `now', 'a `x ${b} y` c', '(`${{``}${d}`${()', '(`${``(``{}``)`${e'],
    entries: {
      Props: { accept: ['()', '(a=1 b)', '(a=`x${y}`\n b)'], reject: ['', '(a', 'a=1', '(a) b'] },
      Speech: { accept: ['the end', '(a) > b'], reject: ['', 'a\nb', '~if:md\n  x'] },
    },
  },
  {
    // Keywords and rules called as what every JavaScript object answers to: `constructor`, `toString`, `__proto__` (fixtures/objectnames.ts).
    grammar: 'objectnames', path: './fixtures/objectnames.ts',
    accept: ['', 'hasOwnProperty a: constructor toString = 1;', '__proto__ T = valueOf<a | toString>[];', 'constructor (a) { toString; }', '@m isPrototypeOf f(a: { b: c; }, d): e { toString toString 1; }',
      'a.b(1, "c") valueOf T __proto__ U | V;', 'isPrototypeOf(a, 2) + toString b * c;'],
    reject: ['a', '__proto__ T = ;', 'constructor (a)', 'hasOwnProperty a: = 1;', '@m f(a) { }', 'toString toString'],
  },
  {
    // A free text spelled as a punctuation literal is not that literal (fixtures/freetext.ts).
    grammar: 'freetext', path: './fixtures/freetext.ts',
    accept: ['', 'a(b=c d=`x ${e} y`)', 'if a', '= = ${', '=\n  if b\n  = `x`', '1 `x ${b}`'],
    reject: ['a = b', 'a = `x`', 'a =', 'if =', 'a(b= =)', 'a ${'],
  },
  {
    // Rules parsed on their own (fixtures/startrules.ts; EmitOptions.entries): with operators, one the entry does not reach.
    grammar: 'startrules', path: './fixtures/startrules.ts',
    accept: ['', 'a=1;', 'a=1; b=(2+a)*3;'], reject: ['a', 'a=? x;', 'where a'],
    goals: { query: { accept: ['a=? x;', ''], reject: ['a', '? x'] } },
    entries: {
      Expr: { accept: ['a', '1+2*3', '(a+1)*b'], reject: ['', ' ', '? x', 'a=1;', '1+', '1 2'] },
      Item: { accept: ['a=1;'], reject: ['', 'a', 'a=1; b=2;'] },
      Query: { accept: ['where a', 'a=1; b=2; where a+b', 'where ! x'], reject: ['', 'a=1;', 'where'] },
    },
  },
  {
    // A regular expression and no brackets (fixtures/filter.ts).
    grammar: 'filter', path: './fixtures/filter.ts',
    accept: ['a ~ /x y/', 'a / 2 > b / c', 'a ~ /b/ and c / d < 1', 'a ~ /x/ or b ~ /y/', 'a / b / c > 2', 'a', '/x/ ~ a', 'and ~ /x/'],
    reject: ['', 'a ~ /x', 'a ~ /x/ and', 'a > / 2', '/ 2', 'a b'],
  },
  {
    // Indent mode (src/ir/indent-family.ts): INDENT / DEDENT / NEWLINE, block scalars, flow
    // collections, compact notation, the plain fold, the tag-handle scope. The parity corpus adds
    // every yaml input of the lexer goldens (portable-harness.ts parityCorpus).
    grammar: 'yaml', path: '../yaml.ts',
    accept: [
      '', '# only a comment\n', 'a: 1', 'a: 1\nb: 2\n', 'a:\n  b: c\n  d: e\nf: g\n', '- a\n- b\n', '- a: 1\n  b: 2\n- c\n',
      'a:\n- b\n- c\n', '{a: [1, 2], b: {c: d}}', '[a,\n b]', 'k: |\n  text\n  more\nj: >-\n  folded\n', 'a: b\n  c\n',
      '? a\n: b\n', '? - a\n: - b\n', '--- a\n...\n--- b\n', '%TAG !e! tag:x,2000:\n---\n!e!t a\n', 'a: "q\n  r"\n', "a: 'it''s'\n",
      '&x a: *x\n', 'a: !!str b # c\n', '::\n', 'a:\tb\n',
      // in block text a `:` needs a blank after it: `:{` `:[` `:,` separate inside a flow collection alone
      'pattern: ^[a-z]+:[0-9]+$\n', 'a: x{{ b }}:{{ c }}\n', 'a: ([^:]+)(?::x)?\n', 'a: b:]c\n', 'a: b:}c\n', 'a:,b\n', '- a:{b\n', '? a:[ b\n: c\n',
      '{a:,b}\n', '[a:]\n', '{a:{b}}\n', '[a:[b], c]\n', 'k: {a:,b}\n', '{"a":[b], "c":{d: e}}\n',
      // A further line of a plain value is indented more than the node that holds the value; its column is free,
      'k: a\n    b\n  c\n', 'k: a\n  b\n    c\n', 'k:\n    a\n  b\nj: 1\n', '- k: a\n      b\n   c\n', 'a\n  b\n c\nd\n',
      // so is its first character; an empty line stands between two lines of the value,
      'k: a\n  b\n  | c\n', 'k: a\n  b\n  ` c\n', 'k: a\n  b\n  [c\n', 'k: a\n  b\n  - c\n', 'k: a\n  b\n  2\n  %c\n', 'k: a\n  b\n\n c\n', 'k: a\n  b\n  \tc\n', 'k: a\n  b:[c\n',
      // and a document marker or a line at the holder's column ends it.
      'a\nb\n---\nc\n', 'k: a\n  b\n...\nc\n', 'k:\n  - a\n   - b\n  - c\n',
      // The same holds for the lines of a block scalar and of a quoted one that stand on a line of their own, and behind a property.
      'k:\n  |\n a\n', 'k:\n  - |\n    \t', '  |\n\t', 'k:\n  &x "a\n b"\n', '&x a\nb\n', 'k: &x\n  a\n b\n',
      // The root node may be indented, after a marker as without one.
      '---\n  a: b\n', '---\n  - a\n  - b\n', '---\n  a\nb\n', '---\n  {a: b}\n', '---\n  |\n a\n', '---\n  "a\nb"\n', '---\n  &x\n  a: b\n', '--- &x a\nb\n', '---\n  a: b\n...\n  c: d\n---\n  - e\n',
      // Every indicator of a line whose content begins a collection opens a level at that content's column: a second `-`, a key after it,
      '- - - a\n    - b\n  - c\n', '- - k: a\n    j: b\n', '- - k: |\n     a\n    j: b\n', '-   - - a\n      - b\n', '- ? a\n  : b: c\n    d: e\n',
      // the `:` of an explicit entry (of the innermost `?` that waits), and a key that is a flow collection or an alias.
      '? a\n: k: b\n  j: c\n', '? ? a\n  : b\n: - - c\n    - d\n', '- []: a\n  j: b\n', '? [a: "]:"]: b\n  c: d\n: e\n', '- &x a: *x\n- *x : b\n  c: d\n', "- [it's]: a\n  b: c\n",
    ],
    // inside one, a second `:` before an indicator separates again
    reject: ['{a: b:,c}\n', '{a: b:}\n', '{a: b:[c]}\n', 'a: [1', 'a:\n\t- b\n', '!e!t a\n', 'a: "q\nr"\n', 'k: |\n \n  \n text\n', 'a: [b\nc]\n', 'a: b: c\n', '- a\n -b: c\n  - d\n', '{a: 1}}',
      // no further lines: a key, a line after a comment, one at the column of the node that holds the value, a tab for an indentation
      'k: a\n  b\n  c: d\n', 'k: a\n  "b: c"\n', 'k: a\n  b\n  # c\n  d\n', 'k: a\n  b # c\n  d\n', 'k: a\n  b\nc\n', 'k: a\n  b\n- c\n', '- k: a\n    b\n  c\n', 'k: a\n  b\n\tc\n',
      '- - - a\n    b\n', '- - k: a\n  j: b\n', '- \tk: a\n', ': b: c\n', '- ["a]: b\n  c: d\n',
      '- k: "a\n  b"\n', '---\n  a: b\nc: d\n', '---\n  a: b\n c: d\n'],
  },
  {
    // Markup mode (MarkupPlan). The inputs are test/html-cases.ts's, the lists test/html-conformance.ts
    // holds against parse5 (accept) and the WHATWG syntax (reject); the corpus gate adds the shared
    // parity inputs and the markup lexer goldens.
    grammar: 'html', path: '../html.ts',
    typed: TYPED_PAGE,
    accept: HTML_WELL_FORMED,
    reject: HTML_MALFORMED,
  },
  {
    // An operator whose operand is not there ends every loop around it at once, but not `=`, which tests its left side (`a = b = !`).
    grammar: 'operandonce', path: './fixtures/operandonce.ts',
    accept: ['a = b;', 'a = b + !', 'a + b + !', '{ a + b } = { c + { d } };', '{ a = b + { c } } + !'],
    reject: ['a = b = !', '{ a = b + ! }', 'a + b = c;', 'k = l + { k = l + { k = l + {', 'a = b + ;'],
  },
  {
    // Two readings of one token that both hold the same construct and match it (`[a : b, c]`: a pair's key or an element), so the text inside
    // was read twice at each level. Nested past the point where the engine begins to keep what its calls came to (candmemo.algo.ts KEPT CALLS).
    grammar: 'pairlist', path: './fixtures/pairlist.ts',
    accept: ['a;', '[];', '[a, b : c];', '[[a] : [b], [[c] : d] : e];', '[[[[[[[[[a]]]]]]]]];', '[[[[[[[[[a : b]]]]]]]]];', '[b, [b, [b, [b, [b, [b, [b, [b, a : c] : c] : c] : c] : c] : c] : c] : c];', '[[[[[[[a] : a] : a] : a] : a] : a] : a];'],
    reject: ['[a : ];', '[[[[[[[[a]]]]]]]]', '[[[[[[[[[a b]]]]]]]]];', '[[[[[[[[a] : a] : a] : a] : a] : a] : a] : a] : a;', '[[[[[[[[[a : ]]]]]]]]];'],
  },
  {
    // The same with operators in the value: a call of it asks for a binding power and leaves the operator rule's flags.
    grammar: 'pairops', path: './fixtures/pairops.ts',
    accept: ['a;', '[];', '[a, b : c];', '[[a] : [b], [[c] : d] : e];', '[[[[[[[[[a]]]]]]]]];', '[[[[[[[[[a : b]]]]]]]]];', '[b, [b, [b, [b, [b, [b, [b, [b, a : c] : c] : c] : c] : c] : c] : c] : c];', '[[[[[[[a] : a] : a] : a] : a] : a] : a];', '- a + b * c;', '- a . b;', '[- [- [- [- [- [- [- [- a * b + c] * b + c] * b + c] * b + c] * b + c] * b + c] * b + c] * b + c];', '[a + [a + [a + [a + [a + [a + [a + [a + b * c : - d . e] * c : - d . e] * c : - d . e] * c : - d . e] * c : - d . e] * c : - d . e] * c : - d . e] * c : - d . e];', '[[[[[[[[[- a . b + c * d]]]]]]]]] . e;'],
    reject: ['[a : ];', '[[[[[[[[a]]]]]]]]', '[[[[[[[[[a b]]]]]]]]];', '[[[[[[[[a] : a] : a] : a] : a] : a] : a] : a] : a;', '[[[[[[[[[a : ]]]]]]]]];', 'a + ;', '- ;', '[a + [a + [a + [a + [a + [a + [a + [a + b * : c] * : c] * : c] * : c] * : c] * : c] * : c] * : c];', '[- [- [- [- [- [- [- [- a + . b] + . b] + . b] + . b] + . b] + . b] + . b] + . b];'],
  },
  {
    // What a call that is kept is told apart by, and what it leaves behind (test/fixtures/keptstate.ts). The first statement turns keeping on; each text
    // behind it is refused, read with another tree or named at another place when one part is forgotten (test/kept-calls.ts has the parts, one by one).
    grammar: 'keptstate', path: './fixtures/keptstate.ts',
    ...KEPT_STATE,
  },
  {
    // The same where the parse decides how a slash is read (test/fixtures/keptslash.ts).
    grammar: 'keptslash', path: './fixtures/keptslash.ts',
    accept: ['', '< [a, a, (a) /b, c/ ?, d, a] >;', '[< [a, a, (a) /b, c/ ?, d, a] >]!', '< [a, a, (a) /b, c/ ?, d, a] ? >;', '< (a) /b, [a, a, a, a, a]/ ? >;',
      '< (a) / b / [a, a, a, a, a] >;', '< [(a) /b, [a, a, a, a, a, a] / c, (a) / b/ ?] > / d;'].map((x) => `${'< '.repeat(12)}a${' >'.repeat(12)};\n${x}`),
    reject: ['< [a, a, (a) /b, c/ ? d, a] >;', '< [a, a, (a) /b, c/ ?, d, a] ?;'].map((x) => `${'< '.repeat(12)}a${' >'.repeat(12)};\n${x}`),
  },
  {
    // Nests that one arm gives up and the rule's caller reads again (test/fixtures/readagain.ts; the work is counted in test/portable-work.ts).
    grammar: 'readagain', path: './fixtures/readagain.ts',
    accept: ['', 'a;', 'a(a);', 'a(a)!a);', `${'a('.repeat(9)}a${')'.repeat(9)};`, 'a(a(a(a(a)!a))));', '^a;', '^a a a a a a a a a a a a;', '^a a! a a!;'],
    reject: ['a(;', 'a(a;', 'a(a)!;', `${'a('.repeat(9)}a${')'.repeat(8)};`, '^;', '^!;', '^a a a a a a a a a a !'],
  },
  {
    // A commit point without items, `cut()`: behind `(a) =` no other arm is tried, so `(a) = b` is no assignment.
    grammar: 'commitpoint', path: './fixtures/commitpoint.ts',
    accept: ['a;', '(a);', 'a = b;', '(a) = b !;', '(a + b) = c;', '((a)) = b;', 'a + b = c;', '(a) + (b);', '(a) = b !; (c);'],
    reject: ['(a) = b;', '(a) = b + c;', '(a) = (b) !;', '(a) = ;', 'a = b !;'],
  },
  {
    // html with exact element names: an end tag in another case is another element's, and a name in another case has no
    // optional end tag and ends no element that has one.
    grammar: 'exactnames', path: './fixtures/exactnames.ts',
    accept: ['<a></a>', '<Foo></Foo>', '<ul><li>a<li>b</ul>', '<ul><li>a<LI>b</LI></ul>', '<LI>a</LI>', '<p>a<div></div>'],
    reject: ['<a></A>', '<Foo></foo>', '<a><b></B></a>', '<UL><LI>a<LI>b</UL>', '<ul><li>a</UL>', '<li>a<LI>b'],
  },
  {
    // A root region without void or raw-text elements, whose DOCTYPE is one long token (test/xml-conformance.ts asks expat).
    grammar: 'xml', path: '../xml.ts',
    accept: [...XML_WELL_FORMED, ...XML_NAMES].map(([text]) => text),
    reject: [...XML_NOT_WELL_FORMED, ...XML_NOT_NAMES].map(([text]) => text),
  },
  {
    grammar: 'gitconfig', path: '../gitconfig.ts',
    typed: ['[a]\nb = "c\nd = e\n[f "g"]\nh = i\n', '[a]\nb = c "d\\\ne = f\ng = "h"\n', '[a "b\nc = d\n[e]\nf = g # h\n', '[a]\nb = c\\\n"d \\\\\\\ne\nf = g\n', '[a]\nb \\\nc = "d\\\r\ne = f\n'],
    accept: GITCONFIG_ACCEPTED.map(([text]) => text),
    reject: GITCONFIG_REJECTED.map(([text]) => text),
  },
];
