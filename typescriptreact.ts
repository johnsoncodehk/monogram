// TypeScriptReact (`.tsx`) — TypeScript + JSX.
//
// The whole dialect is the JSX delta applied to the conformance-proven TypeScript
// grammar: typescriptreact reuses typescript.ts's rules verbatim (by name, via the
// built grammar) and adds the JSX layer. See jsx.ts, which owns the
// layer, for why it post-processes the built grammar.
// Scope name `source.tsx` matches VS Code's official TypeScriptReact grammar.
import typescript from './typescript.ts';
import { codeTokenTypes } from './javascript.ts';
import { withJsx } from './jsx.ts';

export default withJsx(typescript, { name: 'typescriptreact', scopeName: 'source.tsx', spreadOperand: 'Expression', manifest: {
  extensions: ['.tsx'],
  embeddedLanguages: { 'meta.tag.tsx': 'jsx-tags', 'meta.tag.attributes.tsx': 'typescriptreact', 'meta.embedded.expression.tsx': 'typescriptreact' },
  unbalancedBracketScopes: ['keyword.operator.relational', 'storage.type.function.arrow', 'keyword.operator.bitwise.shift', 'keyword.operator.assignment', 'punctuation.definition.tag'],
  tokenTypes: codeTokenTypes,
} });
