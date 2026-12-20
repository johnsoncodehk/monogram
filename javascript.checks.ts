// JavaScript's early errors (ECMA-262 "Static Semantics: Early Errors") that `javascript.ts` leaves to a
// consumer of its tree: the grammar derives the productions, and these rules forbid some of what they
// derive (docs/CORRECTNESS.md). Plain data over the grammar's names, checked against it by
// `defineChecks` and evaluated over a parsed tree by `checkTree` (src/shape/checks.ts).
//
// Five rules so far, each named by its test262 cause class (test/test262-classes.ts):
//   super-new-target           `super(…)` outside a derived class's constructor, `super.x` outside a
//                              method, `new.target` outside a non-arrow function
//   escaped-keyword            an identifier spelled with `\u` escapes whose value is a reserved word, or
//                              `await` / `yield` where [Await] / [Yield] holds
//   use-strict-with-non-simple-parameters  a `"use strict"` directive in a function whose parameters are
//                              not a plain list of names
//   declaration-without-initializer        `const x;`, `using x;`, and their C-style `for` heads
//   optional-chain-template    a tagged template in an optional chain (`a?.b\`\``)
import grammar, { reservedWords } from './javascript.ts';
import { defineChecks, type Check } from './src/checks.ts';
import { and, armOf, branch, c, cook, fold, iff, inh, match, not, or, present, syn, text, v, type Term } from './src/shape.ts';

const T = c(true), F = c(false);
/** Whether a string term is one of `values`. */
const is = (on: Term, ...values: string[]): Term => match(on, Object.fromEntries(values.map((x) => [x, T])), F);

// ── The context a construct hands everything below it (autocopy: an arm without an equation passes it on) ──

type Ctx = 'newTarget' | 'superProperty' | 'superCall' | 'await' | 'yield';
const CTX: Ctx[] = ['newTarget', 'superProperty', 'superCall', 'await', 'yield'];
/** rule -> arm -> child -> attribute -> equation */
const eqs: Record<string, Record<string, Record<string, Partial<Record<Ctx | 'derived' | 'initRequired', Term>>>>> = {};
const give = (rule: string, arm: string, kids: string[], values: Partial<Record<Ctx | 'derived' | 'initRequired', Term>>): void => {
  for (const k of kids) Object.assign((((eqs[rule] ??= {})[arm] ??= {})[k] ??= {}), values);
};
/** A non-arrow function's parameters and body: `new.target` holds; `super.x` in a method; `super()` in a
 * derived class's constructor; [Await] and [Yield] as the function's kind. */
type Fn = { async?: boolean; generator?: boolean; method?: boolean; superCall?: Term };
const fnCtx = (f: Fn): Record<Ctx, Term> =>
  ({ newTarget: T, superProperty: c(!!f.method), superCall: f.superCall ?? F, await: c(!!f.async), yield: c(!!f.generator) });
const FN_ARMS: Record<string, Fn> = { function_: {}, generator: { generator: true }, asyncFunction: { async: true }, asyncGenerator: { async: true, generator: true } };
for (const rule of ['Expr', 'NewTarget', 'Declaration']) for (const [arm, f] of Object.entries(FN_ARMS)) give(rule, arm, ['parameter', 'body'], fnCtx(f));
give('Statement', 'if_', ['parameter', 'body'], fnCtx({}));
give('Statement', 'labelled', ['parameter', 'body'], fnCtx({}));
// `export default function …`: per attribute, the branch's kind.
const byFnBranch = (name: string, pick: (f: Fn) => Term, rest: Record<string, Term> = {}): Term =>
  branch(name, { ...Object.fromEntries(Object.entries(FN_ARMS).map(([b, f]) => [b, pick(f)])), ...rest });
const ofAttr = (a: Ctx) => (f: Fn) => fnCtx(f)[a];
give('Decl', 'exportDefault', ['parameter', 'body'], Object.fromEntries(CTX.map((a) => [a, byFnBranch('declaration', ofAttr(a), { namedClass: F, anonymousClass: F, expression: F })])));
// Object literal methods and accessors.
const PROP_ARMS: Record<string, Fn> = { method: { method: true }, generatorMethod: { method: true, generator: true }, asyncMethod: { method: true, async: true }, asyncGeneratorMethod: { method: true, async: true, generator: true }, getter: { method: true }, setter: { method: true } };
for (const [arm, f] of Object.entries(PROP_ARMS)) give('Prop', arm, arm === 'getter' ? ['body'] : ['parameter', 'body'], fnCtx(f));
// An arrow keeps the context it sits in, but its body is [~Yield] and its own [Await]; an async arrow's
// parameters are [+Await].
for (const arm of ['arrow', 'arrowIdentifier']) give('Expr', arm, ['block', 'expr'], { await: F, yield: F });
for (const arm of ['asyncArrow', 'asyncArrowIdentifier']) give('Expr', arm, ['block', 'expr'], { await: T, yield: F });
give('Expr', 'asyncArrow', ['parameter'], { await: T });
// A class hands its members whether it has a heritage (`super()` is a derived constructor's).
for (const [rule, arm] of [['Expr', 'namedClass'], ['Expr', 'anonymousClass'], ['Expr', 'newNamedClass'], ['Expr', 'newAnonymousClass'], ['ClassHeritage', 'class_'], ['Declaration', 'class_']]) give(rule!, arm!, ['member'], { derived: present('superClass') });
give('Declaration', 'decorated', ['member'], { derived: branch('declaration', { class_: present('superClass') }) });
give('Decl', 'exportDefault', ['member'], { derived: branch('declaration', { namedClass: present('superClass'), anonymousClass: present('superClass'), function_: F, generator: F, asyncFunction: F, asyncGenerator: F, expression: F }) });
// Class elements. A field's initializer and a static block are method-like bodies (`new.target` and
// `super.x` hold, `super()` does not); a static block is [+Await].
const fieldCtx: Record<Ctx, Term> = { newTarget: T, superProperty: T, superCall: F, await: F, yield: F };
give('ClassMember', 'member', ['value'], fieldCtx);
give('ClassMember', 'staticBlock', ['body'], { ...fieldCtx, await: T });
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
});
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

const inherited = (attr: Ctx | 'derived' | 'initRequired', copy: boolean) => ({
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

export default defineChecks(grammar, {
  name: 'javascript',
  synthesized: { directive, prologue, simple, constructorName, optionalChain },
  inherited: {
    newTarget: inherited('newTarget', true),
    superProperty: inherited('superProperty', true),
    superCall: inherited('superCall', true),
    await: inherited('await', true),
    yield: inherited('yield', true),
    derived: inherited('derived', false),
    initRequired: inherited('initRequired', false),
  },
  checks,
});
