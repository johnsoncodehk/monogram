// The highlighters' ROLES, defined once: what a token is (`tokenRole`), named in TextMate's scope
// convention, and each engine's name for a role: TextMate uses the role as is, Monarch maps it with
// `scopeToMonarch`, tree-sitter with `scopeToCapture` / `tokenCapture`. Every highlighter reads the
// role from here; an engine difference lives only in its mapping function.
import type { ContextualScope, Grammar, RuleExpr, TokenDecl } from '../grammar/types.ts';
import { contextFreeView, isKeywordLiteral, isZeroWidthMarker } from '../grammar/grammar-utils.ts';
import { hasMarker } from '../grammar/grammar-analysis.ts';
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

/** The role of a template hole's delimiters (`${`, `}`): the text between them is the hole's own. */
export const TEMPLATE_HOLE_ROLE = 'punctuation.definition.template-expression';

/** The role of text no token of the grammar begins with (a total parse skips it as an error). */
export const INVALID_ROLE = 'invalid.illegal';

/**
 * THE role of a literal the grammar's rules or operator table place (a keyword, an operator, a
 * punctuator), context-free: its first `scopes` entry; else a word is `keyword.other`, an operator
 * of the precedence table `keyword.operator`, anything else `punctuation`.
 */
export function literalRole(grammar: Grammar, lit: string): string {
  const scope = grammar.scopeOverrides.get(lit)?.[0];
  if (scope) return scope;
  if (isKeywordLiteral(lit)) return 'keyword.other';
  if (grammar.precs.some(l => l.operators.some(o => o.value === lit))) return 'keyword.operator';
  return 'punctuation';
}

/** The refusal a highlighter records for a `contextualScopes` entry it does not render (the leaf: a
 *  token's name, a literal quoted), with the reason in its engine's terms. One spelling for every
 *  back end, so the agreement record and the CLI name an entry the same way. */
export function contextualScopeRefusal(entry: ContextualScope, reason: string): { construct: string; reason: string } {
  const leaf = 'literal' in entry ? JSON.stringify(entry.literal) : entry.token;
  return { construct: `contextualScopes ${leaf} within ${entry.within.join(', ')}`, reason };
}

/**
 * The identifier NAMES the grammar's `scopes` give a role by text (a builtin or global the runtime
 * provides: a `support.*` scope; a `constant.language*` word that is no reserved word, such as
 * JavaScript's `undefined`), in `scopes` order. Type-ness is positional (the type-reference rule),
 * so a name whose role is a type's is none. `reserved`: the words that are never an identifier.
 */
export function identifierNameHints(grammar: Grammar, reserved: ReadonlySet<string>): { lit: string; role: string }[] {
  const out: { lit: string; role: string }[] = [];
  for (const [lit, scopes] of grammar.scopeOverrides) {
    if (propertyOverrideName(lit) !== null) continue; // a property name (`.length`): read after a member access
    const role = scopes.find(s => s === 'support' || s.startsWith('support.') || ((s === 'constant.language' || s.startsWith('constant.language.')) && !reserved.has(lit)));
    const cap = role && scopeToCapture(role);
    if (role && cap && cap !== '@type' && cap !== '@type.builtin') out.push({ lit, role });
  }
  return out;
}

/** The property name that a `scopes` key `.name` gives its role after a member access (`.length`
 *  → `length`), or null: a key that is no `.` before a word is a literal (`.`, `...`). The one
 *  place this convention is read. */
export function propertyOverrideName(key: string): string | null {
  return key.length > 1 && key[0] === '.' && isKeywordLiteral(key.slice(1)) ? key.slice(1) : null;
}

/** The scope of an operator that is a word: `typeof`, `in`, and `new`, which VS Code names apart. */
export const isWordOperator = (scope: string | undefined): boolean => /^keyword\.operator\.(?:expression|new)(?:\.|$)/.test(scope ?? '');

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
  if (isWordOperator(scope)) return 'keyword';   // Monaco's themes have no colour for `operator`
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
    ['keyword.control.require', '@function.builtin'],   // `import a = require('b')`: a call to tree-sitter's queries, a control keyword to VS Code's grammar
    ['keyword.control', '@keyword'],
    // the literal position roles (positionRules): a type annotation's `:` and a `T[]` keep the
    // separator / bracket captures; type-argument angles are brackets; the conditional's `?` `:`
    ['keyword.operator.type.annotation', '@punctuation.delimiter'],
    ['keyword.operator.type.array', '@punctuation.bracket'],
    ['keyword.operator.ternary', '@keyword.conditional.ternary'],
    ['punctuation.definition.typeparameters', '@punctuation.bracket'],
    ['keyword.operator.expression', '@keyword.operator'],
    ['keyword.operator.new', '@keyword.operator'],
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

// ── Position roles ──

/** A sibling a position rule names: a literal leaf of that text, or a node of that rule. */
export type SiblingSelector = { literal: string } | { rule: string };

/**
 * A role decided by a leaf's PLACE in the tree, as plain data: a tree walker evaluates it directly,
 * tree-sitter renders it as a query (gen-tree-sitter's highlights.scm). A rule selects a leaf whose
 * parent node is of rule `parent`: a literal leaf of text `leaf`, or (no `leaf`) a leaf of the
 * grammar's identifier token. It is narrowed by: `grandparent` (the parent's parent is of that
 * rule), `after` (an EARLIER sibling is that literal or node; not necessarily adjacent), `before` (a
 * LATER sibling is that literal or node), `prev` / `next` (the sibling RIGHT before / after the leaf
 * is that literal or node), `last` (the leaf is its parent's last child), `parentNext` (the sibling
 * right after the PARENT node, in the grandparent, is that literal).
 * The list is in priority order: a later matching rule wins. `kind` names the shape fact that
 * produced it.
 * Name hints (`identifierNameHints`: a builtin or global by its text) name a free VALUE reference:
 * they apply to an identifier no rule places, or whose winning rule is a `reference` one (the
 * identifier is still a reference there: a callee). Any other rule says the identifier is not such
 * a reference (a declared name, a key, a property, a type), so it wins over a hint. In the list the
 * `reference` rules come first, and tree-sitter renders the hints between them and the rest.
 * What tree-sitter cannot render: a rule that names a rule which is no node of ITS tree (a rule
 * gen-tree-sitter inlines or hides) is left out there, since that place does not exist in that
 * tree; its `.` anchor (`prev` / `next` / `last` / `parentNext`) skips anonymous siblings, so there
 * an adjacency holds across a literal between (here it does not), and a `prev` anchored on a
 * sibling kind that occurs earlier in the node too does not match there (measured with
 * web-tree-sitter: `(expr (expr) . ":")` misses the `:` of `a ? b : c`), so the rules above
 * state such a place with `after` instead.
 */
export interface PositionRule {
  kind: 'declaration-name' | 'type-reference' | 'type-parameter' | 'member-key' | 'type-member-key' | 'property-access' | 'binding-key' | 'value-member'
    | 'callee' | 'type-annotation' | 'type-array' | 'type-arguments' | 'conditional' | 'optional-marker';
  leaf?: string;
  parent: string;
  grandparent?: string;
  after?: SiblingSelector;
  before?: SiblingSelector;
  prev?: SiblingSelector;
  next?: SiblingSelector;
  last?: true;
  parentNext?: { literal: string };
  reference?: true;
  role: string;
}

/** The grammar's position rules, derived from rule SHAPES (never a rule name). The identifier
 *  rules need an identifier token; the literal rules do not. */
export function positionRules(grammar: Grammar): PositionRule[] {
  const identTok = grammar.tokens.find(t => t.identifier);
  const typeFlagged = new Set(grammar.rules.filter(r => r.flags.includes('type')).map(r => r.name));
  const exprRule = grammar.rules.find(r => hasMarker(r.body))?.name;
  const out: PositionRule[] = [];
  // a call's callee `f(…)`: the identifier that ends the node a call's `(` follows (the Pratt
  // rule's arm `[$, '(', …]`: a grouping `(` has no operand before it). It is still a reference,
  // so a name hint refines it (`parseInt(…)`); after a property access it is a method (below).
  const call = exprRule !== undefined && identTok !== undefined && hasCallArm(grammar, exprRule);
  if (call) out.push({ kind: 'callee', parent: exprRule, grandparent: exprRule, last: true, parentNext: { literal: '(' }, reference: true, role: 'entity.name.function' });
  if (identTok) identifierRules(grammar, identTok.name, typeFlagged, exprRule, out);
  if (call && hasPropertyAccess(grammar, identTok!.name)) out.push({ kind: 'callee', parent: exprRule!, grandparent: exprRule!, after: { rule: exprRule! }, last: true, parentNext: { literal: '(' }, role: 'entity.name.function' });
  literalRules(grammar, typeFlagged, out);
  return out;
}

/** Does the Pratt rule `expr` have a call arm: its self operand, then `(`? */
function hasCallArm(grammar: Grammar, expr: string): boolean {
  const body = grammar.rules.find(r => r.name === expr)!.body;
  return ruleBranches(body).some(b => {
    const items = b.filter(i => !ZERO_WIDTH.has(i.type));
    return items.length >= 2 && items[0].type === 'ref' && items[0].name === expr && items[1].type === 'literal' && items[1].value === '(';
  });
}

/** Items that read no token (a lookahead, a line or comment test). */
const ZERO_WIDTH = new Set<RuleExpr['type']>(['not', 'sameLine', 'adjacent', 'noCommentBefore', 'noMultilineFlowBefore', 'notLeftLeaf', 'assignTarget']);

/** Every seq's items, zero-width ones dropped, of every rule (not descending into rule refs). */
function eachSeq(body: RuleExpr, f: (items: RuleExpr[]) => void): void {
  const walk = (e: RuleExpr): void => {
    if (e.type === 'seq') { f(e.items.filter(i => !ZERO_WIDTH.has(i.type))); e.items.forEach(walk); }
    else if (e.type === 'alt') e.items.forEach(walk);
    else if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
    else if (e.type === 'sep') walk(e.element);
  };
  walk(body);
}

/** The rule refs that can be the FIRST node an item gives (through groups, alternatives and a
 *  seq's first item), and whether the item can begin with a literal instead. */
function firstRefs(e: RuleExpr): string[] {
  if (e.type === 'ref') return [e.name];
  if (e.type === 'group') return firstRefs(e.body);
  if (e.type === 'alt') return e.items.flatMap(firstRefs);
  if (e.type === 'seq') { const items = e.items.filter(i => !ZERO_WIDTH.has(i.type)); return items.length ? firstRefs(items[0]) : []; }
  return [];
}

/**
 * The roles of LITERAL leaves by place: TypeScript's conventions, each stated as a grammar shape.
 * - type-annotation: a separator literal (no role of its own: `literalRole` is the default
 *   `punctuation`) right before a type rule's node, in a rule that is no type rule (`x: T`, `): T`).
 * - type-array: two adjacent bracket literals (a `punctuation.*` role) in a type rule, an empty
 *   pair (`T[]`).
 * - type-arguments: the `<` … `>` around type parameters or arguments (the windows
 *   `angleTypeWindows` finds): the `<` by the element node right after it (a relational `<` has
 *   an operand there), the `>` by the `<` before it in the same node.
 * - conditional: the two literals of a `A L1 B L2 C` window of three operands (L1 before B and
 *   L2, L2 after L1 and before C), both punctuation
 *   (`a ? b : c`, and `T extends U ? X : Y`, whose `extends` is a word), both separators.
 * - optional-marker: a separator literal that is optional on its own right before what may begin
 *   with a type annotation (`x?: T`, `m?(): T`). An operator there (`x!: T`) keeps its own role.
 */
function literalRules(grammar: Grammar, typeFlagged: Set<string>, out: PositionRule[]): void {
  // a separator: a literal with no role of its own (`literalRole` is the default `punctuation`; a
  // bracket has its `scopes` role, an operator or a keyword its own)
  const punct = (e: RuleExpr | undefined): string | null => e?.type === 'literal' && literalRole(grammar, e.value) === 'punctuation' ? e.value : null;
  const bracket = (e: RuleExpr | undefined): string | null => e?.type === 'literal' && literalRole(grammar, e.value).startsWith('punctuation.') ? e.value : null;
  const typeRef = (e: RuleExpr | undefined): string | null => e ? firstRefs(e).find(n => typeFlagged.has(n)) ?? null : null;
  const operand = (e: RuleExpr | undefined): string | null => { const r = e && firstRefs(e); return r && r.length === 1 && (e!.type === 'ref' || e!.type === 'group') ? r[0] : null; };
  // what may begin with an annotation window (`':' Type`), through optionals and alternatives
  const annotationStart = (e: RuleExpr): boolean => {
    if (e.type === 'quantifier' || e.type === 'group') return annotationStart(e.body);
    if (e.type === 'alt') return e.items.some(annotationStart);
    if (e.type === 'seq') { const items = e.items.filter(i => !ZERO_WIDTH.has(i.type)); return items.length >= 2 && punct(items[0]) !== null && typeRef(items[1]) !== null || (items.length > 0 && items[0].type !== 'literal' && annotationStart(items[0])); }
    return false;
  };
  const annotations: PositionRule[] = [], arrays: PositionRule[] = [], conditionals: PositionRule[] = [], optionals: PositionRule[] = [];
  for (const r of grammar.rules) {
    const isType = typeFlagged.has(r.name);
    eachSeq(r.body, (items) => {
      for (let i = 0; i < items.length; i++) {
        const a = items[i], b = items[i + 1];
        const t = typeRef(b), l = punct(a);
        if (!isType && l !== null && t !== null) annotations.push({ kind: 'type-annotation', leaf: l, parent: r.name, next: { rule: t }, role: 'keyword.operator.type.annotation' });
        const [o, c] = [bracket(a), bracket(b)];
        if (isType && o !== null && c !== null) arrays.push({ kind: 'type-array', leaf: o, parent: r.name, next: { literal: c }, role: 'keyword.operator.type.array' }, { kind: 'type-array', leaf: c, parent: r.name, prev: { literal: o }, role: 'keyword.operator.type.array' });
        if (i + 4 < items.length) {
          const [x, y, z] = [operand(items[i]), operand(items[i + 2]), operand(items[i + 4])];   // A, B, C
          const [c1, c2] = [punct(items[i + 1]), punct(items[i + 3])];
          if (x && y && z && c1 && c2) conditionals.push({ kind: 'conditional', leaf: c1, parent: r.name, next: { rule: y }, before: { literal: c2 }, role: 'keyword.operator.ternary' }, { kind: 'conditional', leaf: c2, parent: r.name, after: { literal: c1 }, next: { rule: z }, role: 'keyword.operator.ternary' });
        }
        const m = a.type === 'quantifier' && a.kind === '?' ? punct(a.body) : null;
        if (m !== null && b !== undefined && annotationStart(b)) optionals.push({ kind: 'optional-marker', leaf: m, parent: r.name, role: 'keyword.operator.optional' });
      }
    });
  }
  const angles: PositionRule[] = [];
  for (const w of angleTypeWindows(grammar)) {
    if (!w.close) continue;
    angles.push({ kind: 'type-arguments', leaf: w.open, parent: w.rule, next: { rule: w.element }, role: 'punctuation.definition.typeparameters.begin' });
    angles.push({ kind: 'type-arguments', leaf: w.close, parent: w.rule, after: { literal: w.open }, role: 'punctuation.definition.typeparameters.end' });
  }
  out.push(...annotations, ...arrays, ...angles, ...conditionals, ...optionals);
}

/** The identifier rules, in priority order. */
function identifierRules(grammar: Grammar, identName: string, typeFlagged: Set<string>, exprRule: string | undefined, out: PositionRule[]): void {
  const tokenNames = new Set(grammar.tokens.map(t => t.name));
  // the name after a declaration keyword: a function or a type name
  for (const d of declarationNames(grammar)) out.push({ kind: 'declaration-name', parent: d.rule, after: { literal: d.keyword }, role: d.role });
  // an identifier inside a `type`-flagged rule's node is a type reference (primitive, user type
  // or a qualified-name part: position decides type-ness, no vocabulary)
  for (const n of typeFlagged) out.push({ kind: 'type-reference', parent: n, role: 'entity.name.type' });
  // type parameters: identifiers inside `< … >` whose rule is not already a type rule
  for (const n of angleTypeRules(grammar)) if (!typeFlagged.has(n)) out.push({ kind: 'type-parameter', parent: n, role: 'entity.name.type' });
  // member-key (property-name) rules
  const propRules = propertyNameRules(grammar, identName, tokenNames);
  for (const n of propRules) out.push({ kind: 'member-key', parent: n, role: 'variable.other.property' });
  // type-object member keys
  for (const n of typeMemberRules(grammar)) out.push({ kind: 'type-member-key', parent: n, role: 'variable.other.property' });
  // property-access tail `obj.prop`: an identifier after an expression inside the expression
  // (the first Pratt rule), when the grammar has `.` access
  if (exprRule && hasPropertyAccess(grammar, identName)) out.push({ kind: 'property-access', parent: exprRule, after: { rule: exprRule }, role: 'variable.other.property' });
  // destructuring rename key `{ key: binding }`: the key, anchored on the element after it
  for (const [n, el] of bindingKeyRules(grammar, identName)) out.push({ kind: 'binding-key', parent: n, before: { rule: el }, role: 'variable.other.property' });
  // enum-like value members: override the member-key role (later, wins)
  for (const [n, nameRule] of valueMemberRules(grammar, propRules)) out.push({ kind: 'value-member', parent: nameRule, grandparent: n, role: UNCLASSIFIED_ROLE });
}

/**
 * Every `<definition-keyword> … <Ident>` adjacency: a keyword literal whose `scopes` entry makes
 * the name after it a function (`storage.type.function*` → `entity.name.function`) or a type
 * (`storage.type.X` → `entity.name.type`), then the identifier ref, possibly after non-keyword
 * literals (`function *`) or a zero-width lookahead (mirrors detectDeclarations' nameIdx scan).
 * `ident` is the ref node itself (tree-sitter wraps it in a `name` field).
 */
export function declarationNames(grammar: Grammar): { rule: string; keyword: string; role: string; ident: RuleExpr }[] {
  const tokenNames = new Set(grammar.tokens.map(t => t.name));
  const identName = grammar.tokens.find(t => t.identifier)?.name;
  const out: { rule: string; keyword: string; role: string; ident: RuleExpr }[] = [];

  function nameRole(keyword: string): string | null {
    const scope = grammar.scopeOverrides.get(keyword)?.[0];
    if (!scope) return null;
    if (scope.startsWith('storage.type.function')) return 'entity.name.function';
    if (scope.startsWith('storage.type.') && scope !== 'storage.type') return 'entity.name.type';
    return null;
  }
  // Does an item carry the identifier token name (possibly the body of an
  // optional like `opt(Ident)`, or like `opt(notReserved, Ident)`: a zero-width lookahead
  // before the identifier, as between the keyword and the name)? Used to locate
  // anonymous-decl name slots.
  function isIdentRef(item: RuleExpr): RuleExpr | null {
    if (item.type === 'ref' && item.name === identName && tokenNames.has(item.name)) return item;
    if (item.type === 'quantifier' || item.type === 'group') return isIdentRef(item.body);
    if (item.type === 'seq') {
      const rest = item.items.filter(i => i.type !== 'not');
      return rest.length === 1 ? isIdentRef(rest[0]) : null;
    }
    return null;
  }
  // Is this item a "skippable" decoration between the keyword and the name —
  // a non-keyword literal (`*`) or an optional/group wrapping one (`opt('*')`)?
  function isSkippableModifier(item: RuleExpr): boolean {
    // An item with no width between the keyword and the name does not separate them: a lookahead (type
    // alias), a line-break test (`interface` + `sameLine` + name), or a group a consumer renders as nothing
    // (`treeSitterRelax(sameLine, [])`). Otherwise such a test would hide the declaration's name.
    if (isZeroWidthMarker(item.type)) return true;
    if (item.type === 'group') {
      const r = item.treeSitterRelaxed ?? item.body;
      if (isZeroWidthMarker(r.type) || (r.type === 'seq' && r.items.length === 0)) return true;
    }
    if (item.type === 'literal') return !isKeywordLiteral(item.value);
    if (item.type === 'quantifier' || item.type === 'group') {
      const b = item.body;
      return b.type === 'literal' && !isKeywordLiteral(b.value);
    }
    return false;
  }

  function walkSeq(items: RuleExpr[], ruleName: string) {
    for (let i = 0; i < items.length - 1; i++) {
      const a = items[i];
      if (a.type !== 'literal' || !isKeywordLiteral(a.value)) continue;
      const role = nameRole(a.value);
      if (!role) continue;
      // Find the next IDENT ref, skipping intervening modifiers like `*` / `opt('*')`
      // (mirrors detectDeclarations' nameIdx scan). Stop at the first non-skippable.
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        const ident = isIdentRef(b);
        if (ident) {
          out.push({ rule: ruleName, keyword: a.value, role, ident });
          break;
        }
        if (isSkippableModifier(b)) continue; // e.g. '*' or opt('*')
        break; // anything else → not a `keyword … name` declaration shape
      }
    }
  }
  function walk(node: RuleExpr, ruleName: string) {
    if (node.type === 'seq') walkSeq(node.items, ruleName);
    if (node.type === 'seq' || node.type === 'alt') node.items.forEach(i => walk(i, ruleName));
    if (node.type === 'quantifier' || node.type === 'group') walk(node.body, ruleName);
    if (node.type === 'sep') walk(node.element, ruleName);
  }
  for (const rule of grammar.rules) walk(rule.body, rule.name);
  return out;
}

// ── Structural-role detectors (tree-sitter analogues of gen-textmate's per-position
//    scope inference). Each derives a rule's role from its grammar SHAPE — never a
//    hardcoded rule name — so highlights.scm can capture that node's identifiers. ──

/** Top-level alternative branches of a rule body, each as a flat item list. */
function ruleBranches(body: RuleExpr): RuleExpr[][] {
  const seqItems = (e: RuleExpr): RuleExpr[] => (e.type === 'seq' ? e.items : [e]);
  if (body.type === 'alt') return body.items.map(seqItems);
  return [seqItems(body)];
}

/** Rules whose elements are separated/placed inside `< … >` — type params and args. */
function angleTypeRules(grammar: Grammar): Set<string> {
  return new Set(angleTypeWindows(grammar).map(w => w.element));
}

/** Every `< E… >` window: in rule `rule`, the `<`, then E or `sep(E)` up to the `>`, which ends
 *  it. `open` / `close` are the two literals (an element run that never meets `>` gives none).
 *  Read context-free (contextFreeView): a `ctx` group around the elements (`'<', ctx(…, sep(E)), '>'`)
 *  is its body to a highlighter. */
function angleTypeWindows(grammar: Grammar): { rule: string; element: string; open: string; close: string }[] {
  const out: { rule: string; element: string; open: string; close: string }[] = [];
  const seen = new Set<string>();
  for (const r of contextFreeView(grammar).rules) eachSeq(r.body, (items) => {
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      if (a.type !== 'literal' || a.value !== '<') continue;
      const els: string[] = [];
      let closed = false;
      for (let j = i + 1; j < items.length; j++) {
        const s = items[j];
        if (s.type === 'literal' && s.value === '>') { closed = true; break; }
        if (s.type === 'sep' && s.element.type === 'ref') els.push(s.element.name);
        else if (s.type === 'ref') els.push(s.name);
      }
      for (const e of els) {
        const key = `${r.name} ${e} ${closed}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ rule: r.name, element: e, open: '<', close: closed ? '>' : '' });
      }
    }
  });
  return out;
}

/** A single "name form": a token ref or a computed `[ Expr ]`. */
function isNameForm(item: RuleExpr, tokenNames: Set<string>): boolean {
  if (item.type === 'ref' && tokenNames.has(item.name)) return true;
  // a computed name: whatever the brackets hold (`[ Expr ]`, `[ Expr , … ]`)
  if (item.type === 'seq' && item.items.length >= 3) {
    const a = item.items[0], c = item.items[item.items.length - 1];
    return a.type === 'literal' && a.value === '[' && c.type === 'literal' && c.value === ']';
  }
  return false;
}

/** Rules that are a pure alternation of name forms — the PropertyName / member-key rule. */
function propertyNameRules(grammar: Grammar, identName: string, tokenNames: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const r of grammar.rules) {
    if (r.body.type !== 'alt') continue; // a property-name rule is an ALTERNATION of name forms
    const items = r.body.items;          // each alternative is one name form (a computed `[Expr]` is a seq → isNameForm handles it)
    if (items.length < 2) continue;
    const allName = items.every(it => isNameForm(it, tokenNames));
    const hasIdent = items.some(it => it.type === 'ref' && it.name === identName);
    if (allName && hasIdent) out.add(r.name);
  }
  return out;
}

/** Rule(s) that are the member-list element inside a `{ … }` within a `type`-flagged
 *  rule → type-object member keys. Members may be placed by `sep`, a `*`/`+` repetition,
 *  or a bare ref, so collect the list element(s) directly between the braces. */
function typeMemberRules(grammar: Grammar): Set<string> {
  const ruleNames = new Set(grammar.rules.map(r => r.name));
  const typeFlagged = new Set(grammar.rules.filter(r => r.flags.includes('type')).map(r => r.name));
  const out = new Set<string>();
  // a member-list element: a rule ref directly inside `{ … }`, or one repeated via sep/quantifier.
  const addMember = (e: RuleExpr): void => {
    if (e.type === 'ref') out.add(e.name);
    else if (e.type === 'sep') addMember(e.element);
    else if (e.type === 'quantifier' || e.type === 'group') addMember(e.body);
    else if (e.type === 'seq') e.items.forEach(addMember);
  };
  const walk = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      for (let i = 0; i < e.items.length; i++) {
        if (e.items[i].type === 'literal' && (e.items[i] as { value: string }).value === '{') {
          for (let j = i + 1; j < e.items.length; j++) {
            const it = e.items[j];
            if (it.type === 'literal' && (it as { value: string }).value === '}') break;
            addMember(it);
          }
        }
      }
      e.items.forEach(walk);
    } else if (e.type === 'alt') e.items.forEach(walk);
    else if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
    else if (e.type === 'sep') walk(e.element);
  };
  for (const r of grammar.rules) if (typeFlagged.has(r.name)) walk(r.body);
  // keep only RULE members that aren't themselves type rules (a type ref isn't a member key).
  return new Set([...out].filter(n => ruleNames.has(n) && !typeFlagged.has(n)));
}

/** Rules whose EVERY branch is `[ nameRule, opt(…) ]` → exclusively value members
 *  (an enum body), as opposed to a class body that merely has such a branch among
 *  methods/accessors. Maps rule → its nameRule. */
function valueMemberRules(grammar: Grammar, propNameRules: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of grammar.rules) {
    const branches = ruleBranches(r.body);
    if (branches.length === 0) continue;
    let nameRule: string | null = null;
    const allValue = branches.every(b => {
      if (b.length >= 1 && b[0].type === 'ref' && propNameRules.has(b[0].name)
          && b.slice(1).every(x => x.type === 'quantifier' || x.type === 'group')) {
        nameRule = b[0].name;
        return true;
      }
      return false;
    });
    if (allValue && nameRule) out.set(r.name, nameRule);
  }
  return out;
}

/** Does the grammar have a `.`/`?.` property access (literal followed by the identifier token)? */
function hasPropertyAccess(grammar: Grammar, identName: string): boolean {
  let found = false;
  const walk = (e: RuleExpr): void => {
    if (e.type === 'seq') {
      for (let i = 0; i < e.items.length - 1; i++) {
        const a = e.items[i], b = e.items[i + 1];
        if (a.type === 'literal' && (a.value === '.' || a.value === '?.') && b.type === 'ref' && b.name === identName) found = true;
      }
      e.items.forEach(walk);
    } else if (e.type === 'alt') e.items.forEach(walk);
    else if (e.type === 'quantifier' || e.type === 'group') walk(e.body);
    else if (e.type === 'sep') walk(e.element);
  };
  for (const r of grammar.rules) walk(r.body);
  return found;
}

/** Rules with a `[ identifier, ':', ruleRef ]` branch — a `key: binding` property whose
 *  KEY is a property name. The trailing rule ref distinguishes it from a shorthand
 *  binding (`{ a }`, where the identifier IS the binding), so the capture is anchored
 *  on that element. Returns rule → the element-rule that must follow the key. */
function bindingKeyRules(grammar: Grammar, identName: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of grammar.rules) {
    for (const b of ruleBranches(r.body)) {
      for (let i = 0; i + 2 < b.length; i++) {
        if (b[i].type === 'ref' && (b[i] as { name: string }).name === identName
            && b[i + 1].type === 'literal' && (b[i + 1] as { value: string }).value === ':'
            && b[i + 2].type === 'ref') {
          const element = (b[i + 2] as { name: string }).name;
          // skip a self-referential value (`Stmt: Ident ':' Stmt` is a labeled statement,
          // a jump target — not a destructuring key whose value is a sub-element rule).
          if (element !== r.name) out.set(r.name, element);
        }
      }
    }
  }
  return out;
}
