// JavaScriptReact (`.jsx`) — JavaScript + JSX: the JavaScript grammar with the JSX layer (jsx.ts).
import javascript, { codeTokenTypes } from './javascript.ts';
import { withJsx } from './jsx.ts';

// Annex B's HTML-like comments, the tokens of one goal, stay out (`<!--` is refused in a `.jsx` script): asked at every `<`, they cost a parse of JSX
// up to 0.2 % more instructions (docs/TEST262.md).
const base = { ...javascript, tokens: javascript.tokens.filter((t) => t.when === undefined) };
// The `.jsx` grammar: the JavaScript base + the JSX layer.
export default withJsx(base, { name: 'javascriptreact', scopeName: 'source.js.jsx', spreadOperand: 'Expr', manifest: {
  extensions: ['.jsx'],
  embeddedLanguages: { 'meta.tag.js.jsx': 'jsx-tags', 'meta.tag.attributes.js.jsx': 'javascriptreact', 'meta.embedded.expression.js.jsx': 'javascriptreact' },
  unbalancedBracketScopes: ['keyword.operator.relational', 'storage.type.function.arrow', 'keyword.operator.bitwise.shift', 'keyword.operator.assignment', 'punctuation.definition.tag'],
  tokenTypes: codeTokenTypes,
} });
