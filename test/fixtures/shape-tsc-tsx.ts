// tsc's AST of TSX, over typescriptreact.ts: the shape of TypeScript (shape-v2-tsc-expr.ts) without the arm that grammar does not
// have (`<T>x`), and the elements. The gate test/shape-typed-tsc.ts holds it against tsc.
import { absent, branch, c, child, cook, defineShape, fold, iff, list, literal, match, node, present, text, v, type ShapeSpec, type Term } from '../../src/shape.ts';
import typescriptreact from '../../typescriptreact.ts';
import { tscExprShape } from './shape-v2-tsc-expr.ts';

/** A JSXIdentifier: `Foo`, or `data-id`, one Identifier over the tokens the grammar reads it in (`more`: what follows a hyphen). */
const plain = (name: string): Term => node('Identifier', { text: cook('identifierName', name) }, { from: name, to: name });
const hyphenated = (name: string, more: string): Term => node('Identifier', { text: text(name, more) }, { from: name, to: more });
const nameOf = (name: string, more: string): Term => iff(present(more), hyphenated(name, more), plain(name));
/** The name of a tag or an attribute (`nameThen` in jsx.ts): its first word, alone `alone`, and what may follow it. */
const named = (alone: Term, rest: (first: Term, word: Term) => Record<string, Term>): Term => iff(present('tail'), branch('tail', {
  hyphens: iff(present('rest'), branch('rest', rest(hyphenated('name', 'more'), hyphenated('name', 'more'))), hyphenated('name', 'more')),
  rest: branch('rest', rest(alone, plain('name'))),
}), alone);
/** `ns:name`. */
const namespacedName = (first: Term, to: string): Term => node('JsxNamespacedName', { namespace: first, name: nameOf('local', 'localMore') }, { from: 'name', to });
const namespaced = (first: Term): Term => iff(present('localMore'), namespacedName(first, 'localMore'), namespacedName(first, 'local'));
/** `.b` after what stands before it. (`.b-c` is a name in the JSX specification; tsc rejects it, so no tree says how it is built.) */
const memberTo = (to: string): Term => node('PropertyAccessExpression', { expression: v('acc'), name: nameOf('member', 'memberMore') }, { from: 'acc', to });
const member = (first: Term): Term => fold('member', first, 'acc', iff(present('memberMore'), memberTo('memberMore'), memberTo('member')));
/** `this` alone, or before a `.`, is the keyword (before a `:` it is a name). */
const tagWord = match(text('name'), { this: node('ThisKeyword', {}, { from: 'name', to: 'name' }) }, plain('name'));

/** The attributes, a node of their own: without any it is empty, where the token before them ends. */
const attributes = iff(present('attribute'), node('JsxAttributes', { properties: child('attribute') }, { from: 'attribute', to: 'attribute' }),
  iff(present('typeArguments'), branch('typeArguments', { list: node('JsxAttributes', { properties: list() }, { after: literal('>') }) }), node('JsxAttributes', { properties: list() }, { after: 'name' })));
const tag = { tagName: child('name'), typeArguments: iff(present('typeArguments'), branch('typeArguments', { list: child('type') }), absent), attributes };
const expression = node('JsxExpression', { expression: child('expression') });

const ELEMENTS: ShapeSpec['rules'] = {
  JSXTagName: {
    name: named(tagWord, (first, word) => ({ namespaced: namespaced(word), member: member(first) })),
  },
  JSXAttrValue: {
    string: node('StringLiteral', { text: cook('stringBody', 'string'), hasExtendedUnicodeEscape: c(false) }),   // no escapes in it
    expression,
    element: child('element'),
  },
  JSXAttr: {
    spread: node('JsxSpreadAttribute', { expression: child('expression') }),
    attribute: node('JsxAttribute', { name: named(plain('name'), (first) => ({ namespaced: namespaced(first) })), initializer: child('value') }),
  },
  JSXContainer: {
    container: iff(present('content'), branch('content', {
      spread: node('JsxExpression', { dotDotDotToken: node('DotDotDotToken', {}, { from: literal('...'), to: literal('...') }), expression: child('expression') }),
      expression,
    }), node('JsxExpression', {})),
  },
  JSXChild: {
    element: child('element'),
    container: child('container'),
    text: node('JsxText', { text: text('text'), containsOnlyTriviaWhiteSpaces: cook('tsJsxBlankText', 'text') }),
  },
  JSXElement: {
    selfClosing: node('JsxSelfClosingElement', tag),
    element: node('JsxElement', {
      openingElement: node('JsxOpeningElement', tag, { from: literal('<'), to: literal('>', 1, 2) }),
      children: child('child'),
      closingElement: node('JsxClosingElement', { tagName: child('closingName') }, { from: 'jSXClose', to: literal('>', 2, 2) }),
    }),
    fragment: node('JsxFragment', {
      openingFragment: node('JsxOpeningFragment', {}, { from: literal('<'), to: literal('>', 1, 2) }),
      children: child('child'),
      closingFragment: node('JsxClosingFragment', {}, { from: 'jSXClose', to: literal('>', 2, 2) }),
    }),
  },
};

const { lt: _assertion, ...Expr } = tscExprShape.spec.rules.Expr!;
export default defineShape(typescriptreact, { ...tscExprShape.spec, name: 'tsc-tsx', rules: { ...tscExprShape.spec.rules, Expr: { ...Expr, jSXElement: child('jSXElement') }, ...ELEMENTS } });
