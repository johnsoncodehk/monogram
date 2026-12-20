// JavaScript's early errors (ECMA-262 "Static Semantics: Early Errors") that `javascript.ts` leaves to a
// consumer of its tree: the grammar derives the productions, and these rules forbid some of what they
// derive (docs/CORRECTNESS.md). Plain data over the grammar's names, checked against it by
// `defineChecks` and evaluated over a parsed tree by `checkTree` (src/shape/checks.ts).
//
// Ten rules so far, each named by its test262 cause class (test/test262-classes.ts):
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
import grammar, { reservedWords } from './javascript.ts';
import { defineChecks, type Check } from './src/checks.ts';
import { and, armOf, branch, c, cook, fold, iff, inh, match, not, or, present, syn, text, v, type Term } from './src/shape.ts';

const T = c(true), F = c(false);
/** Whether a string term is one of `values`. */
const is = (on: Term, ...values: string[]): Term => match(on, Object.fromEntries(values.map((x) => [x, T])), F);

// ── The context a construct hands everything below it (autocopy: an arm without an equation passes it on) ──

type Ctx = 'newTarget' | 'superProperty' | 'superCall' | 'await' | 'yield' | 'noArguments';
const CTX: Ctx[] = ['newTarget', 'superProperty', 'superCall', 'await', 'yield', 'noArguments'];
/** Whether a `yield` / `await` expression here is in a parameter list (an early error), and the other attributes. */
type Attr = Ctx | 'derived' | 'initRequired' | 'paramYield' | 'paramAwait';
/** rule -> arm -> child -> attribute -> equation */
const eqs: Record<string, Record<string, Record<string, Partial<Record<Attr, Term>>>>> = {};
const give = (rule: string, arm: string, kids: string[], values: Partial<Record<Attr, Term>>): void => {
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
const byMember = (pick: (m: Member) => Term): Term => branch('form', {
  constructor: pick('constructor'),
  element: branch('member', {
    async: branch('form', { generatorMethod: pick('asyncGenerator'), method: pick('async') }),
    generatorMethod: pick('generator'),
    getter: pick('getter'),
    setter: pick('setter'),
    named: branch('tail', { method: iff(and(not(present('staticWord')), syn('constructorName', 'key')), pick('constructor'), pick('method')), field: F }),
    accessorField: F,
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

const inherited = (attr: Attr, copy: boolean) => ({
  type: 'bool' as const, default: false, copy,
  rules: Object.fromEntries(Object.entries(eqs).map(([rule, arms]) => [rule, Object.fromEntries(Object.entries(arms).map(([arm, kids]) => [arm,
    Object.fromEntries(Object.entries(kids).filter(([, vs]) => vs[attr] !== undefined).map(([k, vs]) => [k, vs[attr]!]))]).filter(([, kids]) => Object.keys(kids).length))]).filter(([, arms]) => Object.keys(arms).length)),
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
/** A function body's directive prologue (the leading directive candidates): `strict` when it holds a
 * Use Strict Directive (`"use strict"` or `'use strict'` exactly, no escape), else `none`. The fold's
 * state: `prologue` while every statement so far is a directive candidate. */
const prologue = {
  type: 'string' as const, default: 'none',
  rules: {
    Block: {
      brace: fold('stmt', c('prologue'), 'p', match(v('p'), {
        prologue: match(syn('directive', 'stmt'), { '"use strict"': c('strict'), "'use strict'": c('strict'), '': c('none') }, c('prologue')),
        strict: c('strict'),
        none: c('none'),
      })),
    },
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

// escaped-keyword: an identifier leaf spelled with escapes (its text is no keyword as written, its
// StringValue is one); `await` / `yield` only where [Await] / [Yield] holds (`awaitT`, `yieldT`).
const asWritten = Object.fromEntries([...reservedWords, 'await', 'yield'].map((w) => [w, F]));
const escaped = (leaf: string, awaitT: Term = inh('await'), yieldT: Term = inh('yield')): Term =>
  match(text(leaf), asWritten, match(cook('identifierName', leaf), { ...Object.fromEntries(reservedWords.map((w) => [w, T])), await: awaitT, yield: yieldT }, F));
const EK = 'escaped-keyword', EKM = 'an escaped reserved word is not an identifier';
const ek = (rule: string, arm: string, when: Term, at?: string) => check(rule, arm, EK, EKM, when, at);
for (const rule of ['Expr', 'NewTarget']) ek(rule, 'ident', escaped('ident'), 'ident');
ek('Prop', 'shorthand', escaped('name'), 'name');
ek('BindingProperty', 'shorthand', escaped('name'), 'name');
ek('BindingProperty', 'rest', branch('argument', { ident: escaped('ident') }), 'ident');
ek('ArrayBindingElement', 'rest', branch('argument', { ident: escaped('ident'), bindingPattern: F }));
for (const rule of ['Binding', 'ForBinding', 'BindingElement']) ek(rule, 'seq', branch('name', { ident: escaped('ident'), bindingPattern: F }));
ek('UsingBinding', 'seq', branch('name', { ident: escaped('ident') }));
const paramName = branch('name', { ident: escaped('ident'), bindingPattern: F });
ek('Param', 'plain', branch('binding', { single: paramName, rest: paramName }));
ek('CatchParameter', 'ident', escaped('ident'), 'ident');
for (const arm of ['break_', 'continue_']) ek('Statement', arm, escaped('label'), 'label');
// A function declaration's name is bound in the context around it; a function expression's in its own.
const fnDecl = branch('item', { statement: F, function_: escaped('name') });
ek('Statement', 'labelled', or(escaped('label'), fnDecl));
const clause = (name: string) => branch(name, { statement: F, function_: escaped('name') });
ek('Statement', 'if_', or(clause('consequence'), clause('alternative')));
for (const arm of Object.keys(FN_ARMS)) ek('Declaration', arm, escaped('name'), 'name');
for (const rule of ['Expr', 'NewTarget']) for (const [arm, f] of Object.entries(FN_ARMS)) ek(rule, arm, escaped('name', c(!!f.async), c(!!f.generator)), 'name');
ek('Decl', 'exportDefault', byFnBranch('declaration', () => escaped('name'), { namedClass: escaped('name'), anonymousClass: F, expression: F }));
for (const [rule, arm] of [['Expr', 'namedClass'], ['Expr', 'newNamedClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_']]) ek(rule!, arm!, escaped('name'), 'name');
ek('Declaration', 'decorated', branch('declaration', { class_: escaped('name') }));
ek('Expr', 'arrowIdentifier', escaped('parameter'), 'parameter');
ek('Expr', 'asyncArrowIdentifier', escaped('parameter', T), 'parameter');

// use-strict-with-non-simple-parameters
const USM = 'a function with a "use strict" directive has a simple parameter list';
const allSimple = fold('parameter', T, 'ok', and(v('ok'), syn('simple', 'parameter')));
const strictBody = (body: string) => is(syn('prologue', body), 'strict');
const nonSimpleStrict = (params: Term = allSimple, body = 'body') => and(not(params), strictBody(body));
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
  synthesized: { directive, prologue, simple, constructorName, prototypeName, isConstructor, usingDeclaration, boundLet, optionalChain },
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
  },
  checks,
});
