// JavaScriptReact (`.jsx`) — JavaScript + JSX: the JavaScript grammar with the JSX layer (jsx.ts).
import javascript from './javascript.ts';
import { withJsx } from './jsx.ts';

// The `.jsx` grammar: the JavaScript base + the JSX layer.
export default withJsx(javascript, { name: 'javascriptreact', scopeName: 'source.js.jsx', spreadOperand: 'Expr', manifest: {
  extensions: ['.jsx'],
  embeddedLanguages: { 'meta.tag.js.jsx': 'jsx-tags', 'meta.embedded.expression.js.jsx': 'javascriptreact' },
  unbalancedBracketScopes: ['keyword.operator.relational', 'storage.type.function.arrow', 'keyword.operator.bitwise.shift', 'keyword.operator.assignment', 'punctuation.definition.tag'],
} });
