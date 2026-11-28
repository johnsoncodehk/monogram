// The highlighters' ROLES, defined once: what a token is (`tokenRole`), named in TextMate's scope
// convention, and each engine's name for a role: TextMate uses the role as is, Monarch maps it with
// `scopeToMonarch`, tree-sitter with `scopeToCapture` / `tokenCapture`. Every highlighter reads the
// role from here; an engine difference lives only in its mapping function.
import type { TokenDecl } from '../grammar/types.ts';
import { tokenPatternBlockDelimiters, tokenPatternLiteralPrefix, tokenPatternStartsWithDecimal, tokenPatternStringDelimiters } from '../grammar/token-pattern.ts';

// ── TextMate ──

/**
 * Derive a TextMate-conventional suffix for line comment scope based on the
 * literal prefix of the regex pattern.  E.g., `//` → `double-slash`,
 * `#` → `number-sign`.
 *
 * Uses a universal character-name mapping (not language-specific).
 */
export function lineCommentScopeSuffix(prefix: string | undefined): string {
  if (!prefix) return '';
  const charName: Record<string, string> = {
    '/': 'slash', '#': 'number-sign', '-': 'dash', ';': 'semicolon',
    '%': 'percentage', '!': 'bang', "'": 'apostrophe', '*': 'asterisk',
  };
  const parts = [...prefix].map(ch => charName[ch] || ch);
  if (parts.length === 2 && parts[0] === parts[1]) {
    return `.double-${parts[0]}`;
  }
  return `.${parts.join('-')}`;
}

/** The TextMate scope of a string quoted by `delim`: `"` double, `'` single; null for any other
 *  delimiter (each caller says what such a string takes). The one place this convention lives. */
export function quoteScope(delim: string): string | null {
  return delim === '"' ? 'string.quoted.double' : delim === "'" ? 'string.quoted.single' : null;
}

/**
 * THE role of a declared token: one definition read by every highlighter (TextMate as is, Monarch
 * through `scopeToMonarch`, tree-sitter through `tokenCapture`) and, planned, by the direct path.
 * A role is named in TextMate's scope convention (without the language suffix); each engine maps
 * it to its own vocabulary in its one mapping function. In order: the token's `@scope`; a skip
 * token is a comment (block when its pattern has open / close delimiters, else a line comment
 * named by its prefix); a `regex` token is `string.regexp`; a `[0-9]`/`\d`-leading token is
 * `constant.numeric.decimal`; a quoted token is the string of its first quote (`"`, `'`, then
 * the template backtick); a token with the `string` hint and no such quote is `string.quoted`;
 * anything else is `variable.other` (the unclassified role).
 * Numbers: the TextMate `.decimal`/`.hex`/`.octal`/`.binary` axis names the BASE, not int-vs-float:
 * one base-10 token matching `1`, `1.5` and `1e3` alike is `constant.numeric.decimal` (named bases
 * get theirs from `@scope`), and Monarch's name for it is plain `number`, not `number.float`.
 * `explicitScope: false` asks what the pattern alone says (the `@scope` ignored).
 */
export function tokenRole(token: TokenDecl, opts?: { explicitScope?: boolean }): { scope: string; isBlock?: boolean } {
  const useExplicitScope = opts?.explicitScope ?? true;
  const commentLike = token.flags.includes('skip') || token.scope?.startsWith('comment.');
  const isBlock = commentLike && !!tokenPatternBlockDelimiters(token);
  if (useExplicitScope && token.scope) return { scope: token.scope, isBlock: isBlock || undefined };
  if (token.flags.includes('skip')) {
    if (isBlock) return { scope: 'comment.block', isBlock: true };
    return { scope: `comment.line${lineCommentScopeSuffix(tokenPatternLiteralPrefix(token))}` };
  }
  if (token.flags.includes('regex')) return { scope: 'string.regexp' };
  if (tokenPatternStartsWithDecimal(token)) return { scope: 'constant.numeric.decimal' };
  const delimiters = tokenPatternStringDelimiters(token);
  for (const q of ['"', "'"]) if (delimiters.includes(q)) return { scope: quoteScope(q)! };
  if (delimiters.includes('`')) return { scope: 'string.quoted.other.template' };
  if (token.string) return { scope: 'string.quoted' };
  return { scope: UNCLASSIFIED_ROLE };
}

/** The role of a token no rule of `tokenRole` classifies (an identifier, a layout token). */
export const UNCLASSIFIED_ROLE = 'variable.other';

// ── Monarch ──

// ── TextMate-scope → Monarch-token mapping ──
//
// gen-textmate already INFERS a TextMate scope for every construct. Monarch uses a
// flatter, theme-oriented vocabulary (keyword, type.identifier, number.hex,
// delimiter.*, …). We map the inferred TM scope to its closest Monarch token so
// BOTH highlighters agree on roles while each speaks its engine's idiom. Driven
// by scope PREFIXES — language-agnostic.
export function scopeToMonarch(scope: string): string {
  // A space-separated scope is `ancestor… leaf`; a single Monarch token wants the LEAF (the
  // semantic type), not the string ancestor that only supplies the TextMate chain.
  if (scope.includes(' ')) scope = scope.slice(scope.lastIndexOf(' ') + 1);
  if (scope.startsWith('comment')) return 'comment';
  if (scope.startsWith('string.regexp')) return 'regexp';
  if (scope.startsWith('string')) return 'string';
  if (scope.startsWith('constant.numeric')) {
    const kind = scope.slice('constant.numeric.'.length);
    const map: Record<string, string> = {
      hex: 'number.hex', octal: 'number.octal', binary: 'number.binary',
      float: 'number.float', integer: 'number', bigint: 'number',
    };
    return map[kind] ?? 'number';
  }
  if (scope.startsWith('constant.language')) return 'keyword';      // true/false/null
  if (scope.startsWith('variable.language')) return 'keyword';      // this/super
  if (scope.startsWith('constant')) return 'constant';
  if (scope.startsWith('storage.type.function.arrow')) return 'operator';
  if (scope.startsWith('storage')) return 'keyword';
  if (scope.startsWith('keyword.operator')) return 'operator';
  if (scope.startsWith('keyword')) return 'keyword';
  if (scope.startsWith('entity.other.document')) return 'delimiter';  // YAML --- / ... markers
  if (scope.startsWith('entity.name.function.decorator')) return 'annotation';
  if (scope.startsWith('entity.name.function')) return 'identifier';
  if (scope.startsWith('entity.name.type')) return 'type.identifier';
  if (scope.startsWith('entity')) return 'identifier';
  if (scope.startsWith('support.type')) return 'keyword';          // primitive types
  if (scope.startsWith('support.class')) return 'type.identifier'; // built-in classes
  if (scope.startsWith('support.variable')) return 'variable';
  if (scope.startsWith('support')) return 'identifier';
  if (scope.startsWith('punctuation.bracket')) {
    if (scope.includes('round')) return 'delimiter.parenthesis';
    if (scope.includes('curly')) return 'delimiter.bracket';
    if (scope.includes('square')) return 'delimiter.square';
    if (scope.includes('angle')) return 'delimiter.angle';
    return 'delimiter.bracket';
  }
  if (scope.startsWith('punctuation')) return 'delimiter';
  if (scope.startsWith('variable')) return 'variable';
  return 'identifier';
}

// ── tree-sitter ──

/**
 * Map a TextMate scope (the same scopes the DSL `scopes` section uses, and the
 * same ones gen-textmate.ts infers) to a tree-sitter highlight capture name.
 * Falls back conservatively. Language-agnostic: keyed on scope PREFIX families,
 * not on specific keywords.
 */
export function scopeToCapture(scope: string): string | null {
  // A space-separated scope is `ancestor… leaf` (e.g. `string.unquoted constant.numeric` for a
  // plain scalar that resolves to a number); a single tree-sitter capture wants the LEAF — the
  // semantic type — not the string ancestor that only supplies context for the TextMate chain.
  if (scope.includes(' ')) scope = scope.slice(scope.lastIndexOf(' ') + 1);
  // Ordered most-specific-first.
  const table: [string, string][] = [
    ['comment.block.documentation', '@comment.documentation'],
    ['comment', '@comment'],
    ['constant.numeric', '@number'],
    ['constant.language.boolean', '@constant.builtin'],
    ['constant.language', '@constant.builtin'],
    ['constant.character.escape', '@string.escape'],
    ['constant.other', '@constant'],
    ['string.regexp', '@string.regexp'],
    ['string', '@string'],
    ['entity.name.function.decorator', '@function.macro'],
    ['entity.name.function', '@function'],
    ['entity.name.type', '@type'],
    ['entity.name', '@constructor'],
    ['entity.other.attribute-name', '@attribute'],
    ['entity.other.document', '@punctuation.delimiter'],  // YAML --- / ... markers
    ['entity.other.property', '@property'],
    ['support.type.primitive', '@type.builtin'],
    ['support.type', '@type.builtin'],
    ['support.class', '@type'],
    ['support.variable.property', '@property.builtin'],
    ['support.variable', '@variable.builtin'],
    ['support.function', '@function.builtin'],
    ['variable.language', '@variable.builtin'],
    ['variable.parameter', '@variable.parameter'],
    ['variable.other.property', '@property'],
    ['variable.object.property', '@property'],
    ['variable.other', '@variable'],
    ['variable', '@variable'],
    ['storage.type.function.arrow', '@keyword.function'],
    ['storage.type.function', '@keyword.function'],
    ['storage.type', '@keyword'],
    ['storage.modifier', '@keyword'],
    ['keyword.control.import', '@keyword.import'],
    ['keyword.control.conditional', '@keyword.conditional'],
    ['keyword.control.loop', '@keyword.repeat'],
    ['keyword.control.flow', '@keyword.return'],
    ['keyword.control.trycatch', '@keyword.exception'],
    ['keyword.control', '@keyword'],
    ['keyword.operator.expression', '@keyword.operator'],
    ['keyword.operator', '@operator'],
    ['keyword.other', '@keyword'],
    ['keyword', '@keyword'],
    ['punctuation.terminator', '@punctuation.delimiter'],
    ['punctuation.separator', '@punctuation.delimiter'],
    ['punctuation.accessor', '@punctuation.delimiter'],
    ['punctuation.bracket', '@punctuation.bracket'],
    ['punctuation', '@punctuation.delimiter'],
  ];
  for (const [prefix, cap] of table) {
    if (scope === prefix || scope.startsWith(prefix + '.')) return cap;
  }
  return null;
}

/**
 * A token's tree-sitter capture: its role (`tokenRole`) in tree-sitter's vocabulary. An
 * unclassified token gets none (tree-sitter captures identifiers by position, not by kind).
 */
export function tokenCapture(token: TokenDecl): string | null {
  const { scope } = tokenRole(token);
  if (scope === UNCLASSIFIED_ROLE && !token.scope) return null;
  return scopeToCapture(scope);
}
