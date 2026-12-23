// ShapeSpec v2: a subset of tsc's AST (typescript 5.9, as test/shape-oracle-tsc.ts normalises
// it) from typescript.ts, in the core calculus only (src/shape/shape2-schema.ts): the expressions
// below, the root, the statements, functions, arrows and their parameters (as in
// shape-v2-estree-expr.ts), binding patterns, object / array literals, spread and templates,
// classes, and modules (import / export, with the modifiers written before a declaration).
// Checked against tsc's parser by test/shape2-oracle.ts. Not total: an arm outside the subset
// (`switch`, other declarations, an object member's modifier words, decorators, type syntax) is
// unmapped, and a unit that reaches one is reported as outside the subset, not compared.
//
// Positions: a node's start is tsc's `getStart()` (the first token); tsc's `pos` (leading trivia
// included) is not produced (the harness compares it only when both sides carry it).
import {
  absent, armOf, branch, c, child, cook, dropLastIf, field, fold, foldRight, get, iff, let_, map, match, node, not, onKind, or, orElse, present, record, syn, text, v, with_, list, literal, spread,
  type ShapeSpec, type Term,
} from '../../src/shape/shape2-schema.ts';
import { defineShape } from '../../src/shape/shape2-eval.ts';
import typescript from '../../typescript.ts';

/** A token node (tsc's `operatorToken`, `questionDotToken`, ...) over a named leaf. */
const token = (kind: string | Term, leaf: string): Term => node(kind, {}, { from: leaf, to: leaf });
const idOf = (leaf: string, textOf: Term = cook('identifierName', leaf)): Term => node('Identifier', { text: textOf }, { from: leaf, to: leaf });
const privateOf = (leaf: string): Term => node('PrivateIdentifier', { text: text(leaf) }, { from: leaf, to: leaf });
const numeric = (leaf: string): Term => node('NumericLiteral', { text: cook('tsNumericText', leaf), numericLiteralFlags: cook('tsNumericLiteralFlags', leaf) });
const stringLiteral = (leaf: string): Term => node('StringLiteral', { text: cook('stringValue', leaf), hasExtendedUnicodeEscape: cook('hasExtendedUnicodeEscape', leaf) }, { from: leaf, to: leaf });
const name = (): Term => branch('alt', { ident: idOf('ident'), privateField: privateOf('privateField') });

// ── Modifiers written before a declaration ──
// tsc puts the `export` / `declare` words and the outer decorators on the INNER declaration
// (`export declare function f(): void;` is one FunctionDeclaration whose modifiers are
// [ExportKeyword, DeclareKeyword]); in the grammar they sit in the Decl arms that wrap it. A
// wrapping arm restates the declaration it has: its own words before the modifiers there.
type Item = Term | { spread: Term };
/** A declaration a wrapping arm may restate (`modified`): its `modifiers` are written even when it has none of its own. */
const declaration = (type: string | Term, own: Item[], ownPresent: Term, fields: Record<string, Term>): Term =>
  node(type, { modifiers: ownPresent.t === 'const' && ownPresent.value === false ? absent : iff(ownPresent, list(...own), absent), ...fields });
/** The declaration `name` with the arm's own words before its modifiers, from the first of them. */
const modified = (name: string, ...own: Item[]): Term => with_(name, { modifiers: list(...own, spread(orElse(field(name, 'modifiers'), list()))) });

const BINARY: Record<string, string> = {
  '=': 'EqualsToken', '+=': 'PlusEqualsToken', '-=': 'MinusEqualsToken', '*=': 'AsteriskEqualsToken', '/=': 'SlashEqualsToken',
  '%=': 'PercentEqualsToken', '**=': 'AsteriskAsteriskEqualsToken', '<<=': 'LessThanLessThanEqualsToken',
  '>>=': 'GreaterThanGreaterThanEqualsToken', '>>>=': 'GreaterThanGreaterThanGreaterThanEqualsToken', '&=': 'AmpersandEqualsToken',
  '|=': 'BarEqualsToken', '^=': 'CaretEqualsToken', '??=': 'QuestionQuestionEqualsToken', '||=': 'BarBarEqualsToken',
  '&&=': 'AmpersandAmpersandEqualsToken', '??': 'QuestionQuestionToken', '||': 'BarBarToken', '&&': 'AmpersandAmpersandToken',
  '|': 'BarToken', '^': 'CaretToken', '&': 'AmpersandToken', '==': 'EqualsEqualsToken', '!=': 'ExclamationEqualsToken',
  '===': 'EqualsEqualsEqualsToken', '!==': 'ExclamationEqualsEqualsToken', '<': 'LessThanToken', '>': 'GreaterThanToken',
  '<=': 'LessThanEqualsToken', '>=': 'GreaterThanEqualsToken', '<<': 'LessThanLessThanToken', '>>': 'GreaterThanGreaterThanToken',
  '>>>': 'GreaterThanGreaterThanGreaterThanToken', '+': 'PlusToken', '-': 'MinusToken', '*': 'AsteriskToken', '/': 'SlashToken',
  '%': 'PercentToken', '**': 'AsteriskAsteriskToken',
};
const PREFIX: Record<string, string> = { '!': 'ExclamationToken', '~': 'TildeToken', '+': 'PlusToken', '-': 'MinusToken', '++': 'PlusPlusToken', '--': 'MinusMinusToken' };
const kindOf = (table: Record<string, string>): Term => match(text('op'), Object.fromEntries(Object.entries(table).map(([k, x]) => [k, c(x)])));

/** `first (, rest)*` as tsc's left-nested comma BinaryExpression. */
const commaOf = (first: string, comma = `${first}Comma`, rest = `${first}Rest`): Term => fold(rest, child(first), 'acc',
  node('BinaryExpression', { left: v('acc'), operatorToken: token('CommaToken', comma), right: child(rest) }, { from: 'acc', to: rest }));
const comma: Term = commaOf('first', 'comma', 'rest');
/** A statement's optional label. */
const label: Term = iff(present('label'), idOf('label'), absent);
/** A declaration list spanning its keyword(s) to its last binding; `flags` from the keyword. */
const declarationList = (from: string, flags: Term): Term => {
  const declarations = list(child('binding'), spread(child('bindingRest')));
  return iff(present('bindingRest'), node('VariableDeclarationList', { declarations, flags }, { from, to: 'bindingRest' }), node('VariableDeclarationList', { declarations, flags }, { from, to: 'binding' }));
};

// ── `for` (ECMA-262 14.7.4, 14.7.5) ──
// The grammar factors a `for` statement's `( … )` into ForHead / ForAwaitHead, whose node is not
// the statement's: both heads are RECORD-VALUED (an interface: `get`), and Stmt.for_ builds
// For / ForIn / ForOfStatement from the head's fields and its own body.
type Tail = 'classic' | 'in_' | 'of';
/** A head's declaration list: its keyword(s) to its last binding. */
const headDeclarations = (from: string, flags: Term, rest: boolean): Term => {
  const list_ = (to: string, declarations: Term): Term => node('VariableDeclarationList', { declarations, flags }, { from, to });
  return rest
    ? iff(present('bindingRest'), list_('bindingRest', list(child('binding'), spread(child('bindingRest')))), list_('binding', list(child('binding'))))
    : list_('binding', list(child('binding')));
};
const optComma = (first: string): Term => iff(present(first), commaOf(first), absent);
type HeadFields = { kind: Term; initializer: Term; condition: Term; incrementor: Term; expression: Term };
const head = (f: Partial<HeadFields>): Term => record({ kind: f.kind!, initializer: f.initializer ?? absent, condition: f.condition ?? absent, incrementor: f.incrementor ?? absent, expression: f.expression ?? absent });
const KEYWORD_FLAGS = match(text('kind'), { var: absent, let: c('Let'), const: c('Const') });
const declarationHead = (tails: Tail[], usingTails: Tail[]): Term => {
  const f = (pick: (declarations: (rest: boolean) => Term, t: Tail) => Term): Term => branch('alt', {
    let_: branch('tail', Object.fromEntries(tails.map((t) => [t, pick((rest) => headDeclarations('kind', KEYWORD_FLAGS, rest), t)]))),
    using: branch('tail', Object.fromEntries(usingTails.map((t) => [t, pick((rest) => headDeclarations('kind', branch('kind', { using: c('Using'), await_: c('Const|Using') }), rest), t)]))),
  });
  return head({
    kind: f((_, t) => c(t === 'classic' ? 'for' : t === 'in_' ? 'in' : 'of')),
    initializer: f((d, t) => d(t === 'classic')),
    condition: f((_, t) => (t === 'classic' ? optComma('condition') : absent)),
    incrementor: f((_, t) => (t === 'classic' ? optComma('increment') : absent)),
    expression: f((_, t) => (t === 'in_' ? commaOf('right') : t === 'of' ? child('right') : absent)),
  });
};
const forStatement = (awaitModifier: Term): Term => match(get('head', 'kind'), {
  for: node('ForStatement', { initializer: get('head', 'initializer'), condition: get('head', 'condition'), incrementor: get('head', 'incrementor'), statement: child('body') }),
  in: node('ForInStatement', { initializer: get('head', 'initializer'), expression: get('head', 'expression'), statement: child('body') }),
  of: node('ForOfStatement', { awaitModifier, initializer: get('head', 'initializer'), expression: get('head', 'expression'), statement: child('body') }),
});
const FOR_RULES: ShapeSpec['rules'] = {
  ForHead: {
    declaration: declarationHead(['classic', 'in_', 'of'], ['classic', 'of']),
    classic: head({ kind: c('for'), initializer: optComma('initializer'), condition: optComma('condition'), incrementor: optComma('increment') }),
    in_: head({ kind: c('in'), initializer: child('left'), expression: commaOf('right') }),
    of: head({ kind: c('of'), initializer: child('left'), expression: child('right') }),
  },
  ForAwaitHead: {
    declaration: declarationHead(['of'], ['of']),
    of: head({ kind: c('of'), initializer: child('left'), expression: child('right') }),
  },
  ForBinding: { seq: node('VariableDeclaration', { name: target('name'), type: child('type'), initializer: child('value') }) },
};

/** A VariableStatement's list: `var` / `let` / `const`, or `[await] using` (Stmt's arms and `export`'s). */
const variableList = (): Term => declarationList('kind', match(text('kind'), { var: absent, let: c('Let'), const: c('Const') }));
const usingList = (): Term => iff(present('awaitKeyword'), declarationList('awaitKeyword', c('Const|Using')), declarationList('usingKeyword', c('Using')));
/** The statements (ECMA-262 14), one node per Stmt arm. */
const STATEMENTS: Record<string, Term> = {
  switch_: node('SwitchStatement', {
    expression: commaOf('expr', literal(','), 'expr2'), caseBlock: node('CaseBlock', { clauses: child('switchCase') }, { from: literal('{'), to: literal('}') }),
  }),
  block: child('block'),
  variable: declaration('VariableStatement', [], c(false), { declarationList: variableList() }),
  using: declaration('VariableStatement', [], c(false), { declarationList: usingList() }),
  if_: node('IfStatement', { expression: commaOf('condition'), thenStatement: child('consequence'), elseStatement: child('alternative') }),
  while_: node('WhileStatement', { expression: commaOf('condition'), statement: child('body') }),
  do_: node('DoStatement', { statement: child('body'), expression: commaOf('condition') }),
  return_: node('ReturnStatement', { expression: iff(present('argument'), commaOf('argument'), absent) }),
  throw_: node('ThrowStatement', { expression: commaOf('argument') }),
  break_: node('BreakStatement', { label }),
  continue_: node('ContinueStatement', { label }),
  // A Catch is not a rule of its own: the clause spans `catch` .. its block.
  try_: node('TryStatement', {
    tryBlock: child('body'),
    catchClause: iff(present('handler'), node('CatchClause', { variableDeclaration: child('parameter'), block: child('handler') }, { from: 'catchTok', to: 'handler' }), absent),
    finallyBlock: child('finalizer'),
  }),
  labelled: node('LabeledStatement', { label: idOf('label'), statement: child('body') }),
  empty: node('EmptyStatement'),
  debugger_: node('DebuggerStatement'),
  with_: node('WithStatement', { expression: commaOf('object'), statement: child('body') }),
  for_: branch('alt', { paren: forStatement(absent), await_: forStatement(token('AwaitKeyword', 'awaitKeyword')) }),
  decl: child('decl'),
};

// ── Functions ──
// Four arms per form (plain, generator, async, async generator). tsc's `modifiers` holds the
// `async` keyword (and, on a declaration, the `export` / `declare` / `default` words the wrapping
// arms hand it: `receiver`); `asteriskToken` the generator's `*`.
type FnArm = 'function_' | 'generator' | 'asyncFunction' | 'asyncGenerator';
const FUNCTIONS: FnArm[] = ['function_', 'generator', 'asyncFunction', 'asyncGenerator'];
const asyncModifier: Term = list(token('AsyncKeyword', 'asyncKeyword'));
/** A return type: a type, or the type predicate `x is T`. */
// WORKAROUND for a src defect (DEFECTS.md 1, $SHARED/scratch/tsc-shape): shape-types.ts types a `branch` from its cases only, not
// from the slot's quantifier, so a branch over an optional slot (`returnType`) is typed required and typed Rust builds a bogus value
// for an absent one. `orElse(…, absent)` writes the absence. Remove it when shape-types.ts reads the quantifier.
const returnType: Term = orElse(branch('returnType', {
  ident: node('TypePredicate', { parameterName: idOf('ident'), type: child('type') }, { from: 'ident', to: 'type' }),
  type: child('type'),
}), absent);
const isAsyncFn = (a: FnArm): boolean => a === 'asyncFunction' || a === 'asyncGenerator';
const fnFields = (a: FnArm, name: Term, body: Term, modifiers = true): Record<string, Term> => ({
  ...(modifiers && isAsyncFn(a) ? { modifiers: asyncModifier } : {}),
  ...(a === 'generator' || a === 'asyncGenerator' ? { asteriskToken: token('AsteriskToken', 'asterisk') } : {}),
  name,
  typeParameters: child('typeParameters'), parameters: child('parameter'), type: returnType, body,
});
// A declaration's body is a block, or none (an overload or an ambient signature). It receives the
// modifiers of the arms that wrap it, then its own (`own`, and `async`).
const functionDeclaration = (a: FnArm, name: Term, own: Item[] = [], ownPresent: Term = c(false)): Term => declaration('FunctionDeclaration',
  [...own, ...(isAsyncFn(a) ? [token('AsyncKeyword', 'asyncKeyword')] : [])], isAsyncFn(a) ? c(true) : ownPresent,
  fnFields(a, name, branch('body', { block: child('block'), semi: absent }), false));
const FUNCTION_DECLARATIONS = Object.fromEntries(FUNCTIONS.map((a) => [a, functionDeclaration(a, idOf('name'))]));
const FUNCTION_EXPRESSIONS = Object.fromEntries(FUNCTIONS.map((a) => [a, node('FunctionExpression', fnFields(a, iff(present('name'), idOf('name'), absent), child('body')))]));
/** An arrow: a parenthesised parameter list (`parameter` repeats) or one identifier (a Parameter
 * over it); a block or an expression body (ConciseBody). */
const arrow = (isAsync: boolean, parameters: Term, typed: boolean): Term => node('ArrowFunction', {
  ...(isAsync ? { modifiers: asyncModifier } : {}),
  ...(typed ? { typeParameters: child('typeParameters'), parameters, type: returnType } : { parameters }),
  equalsGreaterThanToken: token('EqualsGreaterThanToken', 'arrow'),
  body: branch('body', { block: child('block'), expression: child('expr') }),
});
const bareParameter: Term = list(node('Parameter', { name: idOf('parameter') }, { from: 'parameter', to: 'parameter' }));
const ARROWS: Record<string, Term> = {
  arrow: arrow(false, child('parameter'), true),
  asyncArrow: arrow(true, child('parameter'), true),
  arrowIdentifier: arrow(false, bareParameter, false),
  asyncArrowIdentifier: arrow(true, bareParameter, false),
};
// ── Binding patterns ──
// tsc's BindingElement holds a property's key (`propertyName`) beside the element's own name
// and initializer, so the grammar's BindingElement rule (`name = value`) is RECORD-VALUED here:
// each parent builds the BindingElement node from its fields (`get`). A hole is an
// OmittedExpression: zero width at the end of the token before it (`[` or the iteration's `,`:
// tsc builds it at getNodePos), so it is a node with an `after` span; both oracles drop the
// final hole (`finalHole`).
function target(alt: string): Term { return branch(alt, { ident: idOf('ident'), bindingPattern: child('bindingPattern') }); }
const omitted = (after: string): Term => node('OmittedExpression', {}, { after });
const finalHole = (first: string, over: string, rest: string): Term => fold(over, not(present(first)), 'h', not(present(rest)));
const fromElement = (extra: Record<string, Term>, element = 'value'): Term =>
  node('BindingElement', { ...extra, name: get(element, 'name'), initializer: get(element, 'initializer') });
const PATTERN_RULES: ShapeSpec['rules'] = {
  BindingPattern: {
    object: node('ObjectBindingPattern', { elements: child('property') }),
    array: node('ArrayBindingPattern', {
      elements: dropLastIf(finalHole('element', 'comma', 'elementRest'),
        list(orElse(child('element'), omitted('bracket')), spread(map('comma', orElse(child('elementRest'), omitted('comma')))))),
    }),
  },
  BindingProperty: {
    identPair: fromElement({ propertyName: idOf('key') }),
    shorthand: node('BindingElement', { name: idOf('name'), initializer: child('value') }),
    pair: fromElement({
      propertyName: branch('key', {
        string: node('StringLiteral', { text: cook('stringValue', 'string'), hasExtendedUnicodeEscape: cook('hasExtendedUnicodeEscape', 'string') }, { from: 'string', to: 'string' }),
        number: node('NumericLiteral', { text: cook('tsNumericText', 'number'), numericLiteralFlags: cook('tsNumericLiteralFlags', 'number') }, { from: 'number', to: 'number' }),
        hexNumber: node('NumericLiteral', { text: cook('tsNumericText', 'hexNumber'), numericLiteralFlags: cook('tsNumericLiteralFlags', 'hexNumber') }, { from: 'hexNumber', to: 'hexNumber' }),
        octalNumber: node('NumericLiteral', { text: cook('tsNumericText', 'octalNumber'), numericLiteralFlags: cook('tsNumericLiteralFlags', 'octalNumber') }, { from: 'octalNumber', to: 'octalNumber' }),
        binaryNumber: node('NumericLiteral', { text: cook('tsNumericText', 'binaryNumber'), numericLiteralFlags: cook('tsNumericLiteralFlags', 'binaryNumber') }, { from: 'binaryNumber', to: 'binaryNumber' }),
        bigInt: node('BigIntLiteral', { text: cook('tsBigIntText', 'bigInt') }, { from: 'bigInt', to: 'bigInt' }),
        computed: node('ComputedPropertyName', { expression: child('expr') }, { from: 'bracket', to: 'bracketClose' }),
      }),
    }),
    // `...r` / `...{ a }`; tsc also parses `...r: x = 1` (a checker error), where `r` is the key.
    rest: iff(present('element'),
      fromElement({ dotDotDotToken: token('DotDotDotToken', 'ellipsis'), propertyName: branch('argument', { ident: idOf('ident') }) }, 'element'),
      node('BindingElement', { dotDotDotToken: token('DotDotDotToken', 'ellipsis'), name: branch('argument', { ident: idOf('ident') }), initializer: child('value') })),
  },
  BindingElement: { seq: record({ name: target('name'), initializer: child('value') }) },
  ArrayBindingElement: {
    bindingElement: fromElement({}, 'bindingElement'),
    rest: node('BindingElement', { dotDotDotToken: token('DotDotDotToken', 'ellipsis'), name: target('argument') }),
  },
};

// ── Modifier words (shared by parameters, classes and type members) ──
const KEYWORDS: Record<string, string> = {
  public: 'PublicKeyword', private: 'PrivateKeyword', protected: 'ProtectedKeyword', static: 'StaticKeyword', abstract: 'AbstractKeyword',
  readonly: 'ReadonlyKeyword', override: 'OverrideKeyword', accessor: 'AccessorKeyword', declare: 'DeclareKeyword', export: 'ExportKeyword',
  in: 'InKeyword', out: 'OutKeyword', const: 'ConstKeyword', default: 'DefaultKeyword', async: 'AsyncKeyword',
};
const keyword = (leaf: string): Term => token(match(text(leaf), Object.fromEntries(Object.entries(KEYWORDS).map(([k, x]) => [k, c(x)]))), leaf);
/** A modifier run's words (`modifierRun`'s names). */
const runWords = (m = 'modifier', s = 'staticModifier', a = 'modifierAfterStatic'): (Term | { spread: Term })[] =>
  [spread(map(m, keyword(m))), spread(iff(present(s), list(keyword(s)), list())), spread(map(a, keyword(a)))];
/** A `modifiers` list from its items, absent when none of the named children is present. */
const modifiersOf = (names: string[], items: (Term | { spread: Term })[]): Term => iff(or(...names.map(present)), list(...items), absent);
const RUN = ['modifier', 'staticModifier', 'modifierAfterStatic'];
/** A parameter: tsc's Parameter; its decorators are `modifiers`. The modifier-word arm
 * (`public x`) is not mapped yet (classes). Identifier names only: patterns are not mapped yet. */
const parameter = (rest: boolean, modifiers: Term = iff(present('decorator'), child('decorator'), absent)): Term => node('Parameter', {
  modifiers,
  ...(rest ? { dotDotDotToken: token('DotDotDotToken', 'ellipsis') } : {}),
  name: target('name'),
  questionToken: iff(present('question'), token('QuestionToken', 'question'), absent),
  type: child('type'), initializer: child('value'),
});
/** A parameter's modifier run: decorators, words (`public readonly x`), and after `export` / `default` a
 * second decorator run. The grammar reads it in two shapes (parted at the first run's `static`). */
const paramModifiers: Term = let_('$decorators', child('decoratorExpr'), branch('alt', {
  seq: list(spread(v('$decorators')), spread(map('alt', keyword('alt'))), keyword('alt2'), spread(map('alt3', keyword('alt3'))), spread(child('decoratorExpr')), spread(map('alt4', keyword('alt4')))),
  seq2: list(spread(v('$decorators')), spread(map('alt', keyword('alt'))), spread(child('decoratorExpr')), ...runWords()),
}));
const PARAM_RULES: ShapeSpec['rules'] = {
  Param: {
    thisParameter: node('Parameter', { name: idOf('thisKeyword', c('this')), type: child('type') }),
    plain: branch('binding', { single: parameter(false), rest: parameter(true) }),
    modified: branch('binding', { single: parameter(false, paramModifiers), rest: parameter(true, paramModifiers) }),
  },
};

/** The object / callee of a link. A `!` in an optional chain is a link of it (tsc's NonNullChain) only when a link follows. */
const link: Term = iff(syn('optional', 'left'), onKind('left', { NonNullExpression: with_('left', { flags: c('OptionalChain') }, { from: 'left', to: 'left' }) }, child('left')), child('left'));
/** tsc's OptionalChain flag: every link of a chain that holds a `?.` (synthesized `optional`). */
const chainFlags: Term = iff(syn('optional'), c('OptionalChain'), absent);

// ── Object and array literals, templates ──
// tsc keeps an object / array literal on the left of `=` as it is (no pattern reinterpretation),
// so this shape has no right-dependent equation.
/** A property name (MemberName); a computed one holds a comma list (a checker error, parsed). */
const KEY_RULES: ShapeSpec['rules'] = {
  MemberName: {
    ident: idOf('ident'),
    privateField: privateOf('privateField'),
    string: node('StringLiteral', { text: cook('stringValue', 'string'), hasExtendedUnicodeEscape: cook('hasExtendedUnicodeEscape', 'string') }),
    number: numeric('number'),
    hexNumber: numeric('hexNumber'),
    octalNumber: numeric('octalNumber'),
    binaryNumber: numeric('binaryNumber'),
    bigInt: node('BigIntLiteral', { text: cook('tsBigIntText', 'bigInt') }),
    computed: node('ComputedPropertyName', { expression: commaOf('expr', 'comma', 'exprRest') }),
  },
};
/** Evaluate `inner` only when the repeated child `name` has no element: a modifier word or a
 * decorator of an object-literal member (a checker error, parsed) is not mapped yet (classes),
 * so a member that has one is outside the subset. */
const without = (name: string, inner: Term): Term => let_('$none', list(spread(map(name, branch(name, {})))), inner);
const marks: Record<string, Term> = {
  questionToken: iff(present('question'), token('QuestionToken', 'question'), absent),
  exclamationToken: iff(present('exclamation'), token('ExclamationToken', 'exclamation'), absent),
};
/** One object-literal member (the inner alternation `member`), after its modifiers (`async`). */
const objectMember = (isAsync: boolean): Term => {
  const modifiers: Record<string, Term> = isAsync ? { modifiers: list(token('AsyncKeyword', 'asyncWord')) } : {};
  const sig = { typeParameters: child('typeParameters'), parameters: child('parameter'), type: returnType, body: branch('body', { block: child('block') }) };
  return branch('member', {
    ...(isAsync ? {} : { accessor: node(match(text('kind'), { get: c('GetAccessor'), set: c('SetAccessor') }), { name: child('key'), ...sig }) }),
    generatorMethod: node('MethodDeclaration', { ...modifiers, asteriskToken: token('AsteriskToken', 'asterisk'), name: child('key'), ...marks, ...sig }),
    named: branch('tail', {
      method: node('MethodDeclaration', { ...modifiers, name: child('key'), ...marks, ...sig }),
      ...(isAsync ? {} : { init: node('PropertyAssignment', { name: child('key'), ...marks, initializer: child('value') }) }),
    }),
    ...(isAsync ? {} : {
      shorthand: node('ShorthandPropertyAssignment', {
        name: idOf('name'), ...marks, equalsToken: iff(present('equals'), token('EqualsToken', 'equals'), absent), objectAssignmentInitializer: child('value'),
      }),
    }),
  });
};
const PROP_RULES: ShapeSpec['rules'] = {
  Prop: {
    spread: node('SpreadAssignment', { expression: child('argument') }),
    member: without('word', branch('form', {
      async: without('word', iff(present('staticWord'), branch('staticWord', {}), objectMember(true))),
      plain: objectMember(false),
    })),
  },
};
// An argument or array element: a SpreadElement node or an expression (the grammar's `spreadable`).
const operand = (name: string): Term => branch(name, { spreadElement: child('spreadElement'), expr: child('expr') });
const operands = (name: string): Term => map(name, operand(name));
const arrayElements: Term = dropLastIf(finalHole('element', 'comma', 'elementRest'),
  list(orElse(operand('element'), omitted('bracket')), spread(map('comma', orElse(operand('elementRest'), omitted('comma'))))));
/** A template part: tsc's text, raw text and escape flags, over the whole token. */
const templatePart = (kind: string, leaf: string): Term => node(kind, {
  text: cook('tsTemplateText', leaf), rawText: cook('tsTemplateRawText', leaf), templateFlags: cook('tsTemplateFlags', leaf),
  hasExtendedUnicodeEscape: iff(cook('hasExtendedUnicodeEscape', leaf), c(true), absent),
}, { from: leaf, to: leaf });
const templateOf = (name: string): Term => branch(name, {
  noSubstitution: templatePart('NoSubstitutionTemplateLiteral', 'quasi'),
  substitution: node('TemplateExpression', {
    head: templatePart('TemplateHead', 'head'),
    templateSpans: map('expr', node('TemplateSpan', {
      expression: child('expr'),
      literal: branch('part', { middle: templatePart('TemplateMiddle', 'literal'), tail: templatePart('TemplateTail', 'literal') }),
    }, { from: 'expr', to: 'part' })),
  }, { from: name, to: name }),
});
const LITERALS: Record<string, Term> = {
  array: node('ArrayLiteralExpression', { elements: arrayElements }),
  object: node('ObjectLiteralExpression', { properties: child('property') }),
  template: templateOf('template'),
  led_template: node('TaggedTemplateExpression', { tag: child('left'), template: templateOf('template') }),
};

/** The PrimaryExpression arms Expr and NewTarget (a `new` callee) share: the literals and `this`. */
const PRIMARY: Record<string, Term> = {
  true_: node('TrueKeyword'),
  false_: node('FalseKeyword'),
  null_: node('NullKeyword'),
  this_: node('ThisKeyword'),
  ident: node('Identifier', { text: cook('identifierName', 'ident') }),
  number: numeric('number'),
  hexNumber: numeric('hexNumber'),
  octalNumber: numeric('octalNumber'),
  binaryNumber: numeric('binaryNumber'),
  bigInt: node('BigIntLiteral', { text: cook('tsBigIntText', 'bigInt') }),
  string: node('StringLiteral', { text: cook('stringValue', 'string'), hasExtendedUnicodeEscape: cook('hasExtendedUnicodeEscape', 'string') }),
  regex: node('RegularExpressionLiteral', { text: text('regex') }),
};

// ── Classes ──
// A modifier word is its keyword token. tsc's `modifiers` list holds the decorators and the words
// in source order, and is absent when empty. A class that an `export` / `declare` / prefix arm
// wraps receives that arm's words first (`receiver`).
/** The links `?.` begins. */
const optionalLinks = (dot: string): Record<string, Term> => ({
  ident: node('PropertyAccessExpression', { expression: link, questionDotToken: token('QuestionDotToken', dot), name: idOf('ident'), flags: c('OptionalChain') }),
  privateField: node('PropertyAccessExpression', { expression: link, questionDotToken: token('QuestionDotToken', dot), name: privateOf('privateField'), flags: c('OptionalChain') }),
  paren: node('CallExpression', { expression: link, questionDotToken: token('QuestionDotToken', dot), arguments: operands('expr'), flags: c('OptionalChain') }),
  bracket: node('ElementAccessExpression', { expression: link, questionDotToken: token('QuestionDotToken', dot), argumentExpression: commaOf('expr', 'exprComma', 'exprRest'), flags: c('OptionalChain') }),
});
/** A heritage element: tsc's ExpressionWithTypeArguments around the expression, unless that is one already (`Base<T>`). */
const elementOf = (base: string): Term => onKind(base, { ExpressionWithTypeArguments: child(base) }, node('ExpressionWithTypeArguments', { expression: child(base) }, { from: base, to: base }));
const element = (name: string): Term => branch(name, { classHeritage: elementOf('base') });
/** A clause: from its keyword to its last element (to the keyword when it has none: `extends {`). */
const heritageClause = (kw: string): Term => {
  const clause = (types: Term, to: string): Term => node('HeritageClause', { token: c(kw), types }, { from: 'keyword', to });
  return branch('elements', {
    list: iff(present('elementRest'), clause(map('elementRest', element('elementRest')), 'elements'), clause(list(), 'keyword')),
    first: clause(list(element('element'), spread(map('elementRest', element('elementRest')))), 'elements'),
  });
};
const heritageClauses: Term = map('heritage', branch('heritage', { extends_: heritageClause('ExtendsKeyword'), implements: heritageClause('ImplementsKeyword') }));
/** A class expression where the grammar reads one without the forms of a declaration (`extends class {}`, `new class {}`): its heritage is
 * one `extends`. An `implements` (a list of types there, not of expressions) is not mapped. */
const bareClass = (nameTerm: Term, span?: { from: string; to: string }): Term => iff(present('implementsTok'), match(c('implements of a class expression after new / extends'), {}), node('ClassExpression', {
  modifiers: absent, name: nameTerm, typeParameters: child('typeParams'),
  heritageClauses: iff(present('extendsTok'), list(node('HeritageClause', {
    token: c('ExtendsKeyword'), types: list(elementOf('classHeritage')),
  }, { from: 'extendsTok', to: 'classHeritage' })), absent),
  members: child('classMember'),
}, span));
const CLASS_SPAN = { from: literal('class'), to: literal('}') };
const classFields = (nameTerm: Term): Record<string, Term> => ({
  name: nameTerm, typeParameters: child('typeParameters'), heritageClauses: iff(present('heritage'), heritageClauses, absent), members: child('member'),
});
const memberSig: Record<string, Term> = {
  typeParameters: child('typeParameters'), parameters: child('parameter'), type: returnType, body: branch('body', { block: child('block'), semi: absent }),
};
/** A member's modifiers: its decorators (not mapped yet), the run, and the words of an `async` form. */
const memberModifiers = (isAsync: boolean): Term => isAsync
  ? list(spread(child('decorator')), ...runWords(), keyword('asyncWord'), spread(map('wordAfterAsync', keyword('wordAfterAsync'))))
  : modifiersOf(['decorator', ...RUN], [spread(child('decorator')), ...runWords()]);
const property = (isAsync: boolean): Term => node('PropertyDeclaration', {
  modifiers: memberModifiers(isAsync), name: child('key'), ...marks, type: child('type'), initializer: child('value'),
});
const method = (isAsync: boolean, generator: boolean): Term => node('MethodDeclaration', {
  modifiers: memberModifiers(isAsync), ...(generator ? { asteriskToken: token('AsteriskToken', 'asterisk') } : {}), name: child('key'),
  questionToken: marks.questionToken, ...memberSig,
});
const constructorOf = (isAsync: boolean): Term => node('Constructor', { modifiers: memberModifiers(isAsync), ...memberSig });
/** A method named `constructor` (the identifier, or a string whose value it is) is tsc's
 * Constructor (parseClassElement tries a constructor at either token before any other member,
 * unless a `*` precedes it). */
const methodOrConstructor = (isAsync: boolean): Term => iff(syn('constructorName', 'key'), constructorOf(isAsync), method(isAsync, false));
const accessor = (isAsync: boolean): Term => node(match(text('kind'), { get: c('GetAccessor'), set: c('SetAccessor') }), { modifiers: memberModifiers(isAsync), name: child('key'), ...memberSig });
const CLASS_RULES: ShapeSpec['rules'] = {
  ClassMember: {
    empty: node('SemicolonClassElement'),
    staticBlock: node('ClassStaticBlockDeclaration', { modifiers: modifiersOf(['decorator', 'modifier'], [spread(child('decorator')), spread(map('modifier', keyword('modifier')))]), body: child('block') }),
    member: branch('form', {
      asyncGeneratorMethod: method(true, true),
      asyncAccessor: accessor(true),
      asyncMethod: methodOrConstructor(true),
      generatorMethod: method(false, true),
      accessor: accessor(false),
      constructor: constructorOf(false),
      named: branch('tail', { method: methodOrConstructor(false), field: property(false) }),
      asyncField: property(true),
      asyncStaticBlock: node('ClassStaticBlockDeclaration', {
        modifiers: list(spread(child('decorator')), ...runWords(), keyword('asyncWord'), spread(map('wordAfterAsync', keyword('wordAfterAsync')))),
        body: child('block'),
      }),
      // An index signature: the run, then `async` and the words after it (`static [k: string]: T`).
      indexSignature: node('IndexSignature', {
        modifiers: modifiersOf(['decorator', ...RUN, 'asyncWord', 'wordAfterAsync'], [
          spread(child('decorator')), ...runWords(), spread(iff(present('asyncWord'), list(keyword('asyncWord')), list())), spread(map('wordAfterAsync', keyword('wordAfterAsync'))),
        ]),
        parameters: child('param'), type: child('type'),
      }),
    }),
  },
  // A heritage element's expression (`element` puts tsc's ExpressionWithTypeArguments around it). The
  // member / call tails after the base are the chain's own nodes.
  ClassHeritage: {
    newTarget: child('newTarget'),
    // `Base<T>(args)` is one call with type arguments (as Expr's); without the call, the instantiation.
    led_lt: iff(present('call'),
      node('CallExpression', { expression: child('left'), typeArguments: child('type'), arguments: operands('expr'), flags: chainFlags }),
      node('ExpressionWithTypeArguments', { expression: child('left'), typeArguments: child('type') })),
    led_dot: node('PropertyAccessExpression', { expression: child('left'), name: name(), flags: chainFlags }),
    led_optChain: branch('alt', optionalLinks(literal('?.'))),
    class_: bareClass(iff(present('ident'), idOf('ident'), absent)),
    led_bracket: node('ElementAccessExpression', { expression: child('left'), argumentExpression: commaOf('expr', 'exprComma', 'exprRest'), flags: chainFlags }),
    led_paren: node('CallExpression', { expression: child('left'), arguments: operands('expr'), flags: chainFlags }),
    led_template: node('TaggedTemplateExpression', { tag: child('left'), template: templateOf('template') }),
  },
};
const classDeclarations = (own: Item[], ownPresent: Term, nameTerm: Term = idOf('name')): Record<string, Term> => ({
  namedClass: declaration('ClassDeclaration', own, ownPresent, classFields(nameTerm)),
  anonymousClass: declaration('ClassDeclaration', own, ownPresent, classFields(absent)),
});
const prefixWords: Term = branch('prefix', {
  decorated: list(spread(child('decorator')), ...runWords()),
  modified: branch('alt', { plain: list(...runWords()), static_: list(keyword('staticModifier'), spread(map('modifierAfterStatic', keyword('modifierAfterStatic')))) }),
});
/** The declaration list of a prefixed variable statement: from the branch's first word to its last binding. */
const prefixedList = (flags: Term): Term => iff(present('binding2'),
  node('VariableDeclarationList', { declarations: list(child('binding'), spread(child('binding2'))), flags }, { from: 'declaration', to: 'binding2' }),
  node('VariableDeclarationList', { declarations: list(child('binding')), flags }, { from: 'declaration', to: 'binding' }));
const CLASS_DECLARATIONS: Record<string, Term> = {
  ...classDeclarations([], c(false)),
  // A class takes the prefix as its own; any other declaration (`other`) is restated with it.
  prefixed: branch('declaration', {
    ...classDeclarations([spread(prefixWords)], c(true)),
    other: modified('decl', spread(prefixWords)),
    // `@d var x;`, `public using y;`: tsc's VariableStatement over the prefix words.
    let_: declaration('VariableStatement', [spread(prefixWords)], c(true), { declarationList: prefixedList(match(text('let_Kw'), { var: absent, let: c('Let'), const: c('Const') })) }),
    seq: declaration('VariableStatement', [spread(prefixWords)], c(true), { declarationList: prefixedList(iff(present('awaitTok'), c('Const|Using'), c('Using'))) }),
  }),
};
const classExpressionModifiers = modifiersOf(
  ['decorator', ...RUN, 'decoratorRest', 'modifierRest', 'staticModifierRest', 'modifierRestAfterStatic'],
  [spread(child('decorator')), ...runWords(), spread(child('decoratorRest')), ...runWords('modifierRest', 'staticModifierRest', 'modifierRestAfterStatic')],
);
const CLASS_EXPRESSIONS: Record<string, Term> = {
  namedClass: node('ClassExpression', { modifiers: classExpressionModifiers, ...classFields(idOf('name')) }),
  anonymousClass: node('ClassExpression', { modifiers: classExpressionModifiers, ...classFields(absent) }),
};

// ── Types ──
// A TypeReference's name is an EntityName: left of a `.` / `<` a Type that is a name gives that name (`entityOf`), and
// the parent builds the TypeReference (or, over a `typeof`, the TypeQuery with the type arguments) around it. A union /
// intersection is left-nested in the grammar (its level is the Type rule's ladder) and flat in tsc: one whose left
// operand is a union (a leading `| A` too) has its members, then its right operand.
const KEYWORD_TYPES: Record<string, string> = {
  string: 'StringKeyword', number: 'NumberKeyword', bigint: 'BigIntKeyword', symbol: 'SymbolKeyword', boolean: 'BooleanKeyword',
  undefined: 'UndefinedKeyword', never: 'NeverKeyword', object: 'ObjectKeyword', any: 'AnyKeyword', unknown: 'UnknownKeyword', void: 'VoidKeyword',
};
const literalOf = (kind: string): Term => node('LiteralType', { literal: node(kind) });
const typeIdent: Term = match(text('ident'),
  {
    ...Object.fromEntries(Object.entries(KEYWORD_TYPES).map(([w, kind]) => [w, node(kind)])),
    null: literalOf('NullKeyword'), true: literalOf('TrueKeyword'), false: literalOf('FalseKeyword'), this: node('ThisType'),
  },
  node('TypeReference', { typeName: idOf('ident') }));
const unionOf = (kind: string): Term =>
  node(kind, { types: onKind('left', { [kind]: list(spread(field('left', 'types')), child('type')) }, list(child('left'), child('type'))) });
/** The EntityName the left operand is. A name that is a type of its own (`string`, `null`) is an Identifier there. */
const entityOf: Term = match(armOf('left'), {
  ident: onKind('left', { TypeReference: field('left', 'typeName') }, node('Identifier', { text: text('left') }, { from: 'left', to: 'left' })),
  led_dot: onKind('left', { TypeReference: field('left', 'typeName') }),
});
/** `import("m")`, whose names and type arguments tsc keeps in the ImportType itself. */
const importType: Term = node('ImportType', { isTypeOf: c(false), argument: child('type'), qualifier: absent, typeArguments: absent });
const qualified: Term = with_('left', { qualifier: match(armOf('left'), { import_: idOf('ident') },
  let_('names', field('left', 'qualifier'), node('QualifiedName', { left: v('names'), right: idOf('ident') }, { from: 'names', to: 'ident' }))) });
const typeArgumentsOf: Term = onKind('left', { ImportType: with_('left', { typeArguments: child('type') }) }, match(armOf('left'), {
  typeof_: node('TypeQuery', { exprName: onKind('left', { TypeQuery: field('left', 'exprName') }), typeArguments: child('type') }),
}, node('TypeReference', { typeName: entityOf, typeArguments: child('type') })));
const numericLiteralType = (leaf: string): Term => node('LiteralType', { literal: numeric(leaf) });
const templateTypeOf = (name: string): Term => branch(name, {
  noSubstitution: node('LiteralType', { literal: templatePart('NoSubstitutionTemplateLiteral', 'quasi') }),
  substitution: node('TemplateLiteralType', {
    head: templatePart('TemplateHead', 'head'),
    templateSpans: map('expr', node('TemplateLiteralTypeSpan', {
      type: child('expr'),
      literal: branch('part', { middle: templatePart('TemplateMiddle', 'literal'), tail: templatePart('TemplateTail', 'literal') }),
    }, { from: 'expr', to: 'part' })),
  }, { from: name, to: name }),
});
const operator = (kind: string): Term => node('TypeOperator', { operator: c(kind), type: child('type') });
const signatureHead: Record<string, Term> = {
  modifiers: modifiersOf(RUN, runWords()), name: child('key'), questionToken: iff(present(literal('?')), token('QuestionToken', literal('?')), absent),
};
const typeParametersOf: Term = branch('alt', { typeParams: child('typeParams'), paren: absent });
/** The `+` or `-` before a mapped type's `readonly` or `?`, which tsc keeps in the place of the word. */
const signToken = (name: string): Term => token(match(text(name), { '+': c('PlusToken'), '-': c('MinusToken') }), name);
const predicateName: Term = match(text('ident'), { this: node('ThisType', {}, { from: 'ident', to: 'ident' }) }, idOf('ident'));
/** A tuple's element: `T`, `T?`, `...T`, and named `...name?: T`. (`T?` is also JSDoc's nullable type, which tsc turns into the
 * OptionalType there.) */
const tupleElement: Term = (() => {
  const [dots, restDots] = [1, 2].map((i) => literal('...', i, 2)), [named, optional] = [1, 2].map((i) => literal('?', i, 2));
  const plain = iff(present(optional), node('OptionalType', { type: child('type') }, { from: 'type', to: optional }),
    match(armOf('type'), { led_question: onKind('type', { JSDocNullableType: node('OptionalType', { type: field('type', 'type') }, { from: 'type', to: 'type' }) }) }, child('type')));
  const rest = (from: string): Term => iff(present(from), node('RestType', { type: child('type') }, { from, to: 'type' }), plain);
  const member = (from: string, to: string): Term => node('NamedTupleMember', {
    dotDotDotToken: iff(present(dots), token('DotDotDotToken', dots), absent), name: idOf('ident'),
    questionToken: iff(present(named), token('QuestionToken', named), absent), type: rest(restDots),
  }, { from, to });
  const upTo = (from: string): Term => iff(present(optional), member(from, optional), member(from, 'type'));
  return iff(present('ident'), iff(present(dots), upTo(dots), upTo('ident')), iff(present(dots), rest(dots), rest(restDots)));
})();
const TYPE_RULES: ShapeSpec['rules'] = {
  Type: {
    ident: typeIdent,
    led_lt: typeArgumentsOf,
    led_dot2: typeArgumentsOf,
    led_dot: onKind('left', { ImportType: qualified }, node('TypeReference', { typeName: node('QualifiedName', { left: entityOf, right: idOf('ident') }) })),
    led_bracket: node('ArrayType', { elementType: child('left') }),
    led_bracket2: node('IndexedAccessType', { objectType: child('left'), indexType: child('type') }),
    led_pipe: unionOf('UnionType'),
    led_amp: unionOf('IntersectionType'),
    pipe: node('UnionType', { types: list(child('type')) }),
    amp: node('IntersectionType', { types: list(child('type')) }),
    keyof: operator('KeyOfKeyword'),
    readonly: operator('ReadonlyKeyword'),
    unique: operator('UniqueKeyword'),
    typeof_: onKind('typeofRef', { ImportType: with_('typeofRef', { isTypeOf: c(true) }) }, node('TypeQuery', { exprName: child('typeofRef') })),
    import_: importType,
    paren: node('ParenthesizedType', { type: child('type') }),
    seq: node('FunctionType', { typeParameters: typeParametersOf, parameters: child('param'), type: returnType }),
    abstract: node('ConstructorType', {
      modifiers: iff(present('abstractTok'), list(token('AbstractKeyword', 'abstractTok')), absent),
      typeParameters: child('typeParams'), parameters: child('param'), type: returnType,
    }),
    brace: node('TypeLiteral', { members: child('typeMember') }),
    bracket: node('TupleType', { elements: map('type', tupleElement) }),
    brace2: node('MappedType', {
      readonlyToken: iff(present(literal('readonly')), iff(present('_Kw'), signToken('_Kw'), token('ReadonlyKeyword', literal('readonly'))), absent),
      typeParameter: node('TypeParameter', { name: idOf('ident'), constraint: child('type') }, { from: 'ident', to: 'type' }),
      nameType: child('type2'),
      questionToken: iff(present(literal('?')), iff(present('_Kw2'), signToken('_Kw2'), token('QuestionToken', literal('?'))), absent),
      type: child('type3'), members: child('typeMember'),
    }),
    this_: iff(present('type'), node('TypePredicate', { parameterName: node('ThisType', {}, { from: literal('this'), to: literal('this') }), type: child('type') }), node('ThisType')),
    asserts: node('TypePredicate', { assertsModifier: token('AssertsKeyword', literal('asserts')), parameterName: predicateName, type: child('type') }),
    // `infer U`, `infer U extends C`; the grammar binds a `? X : Y` tail to the infer (tsc reads it as the conditional type
    // whose check type is `infer U`, outside an `extends` clause).
    infer: let_('$arm', absent, iff(present('type2'),
      node('ConditionalType', {
        checkType: node('InferType', { typeParameter: node('TypeParameter', { name: idOf('ident') }, { from: 'ident', to: 'ident' }) }, { from: '$arm', to: 'ident' }),
        extendsType: child('type'), trueType: child('type2'), falseType: child('type3'),
      }),
      node('InferType', {
        typeParameter: iff(present('type'),
          node('TypeParameter', { name: idOf('ident'), constraint: child('type') }, { from: 'ident', to: 'type' }),
          node('TypeParameter', { name: idOf('ident') }, { from: 'ident', to: 'ident' })),
      }))),
    led_extends: node('ConditionalType', { checkType: child('left'), extendsType: child('type'), trueType: child('type2'), falseType: child('type3') }),
    string: node('LiteralType', { literal: stringLiteral('string') }),
    number: numericLiteralType('number'),
    hexNumber: numericLiteralType('hexNumber'),
    octalNumber: numericLiteralType('octalNumber'),
    binaryNumber: numericLiteralType('binaryNumber'),
    bigInt: node('LiteralType', { literal: node('BigIntLiteral', { text: cook('tsBigIntText', 'bigInt') }) }),
    dash: node('LiteralType', {
      literal: node('PrefixUnaryExpression', {
        operator: c('MinusToken'),
        operand: branch('alt', {
          number: node('NumericLiteral', { text: cook('tsNumericText', 'number'), numericLiteralFlags: cook('tsNumericLiteralFlags', 'number') }, { from: 'number', to: 'number' }),
          bigInt: node('BigIntLiteral', { text: cook('tsBigIntText', 'bigInt') }, { from: 'bigInt', to: 'bigInt' }),
        }),
      }),
    }),
    true_: literalOf('TrueKeyword'),
    false_: literalOf('FalseKeyword'),
    null_: literalOf('NullKeyword'),
    undefined: node('UndefinedKeyword'),
    void_: node('VoidKeyword'),
    template: templateTypeOf('template'),
    // JSDoc types, which tsc parses in any type position.
    question: node('JSDocNullableType', { type: child('type') }),
    bang: node('JSDocNonNullableType', { type: child('type') }),
    led_question: node('JSDocNullableType', { type: child('left') }),
    led_bang: node('JSDocNonNullableType', { type: child('left') }),
    question2: node('JSDocUnknownType'),
    star: node('JSDocAllType'),
  },
  TypeofRef: {
    ident: idOf('ident'),
    import_: importType,
    led_dot: onKind('left', { ImportType: qualified }, node('QualifiedName', { left: child('left'), right: idOf('ident') })),
  },
  // TypeStart is tsc's isStartOfType read as a lookahead (`not(TypeStart)`): it is never a CST node.
  TypeStart: { seq: absent, dash: absent, paren: absent },
  TypeMember: {
    new_: iff(present('newTok'),
      node('ConstructSignature', { typeParameters: child('typeParams'), parameters: child('param'), type: returnType }),
      node('CallSignature', { typeParameters: child('typeParams'), parameters: child('param'), type: returnType })),
    seq: branch('alt', { seq: branch('alt', {
      get: node('GetAccessor', { name: child('memberName'), typeParameters: child('typeParams'), parameters: child('param'), type: returnType, body: branch('alt2', { block: child('block'), comma: absent }) }),
      set: node('SetAccessor', { name: child('memberName'), typeParameters: child('typeParams'), parameters: child('param'), type: returnType, body: branch('alt2', { block: child('block'), comma: absent }) }),
    }) }),
    seq2: branch('alt', {
      typeParams: node('MethodSignature', { ...signatureHead, typeParameters: child('typeParams'), parameters: child('param'), type: returnType }),
      seq: node('PropertySignature', { ...signatureHead, type: child('type'), initializer: child('expr') }),
    }),
    seq3: node('IndexSignature', { modifiers: modifiersOf(RUN, runWords()), parameters: child('param'), type: child('type') }),
  },
};

// ── Declarations: interface, type alias, enum, type parameters ──
// An `interface` / `type` / `enum` receives the `export` / `declare` words like every declaration.
const heritageFields: Record<string, Term> = { heritageClauses: iff(present('heritage'), heritageClauses, absent) };
const interfaceOf = (own: Item[], ownPresent: Term): Term => declaration('InterfaceDeclaration', own, ownPresent, {
  name: idOf('ident'), typeParameters: child('typeParams'), ...heritageFields, members: child('typeMember'),
});
/** tsc reads `type T = intrinsic;` as the IntrinsicKeyword type (parseTypeAliasDeclaration). */
const aliasType: Term = match(text('type'), { intrinsic: node('IntrinsicKeyword', {}, { from: 'type', to: 'type' }) }, child('type'));
const declareWord: Term = token('DeclareKeyword', literal('declare'));
const moduleBlock: Term = node('ModuleBlock', { statements: child('stmt') }, { from: literal('{'), to: literal('}') });
const globalModule: Record<string, Term> = { name: node('Identifier', { text: c('global') }, { from: literal('global'), to: literal('global') }), body: moduleBlock, flags: c('GlobalAugmentation') };
const moduleOf = (name: Term, flags?: string, body: Term = moduleBlock): Term => declaration('ModuleDeclaration', [], c(false), { name, body, ...(flags ? { flags: c(flags) } : {}) });
/** `namespace A {}`, `module A {}`. In `namespace A.B.C {}` each name after a dot (`ident2`) is a module of its own, the body of the one
 * before it, from its name to the `}`. */
const namedModule = (flags?: string): Term => moduleOf(idOf('ident'), flags, foldRight('ident2', moduleBlock, 'inner', node('ModuleDeclaration', {
  modifiers: absent, name: idOf('ident2'), body: v('inner'), flags: c(flags ? `${flags}|NestedNamespace` : 'NestedNamespace'),
}, { from: 'ident2', to: 'inner' })));
const DECLARATIONS: Record<string, Term> = {
  interface: interfaceOf([], c(false)),
  type: declaration('TypeAliasDeclaration', [], c(false), { name: idOf('ident'), typeParameters: child('typeParams'), type: aliasType }),
  enum_: declaration('EnumDeclaration', [], c(false), { name: idOf('ident'), members: child('enumMember') }),
  const_: declaration('EnumDeclaration', [token('ConstKeyword', literal('const'))], c(true), { name: idOf('ident'), members: child('enumMember') }),
  declare: declaration('FunctionDeclaration', [declareWord], c(true), {
    asteriskToken: iff(present(literal('*')), token('AsteriskToken', literal('*')), absent), name: idOf('ident'),
    typeParameters: child('typeParams'), parameters: child('param'), type: returnType,
  }),
  declare2: declaration('ModuleDeclaration', [declareWord], c(true), { name: stringLiteral('string') }),
  declare3: declaration('ModuleDeclaration', [declareWord], c(true), globalModule),
  global: declaration('ModuleDeclaration', [], c(false), globalModule),
  module2: declaration('ModuleDeclaration', [], c(false), { name: stringLiteral('string') }),
  namespace: namedModule('Namespace'),
  module: branch('alt', { ident: namedModule(), string: moduleOf(stringLiteral('string')) }),
  // A leading `async` word before a declaration other than a function: tsc's modifier on it.
  seq: modified('decl', branch('alt', { seq: branch('alt', { async: token('AsyncKeyword', 'asyncKw') }) })),
};
const TYPE_PARAM_RULES: ShapeSpec['rules'] = {
  TypeParams: { lt: child('typeParam') },
  TypeParam: {
    const_: node('TypeParameter', { modifiers: list(spread(map('const_Kw', keyword('const_Kw')))), name: idOf('ident'), constraint: child('type'), default: child('type2') }),
    const_2: node('TypeParameter', { modifiers: list(keyword('const_Kw')), name: idOf('ident'), constraint: child('type'), default: child('type2') }),
    ident: node('TypeParameter', { name: idOf('ident'), constraint: child('type'), default: child('type2') }),
  },
  EnumMember: { memberName: node('EnumMember', { name: child('memberName'), initializer: child('expr') }) },
};

// ── Modules ──
// A module specifier is a StringLiteral; its attributes an ImportAttributes node from `with` to
// `}`. A specifier's ModuleExportName is an Identifier or a StringLiteral; a renamed one holds the
// name it reads as `propertyName`.
const exportName = (n: string): Term => branch(n, { ident: idOf('ident'), string: stringLiteral('string') });
const importAttribute = (key: string, value: string): Term => node('ImportAttribute', { name: exportName(key), value: stringLiteral(value) }, { from: key, to: value });
const moduleFields: Record<string, Term> = {
  moduleSpecifier: stringLiteral('source'),
  attributes: iff(present('withKeyword'), node('ImportAttributes', {
    elements: iff(present('attributeKey'), list(importAttribute('attributeKey', 'attributeValue'), spread(map('attributeKeyRest', importAttribute('attributeKeyRest', 'attributeValueRest')))), list()),
    token: c('WithKeyword'),
  }, { from: 'withKeyword', to: 'attributesClose' }), absent),
};
/** `export { … } from "m"`: the module part is optional. */
const optionalModule: Record<string, Term> = {
  moduleSpecifier: iff(present('source'), moduleFields.moduleSpecifier, absent), attributes: iff(present('source'), moduleFields.attributes, absent),
};
const namedImports: Term = node('NamedImports', { elements: child('specifier') }, { from: 'brace', to: 'braceClose' });
const namespaceImport: Term = node('NamespaceImport', { name: idOf('namespace') }, { from: 'star', to: 'namespace' });
const exportKeyword: Term = token('ExportKeyword', 'exportKeyword');
const defaultWords: Term = branch('defaultWord', {
  plain: list(token('DefaultKeyword', 'defaultKeyword')), decorated: list(spread(child('decorator')), token('DefaultKeyword', 'defaultKeyword')),
});
const typeOnly: Term = present('typeKeyword');
/** An import clause's parts. tsc's ImportClause also spans a `type` that the Decl arm reads, so
 * ImportClause is RECORD-VALUED and the import arm builds the node. */
const MODULE_RULES: ShapeSpec['rules'] = {
  ImportClause: {
    deferNamespace: record({ name: absent, namedBindings: namespaceImport, phaseModifier: c('DeferKeyword') }),
    defaultBinding: record({ name: idOf('name'), namedBindings: iff(present('bindings'), branch('bindings', { named: namedImports, namespace: namespaceImport }), absent), phaseModifier: absent }),
    named: record({ name: absent, namedBindings: namedImports, phaseModifier: absent }),
    namespace: record({ name: absent, namedBindings: namespaceImport, phaseModifier: absent }),
  },
  ImportSpecifier: {
    renamed: node('ImportSpecifier', { propertyName: idOf('imported'), name: idOf('local'), isTypeOnly: typeOnly }),
    plain: node('ImportSpecifier', { name: idOf('local'), isTypeOnly: typeOnly }),
    stringRenamed: node('ImportSpecifier', { propertyName: stringLiteral('imported'), name: idOf('local'), isTypeOnly: typeOnly }),
  },
  ExportSpecifier: {
    typed: node('ExportSpecifier', { propertyName: iff(present('exported'), exportName('local'), absent), name: iff(present('exported'), exportName('exported'), exportName('local')), isTypeOnly: c(true) }),
    typedAs: branch('rename', {
      none: node('ExportSpecifier', { name: idOf('local'), isTypeOnly: c(true) }),
      renamed: node('ExportSpecifier', { propertyName: idOf('local'), name: exportName('exported'), isTypeOnly: c(true) }),
    }),
    specifier: node('ExportSpecifier', { propertyName: iff(present('exported'), exportName('local'), absent), name: iff(present('exported'), exportName('exported'), exportName('local')), isTypeOnly: c(false) }),
  },
  // `require("m")`, or an EntityName (a left-nested QualifiedName chain). A `require` of a
  // non-string expression (a checker error, parsed) is not mapped.
  ModuleReference: {
    external: node('ExternalModuleReference', { expression: branch('argument', {
      string: stringLiteral('string'), expression: commaOf('expr', literal(','), 'exprRest'),
    }) }, { from: 'requireKeyword', to: 'parenClose' }),
    entityName: fold('rest', idOf('first'), 'acc', node('QualifiedName', { left: v('acc'), right: idOf('rest') }, { from: 'acc', to: 'rest' })),
  },
};
const importClause = (from: string, isTypeOnly: boolean): Term => node('ImportClause', {
  name: get('clause', 'name'), namedBindings: get('clause', 'namedBindings'),
  phaseModifier: isTypeOnly ? c('TypeKeyword') : get('clause', 'phaseModifier'), isTypeOnly: c(isTypeOnly),
}, { from, to: 'clause' });
const exportDeclaration = (fields: Record<string, Term>): Term => declaration('ExportDeclaration', [], c(false), fields);
const namedExports: Term = node('NamedExports', { elements: child('specifier') }, { from: 'brace', to: 'braceClose' });
const MODULE_DECLARATIONS: Record<string, Term> = {
  // The wrapping arms: `export` / `declare` are the declaration's modifiers.
  // `export` and a VariableStatement: the statement is the arm, `export` its modifier.
  exportDeclaration: branch('declaration', {
    decl: modified('decl', exportKeyword),
    variable: node('VariableStatement', { modifiers: list(exportKeyword), declarationList: variableList() }),
    using: node('VariableStatement', { modifiers: list(exportKeyword), declarationList: usingList() }),
  }),
  declared: branch('declaration', { decl: modified('decl', token('DeclareKeyword', 'declareKeyword')), statement: modified('stmt', token('DeclareKeyword', 'declareKeyword')) }),
  // `export default`: its words are the declaration's own modifiers; an expression is an ExportAssignment.
  exportDefault: let_('$default', defaultWords, branch('declaration', {
    ...Object.fromEntries(FUNCTIONS.map((a) => [a, functionDeclaration(a, iff(present('name'), idOf('name'), absent), [exportKeyword, spread(v('$default'))], c(true))])),
    ...classDeclarations([exportKeyword, spread(v('$default')), spread(child('decorator')), spread(iff(present('abstractKeyword'), list(token('AbstractKeyword', 'abstractKeyword')), list()))], c(true)),
    interface: interfaceOf([exportKeyword, spread(v('$default'))], c(true)),
    // Decorators after `default` prefix any declaration: the inner arm adds its own after these.
    decorated: modified('decl', exportKeyword, spread(defaultWords)),
    expression: declaration('ExportAssignment', [], c(false), { expression: child('expr') }),
  })),
  exportAll: exportDeclaration({
    exportClause: iff(present('exported'), node('NamespaceExport', { name: exportName('exported') }, { from: 'star', to: 'exported' }), absent),
    ...moduleFields, isTypeOnly: typeOnly,
  }),
  exportNamed: exportDeclaration({ exportClause: namedExports, ...optionalModule, isTypeOnly: c(false) }),
  exportNamedType: exportDeclaration({ exportClause: namedExports, ...optionalModule, isTypeOnly: c(true) }),
  exportEquals: declaration('ExportAssignment', [], c(false), { expression: child('expr'), isExportEquals: c(true) }),
  exportAsNamespace: declaration('NamespaceExportDeclaration', [], c(false), { name: idOf('name') }),
  importDeclaration: branch('form', {
    clause: declaration('ImportDeclaration', [], c(false), { importClause: importClause('clause', false), ...moduleFields }),
    typeClause: declaration('ImportDeclaration', [], c(false), { importClause: importClause('typeKeyword', true), ...moduleFields }),
    bare: declaration('ImportDeclaration', [], c(false), moduleFields),
    equals: declaration('ImportEqualsDeclaration', [], c(false), { name: idOf('name'), moduleReference: child('reference'), isTypeOnly: c(false) }),
    typeEquals: declaration('ImportEqualsDeclaration', [], c(false), { name: idOf('name'), moduleReference: child('reference'), isTypeOnly: c(true) }),
  }),
};

export const tscExprShape = defineShape(typescript, {
  name: 'tsc-expr',
  synthesized: {
    optional: { type: 'bool', default: false, rules: { Expr: { led_optChain: c(true), led_dot: syn('optional', 'left'), led_bracket: syn('optional', 'left'), led_paren: syn('optional', 'left'), led_lt: syn('optional', 'left'), led_bang: syn('optional', 'left') },
      ClassHeritage: { led_optChain: c(true), led_dot: syn('optional', 'left'), led_bracket: syn('optional', 'left'), led_paren: syn('optional', 'left'), led_lt: syn('optional', 'left') } } },
    // A property key that names the constructor: the identifier (its StringValue: an escaped spelling too) or a string whose value it is.
    constructorName: { type: 'bool', default: false, rules: { MemberName: { ident: match(cook('identifierName', 'ident'), { constructor: c(true) }, c(false)), string: match(cook('stringValue', 'string'), { constructor: c(true) }, c(false)) } } },
  },
  rules: {
    // The root: its statement list. The `endOfFileToken` and the root's extent over trailing
    // trivia are not produced (test/shape2-oracle.ts ROOT_NOT_COMPARED).
    Program: { decl: node('SourceFile', { statements: map('alt', branch('alt', { decl: child('decl'), stmt: child('stmt') })) }) },
    Stmt: { ...STATEMENTS, expr: node('ExpressionStatement', { expression: comma }), declareAlone: node('ExpressionStatement', { expression: idOf('word') }) },
    // A template hole's Expression (a comma list): its one operand, or the comma BinaryExpressions.
    Expression: { expr: comma },
    // `@name` is one token: the name is its text after the `@`. An optional chain in it is not mapped.
    DecoratorExpr: {
      decorator: node('Decorator', { expression: fold('alt2', branch('alt', { decorator: node('Identifier', { text: cook('privateName', 'decorator') }, { inside: 'decorator' }), at: idOf('ident') }), 'acc', branch('alt2', {
        paren: node('CallExpression', { expression: v('acc'), arguments: operands('expr') }, { from: 'acc', to: 'alt2' }),
        lt: node('CallExpression', { expression: v('acc'), typeArguments: child('type'), arguments: operands('expr') }, { from: 'acc', to: 'alt2' }),
        bang: node('NonNullExpression', { expression: v('acc') }, { from: 'acc', to: 'alt2' }),
        dot: node('PropertyAccessExpression', { expression: v('acc'), name: name() }, { from: 'acc', to: 'alt2' }),
        template: node('TaggedTemplateExpression', { tag: v('acc'), template: templateOf('template') }, { from: 'acc', to: 'alt2' }),
      })) }),
      at: node('Decorator', { expression: child('expr') }),
    },
    SwitchCase: {
      caseClause: node('CaseClause', { expression: commaOf('expr', literal(','), 'expr2'), statements: child('stmt') }),
      defaultClause: node('DefaultClause', { statements: child('stmt') }),
    },
    Block: { brace: node('Block', { statements: child('stmt') }) },
    // A binding: identifier names (binding patterns are not mapped yet); a type annotation is
    // outside the subset (Type is not mapped).
    Binding: {
      seq: node('VariableDeclaration', {
        name: target('name'),
        exclamationToken: branch('name', { ident: iff(present('exclamation'), token('ExclamationToken', 'exclamation'), absent), bindingPattern: absent }),
        type: child('type'), initializer: child('value'),
      }),
    },
    ...PARAM_RULES,
    ...PATTERN_RULES,
    Decl: { ...FUNCTION_DECLARATIONS, ...CLASS_DECLARATIONS, ...MODULE_DECLARATIONS, ...DECLARATIONS },
    ...TYPE_PARAM_RULES,
    ...TYPE_RULES,
    ...MODULE_RULES,
    ...CLASS_RULES,
    CatchParameter: { ident: node('VariableDeclaration', { name: idOf('ident'), type: child('type') }), bindingPattern: node('VariableDeclaration', { name: child('bindingPattern'), type: child('type') }) },
    ...FOR_RULES,
    SpreadElement: { spread: node('SpreadElement', { expression: child('argument') }) },
    Expr: {
      ...PRIMARY,
      privateField: privateOf('privateField'),
      paren: node('ParenthesizedExpression', { expression: comma }),
      super_: branch('alt', {
        paren: node('CallExpression', { expression: token('SuperKeyword', 'superKeyword'), arguments: operands('expr') }),
        dot: node('PropertyAccessExpression', { expression: token('SuperKeyword', 'superKeyword'), name: name() }),
        bracket: node('ElementAccessExpression', { expression: token('SuperKeyword', 'superKeyword'), argumentExpression: commaOf('expr', 'exprComma', 'exprRest') }),
      }),
      led_dot: node('PropertyAccessExpression', { expression: link, name: name(), flags: chainFlags }),
      led_bracket: node('ElementAccessExpression', { expression: link, argumentExpression: commaOf('expr', 'exprComma', 'exprRest'), flags: chainFlags }),
      led_paren: node('CallExpression', { expression: link, arguments: operands('expr'), flags: chainFlags }),
      led_lt: branch('alt', {
        paren: node('CallExpression', { expression: link, typeArguments: child('type'), arguments: operands('expr'), flags: chainFlags }),
        template: node('TaggedTemplateExpression', { tag: link, typeArguments: child('type'), template: templateOf('template') }),
      }),
      led_lt2: node('ExpressionWithTypeArguments', { expression: child('left'), typeArguments: child('type') }),
      led_as: node('AsExpression', { expression: child('left'), type: child('type') }),
      led_satisfies: node('SatisfiesExpression', { expression: child('left'), type: child('type') }),
      lt: node('TypeAssertionExpression', { type: child('type'), expression: child('expr') }),
      import_: branch('form', {
        call: node('CallExpression', { expression: token('ImportKeyword', 'importKeyword'), arguments: operands('expr') }),
        meta: node('MetaProperty', { keywordToken: c('ImportKeyword'), name: idOf('metaKeyword', text('metaKeyword')) }),
        typeArguments: iff(present(literal('(')),
          node('CallExpression', { expression: token('ImportKeyword', 'importKeyword'), typeArguments: child('type'), arguments: operands('expr') }),
          node('ExpressionWithTypeArguments', { expression: token('ImportKeyword', 'importKeyword'), typeArguments: child('type') })),
      }),
      new_: node('NewExpression', { expression: bareClass(idOf('ident'), CLASS_SPAN), arguments: branch('alt', { paren: operands('expr'), empty: absent }) }),
      new_2: node('NewExpression', { expression: bareClass(absent, CLASS_SPAN), arguments: branch('alt', { paren: operands('expr'), empty: absent }) }),
      led_optChain: branch('alt', {
        ...optionalLinks('questionDot'),
        // `a?.\`x\`` (a tagged template in an optional chain) is a tsc parse error, so the `template` case is left out.
        lt: node('CallExpression', { expression: link, questionDotToken: token('QuestionDotToken', 'questionDot'), typeArguments: child('type'), arguments: operands('expr'), flags: c('OptionalChain') }),
      }),
      led_bang: node('NonNullExpression', { expression: link, flags: absent }),
      led_question: node('ConditionalExpression', {
        condition: child('left'), questionToken: token('QuestionToken', 'question'), whenTrue: child('then'),
        colonToken: token('ColonToken', 'colon'), whenFalse: child('otherwise'),
      }),
      led_in: node('BinaryExpression', { left: child('left'), operatorToken: token('InKeyword', 'inKeyword'), right: child('expr') }),
      led_instanceof: node('BinaryExpression', { left: child('left'), operatorToken: token('InstanceOfKeyword', 'instanceofKeyword'), right: child('expr') }),
      newDotTarget: node('MetaProperty', { keywordToken: c('NewKeyword'), name: idOf('targetKeyword', c('target')) }),
      construct: branch('alt', {
        lt: node('NewExpression', { expression: child('newTarget'), typeArguments: child('type'), arguments: branch('alt', { paren: operands('expr'), empty: absent }) }),
        paren: node('NewExpression', { expression: child('newTarget'), arguments: operands('expr') }),
        empty: node('NewExpression', { expression: child('newTarget') }),
      }),
      yield_: branch('alt', {
        star: node('YieldExpression', { asteriskToken: token('AsteriskToken', 'asterisk'), expression: child('expr') }),
        expr: node('YieldExpression', { expression: orElse(child('expr'), absent) }),
        exprOutside: node('YieldExpression', { expression: child('expr') }),
      }),
      binaryOp: node('BinaryExpression', { left: child('left'), operatorToken: token(kindOf(BINARY), 'op'), right: child('right') }),
      prefixOp: match(text('op'), {
        typeof: node('TypeOfExpression', { expression: child('operand') }),
        void: node('VoidExpression', { expression: child('operand') }),
        delete: node('DeleteExpression', { expression: child('operand') }),
        await: node('AwaitExpression', { expression: child('operand') }),
        yield: node('YieldExpression', { expression: child('operand') }),
      }, node('PrefixUnaryExpression', { operator: kindOf(PREFIX), operand: child('operand') })),
      ...FUNCTION_EXPRESSIONS,
      ...ARROWS,
      ...LITERALS,
      ...CLASS_EXPRESSIONS,
      postfixOp: node('PostfixUnaryExpression', { operand: child('operand'), operator: kindOf(PREFIX) }),
    },
    NewTarget: {
      ...PRIMARY,
      superMember: branch('alt', {
        dot: node('PropertyAccessExpression', { expression: token('SuperKeyword', 'superKeyword'), name: idOf('ident') }),
        bracket: node('ElementAccessExpression', { expression: token('SuperKeyword', 'superKeyword'), argumentExpression: commaOf('expr', 'exprComma', 'exprRest') }),
      }),
      newDotTarget: node('MetaProperty', { keywordToken: c('NewKeyword'), name: idOf('targetKeyword', c('target')) }),
      ...FUNCTION_EXPRESSIONS,
      ident: node('Identifier', { text: cook('identifierName', 'ident') }),
      new_: node('NewExpression', {
        expression: child('newTarget'), typeArguments: branch('alt', { lt: child('type'), paren: absent }),
        arguments: branch('alt', { lt: iff(present(literal('(')), operands('expr'), match(c('type arguments and no parentheses after `extends new C`'), {})), paren: operands('expr') }),
      }),
      led_dot: node('PropertyAccessExpression', { expression: child('left'), name: name() }),
      led_bracket: node('ElementAccessExpression', { expression: child('left'), argumentExpression: commaOf('expr', 'exprComma', 'exprRest') }),
      led_lt: node('TaggedTemplateExpression', { tag: child('left'), typeArguments: child('type'), template: templateOf('template') }),
      paren: node('ParenthesizedExpression', { expression: comma }),
      ...LITERALS,
    },
    ...KEY_RULES,
    ...PROP_RULES,
  },
});
