// style-roles.ts — who is right, for test/style-grade.ts: what the PARSER says each token of a real
// file is (its role), and which scopes state that role.
//
// How a scope gets into STATES (the same table grades the official grammar and the generated one):
//   1. Its name says something the parse shows to be true of the token, as the TextMate naming
//      convention uses the name (https://macromates.com/manual/en/language_grammars). `variable.other.readwrite`
//      on a `const`, a type scope on the operand of `typeof`, a function scope on a data property
//      are false statements, and are not accepted.
//   2. A vaguer name is not accepted where a sharper one exists. That costs nothing in a theme that
//      draws both alike, since the grade compares what the theme DRAWS, not the names.
//   3. Two names are both accepted only when both are true (a function kept in a `const` is a constant
//      and a function) or when the file cannot tell (an imported name may be a type or a value).
//   4. Punctuation and operators may always be plain: most themes leave them so.
// Every row that accepts more than the role's one usual scope says why beside it.
import ts from 'tsc-oracle';
import { parse as parseHtml } from 'parse5';
import { isMap, parseAllDocuments, visit, type Node } from 'yaml';
import { oracle } from './oracle.ts';
import { yamlOracle } from './yaml-oracle.ts';
import type { Lang } from './real-code.ts';

export interface RoleToken { start: number; end: number; role: string; parent: string; /** what tsc's parser made of it (TypeScript, JavaScript and their JSX forms) */ node?: ts.Node }

const TYPE = ['entity.name.type', 'support.class', 'support.type'];
const VARIABLE = ['variable.other.readwrite', 'variable.other.object', 'variable.other.constant'];
const PROPERTY = ['variable.other.property', 'variable.object.property', 'variable.other.object.property', 'variable.other.constant.property', 'meta.object-literal.key', 'support.variable.property', 'support.constant.property'];
const FUNCTION = ['entity.name.function', 'support.function'];
const PUNCTUATION = ['', 'punctuation.definition.block', 'punctuation.separator', 'punctuation.terminator', 'punctuation.accessor', 'punctuation.definition.parameters', 'punctuation.definition.binding-pattern', 'meta.brace.round', 'meta.brace.square'];
const TAG_BRACKET = ['punctuation.definition.tag', ''];

/** role -> the scopes that state it; '' is plain text. A theme that leaves the FIRST one plain may draw the role plain. */
export const STATES: Record<string, string[]> = {
  // ── names ──
  'function.decl': FUNCTION,
  'accessor.decl': [...FUNCTION, ...PROPERTY],                                  // `get size()` is declared as a function and used as a property
  'const.decl': ['variable.other.constant'],
  'const.fn': ['variable.other.constant', 'entity.name.function'],              // both true: a constant, and a function
  'variable.decl': ['variable.other.readwrite'],
  'variable.fn': ['variable.other.readwrite', 'entity.name.function'],          // both true: a variable, and a function
  'variable.catch': ['variable.other.readwrite', 'variable.parameter'],         // `catch (e)`: bound like a parameter
  'variable.caps': VARIABLE,                                                    // `let MAX`: a constant by its writer's convention
  parameter: ['variable.parameter'],
  'parameter.fn': ['variable.parameter', ...FUNCTION],                          // both true: a parameter, and a function
  'property.decl': PROPERTY,
  'property.fn': [...PROPERTY, ...FUNCTION],                                    // `a: () => 1`, `a.b = function () {}`: both true
  'property.access': PROPERTY,
  'tuple.label': ['entity.name.label', ...PROPERTY],                            // `[name: T]`: TypeScript calls it a label
  'enum.member': ['variable.other.enummember', 'variable.other.constant'],      // an enum member is a constant
  'type.decl': TYPE,
  'type.ref': [...TYPE, 'entity.other.inherited-class', 'entity.name.type.module', 'entity.name.namespace'],   // `extends A`; the `N` of `N.A` is a namespace
  'type.builtin': ['support.type.primitive', 'support.type.builtin', 'entity.name.type'],                       // `string` is the name of a type
  'type.qualifier': [...VARIABLE, ...PROPERTY, 'support.variable', 'support.class', 'entity.name.type.module'],   // the `a` of `typeof a.b`: a value or a namespace
  'type.this': ['variable.language', 'support.type.builtin', 'entity.name.type'],                               // `this` used as a type
  namespace: ['entity.name.type.module', 'entity.name.namespace'],
  label: ['entity.name.label'],
  // ── uses: the file does not show the declaration of what a name refers to ──
  'value.ref': [...VARIABLE, 'variable.parameter', 'support.variable'],
  'value.class': [...VARIABLE, 'variable.parameter', 'support.variable', 'support.class', 'support.constant'],   // `Promise`, `Math`: a capital may be a class or a built-in object
  'value.instanceof': [...VARIABLE, ...TYPE],                                   // the right side of `instanceof` is a class
  'value.module': [...VARIABLE, ...PROPERTY, 'support.type.object.module', 'support.variable'],   // `module`, `exports`: names Node provides
  'value.global': ['constant.language', ...VARIABLE],                           // `NaN`, `Infinity`: a constant, held in a global variable
  'value.arguments': ['variable.language', ...VARIABLE],
  'method.call': FUNCTION,
  'class.new': [...TYPE, ...FUNCTION],                                          // `new A()`: a class, called
  'class.heritage': [...TYPE, 'entity.other.inherited-class', 'entity.name.type.module'],   // `extends a.B`: a class, and the namespace it is in
  decorator: [...VARIABLE, ...FUNCTION, ...PROPERTY, ...TYPE],                  // `@a.b`: any expression; it names a function
  'import.binding': [...VARIABLE, ...TYPE],                                     // the file does not say whether it is a type or a value
  'meta.property': [...PROPERTY, 'variable.language', 'keyword.control', 'support.type'],   // `import.meta`, `new.target`: fixed words written as a property, so the look of one is right also where a theme leaves properties plain
  'this.super': ['variable.language'],
  'constant.builtin': ['constant.language'],
  'constant.type': ['constant.language', 'support.type.builtin', 'support.type.primitive'],   // `null`, `undefined`, `true` as a type
  // ── the rest ──
  // The convention does not assign words such as `new`, `await`, `of`, `import` to one keyword class, but VS Code's
  // themes draw two, and a reader knows each word in its colour there (keywordRole): one is no second truth for the other.
  keyword: ['keyword.operator.expression', 'keyword.operator.new', 'keyword.other', 'storage.type', 'storage.modifier'],
  'keyword.control': ['keyword.control'],
  number: ['constant.numeric'],
  compare: ['keyword.operator.relational', 'keyword.operator.arithmetic'],      // `<` `>` `/` as operators: plain would be a bracket
  operator: ['keyword.operator', ''],
  'operator.arrow': ['storage.type.function.arrow', 'keyword.operator', ''],
  'operator.star': ['keyword.operator', 'constant.language.import-export-all', 'keyword.generator.asterisk', 'storage.modifier', ''],   // `import *`, `function*`
  punctuation: PUNCTUATION,
  'punctuation.operator': [...PUNCTUATION, 'keyword.operator'],                 // `:` `...` `[]` (of a type): each does something to its neighbour
  'punctuation.key': [...PUNCTUATION, ...PROPERTY, 'keyword.operator'],         // the `:` after a key and the `[ ]` around one: part of the key
  'punctuation.decorator': ['', 'punctuation.decorator', 'punctuation.definition.decorator', ...FUNCTION],   // the `@`: a mark of its own, or part of the name
  'bracket.type': ['punctuation.definition.typeparameters', 'meta.brace.angle', ''],
  'bracket.tag': TAG_BRACKET,
  'bracket.jsx-hole': ['punctuation.section.embedded', ''],
  'bracket.hole': ['punctuation.definition.template-expression', 'punctuation.section.embedded', 'string.template', ''],   // `${` and `}` are the template literal's own text
  entity: ['constant.character.entity'],
  'entity.mark': ['', 'punctuation.definition.entity', 'constant.character.entity'],   // the `&` and `;` of one
  'jsx.text': [''],
  'punctuation.tag-name': ['', 'support.class.component', 'entity.name.tag'],   // the `.` of `<A.B>`: part of the name
  'jsx.component': ['support.class.component', 'entity.name.tag'],              // a component, in the place of a tag
  'jsx.member': ['support.class.component', 'entity.name.tag'],                 // `<a.B>`: each part of a component's name
  'tag.name': ['entity.name.tag'],
  'attribute.name': ['entity.other.attribute-name'],
  'html.tag': ['entity.name.tag', 'invalid.deprecated'],                        // `<font>` is deprecated
  'html.attribute': ['entity.other.attribute-name', 'invalid.deprecated'],
  text: ['', 'meta.title'],
  'yaml.key': ['entity.name.tag'],
  // Text without double quotes: plain, in a block or in single quotes. VS Code's light themes have one colour for these (blue) and
  // another for a string in double quotes, so `string` alone would let a plain value have either.
  'yaml.text': ['string.unquoted.plain.out', 'string.unquoted.plain.in', 'string.unquoted.block', 'string.quoted.single'],
  'yaml.key.quoted': ['entity.name.tag', 'string.quoted', 'punctuation.definition.string'],   // both true: a key, and a string
  'yaml.anchor': ['variable.other.anchor'],                                     // a name, as the alias that asks for it; a type has another colour
  'yaml.alias': ['variable.other.alias'],
  'yaml.document': ['entity.other.document'],
  'yaml.block': ['keyword.control.flow.block-scalar', 'storage.modifier.chomping-indicator', 'constant.numeric'],   // `|-`, `>2`: indicator, chomping, indentation
  'yaml.tag': ['storage.type.tag', 'punctuation.definition.tag'],
  'yaml.directive': ['keyword.other.directive', 'punctuation.definition.directive', 'constant.numeric', 'storage.type.tag', 'support.type'],   // name, handle, version
  'yaml.punctuation': ['punctuation.definition', 'punctuation.separator', ''],
  escape: ['constant.character.escape'],
};
/** Roles whose inside a grammar may divide further (doc tags, escapes, quantifiers): right when the token
 *  stands in the region, unless a scope that says nothing of it (`meta.…`, `source.…`) resets it to plain text there. */
export const REGIONS: Record<string, RegExp> = {
  comment: /^comment/,
  string: /^(string(?!\.regexp)|punctuation\.definition\.string)/,
  regex: /^string\.regexp/,
  template: /^string\.(template|quoted)/,
};
/** Regions whose inside is another language or a tag, drawn by its own rules: only being there counts. */
export const EMBEDDED: Record<string, RegExp> = {
  'comment.code': /^comment/,                                                   // the default value in `@param {T} [name=value]`: an expression
  'html.script': /^(source\.|text\.)/,
  'html.style': /^source\.css/,
  'attribute.script': /^(string|source\.js|punctuation\.definition\.string)/,
  'attribute.style': /^(string|source\.css|punctuation\.definition\.string)/,
};

// ── TypeScript, JavaScript and their JSX forms (tsc) ─────────────────────────────────────────
export const KIND = { ts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX, js: ts.ScriptKind.JS, jsx: ts.ScriptKind.JSX };
const K = ts.SyntaxKind;
/** Roles of test/oracle.ts that need no second look. */
const SAME: Record<string, string> = {
  'function.decl': 'function.decl', parameter: 'parameter', 'property.decl': 'property.decl', 'property.access': 'property.access', 'type.decl': 'type.decl', 'type.param': 'type.decl',
  'type.ref': 'type.ref', 'type.builtin': 'type.builtin', 'enum.member': 'enum.member', namespace: 'namespace', 'variable.decl': 'variable.decl', label: 'label', 'constant.builtin': 'constant.builtin',
  'this.super': 'this.super', 'method.call': 'method.call', 'class.ref': 'class.new', 'value.ref': 'value.ref', 'import.binding': 'import.binding',
  'kw.control': 'keyword', 'kw.operator': 'keyword', 'kw.storage': 'keyword', 'kw.other': 'keyword',
  'lit.number': 'number', 'lit.bigint': 'number', 'lit.string': 'string', 'lit.regex': 'regex', 'lit.template': 'template',
  'op.compare': 'compare', op: 'operator', punct: 'punctuation', 'tag.name': 'tag.name', 'attr.name': 'attribute.name',
};
export const isFunction = (e: ts.Node | undefined): boolean => !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ((ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) && isFunction(e.expression)));
const isFunctionType = (t: ts.TypeNode | undefined): boolean => !!t && (ts.isFunctionTypeNode(t) || ((ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) && t.types.some(isFunctionType)) || (ts.isParenthesizedTypeNode(t) && isFunctionType(t.type)));
/** Whether the names of a declaration cannot be assigned again: `const`, `using` and `await using` (whose flags are 2, 4 and 6: the bit of `const` alone finds the first and the last). */
const isConstant = (list: ts.Node): boolean => !!(list.flags & ts.NodeFlags.Constant);
/** The words VS Code draws as control flow wherever they stand; the other keywords are operators, declarations and modifiers. */
const CONTROL = new Set([K.IfKeyword, K.ElseKeyword, K.SwitchKeyword, K.CaseKeyword, K.DefaultKeyword, K.ForKeyword, K.WhileKeyword, K.DoKeyword, K.BreakKeyword, K.ContinueKeyword, K.ReturnKeyword, K.AwaitKeyword, K.YieldKeyword,
  K.TryKeyword, K.CatchKeyword, K.FinallyKeyword, K.ThrowKeyword, K.WithKeyword, K.ImportKeyword, K.ExportKeyword, K.FromKeyword, K.AsKeyword, K.SatisfiesKeyword, K.RequireKeyword]);   // (`require` is one in `import a = require(…)` only)
function keywordRole(n: ts.Node): string {
  const p = n.parent;
  const control = n.kind === K.ImportKeyword ? !ts.isImportTypeNode(p) && !ts.isCallExpression(p)       // `import('a')`: an operator, in a type and in code
    : n.kind === K.TypeKeyword || n.kind === K.DeferKeyword ? !ts.isTypeAliasDeclaration(p)             // `import type`, `export type`, `{ type A }`, `import defer`
      : n.kind === K.AwaitKeyword ? !ts.isVariableDeclarationList(p)                                    // `await using a`: with `using` the head of a declaration
      : n.kind === K.NewKeyword ? ts.isConstructorTypeNode(p)                                           // `new () => T` as a type
        : CONTROL.has(n.kind);
  return control ? 'keyword.control' : 'keyword';
}
const isTag = (n: ts.Node | undefined): boolean => !!n && (ts.isJsxOpeningElement(n) || ts.isJsxClosingElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningFragment(n) || ts.isJsxClosingFragment(n));

/** What calls the name `n`, or the member `n` of `a.n`: a call, a `new` or a template. `!` changes the type of what stands before it and nothing else, so it is
 *  stepped through (`through`), and nothing else is: the `f` of `(f)(a)` and of `(f as A)(a)` is a value here. test/style-kinds.ts asks this too. */
export function callOf(n: ts.Node): { by: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression; through: boolean } | undefined {
  const callee: ts.Node = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
  let c = callee; while (ts.isNonNullExpression(c.parent)) c = c.parent;
  const by = c.parent;
  return ((ts.isCallExpression(by) || ts.isNewExpression(by)) && by.expression === c) || (ts.isTaggedTemplateExpression(by) && by.tag === c) ? { by, through: c !== callee } : undefined;
}
function nameRole(n: ts.Identifier | ts.PrivateIdentifier, base: string): string {
  const p = n.parent, g = p.parent, text = n.text;
  // a tag name: `div`, `Foo`, `Foo.Bar`, `svg:rect`
  let q: ts.Node = n;
  while (ts.isPropertyAccessExpression(q.parent) || ts.isJsxNamespacedName(q.parent)) q = q.parent;
  if (isTag(q.parent) && (q.parent as ts.JsxOpeningElement).tagName === q) return ts.isJsxNamespacedName(q) || (q === n && base === 'tag.name') ? 'tag.name' : q === n ? 'jsx.component' : 'jsx.member';
  if (ts.isJsxNamespacedName(p)) return 'attribute.name';
  if (text === 'const' && ts.isTypeReferenceNode(p)) return 'keyword';                     // `as const`
  if (text === 'default' && (ts.isImportSpecifier(p) || ts.isExportSpecifier(p))) return 'keyword.control';
  if (ts.isTypePredicateNode(p) || (ts.isParameter(p) && p.name === n)) {
    if (text === 'this') return 'type.this';
    return ts.isParameter(p) && (isFunctionType(p.type) || isFunction(p.initializer)) ? 'parameter.fn' : 'parameter';
  }
  if (ts.isMetaProperty(p)) return 'meta.property';
  if (ts.isNamedTupleMember(p) && p.name === n) return 'tuple.label';
  if (ts.isTypeQueryNode(p)) return n.getText() === 'this' ? 'this.super' : valueRole(n);   // the operand of `typeof` is a value
  if (ts.isQualifiedName(p)) {
    let r: ts.Node = p; while (ts.isQualifiedName(r.parent)) r = r.parent;
    return ts.isTypeQueryNode(r.parent) ? (n === (r as ts.QualifiedName).right ? 'property.access' : n.getText() === 'this' ? 'this.super' : 'type.qualifier') : ts.isImportEqualsDeclaration(r.parent) ? 'import.binding' : 'type.ref';
  }
  // `class A extends b.C`, `implements D`, and `f<T>` as a value (not a heritage clause)
  let h: ts.Node = n; while (ts.isPropertyAccessExpression(h.parent)) h = h.parent;
  if (ts.isExpressionWithTypeArguments(h.parent)) return ts.isHeritageClause(h.parent.parent) ? 'class.heritage' : base === 'type.ref' ? valueRole(n) : base;
  if ((ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === n) return 'accessor.decl';
  if (ts.isVariableDeclaration(p) && p.name === n) {
    if (ts.isCatchClause(g)) return 'variable.catch';
    const fn = isFunction(p.initializer) || isFunctionType(p.type), constant = isConstant(p.parent);
    return constant ? (fn ? 'const.fn' : 'const.decl') : fn ? 'variable.fn' : /^[A-Z][A-Z0-9_]+$/.test(text) ? 'variable.caps' : 'variable.decl';
  }
  if (ts.isBindingElement(p) && p.initializer === n) return valueRole(n);                  // `{ a = B }`: the default, not the name
  if (ts.isBindingElement(p) && p.name === n) {
    let r: ts.Node = p; while (ts.isBindingElement(r) || ts.isObjectBindingPattern(r) || ts.isArrayBindingPattern(r)) r = r.parent;
    return ts.isParameter(r) ? 'parameter' : !ts.isVariableDeclaration(r) || ts.isCatchClause(r.parent) ? 'variable.catch' : isConstant(r.parent) ? 'const.decl' : 'variable.decl';
  }
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name === n) return isFunction(p.initializer) || (ts.isPropertyDeclaration(p) && isFunctionType(p.type)) ? 'property.fn' : 'property.decl';
  if (ts.isPropertySignature(p)) return isFunctionType(p.type) ? 'property.fn' : 'property.decl';
  if (ts.isImportAttribute(p)) return 'property.decl';
  if (ts.isPropertyAccessExpression(p) && p.name === n) {
    if (text === 'exports') return 'value.module';
    if (ts.isBinaryExpression(g) && g.left === p && isFunction(g.right)) return 'property.fn';
  }
  const call = callOf(n);
  // (a call that names its callee outright has its role from test/oracle.ts)
  if (call && ts.isNewExpression(call.by) && (call.through || ts.isPropertyAccessExpression(p))) return 'class.new';
  if (call && (ts.isTaggedTemplateExpression(call.by) || (call.through && ts.isCallExpression(call.by)))) return 'method.call';
  if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === K.EqualsToken && isFunction(p.right)) return 'variable.fn';
  let d: ts.Node = n; while (ts.isPropertyAccessExpression(d.parent) || (ts.isCallExpression(d.parent) && d.parent.expression === d)) d = d.parent;
  if (ts.isDecorator(d.parent)) return 'decorator';
  if (ts.isExternalModuleReference(p) || ts.isImportEqualsDeclaration(p) || ts.isExportAssignment(p) || ts.isNamespaceExportDeclaration(p)) return 'import.binding';
  if (base === 'value.ref') return valueRole(n);
  return base;
}
/** A name used as a value, by what its spelling tells. */
function valueRole(n: ts.Identifier | ts.PrivateIdentifier): string {
  const text = n.text, p = n.parent;
  if (n.kind === K.PrivateIdentifier) return 'property.access';                            // `#a in b`
  if (text === 'undefined') return 'constant.builtin';
  if (text === 'NaN' || text === 'Infinity') return 'value.global';
  if (text === 'arguments') return 'value.arguments';
  if (text === 'module' || text === 'exports') return 'value.module';
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === K.InstanceOfKeyword && p.right === n) return 'value.instanceof';
  return /^[A-Z]/.test(text) ? 'value.class' : 'value.ref';
}
function punctuationRole(n: ts.Node, base: string): string {
  const p = n.parent, g = p?.parent;
  switch (n.kind) {
    case K.LessThanToken: case K.GreaterThanToken: case K.LessThanSlashToken: case K.SlashToken:
      return isTag(p) ? 'bracket.tag' : base === 'compare' || n.kind === K.SlashToken ? base : 'bracket.type';
    case K.EqualsGreaterThanToken: return 'operator.arrow';
    case K.AsteriskToken: return ts.isBinaryExpression(p) ? 'operator' : 'operator.star';
    case K.AtToken: return 'punctuation.decorator';
    case K.ColonToken: return ts.isPropertyAssignment(p) ? 'punctuation.key' : 'punctuation.operator';
    case K.DotToken: { let q = p; while (ts.isPropertyAccessExpression(q)) q = q.parent; return isTag(q) ? 'punctuation.tag-name' : base; }
    case K.DotDotDotToken: return 'punctuation.operator';
    case K.OpenBracketToken: case K.CloseBracketToken: return ts.isComputedPropertyName(p) ? 'punctuation.key' : ts.isArrayTypeNode(p) ? 'punctuation.operator' : base;
    case K.OpenBraceToken: case K.CloseBraceToken: return ts.isJsxExpression(p) || ts.isJsxSpreadAttribute(p) ? 'bracket.jsx-hole' : base;
    case K.EqualsToken: return ts.isJsxAttribute(p) || ts.isJsxAttribute(g) ? 'operator' : base;
    default: return base;
  }
}

function tsRoles(sf: ts.SourceFile, text: string, kind: ts.ScriptKind): RoleToken[] {
  const leaf = new Map<number, ts.Node>();
  const visit = (n: ts.Node): void => {
    if (n.kind >= K.FirstJSDocNode && n.kind <= K.LastJSDocNode) return;
    const kids = n.getChildren(sf);
    if (kids.length) kids.forEach(visit); else leaf.set(n.getStart(sf), n);
  };
  visit(sf);
  const out: RoleToken[] = [];
  // What stands between two tokens is white space and comments.
  const comments = (from: number, to: number): void => {
    for (let p = from; p < to;) {
      let end = 0, parent = '';
      if (text.startsWith('//', p) || (p === 0 && text.startsWith('#!'))) { end = text.indexOf('\n', p); if (end < 0) end = to; parent = 'line'; }
      else if (text.startsWith('/*', p)) { end = text.indexOf('*/', p + 2) + 2; parent = text.startsWith('/**', p) ? 'doc' : 'block'; }
      if (!parent) { p++; continue; }
      end = Math.min(end, to);
      for (const [a, e] of parent === 'doc' ? docDefaults(text, p, end) : []) { out.push({ start: p, end: a, role: 'comment', parent }, { start: a, end: e, role: 'comment.code', parent }); p = e; }
      out.push({ start: p, end, role: 'comment', parent });
      p = end;
    }
  };
  let prev = 0;
  for (const t of oracle(text, kind)) {
    if (t.role === 'comment') continue;
    const n = leaf.get(t.start);
    if (!n) throw new Error(`no node for the token at ${t.start}`);
    comments(prev, t.start); prev = t.end;
    const add = (start: number, end: number, role: string): void => { if (end > start) out.push({ start, end, role, parent: t.parentKind, node: n }); };
    const base = SAME[t.role];
    if (base === undefined) throw new Error(`role ${t.role} has no row`);
    if (n.kind === K.JsxText || n.kind === K.JsxTextAllWhiteSpaces) withEntities(text, t.start, t.end, 'jsx.text', add);
    // a template literal's pieces hold the marks of its holes
    else if (n.kind === K.TemplateHead) { add(t.start, t.end - 2, 'template'); add(t.end - 2, t.end, 'bracket.hole'); }
    else if (n.kind === K.TemplateMiddle) { add(t.start, t.start + 1, 'bracket.hole'); add(t.start + 1, t.end - 2, 'template'); add(t.end - 2, t.end, 'bracket.hole'); }
    else if (n.kind === K.TemplateTail) { add(t.start, t.start + 1, 'bracket.hole'); add(t.start + 1, t.end, 'template'); }
    else if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) add(t.start, t.end, nameRole(n, base));
    else if (n.kind === K.ThisKeyword || n.kind === K.ThisType) add(t.start, t.end, isTag(n.parent) || isTag(n.parent.parent) ? 'this.super' : n.kind === K.ThisType || ts.isThisTypeNode(n.parent) ? 'type.this' : ts.isTypeQueryNode(n.parent) ? 'type.this' : 'this.super');
    else if (n.kind === K.UndefinedKeyword || (base === 'constant.builtin' && ts.isLiteralTypeNode(n.parent))) add(t.start, t.end, 'constant.type');
    else add(t.start, t.end, t.cat === 'punct' ? punctuationRole(n, base) : base === 'keyword' ? keywordRole(n) : base);
  }
  comments(prev, text.length);
  return out;
}
/** The default values of a doc comment: `value` in `@param {T} [name=value]`, up to the `]` that closes it on its line. */
function docDefaults(text: string, start: number, end: number): [start: number, end: number][] {
  const out: [number, number][] = [], comment = text.slice(start, end);
  for (const m of comment.matchAll(/@\w+[ \t]+(?:\{(?:[^{}\n]|\{[^{}\n]*\})*\}[ \t]*)?\[[ \t]*[\w$.[\]]+[ \t]*=[ \t]*(?=[^\s\]])/g)) {
    const from = m.index + m[0].length;
    for (let p = from, depth = 0, quote = ''; p < comment.length && comment[p] !== '\n'; p++) {
      const c = comment[p]!;
      if (quote) { if (c === quote) quote = ''; }
      else if (/["'`]/.test(c)) quote = c;
      else if (/[[({]/.test(c)) depth++;
      else if (/[\])}]/.test(c) && depth-- === 0) { out.push([start + from, start + p]); break; }
    }
  }
  return out;
}
function withEntities(text: string, start: number, end: number, role: string, add: (start: number, end: number, role: string) => void): void {
  let q = start;
  for (const m of text.slice(start, end).matchAll(/&(#\d+|#[xX][\da-fA-F]+|\w+);/g)) { const a = start + m.index; add(q, a, role); q = a + m[0].length; add(a, a + 1, 'entity.mark'); add(a + 1, q - 1, 'entity'); add(q - 1, q, 'entity.mark'); }
  add(q, end, role);
}

// ── HTML (parse5) ────────────────────────────────────────────────────────────────────────────
// Where a `<` can be text: an element whose content is no markup.
const RAW_TEXT = new Set(['title', 'textarea', 'iframe', 'noembed', 'noframes', 'noscript', 'xmp', 'plaintext']);
const HTML_TAG = /<\/?[A-Za-z](?:"[^"]*"|'[^']*'|[^>"'])*>|<!--[\s\S]*?-->|<[!?/][^>]*>/g;
/** The pieces of a text node's span that are text. The tree builder drops tags that close or open nothing (`</li>` alone,
 *  a second `<!DOCTYPE>`) and moves text over tags, and parse5 then gives the text on both sides of a tag as one span with the tag in it. */
function* textPieces(text: string, start: number, end: number, parent: string): Iterable<[number, number]> {
  // the offset parse5 gives a text that begins with a character reference is that of the reference's end
  const ref = /&(?:#\d+|#[xX][\da-fA-F]+|\w+)$/.exec(text.slice(Math.max(0, start - 40), start));
  if (ref && text[start] === ';') start -= ref[0].length;
  let q = start;
  if (!RAW_TEXT.has(parent)) for (const m of text.slice(start, end).matchAll(HTML_TAG)) { yield [q, start + m.index]; q = start + m.index + m[0].length; }
  yield [q, end];
}
function htmlRoles(text: string): RoleToken[] {
  const out: RoleToken[] = [];
  const tag = (loc: any, name: string, open: number): void => {
    const a = loc.startOffset, e = loc.endOffset, parent = open === 1 ? 'open' : 'close';
    out.push({ start: a, end: a + open, role: 'bracket.tag', parent }, { start: a + open, end: a + open + name.length, role: 'html.tag', parent }, { start: e - 1, end: e, role: 'bracket.tag', parent });
  };
  const visit = (n: any): void => {
    const loc = n.sourceCodeLocation, parent = n.parentNode?.tagName ?? '';
    if (loc && n.nodeName === '#comment') out.push({ start: loc.startOffset, end: loc.endOffset, role: 'comment', parent });
    else if (loc && n.nodeName === '#text') {
      const embedded = parent === 'script' ? 'html.script' : parent === 'style' ? 'html.style' : undefined;
      if (embedded) out.push({ start: loc.startOffset, end: loc.endOffset, role: embedded, parent });
      else for (const [from, to] of textPieces(text, loc.startOffset, loc.endOffset, parent)) withEntities(text, from, to, 'text', (start, end, role) => { if (end > start) out.push({ start, end, role, parent }); });
    } else if (loc && n.tagName) {
      if (loc.startTag) {
        tag(loc.startTag, n.tagName, 1);
        for (const [name, al] of Object.entries<any>(loc.startTag.attrs ?? {})) {
          out.push({ start: al.startOffset, end: al.startOffset + name.length, role: 'html.attribute', parent: n.tagName });
          const eq = text.slice(al.startOffset, al.endOffset).indexOf('=', name.length);
          if (eq < 0) continue;
          let v = al.startOffset + eq + 1; while (/\s/.test(text[v]!)) v++;
          out.push({ start: v, end: al.endOffset, role: /^on/i.test(name) ? 'attribute.script' : name === 'style' ? 'attribute.style' : 'string', parent: n.tagName });
        }
      }
      if (loc.endTag) tag(loc.endTag, n.tagName, 2);
    }
    for (const c of n.childNodes ?? []) visit(c);
    if (n.content) visit(n.content);
  };
  visit(parseHtml(text, { sourceCodeLocationInfo: true }));
  // text the tree builder moved can overlap other nodes: document order, the first one kept
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  let end = 0;
  return out.filter((t) => t.start >= end && t.end > t.start && (end = t.end, true));
}

// ── YAML (the `yaml` package) ────────────────────────────────────────────────────────────────
const YAML: Record<string, string> = {
  comment: 'comment', 'doc.marker': 'yaml.document', directive: 'yaml.directive', anchor: 'yaml.anchor', alias: 'yaml.alias', 'tag.type': 'yaml.tag', 'flow.punct': 'yaml.punctuation',
  'block.indicator': 'yaml.block', 'lit.string': 'string', 'lit.number': 'number', 'constant.builtin': 'constant.builtin', 'tag.name': 'yaml.key', escape: 'escape',
};
function yamlRoles(text: string): RoleToken[] {
  const tokens = yamlOracle(text), escapes = tokens.filter((t) => t.role === 'escape'), out: RoleToken[] = [];
  // the one escape of a string in single quotes, `''`: the oracle does not name it
  for (const t of tokens) if (t.role === 'lit.string' && text[t.start] === "'") for (const m of text.slice(t.start + 1, t.end - 1).matchAll(/''/g)) escapes.push({ ...t, role: 'escape', start: t.start + 1 + m.index, end: t.start + 3 + m.index });
  for (const t of tokens) {
    const role = t.role === 'tag.name' && /["']/.test(text[t.start]!) ? 'yaml.key.quoted' : t.role === 'lit.string' && text[t.start] !== '"' ? 'yaml.text' : YAML[t.role];
    if (role === undefined) throw new Error(`role ${t.role} has no row`);
    let q = t.start;                                                                       // an escape is cut out of the scalar that holds it
    if (role !== 'escape') for (const e of escapes) if (e.start >= t.start && e.end <= t.end) { if (e.start > q) out.push({ start: q, end: e.start, role, parent: '' }); q = e.end; }
    if (t.end > q) out.push({ start: q, end: t.end, role, parent: '' });
  }
  for (const e of escapes) if (!tokens.includes(e)) out.push({ start: e.start, end: e.end, role: 'escape', parent: '' });
  return out.sort((a, b) => a.start - b.start);
}

/** `sf`: the official parser's tree, for a language that has statements. */
export interface Parsed { roles: RoleToken[]; sf?: ts.SourceFile }
// A page or a manifest that a program fills in first is written in the template's language: no parser of HTML or YAML says
// what its tokens are. A `{{ name }}` inside HTML text or a YAML string is text to both, and stays.
const isHtmlTemplate = (text: string): boolean => /^---\r?\n|<\?(?:php|=)|<%|\{%/.test(text);
/** `a: {{ b }}` parses as YAML, as a mapping whose key is a mapping: nobody writes that and means it. */
function isYamlTemplate(root: unknown): boolean {
  let found = false;
  visit(root as Node, { Map: (_, map) => { const key = map.items[0]?.key; if (map.flow && isMap(key) && key.flow && key.range![0] === map.range![0] + 1) { found = true; return visit.BREAK; } } });
  return found;
}
/** The roles of a file's tokens; undefined when it is a template or the official parser rejects it: then nobody can say who is right. */
export function parseRoles(lang: Lang, text: string): Parsed | undefined {
  if (lang === 'html') return isHtmlTemplate(text) ? undefined : { roles: htmlRoles(text) };
  if (lang === 'yaml') {
    const docs = parseAllDocuments(text);
    return docs.every((d) => d.errors.length === 0 && !isYamlTemplate(d.contents)) ? { roles: yamlRoles(text) } : undefined;
  }
  const sf = ts.createSourceFile(`x.${lang}`, text, ts.ScriptTarget.Latest, true, KIND[lang]);
  if ((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length) return undefined;
  return { roles: tsRoles(sf, text, KIND[lang]), sf };
}
