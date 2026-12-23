// JavaScript's early errors (ECMA-262 "Static Semantics: Early Errors") that `javascript.ts` leaves to a
// consumer of its tree: the grammar derives the productions, and these rules forbid some of what they
// derive (docs/CORRECTNESS.md). Plain data over the grammar's names, checked against it by
// `defineChecks` and evaluated over a parsed tree by `checkTree` (src/shape/checks.ts).
//
// Eighteen rules so far, each named by its test262 cause class (test/test262-classes.ts):
//   super-new-target           `super(…)` outside a derived class's constructor, `super.x` outside a
//                              method, `new.target` outside a non-arrow function
//   escaped-keyword            an identifier spelled with `\u` escapes whose value is a reserved word, or
//                              `await` / `yield` where [Await] / [Yield] holds
//   use-strict-with-non-simple-parameters  a `"use strict"` directive in a function whose parameters are
//                              not a plain list of names
//   declaration-without-initializer        `const x;`, `using x;`, and their C-style `for` heads
//   optional-chain-template    a tagged template in an optional chain (`a?.b\`\``)
//   arguments-in-class-field   `arguments` in a field's initializer or a static block, arrows included
//   class-element-names        a special method or a field named `constructor`, a static element named
//                              `prototype`, two constructors, a private name `#constructor`
//   await-yield-in-parameters  a `yield` / `await` expression in a function's or an arrow's parameters
//   let-as-lexical-name        `let` bound by a `let` / `const` / `using` declaration
//   using-placement            a `using` declaration directly in a `case` / `default` clause
//   strict-mode                in strict code: a reserved word of strict mode (`let`, `static`, `yield`,
//                              `implements`, …) as a name, `eval` / `arguments` as the name of a binding,
//                              `with`, legacy octal numbers and escapes, `delete x`, `delete a.#b`, a function
//                              as the body of an `if` or under a label
//   assignment-target          what `=`, `+=`, `++` or a `for (… of …)` head writes to is a name, a member or,
//                              for `=` and the heads, a well-formed pattern (`1 = a`, `a?.b = 1`,
//                              `[...a, b] = c`); not `eval` or `arguments` in strict code
//   object-literal             `{ a = 1 }` that is no pattern; two `__proto__: …` in one object
//   duplicate-bindings         a name declared twice in one scope, or as `let` and `var`; two parameters of one
//                              name in strict code, an arrow, a method or beside a pattern or a default; a
//                              name exported twice; an exported name nothing declares
//   labels                     a label inside a statement of the same label, `break` or `continue` with nothing
//                              to leave or repeat, a labelled function as the body of a loop, `if` or `with`
//   static-block-await         an `await` expression directly in a class static block
//   private-names              `#x` used where no class around it declares it, or declared twice in one
//                              class (a getter and a setter of one name, both static or both not, are one)
//   regexp-pattern             a regular expression whose pattern or flags are none (regexp.ts, regexp.checks.ts)
//   module-goal                in module code: `await` as a name, a string as the local name of an export, an
//                              export or import name with half a surrogate pair; in a script: `using` at the top
// Whether code is strict is an attribute of the tree (a "use strict" directive, a class). What the text
// does not say is the caller's to give, as a root value: `checkTree(checks, root, src, { goal: 'module' })`
// with the goal it was parsed with (`script` when none is given), `{ strict: true }` for a script or a
// function body that is strict from outside.
import grammar, { reservedWords } from './javascript.ts';
import regexp from './regexp.checks.ts';
import { defineChecks, name, own, repeated, trailing, union, unionOf, within, without, type Check, type OwnEq } from './src/checks.ts';
import { and, armOf, branch, c, cook, fold, iff, inh, match, not, or, orElse, present, syn, text, v, type Term } from './src/shape.ts';

const T = c(true), F = c(false), none = union();
/** Whether a string term is one of `values`. */
const is = (on: Term, ...values: string[]): Term => match(on, Object.fromEntries(values.map((x) => [x, T])), F);

// ── The context a construct hands everything below it (autocopy: an arm without an equation passes it on) ──

type Ctx = 'newTarget' | 'superProperty' | 'superCall' | 'await' | 'yield' | 'noArguments';
const CTX: Ctx[] = ['newTarget', 'superProperty', 'superCall', 'await', 'yield', 'noArguments'];
/** Whether a `yield` / `await` expression here is in a parameter list (an early error), and the other attributes. */
/** An equation: a term, or one read in the scope that holds the child (`own`). */
type Eq = Term | OwnEq;
type Attr = Ctx | 'privateNames' | 'outerNames' | 'functionBody' | 'labels' | 'loopLabels' | 'inBreak' | 'inLoop' | 'brand' | 'inStatic' | 'derived' | 'initRequired' | 'paramYield' | 'paramAwait' | 'strict' | 'target';
/** rule -> arm -> child -> attribute -> equation */
const eqs: Record<string, Record<string, Record<string, Partial<Record<Attr, Eq>>>>> = {};
const give = (rule: string, arm: string, kids: string[], values: Partial<Record<Attr, Eq>>): void => {
  for (const k of kids) Object.assign((((eqs[rule] ??= {})[arm] ??= {})[k] ??= {}), values);
};
/** A non-arrow function's parameters and body: `new.target` holds; `super.x` in a method; `super()` in a
 * derived class's constructor; [Await] and [Yield] as the function's kind. */
type Fn = { async?: boolean; generator?: boolean; method?: boolean; superCall?: Term };
const fnCtx = (f: Fn): Record<Ctx, Term> =>
  ({ newTarget: T, superProperty: c(!!f.method), superCall: f.superCall ?? F, await: c(!!f.async), yield: c(!!f.generator), noArguments: F });
/** A function's parameters hold no `yield` expression of a generator and no `await` of an async function. */
const paramsOf = (f: Fn) => ({ paramYield: c(!!f.generator), paramAwait: c(!!f.async) });
const NO_PARAMS = { paramYield: F, paramAwait: F };
/** Parameters of a function kind, and its body (where a `yield` / `await` expression is fine). */
const giveFn = (rule: string, arm: string, f: Fn, kids = ['parameter', 'body']): void => {
  if (kids.includes('parameter')) give(rule, arm, ['parameter'], paramsOf(f));
  give(rule, arm, kids.filter((k) => k !== 'parameter'), NO_PARAMS);
};
const FN_ARMS: Record<string, Fn> = { function_: {}, generator: { generator: true }, asyncFunction: { async: true }, asyncGenerator: { async: true, generator: true } };
for (const rule of ['Expr', 'NewTarget', 'Declaration']) for (const [arm, f] of Object.entries(FN_ARMS)) { give(rule, arm, ['parameter', 'body'], fnCtx(f)); giveFn(rule, arm, f); }
for (const arm of ['if_', 'labelled']) { give('Statement', arm, ['parameter', 'body'], fnCtx({})); giveFn('Statement', arm, {}); }
// `export default function …`: per attribute, the branch's kind.
const byFnBranch = (name: string, pick: (f: Fn) => Term, rest: Record<string, Term> = {}): Term =>
  branch(name, { ...Object.fromEntries(Object.entries(FN_ARMS).map(([b, f]) => [b, pick(f)])), ...rest });
const ofAttr = (a: Ctx) => (f: Fn) => fnCtx(f)[a];
give('Decl', 'exportDefault', ['parameter', 'body'], Object.fromEntries(CTX.map((a) => [a, byFnBranch('declaration', ofAttr(a), { namedClass: F, anonymousClass: F, expression: F })])));
give('Decl', 'exportDefault', ['parameter'], { paramYield: byFnBranch('declaration', (f) => paramsOf(f).paramYield, { namedClass: F, anonymousClass: F, expression: F }), paramAwait: byFnBranch('declaration', (f) => paramsOf(f).paramAwait, { namedClass: F, anonymousClass: F, expression: F }) });
give('Decl', 'exportDefault', ['body'], NO_PARAMS);
// Object literal methods and accessors.
const PROP_ARMS: Record<string, Fn> = { method: { method: true }, generatorMethod: { method: true, generator: true }, asyncMethod: { method: true, async: true }, asyncGeneratorMethod: { method: true, async: true, generator: true }, getter: { method: true }, setter: { method: true } };
for (const [arm, f] of Object.entries(PROP_ARMS)) { const kids = arm === 'getter' ? ['body'] : ['parameter', 'body']; give('Prop', arm, kids, fnCtx(f)); giveFn('Prop', arm, f, kids); }
// An arrow keeps the context it sits in, but its body is [~Yield] and its own [Await]; an async arrow's
// parameters are [+Await].
// An arrow's parameters may not contain a `yield` / `await` expression whatever the arrow's kind.
for (const arm of ['arrow', 'arrowIdentifier']) give('Expr', arm, ['block', 'expr'], { await: F, yield: F, ...NO_PARAMS });
for (const arm of ['asyncArrow', 'asyncArrowIdentifier']) give('Expr', arm, ['block', 'expr'], { await: T, yield: F, ...NO_PARAMS });
for (const arm of ['arrow', 'asyncArrow']) give('Expr', arm, ['parameter'], { paramYield: T, paramAwait: T });   // an identifier parameter is a leaf
give('Expr', 'asyncArrow', ['parameter'], { await: T });
// A class hands its members whether it has a heritage (`super()` is a derived constructor's).
for (const [rule, arm] of [['Expr', 'namedClass'], ['Expr', 'anonymousClass'], ['Expr', 'newNamedClass'], ['Expr', 'newAnonymousClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_']]) give(rule!, arm!, ['member'], { derived: present('superClass') });
give('Declaration', 'decorated', ['member'], { derived: branch('declaration', { class_: present('superClass') }) });
give('Decl', 'exportDefault', ['member'], { derived: branch('declaration', { namedClass: present('superClass'), anonymousClass: present('superClass'), function_: F, generator: F, asyncFunction: F, asyncGenerator: F, expression: F }) });
// Class elements. A field's initializer and a static block are method-like bodies (`new.target` and
// `super.x` hold, `super()` does not); a static block is [+Await].
// `arguments` is no name there (ContainsArguments), arrows included.
const fieldCtx: Record<Ctx, Term> = { newTarget: T, superProperty: T, superCall: F, await: F, yield: F, noArguments: T };
give('ClassMember', 'member', ['value'], { ...fieldCtx, ...NO_PARAMS });
give('ClassMember', 'staticBlock', ['body'], { ...fieldCtx, await: T, ...NO_PARAMS });
/** A ClassMember.member term per kind of element that has parameters and a body. `named` is a method
 * named `constructor` (a constructor unless static) or another method. */
type Member = 'constructor' | 'method' | 'generator' | 'async' | 'asyncGenerator' | 'getter' | 'setter';
const byMember = (pick: (m: Member) => Term, other: Term = F): Term => branch('form', {
  constructor: pick('constructor'),
  element: branch('member', {
    async: branch('form', { generatorMethod: pick('asyncGenerator'), method: pick('async') }),
    generatorMethod: pick('generator'),
    getter: pick('getter'),
    setter: pick('setter'),
    named: branch('tail', { method: iff(and(not(present('staticWord')), syn('constructorName', 'key')), pick('constructor'), pick('method')), field: other }),
    accessorField: other,
  }),
});
give('ClassMember', 'member', ['parameter', 'body'], {
  newTarget: T,
  superProperty: T,
  superCall: byMember((m) => (m === 'constructor' ? inh('derived') : F)),
  await: byMember((m) => c(m === 'async' || m === 'asyncGenerator')),
  yield: byMember((m) => c(m === 'generator' || m === 'asyncGenerator')),
  noArguments: F,
});
give('ClassMember', 'member', ['parameter'], {
  paramYield: byMember((m) => c(m === 'generator' || m === 'asyncGenerator')),
  paramAwait: byMember((m) => c(m === 'async' || m === 'asyncGenerator')),
});
give('ClassMember', 'member', ['body'], NO_PARAMS);
// Strict code (11.2.2): the caller's (a module), a body whose directive prologue says so with the
// parameters and the name of its function, and every part of a class but its decorators (test262 reads
// `@(yield) class {}` in a script).
const bodyStrict = (body = 'body'): Term => is(syn('prologue', body), 'strict');
const fnStrict = or(inh('strict'), bodyStrict());
const arrowStrict = or(inh('strict'), branch('body', { block: bodyStrict('block'), expression: F }));
// A CommonJS file is the body of a function.
give('Program', 'decl', ['decl', 'stmt'], { newTarget: or(inh('newTarget'), is(inh('goal'), 'commonjs')), strict: or(is(inh('goal'), 'module'), inh('strict'), is(syn('prologue'), 'strict')) });
for (const arm of Object.keys(FN_ARMS)) for (const rule of ['Expr', 'NewTarget', 'Declaration']) give(rule, arm, ['parameter', 'body'], { strict: fnStrict });
for (const [rule, arm] of [['Statement', 'if_'], ['Statement', 'labelled'], ['Decl', 'exportDefault']]) give(rule!, arm!, ['parameter', 'body'], { strict: own(fnStrict) });   // each function its own body
for (const arm of Object.keys(PROP_ARMS)) give('Prop', arm, arm === 'getter' ? ['body'] : ['parameter', 'body'], { strict: fnStrict });
for (const arm of ['arrow', 'asyncArrow']) give('Expr', arm, ['parameter', 'block'], { strict: arrowStrict });
for (const arm of ['arrowIdentifier', 'asyncArrowIdentifier']) give('Expr', arm, ['block'], { strict: arrowStrict });
for (const [rule, arm] of [['Expr', 'namedClass'], ['Expr', 'anonymousClass'], ['Declaration', 'decorated'], ['Decl', 'exportDefault']]) give(rule!, arm!, ['superClass', 'member'], { strict: T });
for (const [rule, arm] of [['Expr', 'newNamedClass'], ['Expr', 'newAnonymousClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_']]) give(rule!, arm!, ['superClass', 'member'], { strict: T });
// What is written to (13.15.1, 13.4.1, 14.7.5.1): an expression in such a place gets the kind of target
// it must be, and each part of a pattern gets its own; '' is an expression that is only read.
//   assign   the left of `=`, a for-in / for-of head: a simple target, a call (sloppy only), a pattern
//   update   the operand of `++` / `--`, the left of `+=`, `(…)` in an `assign`: no pattern
//   simple   the left of `&&=` / `||=` / `??=`, `{ ...x }`, `(…)` in an element: neither pattern nor call
//   element  an element of a pattern: a simple target or a pattern, with a default or not
//   rest     `[...x]`: the same, without a default
const target = inh('target');
const COMPOUND = ['+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^='], LOGICAL = ['&&=', '||=', '??='];
const cases = (keys: string[], value: Term): Record<string, Term> => Object.fromEntries(keys.map((k) => [k, value]));
const inPattern = iff(is(target, 'assign', 'element', 'rest'), c('element'), c(''));
give('Expr', 'binaryOp', ['left'], { target: match(text('op'), { '=': iff(is(target, 'element'), c('element'), c('assign')), ...cases(COMPOUND, c('update')), ...cases(LOGICAL, c('simple')) }, c('')) });
for (const arm of ['prefixOp', 'postfixOp']) give('Expr', arm, ['operand'], { target: match(text('op'), { '++': c('update'), '--': c('update') }, c('')) });
for (const [rule, arm] of [['ForHead', 'in_'], ['ForHead', 'of'], ['ForAwaitHead', 'of']]) give(rule!, arm!, ['left'], { target: c('assign') });
give('Expr', 'paren', ['first'], { target: iff(present('rest'), c(''), match(target, { '': c(''), assign: c('update'), update: c('update') }, c('simple'))) });   // `(a, b) = c`: the whole is wrong, not its first part
give('Expr', 'array', ['expr'], { target: inPattern });
give('Expr', 'array', ['spreadElement'], { target: iff(is(target, 'assign', 'element', 'rest'), c('rest'), c('')) });
give('SpreadElement', 'spread', ['argument'], { target });
give('Expr', 'object', ['property'], { target: inPattern });
give('Prop', 'init', ['value'], { target });
give('Prop', 'spread', ['argument'], { target: iff(is(target, ''), c(''), c('simple')) });
// The private names in scope: a class's members see its own and those of the classes around it; its
// heritage and its decorators only the latter (15.7.1, AllPrivateIdentifiersValid).
const PRIVATE = ['privateElement', 'privateGet', 'privateSet', 'privateStaticGet', 'privateStaticSet'];
const membersOf = (attr: string): Term => syn(attr, 'member');
const CLASS_ARMS: [string, string][] = [['Expr', 'namedClass'], ['Expr', 'anonymousClass'], ['Expr', 'newNamedClass'], ['Expr', 'newAnonymousClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_'], ['Declaration', 'decorated'], ['Decl', 'exportDefault']];
for (const [rule, arm] of CLASS_ARMS) give(rule, arm, ['member'], { privateNames: own(union(inh('privateNames'), ...PRIVATE.map(membersOf))) });
// The labels around a statement, those of them on a loop, and whether a plain `break` / `continue` has
// something to leave / repeat. A function, a field's initializer and a static block start with none.
const NO_LABELS = { labels: none, loopLabels: none, inBreak: F, inLoop: F, inStatic: F };
for (const arm of ['for_', 'while_', 'do_']) give('Statement', arm, ['body'], { inBreak: T, inLoop: T });
give('Statement', 'switch_', ['caseClause', 'defaultClause', 'caseClause2'], { inBreak: T });
give('Statement', 'labelled', ['statement'], { labels: union(inh('labels'), name('label')), loopLabels: own(union(inh('loopLabels'), iff(syn('isLoop', 'statement'), name('label'), none))) });
give('ClassMember', 'member', ['value'], NO_LABELS);
for (const arm of ['arrow', 'arrowIdentifier', 'asyncArrow', 'asyncArrowIdentifier']) give('Expr', arm, ['expr'], NO_LABELS);
// A function's body: its top-level functions are var names (they are lexical in any other block), and it
// may not redeclare the parameters. A catch block may not redeclare the catch parameter.
const params = syn('bound', 'parameter');
const inBody = (rule: string, arm: string, kids: string[], outerNames: Eq): void => give(rule, arm, kids, { functionBody: T, outerNames, ...NO_LABELS });
for (const arm of Object.keys(FN_ARMS)) for (const rule of ['Expr', 'NewTarget', 'Declaration']) inBody(rule, arm, ['body'], params);
for (const [rule, arm] of [['Statement', 'if_'], ['Statement', 'labelled'], ['Decl', 'exportDefault']]) inBody(rule!, arm!, ['body'], own(params));
for (const arm of Object.keys(PROP_ARMS)) inBody('Prop', arm, ['body'], arm === 'getter' ? none : arm === 'setter' ? syn('bound', 'parameter') : params);
for (const arm of ['arrow', 'asyncArrow']) inBody('Expr', arm, ['block'], params);
for (const arm of ['arrowIdentifier', 'asyncArrowIdentifier']) inBody('Expr', arm, ['block'], name('parameter'));
const memberParams = byMember((m) => (m === 'getter' ? none : m === 'setter' ? syn('bound', 'parameter') : params), none);
inBody('ClassMember', 'member', ['body'], memberParams);
inBody('ClassMember', 'staticBlock', ['body'], none);
give('ClassMember', 'staticBlock', ['body'], { inStatic: T });
give('Statement', 'try_', ['handler'], { outerNames: syn('bound', 'parameter') });
// `#a in b`: the one place of a private name that is no member's.
give('Expr', 'led_in', ['left'], { brand: T });
// Which bindings must have an initializer: a `const` declaration's and a `using` declaration's, but
// not in a `for … in` / `for … of` head.
const constKind = is(text('kind'), 'const');
give('Stmt', 'variable', ['binding', 'bindingRest'], { initRequired: constKind });
give('Statement', 'variable', ['binding', 'bindingRest'], { initRequired: constKind });
give('Stmt', 'using', ['binding', 'bindingRest'], { initRequired: T });
give('Decl', 'exportDeclaration', ['binding', 'bindingRest'], { initRequired: branch('declaration', { variable: constKind, decl: F }) });
give('ForHead', 'declaration', ['binding', 'bindingRest'], { initRequired: branch('alt', {
  let_: and(constKind, is(armOf('tail'), 'classic')),
  using: is(armOf('tail'), 'classic'),
  varInitializer: F,
}) });

/** The equations given for an attribute: rule -> arm -> child. */
const given = (attr: Attr) => Object.fromEntries(Object.entries(eqs).map(([rule, arms]) => [rule, Object.fromEntries(Object.entries(arms).map(([arm, kids]) => [arm,
  Object.fromEntries(Object.entries(kids).filter(([, vs]) => vs[attr] !== undefined).map(([k, vs]) => [k, vs[attr]!]))]).filter(([, kids]) => Object.keys(kids!).length))]).filter(([, arms]) => Object.keys(arms!).length));
const namesInherited = (attr: Attr, copy: boolean) => ({ type: 'names' as const, copy, rules: given(attr) });
const inherited = (attr: Attr, copy: boolean, type: 'bool' | 'string' = 'bool') => ({
  type, default: type === 'bool' ? false : '', copy, rules: given(attr),
});

// ── Synthesized attributes ──

/** A directive candidate's text: a statement that is one string literal expression, as written. */
const directive = {
  type: 'string' as const, default: '',
  rules: {
    Stmt: { statement: syn('directive', 'statement') },
    Statement: { expr: iff(present('rest'), c(''), syn('directive', 'first')) },
    Expr: { string: text('string') },
  },
};
/** A script's, a module's or a function body's directive prologue (the leading directive candidates): `strict` when it holds a
 * Use Strict Directive (`"use strict"` or `'use strict'` exactly, no escape), else `none`. The fold's
 * state: `prologue` while every statement so far is a directive candidate. */
const directiveOf = match(syn('directive', 'stmt'), { '"use strict"': c('strict'), "'use strict'": c('strict'), '': c('none') }, c('prologue'));
const prologueOver = (item: string, next: Term): Term => fold(item, c('prologue'), 'p', match(v('p'), { prologue: next, strict: c('strict'), none: c('none') }));
const prologue = {
  type: 'string' as const, default: 'none',
  rules: {
    Block: { brace: prologueOver('stmt', directiveOf) },
    Program: { decl: prologueOver('alt', branch('alt', { decl: c('none'), stmt: directiveOf })) },
  },
};
/** A FormalParameter that is a plain BindingIdentifier (no pattern, initializer or rest). */
const simple = {
  type: 'bool' as const, default: false,
  rules: { Param: { plain: branch('binding', { single: and(branch('name', { ident: T, bindingPattern: F }), not(present('value'))), rest: F }) } },
};
/** A class element name that is `constructor` (an identifier or a string). */
const constructorName = {
  type: 'bool' as const, default: false,
  rules: { MemberName: { ident: is(cook('identifierName', 'ident'), 'constructor'), string: is(cook('stringValue', 'string'), 'constructor') } },
};
/** A class element name that is `prototype` (an identifier or a string). */
const prototypeName = {
  type: 'bool' as const, default: false,
  rules: { MemberName: { ident: is(cook('identifierName', 'ident'), 'prototype'), string: is(cook('stringValue', 'string'), 'prototype') } },
};
/** A class member that is the constructor: the `constructor` keyword's form, or a method named by a string
 * (`'constructor'() {}`); not a static one. */
const isConstructor = {
  type: 'bool' as const, default: false,
  rules: { ClassMember: { member: branch('form', {
    constructor: T,
    element: branch('member', {
      async: F, generatorMethod: F, getter: F, setter: F, accessorField: F,
      named: branch('tail', { method: and(not(present('staticWord')), syn('constructorName', 'key')), field: F }),
    }),
  }) } },
};
/** A declaration of `using` / `await using`, as a statement list item. */
const usingDeclaration = { type: 'bool' as const, default: false, rules: { Stmt: { using: T } } };
/** A binding (a name or a pattern) that binds the name `let`. */
const isLet = (leaf: string): Term => is(cook('identifierName', leaf), 'let');
const anyOf = (child: string, attr: string): Term => fold(child, F, 'a', or(v('a'), syn(attr, child)));
const boundLet = {
  type: 'bool' as const, default: false,
  rules: {
    ...Object.fromEntries(['Binding', 'ForBinding', 'BindingElement'].map((r) => [r, { seq: branch('name', { ident: isLet('ident'), bindingPattern: syn('boundLet', 'bindingPattern') }) }])),
    UsingBinding: { seq: branch('name', { ident: isLet('ident') }) },
    BindingPattern: { object: anyOf('property', 'boundLet'), array: or(iff(present('element'), syn('boundLet', 'element'), F), anyOf('elementRest', 'boundLet')) },
    BindingProperty: { identPair: syn('boundLet', 'value'), shorthand: isLet('name'), pair: syn('boundLet', 'value'), rest: branch('argument', { ident: isLet('ident') }) },
    ArrayBindingElement: { bindingElement: syn('boundLet', 'bindingElement'), rest: branch('argument', { ident: isLet('ident'), bindingPattern: syn('boundLet', 'bindingPattern') }) },
  },
};
// The names a construct declares, as bags (8.2 "Scope Analysis"): BoundNames; and for a statement list
// LexicallyDeclaredNames in three parts (`lexical`: let, const, using, class; `fn`: a plain function;
// `otherFn`: an async function or a generator) and VarDeclaredNames. The parts are apart because the
// rules are: at the top of a function or a script every function is a var name, in a block or a module
// a lexical one, and sloppy code may repeat plain functions in one block.
type NamesRules = Record<string, Record<string, Term>>;
const bag = (rules: NamesRules) => ({ type: 'names' as const, rules });
const identOr = (pattern?: Term): Term => branch('name', { ident: name('ident'), ...(pattern ? { bindingPattern: pattern } : {}) });
const patternNames = syn('bound', 'bindingPattern');
const list = (first: string, rest: string, attr: string): Term => union(syn(attr, first), syn(attr, rest));
const bindings = list('binding', 'bindingRest', 'bound');
const bound = bag({
  ...Object.fromEntries(['Binding', 'ForBinding', 'BindingElement'].map((r) => [r, { seq: identOr(patternNames) }])),
  UsingBinding: { seq: identOr() },
  Param: { plain: branch('binding', { single: identOr(patternNames), rest: identOr(patternNames) }) },
  CatchParameter: { ident: name('ident'), bindingPattern: patternNames },
  BindingPattern: { object: syn('bound', 'property'), array: list('element', 'elementRest', 'bound') },
  BindingProperty: { identPair: syn('bound', 'value'), shorthand: name('name'), pair: syn('bound', 'value'), rest: branch('argument', { ident: name('ident') }) },
  ArrayBindingElement: { bindingElement: syn('bound', 'bindingElement'), rest: branch('argument', { ident: name('ident'), bindingPattern: patternNames }) },
});
/** `attr` of a statement list and of what hands its own declarations on to the list it is in. */
const listed = (attr: string, own: NamesRules): NamesRules => {
  const items = syn(attr, 'stmt'), decl = syn(attr, 'declaration');
  return {
    Block: { brace: items }, CaseClause: { case_: items }, DefaultClause: { default_: items },
    Program: { decl: unionOf('alt', branch('alt', { decl: syn(attr, 'decl'), stmt: syn(attr, 'stmt') })) },
    ...own,
    Stmt: { declaration: decl, ...own.Stmt },
    Decl: { declaration: decl, exportDeclaration: branch('declaration', { decl: syn(attr, 'decl'), variable: none }), decorated: branch('declaration', { export_: syn(attr, 'decl') }), ...own.Decl },
  };
};
const defaultOf = (of: Record<string, Term>): Term => branch('declaration', { ...Object.fromEntries([...Object.keys(FN_ARMS), 'namedClass', 'anonymousClass', 'expression'].map((k) => [k, none])), ...of });
const isVar = is(text('kind'), 'var'), theName = name('name');
const OTHER_FNS = ['generator', 'asyncFunction', 'asyncGenerator'];
const lexical = bag(listed('lexical', {
  Stmt: { variable: bindings, using: bindings },
  Declaration: { class_: theName, decorated: branch('declaration', { class_: theName }) },
  Decl: { exportDeclaration: branch('declaration', { decl: syn('lexical', 'decl'), variable: iff(isVar, none, bindings) }), exportDefault: defaultOf({ namedClass: theName }), importDeclaration: branch('form', { clause: syn('imported', 'clause'), source: theName, bare: none }) },
}));
// A label hands on the function it labels.
const fn = bag(listed('fn', { Stmt: { statement: syn('fn', 'statement') }, Declaration: { function_: theName }, Decl: { exportDefault: defaultOf({ function_: theName }) }, Statement: { labelled: branch('item', { statement: syn('fn', 'statement'), function_: theName }) } }));
const otherFn = bag(listed('otherFn', { Declaration: Object.fromEntries(OTHER_FNS.map((a) => [a, theName])), Decl: { exportDefault: defaultOf(Object.fromEntries(OTHER_FNS.map((a) => [a, theName]))) } }));
const inClause = (name: string): Term => branch(name, { statement: syn('varNames', 'statement'), function_: none });
const ofList = (attr: string): Term => union(syn(attr, 'caseClause'), syn(attr, 'defaultClause'), syn(attr, 'caseClause2'));
const bodyVars = syn('varNames', 'body');
const headVars = (more: Term) => iff(isVar, union(syn('bound', 'binding'), more), none);
const varNames = bag(listed('varNames', {
  Stmt: { statement: syn('varNames', 'statement') },
  Statement: {
    variable: bindings, block: syn('varNames', 'block'), if_: union(inClause('consequence'), inClause('alternative')), while_: bodyVars, do_: bodyVars, with_: bodyVars,
    for_: union(branch('alt', { paren: syn('varNames', 'head'), await_: syn('varNames', 'head') }), bodyVars),
    switch_: ofList('varNames'), try_: union(bodyVars, syn('varNames', 'handler'), syn('varNames', 'finalizer')), labelled: branch('item', { statement: syn('varNames', 'statement'), function_: none }),
  },
  Decl: { exportDeclaration: branch('declaration', { decl: none, variable: iff(isVar, bindings, none) }) },
  ForHead: { declaration: branch('alt', { let_: headVars(branch('tail', { classic: syn('bound', 'bindingRest'), in_: none, of: none })), using: none, varInitializer: syn('bound', 'binding') }) },
  ForAwaitHead: { declaration: branch('alt', { let_: headVars(none), using: none }) },
}));
/** The let / const / using names of a `for` head. */
const headLexical = (more: Term) => union(syn('bound', 'binding'), more), headRest = syn('bound', 'bindingRest');
const headNames = bag({
  ForHead: { declaration: branch('alt', { let_: iff(isVar, none, headLexical(branch('tail', { classic: headRest, in_: none, of: none }))), using: headLexical(branch('tail', { classic: headRest, of: none })), varInitializer: none }) },
  ForAwaitHead: { declaration: branch('alt', { let_: iff(isVar, none, syn('bound', 'binding')), using: syn('bound', 'binding') }) },
});
// A module's imports and exports (16.2.2, 16.2.3). A name can be a string there.
const wordOr = (string: Term) => ({ ident: name('ident'), string });
const word = wordOr(name('string', 'stringValue'));
const specifiers = (attr: string) => syn(attr, 'specifier');
const imported = bag({
  ImportClause: { deferNamespace: name('namespace'), namespace: name('namespace'), named: specifiers('imported'), defaultBinding: union(theName, branch('bindings', { named: specifiers('imported'), namespace: name('namespace') })) },
  ImportSpecifier: Object.fromEntries(['renamed', 'plain', 'stringRenamed'].map((a) => [a, name('local')])),
});
const exported = bag({
  ExportSpecifier: { specifier: iff(present('exported'), branch('exported', word), branch('local', word)) },
  Decl: {
    exportNamed: specifiers('exported'), exportAll: branch('form', { plain: none, aliased: branch('exported', word) }), exportDefault: name('defaultKeyword'),
    exportDeclaration: branch('declaration', { decl: union(syn('lexical', 'decl'), syn('fn', 'decl'), syn('otherFn', 'decl')), variable: bindings }), decorated: branch('declaration', { export_: syn('exported', 'decl') }),
  },
  Program: { decl: unionOf('alt', branch('alt', { decl: syn('exported', 'decl'), stmt: none })) },
});
/** The names `export { … }` without a `from` takes from the module. */
const exportedLocals = bag({
  ExportSpecifier: { specifier: branch('local', wordOr(none)) },
  Decl: { exportNamed: iff(present('source'), none, specifiers('exportedLocals')) },
  Program: { decl: unionOf('alt', branch('alt', { decl: syn('exportedLocals', 'decl'), stmt: none })) },
});
/** `export { "a" as b }`: the strings used as local names. */
const stringLocals = bag({
  ExportSpecifier: { specifier: branch('local', { ident: none, string: name('string', 'stringValue') }) },
  Decl: { exportNamed: iff(present('source'), none, specifiers('stringLocals')) },
});
/** The names a script declares with `using` at its top. */
const usingNames = bag({ Stmt: { using: bindings } });
/** Whether a statement is a loop, whatever labels stand before it. */
const isLoop = { type: 'bool' as const, default: false, rules: { Statement: { for_: T, while_: T, do_: T, labelled: branch('item', { statement: syn('isLoop', 'statement'), function_: F }) } } };
/** The private name a class element declares, by its kind: a field or a method, or half of an accessor. */
const privateKey = { type: 'names' as const, rules: { MemberName: { privateField: name('privateField') } } };
const privateOf = (kinds: { element?: Term; getter?: Term; setter?: Term }) => {
  const el = kinds.element ?? none;
  return { type: 'names' as const, rules: { ClassMember: { member: branch('form', { constructor: none, element: branch('member', {
    accessorField: el, async: branch('form', { generatorMethod: el, method: el }), generatorMethod: el, named: el, getter: kinds.getter ?? none, setter: kinds.setter ?? none,
  }) }) } } };
};
const declares = syn('privateKey', 'key'), ofStatic = iff(present('staticWord'), declares, none), ofInstance = iff(present('staticWord'), none, declares);
/** A `__proto__: value` of an object literal (not computed, no shorthand). */
const setsProto = { type: 'bool' as const, default: false, rules: { Prop: { init: syn('protoName', 'key') } } };
const protoName = {
  type: 'bool' as const, default: false,
  rules: { MemberName: { ident: is(cook('identifierName', 'ident'), '__proto__'), string: is(cook('stringValue', 'string'), '__proto__') } },
};
/** What `delete` of an expression would delete, when that can be an error: a `name` or a `private` member,
 * parentheses around it or not. */
const deleted = {
  type: 'string' as const, default: '',
  rules: { Expr: {
    ident: c('name'),
    led_dot: branch('alt', { ident: c(''), privateField: c('private') }),
    led_optChain: branch('alt', { ident: c(''), privateField: c('private'), paren: c(''), bracket: c(''), template: c('') }),
    paren: iff(present('rest'), c(''), syn('deleted', 'first')),
  } },
};
/** An expression in an optional chain: `?.` and every member access, call or tagged template after it. */
const CHAIN_LINKS = ['led_dot', 'led_bracket', 'led_paren', 'led_template'];
const chainOf = { led_optChain: T, ...Object.fromEntries(CHAIN_LINKS.map((a) => [a, syn('optionalChain', 'left')])) };
const optionalChain = { type: 'bool' as const, default: false, rules: { Expr: chainOf, ClassHeritage: chainOf } };

// ── The checks ──

const checks: Record<string, Record<string, Check[]>> = {};
const check = (rule: string, arm: string, id: string, message: string, when: Term, at?: string): void => {
  ((checks[rule] ??= {})[arm] ??= []).push({ id, when, message, ...(at === undefined ? {} : { at }) });
};

// super-new-target
check('Expr', 'super_', 'super-new-target', '`super` is valid only in a method (`super.x`) or a derived class\'s constructor (`super()`)',
  branch('alt', { paren: not(inh('superCall')), dot: not(inh('superProperty')), bracket: not(inh('superProperty')) }), 'superKeyword');
check('NewTarget', 'superMember', 'super-new-target', '`super.x` is valid only in a method', not(inh('superProperty')), 'superKeyword');
for (const rule of ['Expr', 'NewTarget']) check(rule, 'newDotTarget', 'super-new-target', '`new.target` is valid only in a non-arrow function', not(inh('newTarget')));

// The places a name stands, each once: an identifier reference or a label (`refAt`), or a binding
// (`bindAt`). What is wrong with a name there is asked by the NAME_RULES, each a term over the leaf.
/** The context a name is read in where it is not the node's own: a function expression's name is
 * read in the function's [Await] / [Yield], a function's name and an arrow's lone parameter in
 * the strictness of its body. */
type At = { await?: Term; yield?: Term; strict?: Term };
type NameRule = (leaf: string, at?: At) => Term;
const strictAt = (at?: At): Term => at?.strict ?? inh('strict');
// An identifier leaf spelled with escapes (its text is no keyword as written, its StringValue is one);
// `await` / `yield` only where [Await] / [Yield] holds.
const asWritten = Object.fromEntries([...reservedWords, 'await', 'yield'].map((w) => [w, F]));
const escaped: NameRule = (leaf, at) =>
  match(text(leaf), asWritten, match(cook('identifierName', leaf), { ...Object.fromEntries(reservedWords.map((w) => [w, T])), await: at?.await ?? inh('await'), yield: at?.yield ?? inh('yield') }, F));
// 13.1.1: the words strict code reserves.
const STRICT_WORDS = ['implements', 'interface', 'let', 'package', 'private', 'protected', 'public', 'static', 'yield'];
const strictReserved: NameRule = (leaf, at) => and(strictAt(at), is(cook('identifierName', leaf), ...STRICT_WORDS));
const strictBinding: NameRule = (leaf, at) => and(strictAt(at), is(cook('identifierName', leaf), 'eval', 'arguments'));
const moduleAwait: NameRule = (leaf) => and(is(inh('goal'), 'module'), is(cook('identifierName', leaf), 'await'));
const SM = 'strict-mode';
const NAME_RULES: [string, string, NameRule][] = [
  ['escaped-keyword', 'an escaped reserved word is not an identifier', escaped],
  [SM, 'a reserved word of strict mode is not an identifier', strictReserved],
  ['module-goal', '`await` is not an identifier in a module', moduleAwait],
];
type Pick = (is: NameRule) => Term;
const refAt = (rule: string, arm: string, pick: Pick, at?: string): void => { for (const [id, message, is] of NAME_RULES) check(rule, arm, id, message, pick(is), at); };
const bindAt = (rule: string, arm: string, pick: Pick, at?: string): void => {
  refAt(rule, arm, pick, at);
  check(rule, arm, SM, '`eval` and `arguments` cannot be bound in strict mode code', pick(strictBinding), at);
};
for (const rule of ['Expr', 'NewTarget']) refAt(rule, 'ident', (is) => is('ident'), 'ident');
refAt('Prop', 'shorthand', (is) => is('name'), 'name');
bindAt('BindingProperty', 'shorthand', (is) => is('name'), 'name');
bindAt('BindingProperty', 'rest', (is) => branch('argument', { ident: is('ident') }), 'ident');
bindAt('ArrayBindingElement', 'rest', (is) => branch('argument', { ident: is('ident'), bindingPattern: F }), 'ident');
const named = (is: NameRule): Term => branch('name', { ident: is('ident'), bindingPattern: F });
for (const rule of ['Binding', 'ForBinding', 'BindingElement']) bindAt(rule, 'seq', named, 'ident');
bindAt('UsingBinding', 'seq', (is) => branch('name', { ident: is('ident') }), 'ident');
bindAt('Param', 'plain', (is) => branch('binding', { single: named(is), rest: named(is) }), 'ident');
bindAt('CatchParameter', 'ident', (is) => is('ident'), 'ident');
for (const arm of ['break_', 'continue_', 'labelled']) refAt('Statement', arm, (is) => is('label'), 'label');
// A function declaration's name is bound in the context around it; a function expression's in its own.
const ofFn = { strict: fnStrict }, ofClass = { strict: T };
bindAt('Statement', 'labelled', (is) => branch('item', { statement: F, function_: is('name', ofFn) }), 'name');
for (const clause of ['consequence', 'alternative']) bindAt('Statement', 'if_', (is) => branch(clause, { statement: F, function_: is('name', ofFn) }));
for (const arm of Object.keys(FN_ARMS)) bindAt('Declaration', arm, (is) => is('name', ofFn), 'name');
for (const rule of ['Expr', 'NewTarget']) for (const [arm, f] of Object.entries(FN_ARMS)) bindAt(rule, arm, (is) => is('name', { ...ofFn, await: c(!!f.async), yield: c(!!f.generator) }), 'name');
bindAt('Decl', 'exportDefault', (is) => byFnBranch('declaration', () => is('name', ofFn), { namedClass: is('name', ofClass), anonymousClass: F, expression: F }), 'name');
for (const [rule, arm] of [['Expr', 'namedClass'], ['Expr', 'newNamedClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_']]) bindAt(rule!, arm!, (is) => is('name', ofClass), 'name');
bindAt('Declaration', 'decorated', (is) => branch('declaration', { class_: is('name', ofClass) }), 'name');
bindAt('Expr', 'arrowIdentifier', (is) => is('parameter', { strict: arrowStrict }), 'parameter');
bindAt('Expr', 'asyncArrowIdentifier', (is) => is('parameter', { strict: arrowStrict, await: T }), 'parameter');
// An imported binding.
for (const arm of ['deferNamespace', 'namespace']) bindAt('ImportClause', arm, (is) => is('namespace'), 'namespace');
bindAt('ImportClause', 'defaultBinding', (is) => is('name'), 'name');
bindAt('ImportClause', 'defaultBinding', (is) => branch('bindings', { named: F, namespace: is('namespace') }), 'namespace');
for (const arm of ['renamed', 'plain', 'stringRenamed']) bindAt('ImportSpecifier', arm, (is) => is('local'), 'local');
bindAt('Decl', 'importDeclaration', (is) => branch('form', { clause: F, source: is('name'), bare: F }), 'name');

// strict-mode: what else strict code has not
{
  const S = inh('strict');
  check('Statement', 'with_', SM, 'a `with` statement is not allowed in strict mode code', S);
  const FNM = 'in strict mode code a function declaration cannot be the body of an `if` or a labelled statement';
  for (const clause of ['consequence', 'alternative']) check('Statement', 'if_', SM, FNM, and(S, is(armOf(clause), 'function_')));
  check('Statement', 'labelled', SM, FNM, and(S, is(armOf('item'), 'function_')), 'name');
  check('ForHead', 'declaration', SM, 'the variable of a `for … in` head has no initializer in strict mode code', and(S, is(armOf('alt'), 'varInitializer')), 'binding');
  const NUM = 'a number with a leading zero is not allowed in strict mode code', ESC = 'an octal escape (or `\\8`, `\\9`) is not allowed in strict mode code';
  for (const rule of ['Expr', 'NewTarget', 'MemberName']) {
    check(rule, 'legacyNumber', SM, NUM, S, 'legacyNumber');
    check(rule, 'string', SM, ESC, and(S, cook('legacyEscape', 'string')), 'string');
  }
  const keyOf = (is: Record<string, Term>) => branch('key', { string: F, number: F, hexNumber: F, octalNumber: F, binaryNumber: F, bigInt: F, legacyNumber: F, computed: F, ...is });
  check('BindingProperty', 'pair', SM, NUM, and(S, keyOf({ legacyNumber: T })), 'legacyNumber');
  check('BindingProperty', 'pair', SM, ESC, and(S, keyOf({ string: cook('legacyEscape', 'string') })), 'string');
  const source = and(S, cook('legacyEscape', 'source'));
  check('Decl', 'exportNamed', SM, ESC, source, 'source');
  check('Decl', 'exportAll', SM, ESC, branch('form', { plain: source, aliased: source }), 'source');
  check('Decl', 'importDeclaration', SM, ESC, branch('form', { clause: source, source, bare: source }), 'source');
  check('ImportSpecifier', 'stringRenamed', SM, ESC, and(S, cook('legacyEscape', 'imported')), 'imported');
  const isDelete = is(text('op'), 'delete');
  check('Expr', 'prefixOp', SM, '`delete` of a plain name is not allowed in strict mode code', and(S, isDelete, is(syn('deleted', 'operand'), 'name')), 'operand');
  check('Expr', 'prefixOp', SM, 'a private member cannot be deleted', and(isDelete, is(syn('deleted', 'operand'), 'private')), 'operand');
}

/** A function's parameters are plain names (IsSimpleParameterList). */
const allSimple = fold('parameter', T, 'ok', and(v('ok'), syn('simple', 'parameter')));

// assignment-target
{
  const AT = 'assignment-target', INVALID = 'this cannot be assigned to';
  const written = match(target, { '': F }, T);
  const never = ['true_', 'false_', 'null_', 'this_', 'number', 'string', 'template', 'regex', 'led_question', 'led_instanceof', 'led_in', 'led_template', 'led_optChain', 'newDotTarget', 'construct', 'newNamedClass', 'newAnonymousClass',
    'asyncArrow', 'arrow', 'asyncArrowIdentifier', 'arrowIdentifier', 'yield_', 'import_', 'privateField', 'hexNumber', 'octalNumber', 'binaryNumber', 'bigInt', 'legacyNumber', ...Object.keys(FN_ARMS), 'namedClass', 'anonymousClass', 'prefixOp', 'postfixOp'];
  for (const arm of never) check('Expr', arm, AT, INVALID, written);
  check('Expr', 'super_', AT, INVALID, and(written, is(armOf('alt'), 'paren')));
  check('Expr', 'paren', AT, INVALID, and(written, present('rest')));
  check('Expr', 'binaryOp', AT, INVALID, and(written, not(and(is(target, 'element'), is(text('op'), '=')))));
  // A member after `?.` is a link of the chain. A call: only sloppy code, and only where the host reports it at run time.
  for (const arm of ['led_dot', 'led_bracket']) check('Expr', arm, AT, 'an optional chain cannot be assigned to', and(written, syn('optionalChain', 'left')));
  check('Expr', 'led_paren', AT, 'a call cannot be assigned to', and(written, or(inh('strict'), not(is(target, 'assign', 'update')), syn('optionalChain', 'left'))));
  const PAT = 'a pattern cannot be here: it is the whole left side of `=` or of a `for` head, or an element of a pattern, without parentheses';
  for (const arm of ['array', 'object']) check('Expr', arm, AT, PAT, is(target, 'update', 'simple'));
  // The rest is the last element, with nothing after it, a comma included.
  const isPattern = is(target, 'assign', 'element', 'rest'), LAST = 'a rest element is the last one of a pattern, with no comma after it';
  const rest = (name: string) => is(orElse(armOf(name), c('')), 'spreadElement');
  check('Expr', 'array', AT, LAST, and(isPattern, is(fold('comma', iff(rest('element'), c('rest'), c('ok')), 'p', match(v('p'), { ok: iff(rest('elementRest'), c('rest'), c('ok')) }, c('bad'))), 'bad')));
  const props = fold('property', c('ok'), 'p', match(v('p'), { ok: iff(is(armOf('property'), 'spread'), c('rest'), c('ok')) }, c('bad')));
  check('Expr', 'object', AT, LAST, and(isPattern, or(is(props, 'bad'), and(trailing('property'), is(props, 'rest')))));
  for (const arm of [...Object.keys(PROP_ARMS), 'computedList']) check('Prop', arm, AT, 'a pattern has no methods', written);
  const strictName = (leaf: string) => and(written, inh('strict'), is(cook('identifierName', leaf), 'eval', 'arguments'));
  check('Expr', 'ident', SM, '`eval` and `arguments` cannot be assigned to in strict mode code', strictName('ident'), 'ident');
  check('Prop', 'shorthand', SM, '`eval` and `arguments` cannot be assigned to in strict mode code', strictName('name'), 'name');
  // object-literal
  check('Prop', 'shorthand', 'object-literal', '`{ a = 1 }` is a pattern, not an object', and(not(written), is(armOf('initializer'), 'assign')));
  const protos = fold('property', c('none'), 'p', iff(syn('setsProto', 'property'), match(v('p'), { none: c('one') }, c('two')), v('p')));
  check('Expr', 'object', 'object-literal', 'an object literal sets `__proto__` at most once', and(not(written), is(protos, 'two')));
  check('NewTarget', 'object', 'object-literal', 'an object literal sets `__proto__` at most once', is(protos, 'two'));
}

// duplicate-bindings
{
  const DB = 'duplicate-bindings', TWICE = '`{name}` is declared twice';
  const each = (rule: string, arm: string, names: Term, message = TWICE) => ((checks[rule] ??= {})[arm] ??= []).push({ id: DB, message, each: names });
  type Parts = Record<'lexical' | 'fn' | 'otherFn' | 'varNames', Term>;
  const self: Parts = { lexical: syn('lexical'), fn: syn('fn'), otherFn: syn('otherFn'), varNames: syn('varNames') };
  /** What a block (14.2.1), a case block (14.12.1: one scope over its clauses) declares wrongly. Plain
   * functions may repeat in sloppy code. */
  const inBlock = (p: Parts): Term => {
    const all = union(p.lexical, p.fn, p.otherFn), noFn = union(p.lexical, p.otherFn);
    return union(iff(inh('strict'), repeated(all), union(repeated(noFn), within(p.fn, noFn))), within(p.varNames, all));
  };
  /** The same of a function body, a script or a static block (15.2.1, 16.1.1, 15.7.1): its functions are var names. */
  const atTop = (p: Parts): Term => union(repeated(p.lexical), within(union(p.varNames, p.fn, p.otherFn), p.lexical));
  each('Block', 'brace', iff(inh('functionBody'), union(atTop(self), within(self.lexical, inh('outerNames'))), union(inBlock(self), within(union(self.lexical, self.fn, self.otherFn), inh('outerNames')))));
  each('Statement', 'switch_', inBlock({ lexical: ofList('lexical'), fn: ofList('fn'), otherFn: ofList('otherFn'), varNames: ofList('varNames') }));
  // A catch parameter (14.15.1): a `var` in the block may have a plain parameter's name (B.3.4), not one of a pattern.
  each('Statement', 'try_', union(repeated(syn('bound', 'parameter')), iff(is(orElse(armOf('parameter'), c('')), 'bindingPattern'), within(syn('varNames', 'handler'), syn('bound', 'parameter')), none)));
  // A `for` head (14.7.4.1, 14.7.5.1).
  const head = branch('alt', { paren: syn('headNames', 'head'), await_: syn('headNames', 'head') });
  each('Statement', 'for_', union(repeated(head), within(syn('varNames', 'body'), head)));
  // Parameters (15.1.1, 15.2.1): always unique but for a plain sloppy function with a simple list.
  const ifUnique = (strict: Term): Term => iff(or(strict, not(allSimple)), repeated(params), none);
  for (const arm of Object.keys(FN_ARMS)) for (const rule of ['Expr', 'NewTarget', 'Declaration']) each(rule, arm, ifUnique(fnStrict));
  for (const clause of ['consequence', 'alternative']) each('Statement', 'if_', branch(clause, { statement: none, function_: ifUnique(fnStrict) }));
  each('Statement', 'labelled', branch('item', { statement: none, function_: ifUnique(fnStrict) }));
  each('Decl', 'exportDefault', defaultOf(Object.fromEntries(Object.keys(FN_ARMS).map((a) => [a, ifUnique(fnStrict)]))));
  for (const arm of Object.keys(PROP_ARMS)) if (arm !== 'getter') each('Prop', arm, repeated(arm === 'setter' ? syn('bound', 'parameter') : params));
  for (const arm of ['arrow', 'asyncArrow']) each('Expr', arm, repeated(params));
  each('ClassMember', 'member', repeated(memberParams));
  // Import attributes (16.2.1.1, WithClause): no key twice.
  const key = (n: string) => branch(n, word), keys = repeated(union(iff(present('attributeKey'), key('attributeKey'), none), unionOf('attributeKeyRest', key('attributeKeyRest'))));
  const GIVEN = 'the import attribute `{name}` is given twice';
  each('Decl', 'exportNamed', keys, GIVEN);
  each('Decl', 'exportAll', branch('form', { plain: keys, aliased: keys }), GIVEN);
  each('Decl', 'importDeclaration', branch('form', { clause: keys, source: keys, bare: keys }), GIVEN);
  // A script, a CommonJS file (a function body), or a module (16.2.1.1), whose functions are lexical.
  const isModule = is(inh('goal'), 'module'), declared = union(self.lexical, self.fn, self.otherFn);
  each('Program', 'decl', iff(isModule, union(repeated(declared), within(self.varNames, declared)), atTop(self)));
  each('Program', 'decl', iff(isModule, repeated(syn('exported')), none), '`{name}` is exported twice');
  const goal = (rule: string, arm: string, message: string, names: Term) => ((checks[rule] ??= {})[arm] ??= []).push({ id: 'module-goal', message, each: names });
  goal('Decl', 'exportNamed', 'the string `{name}` is not the name of a declaration', syn('stringLocals'));
  goal('Program', 'decl', '`using` cannot declare `{name}` at the top of a script', iff(is(inh('goal'), 'script'), unionOf('alt', branch('alt', { decl: none, stmt: syn('usingNames', 'stmt') })), none));
  each('Program', 'decl', iff(isModule, without(syn('exportedLocals'), union(declared, self.varNames)), none), '`{name}` is exported but not declared');
}

// module-goal: an export or import name is well-formed Unicode (16.2.2, 16.2.3: IsStringWellFormedUnicode)
{
  const half = cook('loneSurrogate', 'string'), in_ = (b: string) => branch(b, { ident: F, string: half }), M = 'the name of an export cannot hold half of a surrogate pair';
  check('ExportSpecifier', 'specifier', 'module-goal', M, or(in_('local'), and(present('exported'), in_('exported'))));
  check('Decl', 'exportAll', 'module-goal', M, branch('form', { plain: F, aliased: in_('exported') }));
  check('ImportSpecifier', 'stringRenamed', 'module-goal', M, cook('loneSurrogate', 'imported'), 'imported');
}

// regexp-pattern (13.2.7.1): the whole token is a text of regexp.ts, read in the goal its flags name
((checks.Expr ??= {}).regex ??= []).push({ id: 'regexp-pattern', leaf: 'regex', as: regexp, goal: cook('regexpGoal', 'regex') });

// labels (14.13.1, 14.8.1, 14.9.1, and IsLabelledFunction of 14.6.1, 14.7.1.1, 14.11.1)
{
  const L = 'labels';
  const each = (rule: string, arm: string, message: string, names: Term) => ((checks[rule] ??= {})[arm] ??= []).push({ id: L, message, each: names });
  const label = name('label');
  each('Statement', 'labelled', 'the label `{name}` is inside a statement of the same label', within(label, inh('labels')));
  each('Statement', 'break_', 'no statement around this has the label `{name}`', without(label, inh('labels')));
  each('Statement', 'continue_', 'no loop around this has the label `{name}`', without(label, inh('loopLabels')));
  check('Statement', 'break_', L, '`break` is outside a loop or `switch`', and(not(present('label')), not(inh('inBreak'))));
  check('Statement', 'continue_', L, '`continue` is outside a loop', and(not(present('label')), not(inh('inLoop'))));
  // In strict code a label is on no function at all (strict-mode).
  const FN = 'the labelled function `{name}` cannot be the body of this statement', sloppy = (t: Term) => iff(inh('strict'), none, t);
  for (const arm of ['for_', 'while_', 'do_', 'with_']) each('Statement', arm, FN, sloppy(syn('fn', 'body')));
  const clause = (b: string) => branch(b, { statement: syn('fn', 'statement'), function_: none });
  each('Statement', 'if_', FN, sloppy(union(clause('consequence'), clause('alternative'))));
}

// static-block-await (15.7.1: ClassStaticBlockStatementList Contains await)
{
  const id = 'static-block-await', M = '`await` cannot be used in a class static block';
  check('Expr', 'prefixOp', id, M, and(inh('inStatic'), is(text('op'), 'await')));
  check('Statement', 'for_', id, M, and(inh('inStatic'), is(armOf('alt'), 'await_')));
}

// private-names (15.7.1)
{
  const PN = 'private-names';
  const each = (rule: string, arm: string, message: string, names: Term) => ((checks[rule] ??= {})[arm] ??= []).push({ id: PN, message, each: names });
  const [element, get, set, staticGet, staticSet] = PRIVATE.map(membersOf) as [Term, Term, Term, Term, Term];
  // Declared twice, but for a getter and a setter that are both static or both not.
  const twice = union(repeated(element), repeated(union(get, staticGet)), repeated(union(set, staticSet)), within(element, union(get, set, staticGet, staticSet)), within(get, staticSet), within(staticGet, set));
  for (const [rule, arm] of CLASS_ARMS) {
    each(rule, arm, 'the private name `{name}` is declared twice in this class', rule === 'Decl' ? branch('declaration', { namedClass: twice, anonymousClass: twice, ...Object.fromEntries(Object.keys(FN_ARMS).map((a) => [a, none])), expression: none })
      : arm === 'decorated' ? branch('declaration', { class_: twice }) : twice);
  }
  const unknown = (rule: string, arm: string, used: Term) => each(rule, arm, 'no class around this declares the private name `{name}`', without(used, inh('privateNames')));
  const used = name('privateField'), member = { ident: none, privateField: used };
  unknown('Expr', 'privateField', used);
  check('Expr', 'privateField', PN, 'a private name stands alone only on the left of `in`', not(inh('brand')));
  for (const arm of [...Object.keys(PROP_ARMS), 'init']) each('Prop', arm, 'an object has no private names: `{name}`', syn('privateKey', 'key'));
  for (const rule of ['Expr', 'NewTarget', 'ClassHeritage']) unknown(rule, 'led_dot', branch('alt', member));
  for (const rule of ['Expr', 'ClassHeritage']) unknown(rule, 'led_optChain', branch('alt', { ...member, paren: none, bracket: none, template: none }));
  unknown('DecoratorExpr', 'decorator', unionOf('alt2', branch('alt2', member)));
}

// use-strict-with-non-simple-parameters
const USM = 'a function with a "use strict" directive has a simple parameter list';
const nonSimpleStrict = (params: Term = allSimple, body = 'body') => and(not(params), bodyStrict(body));
const us = (rule: string, arm: string, when: Term) => check(rule, arm, 'use-strict-with-non-simple-parameters', USM, when);
for (const rule of ['Expr', 'NewTarget', 'Declaration']) for (const arm of Object.keys(FN_ARMS)) us(rule, arm, nonSimpleStrict());
for (const arm of ['method', 'generatorMethod', 'asyncMethod', 'asyncGeneratorMethod']) us('Prop', arm, nonSimpleStrict());
us('Prop', 'setter', nonSimpleStrict(syn('simple', 'parameter')));
us('Statement', 'labelled', branch('item', { statement: F, function_: nonSimpleStrict() }));
const fnClause = (name: string) => branch(name, { statement: F, function_: nonSimpleStrict() });
us('Statement', 'if_', or(fnClause('consequence'), fnClause('alternative')));
us('Decl', 'exportDefault', byFnBranch('declaration', () => nonSimpleStrict(), { namedClass: F, anonymousClass: F, expression: F }));
for (const arm of ['arrow', 'asyncArrow']) us('Expr', arm, branch('body', { block: nonSimpleStrict(allSimple, 'block'), expression: F }));
// A getter has no parameter, a setter one.
us('ClassMember', 'member', byMember((m) => (m === 'getter' ? F : m === 'setter' ? nonSimpleStrict(syn('simple', 'parameter')) : nonSimpleStrict())));

// declaration-without-initializer
for (const rule of ['Binding', 'ForBinding', 'UsingBinding']) {
  check(rule, 'seq', 'declaration-without-initializer', 'a `const` or `using` declaration has an initializer', and(inh('initRequired'), not(present('value'))));
}

// optional-chain-template
const OCM = 'a tagged template cannot continue an optional chain';
for (const rule of ['Expr', 'ClassHeritage']) {
  check(rule, 'led_template', 'optional-chain-template', OCM, syn('optionalChain', 'left'));
  check(rule, 'led_optChain', 'optional-chain-template', OCM, is(armOf('alt'), 'template'));
}

// arguments-in-class-field: `arguments` as an identifier reference where `noArguments` holds
for (const rule of ['Expr', 'NewTarget']) check(rule, 'ident', 'arguments-in-class-field', '`arguments` is not allowed in a class field initializer or a static block', and(inh('noArguments'), is(cook('identifierName', 'ident'), 'arguments')), 'ident');
check('Prop', 'shorthand', 'arguments-in-class-field', '`arguments` is not allowed in a class field initializer or a static block', and(inh('noArguments'), is(cook('identifierName', 'name'), 'arguments')), 'name');

// class-element-names
const CEN = 'class-element-names';
{
  const S = present('staticWord');
  const key = (a: string): Term => syn(a, 'key');
  const special = iff(S, key('prototypeName'), key('constructorName'));       // getter, setter, generator, async: not `constructor`; static: not `prototype`
  const fieldLike = or(key('constructorName'), and(S, key('prototypeName')));  // a field: not `constructor`; static: not `prototype`
  check('ClassMember', 'member', CEN, 'a special method or a field cannot be named `constructor`, and a static element cannot be named `prototype`', branch('form', {
    constructor: F,
    element: branch('member', {
      async: branch('form', { generatorMethod: special, method: special }),
      generatorMethod: special, getter: special, setter: special,
      named: branch('tail', { method: and(S, key('prototypeName')), field: fieldLike }),
      accessorField: fieldLike,
    }),
  }));
  // At most one constructor in a class body.
  const ctorCount = fold('member', c('none'), 'p', match(v('p'), {
    none: iff(syn('isConstructor', 'member'), c('one'), c('none')),
    one: iff(syn('isConstructor', 'member'), c('two'), c('one')),
    two: c('two'),
  }));
  const twoCtors = is(ctorCount, 'two');
  const DUP = 'a class has at most one constructor';
  for (const [rule, arm] of [['Expr', 'namedClass'], ['Expr', 'anonymousClass'], ['Expr', 'newNamedClass'], ['Expr', 'newAnonymousClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_']]) check(rule!, arm!, CEN, DUP, twoCtors);
  check('Declaration', 'decorated', CEN, DUP, branch('declaration', { class_: twoCtors }));
  check('Decl', 'exportDefault', CEN, DUP, branch('declaration', { namedClass: twoCtors, anonymousClass: twoCtors, function_: F, generator: F, asyncFunction: F, asyncGenerator: F, expression: F }));
  check('MemberName', 'privateField', CEN, 'a private name cannot be `#constructor`', is(cook('identifierName', 'privateField'), '#constructor'), 'privateField');
}

// await-yield-in-parameters
check('Expr', 'yield_', 'await-yield-in-parameters', 'a `yield` expression cannot be in formal parameters', inh('paramYield'));
check('Expr', 'prefixOp', 'await-yield-in-parameters', 'an `await` expression cannot be in formal parameters', and(inh('paramAwait'), is(text('op'), 'await')));

// let-as-lexical-name: `let` is no name a lexical declaration binds
{
  const LET = 'a lexical declaration cannot bind the name `let`';
  const bindings = (first = 'binding', rest = 'bindingRest'): Term => or(syn('boundLet', first), anyOf(rest, 'boundLet'));
  const notVar = not(is(text('kind'), 'var'));
  check('Stmt', 'variable', 'let-as-lexical-name', LET, bindings());
  check('Stmt', 'using', 'let-as-lexical-name', LET, bindings());
  check('Decl', 'exportDeclaration', 'let-as-lexical-name', LET, branch('declaration', { variable: and(notVar, bindings()), decl: F }));
  // A head's first binding, and the others of a C-style head's list (the `classic` tail).
  const head = (...rest: Record<string, Term>[]) => or(syn('boundLet', 'binding'), branch('tail', { classic: anyOf('bindingRest', 'boundLet'), of: F, ...Object.assign({}, ...rest) }));
  check('ForHead', 'declaration', 'let-as-lexical-name', LET, branch('alt', { let_: and(notVar, head({ in_: F })), using: head(), varInitializer: F }));
  const first = syn('boundLet', 'binding');
  check('ForAwaitHead', 'declaration', 'let-as-lexical-name', LET, branch('alt', { let_: and(notVar, first), using: first }));
}

// using-placement: a `case` / `default` clause's list holds no `using` declaration directly
for (const [rule, arm] of [['CaseClause', 'case_'], ['DefaultClause', 'default_']]) check(rule!, arm!, 'using-placement', 'a `using` declaration cannot be directly in a `case` or `default` clause (wrap it in a block)', anyOf('stmt', 'usingDeclaration'));

export default defineChecks(grammar, {
  name: 'javascript',
  synthesized: { directive, prologue, simple, constructorName, prototypeName, isConstructor, usingDeclaration, boundLet, setsProto, protoName, deleted, bound, lexical, fn, otherFn, varNames, headNames, imported, exported, exportedLocals, stringLocals, usingNames, isLoop, privateKey,
    privateElement: privateOf({ element: declares }), privateGet: privateOf({ getter: ofInstance }), privateSet: privateOf({ setter: ofInstance }),
    privateStaticGet: privateOf({ getter: ofStatic }), privateStaticSet: privateOf({ setter: ofStatic }),
    optionalChain },
  inherited: {
    newTarget: inherited('newTarget', true),
    superProperty: inherited('superProperty', true),
    superCall: inherited('superCall', true),
    await: inherited('await', true),
    yield: inherited('yield', true),
    derived: inherited('derived', false),
    initRequired: inherited('initRequired', false),
    noArguments: inherited('noArguments', true),
    paramYield: inherited('paramYield', true),
    paramAwait: inherited('paramAwait', true),
    strict: inherited('strict', true),
    privateNames: namesInherited('privateNames', true),
    outerNames: namesInherited('outerNames', false),
    labels: namesInherited('labels', true),
    loopLabels: namesInherited('loopLabels', true),
    inBreak: inherited('inBreak', true),
    inLoop: inherited('inLoop', true),
    inStatic: inherited('inStatic', true),
    brand: inherited('brand', false),
    functionBody: inherited('functionBody', false),
    target: inherited('target', false, 'string'),
    goal: { type: 'string', default: 'script', values: ['script', 'module', 'commonjs'], copy: true, rules: {} },
  },
  checks,
});
