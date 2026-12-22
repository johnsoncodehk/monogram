// The direct highlighter: a highlighter that needs no other engine. The grammar's own parser parses
// the text and each token's place in the tree decides its role.
//
//   emitDirectHighlighter(grammar) → the highlighter part of a TypeScript module
//
// The part is plain TypeScript appended to the grammar's emitted tsTarget parser (emitted with
// total parsing and trivia: the entry layer, src/emit.ts `emitHighlighter`, joins the two), and
// reads only that parser's public API: `parseTotal` with `cstBuilder` (the tree, for any input),
// `trivia` / `TRIVIA_KINDS` (the comments between tokens) and `tokenizeTotal` (the tokens where
// no tree exists yet). What it adds is `highlight(src)` and `HIGHLIGHT_ROLES`.
//
// Every role comes from the shared role data (highlight-roles.ts): `tokenRole` (a token kind),
// `literalRole` (a keyword, operator or punctuator), `positionRules` (an identifier or a literal by
// its place in the tree), `identifierNameHints` and the `.name` property overrides (by text),
// `grammar.contextualScopes` (a token or literal within a rule), `TEMPLATE_HOLE_ROLE` and `INVALID_ROLE`. It
// is printed here as tables; the walker below holds no grammar-specific decision. The output layer
// (HTML_LAYER: `highlightRuns`, `highlightToHtml`) turns the spans into runs of one style under an
// optional theme, and those into HTML; it is the same for every grammar.
//
// The position rules are evaluated on monogram's own tree, where every rule call is a node of
// that rule's name (cstBuilder never inlines nor renames one): a rule's `parent` / `grandparent`
// are the leaf's parent and grandparent nodes' rules; `after` is any EARLIER sibling, `before` any
// LATER one (as in a tree-sitter query without anchors), `prev` / `next` the adjacent ones (the
// query's `.` anchor); a later rule wins, and a name hint applies only where no rule but a
// `reference` one places the identifier.
import type { Grammar } from '../grammar/types.ts';
import { collectLiterals } from '../grammar/grammar-utils.ts';
import { INVALID_ROLE, TEMPLATE_HOLE_ROLE, contextualScopeRefusal, identifierNameHints, literalRole, positionRules, propertyOverrideName, tokenRole } from './highlight-roles.ts';

const J = JSON.stringify;

/** A place that is one named arm of a rule ('Rule.arm'): a tree's node tells its rule, not its arm. */
const isArm = (place: string): boolean => place.includes('.');
/** The `contextualScopes` entries this highlighter does not render, or not in every place they name. */
export const directRefusals = (grammar: Grammar): { construct: string; reason: string }[] =>
  (grammar.contextualScopes ?? []).filter((c) => c.within.some(isArm)).map((c) => contextualScopeRefusal({ ...c, within: c.within.filter(isArm) }, 'a node of the tree tells its rule, not its arm'));

export function emitDirectHighlighter(grammar: Grammar): string {
  const roles: string[] = [];
  const role = (r: string): number => { let i = roles.indexOf(r); if (i < 0) { i = roles.length; roles.push(r); } return i; };

  // token kind → role; the identifier's is the role an identifier no rule places keeps
  const tokens = grammar.tokens.map((t) => [t.name, role(tokenRole(t).scope)] as const);
  const ident = grammar.tokens.find((t) => t.identifier)?.name ?? '';
  const template = grammar.tokens.find((t) => t.template);

  // literal text → role: every literal the rules and the operator table place
  const literals = new Set<string>();
  for (const r of grammar.rules) for (const l of collectLiterals(r.body)) literals.add(l);
  for (const lvl of grammar.precs) for (const op of lvl.operators) literals.add(op.value);
  const lits = [...literals].map((l) => [l, role(literalRole(grammar, l))] as const);

  // the position rules by parent rule, then by leaf (a literal's text; '' for the identifier),
  // each list in priority order (the later rule of the table first), duplicates kept once at their
  // last place: [grandparent, after literal, after rule, before literal, before rule, prev literal, prev rule,
  // next literal, next rule, 1 when last, parent's next literal, role, flags (1: a property access,
  // where `.name` overrides apply; 2: a reference, where name hints apply)]
  const rules = positionRules(grammar);
  const lit = (s: { literal: string } | { rule: string } | undefined) => s && 'literal' in s ? s.literal : '';
  const rul = (s: { literal: string } | { rule: string } | undefined) => s && 'rule' in s ? s.rule : '';
  const byParent = new Map<string, Map<string, Map<string, (string | number)[]>>>();
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i]!;
    const row = [r.grandparent ?? '', lit(r.after), rul(r.after), lit(r.before), rul(r.before), lit(r.prev), rul(r.prev), lit(r.next), rul(r.next),
      r.last ? 1 : 0, r.parentNext?.literal ?? '', role(r.role), (r.kind === 'property-access' ? 1 : 0) | (r.reference ? 2 : 0)];
    const byLeaf = byParent.get(r.parent) ?? new Map<string, Map<string, (string | number)[]>>();
    const m = byLeaf.get(r.leaf ?? '') ?? new Map<string, (string | number)[]>();
    if (!m.has(J(row))) m.set(J(row), row);
    byLeaf.set(r.leaf ?? '', m);
    byParent.set(r.parent, byLeaf);
  }
  const pos = [...byParent].map(([p, byLeaf]) => [p, [...byLeaf].map(([l, m]) => [l, [...m.values()]])] as const);

  // identifier names by text: property names after a member access (`.length`), then names
  const props = [...grammar.scopeOverrides].filter(([l, s]) => propertyOverrideName(l) !== null && s.length > 0).map(([l, s]) => [propertyOverrideName(l)!, role(s[0]!)] as const);
  const names = identifierNameHints(grammar, new Set()).map((h) => [h.lit, role(h.role)] as const);
  // a token (by its kind) or a literal (by its text) within a rule: [rule, role] per leaf, the later
  // entry first
  const ctx = new Map<string, [string, number][]>();
  const ctxLit = new Map<string, [string, number][]>();
  for (const c of [...(grammar.contextualScopes ?? [])].reverse()) {
    const [m, leaf] = 'literal' in c ? [ctxLit, c.literal] : [ctx, c.token];
    for (const w of c.within) if (!isArm(w)) m.set(leaf, [...(m.get(leaf) ?? []), [w, role(c.scope)]]);
  }
  const tpl = template?.template;
  const tplRoles = tpl ? [role(tokenRole(template!).scope), role(TEMPLATE_HOLE_ROLE)] : null;
  const invalid = role(INVALID_ROLE);

  return `
// ─── The direct highlighter (src/editor/gen-direct.ts): roles from the tree of parseTotal ───
/** The role names (TextMate's scope convention, without the language suffix); a span's role is an index here. */
export const HIGHLIGHT_ROLES: readonly string[] = ${J(roles)};
const _hlTok = new Map<string, number>(${J(tokens)});
const _hlLit = new Map<string, number>(${J(lits)});
type HlRule = readonly [grandparent: string, afterLiteral: string, afterRule: string, beforeLiteral: string, beforeRule: string, prevLiteral: string, prevRule: string,
  nextLiteral: string, nextRule: string, last: number, parentNext: string, role: number, flags: number];
const _hlPos = new Map<string, Map<string, readonly HlRule[]>>((${J(pos)} as [string, [string, HlRule[]][]][]).map(([p, l]) => [p, new Map(l)]));
const _hlProp = new Map<string, number>(${J(props)});
const _hlName = new Map<string, number>(${J(names)});
const _hlCtx = new Map<string, readonly (readonly [string, number])[]>(${J([...ctx])} as [string, [string, number][]][]);${ctxLit.size ? `
const _hlCtxLit = new Map<string, readonly (readonly [string, number])[]>(${J([...ctxLit])} as [string, [string, number][]][]);` : ''}
const _hlTrivia: readonly number[] = TRIVIA_KINDS.map((k) => _hlTok.get(k)!);
let _hlSrc = '';
// the spans written so far: _hlN uint32s of _hlOut (kept across calls, doubled when full)
let _hlOut = new Uint32Array(3072);
let _hlN = 0;
let _hlEnd = 0;
function _hlPush(a: number, b: number, role: number): void {
  if (_hlN + 3 > _hlOut.length) { const o = new Uint32Array(_hlOut.length * 2); o.set(_hlOut); _hlOut = o; }
  _hlOut[_hlN] = a; _hlOut[_hlN + 1] = b; _hlOut[_hlN + 2] = role; _hlN += 3;
}
function _hlSpan(a: number, b: number, role: number): void { if (b > a) _hlPush(a, b, role); }
// the comments of the gap before offset b (from the end of the last token)
function _hlGap(b: number): void {
  if (b > _hlEnd) { const t = trivia(_hlSrc, _hlEnd, b); for (let i = 0; i + 2 < t.length; i += 3) _hlPush(t[i]!, t[i + 1]!, _hlTrivia[t[i + 2]!]!); }
}
function _hlIsLit(t: string): boolean { return t === '$keyword' || t === '$punct' || t === '$operator'; }
function _hlLitRole(text: string): number {
  const r = _hlLit.get(text);
  if (r === undefined) throw new Error('highlight: a literal the role table does not have: ' + JSON.stringify(text));
  return r;
}
// is k that literal, or a node of that rule
function _hlIs(k: Cst | undefined, lit: string, rule: string): boolean {
  if (k === undefined) return false;
  return 'rule' in k ? k.rule === rule : lit !== '' && _hlIsLit(k.tokenType) && _hlSrc.slice(k.offset, k.end) === lit;
}
function _hlHas(kids: Cst[], from: number, to: number, lit: string, rule: string): boolean {
  for (let j = from; j < to; j++) if (_hlIs(kids[j], lit, rule)) return true;
  return false;
}
// the first position rule for leaf (a literal's text, '' for an identifier), child i of n, n child
// ni of gp: the rule's row, or undefined
function _hlRule(leaf: string, n: Node, gp: Node | null, ni: number, i: number): HlRule | undefined {
  const rules = _hlPos.get(n.rule)?.get(leaf);
  if (rules === undefined) return undefined;
  const kids = n.children;
  for (const r of rules) {
    if (r[0] !== '' && (gp === null || r[0] !== gp.rule)) continue;
    if ((r[1] !== '' || r[2] !== '') && !_hlHas(kids, 0, i, r[1], r[2])) continue;
    if ((r[3] !== '' || r[4] !== '') && !_hlHas(kids, i + 1, kids.length, r[3], r[4])) continue;
    if ((r[5] !== '' || r[6] !== '') && !_hlIs(kids[i - 1], r[5], r[6])) continue;
    if ((r[7] !== '' || r[8] !== '') && !_hlIs(kids[i + 1], r[7], r[8])) continue;
    if (r[9] === 1 && i !== kids.length - 1) continue;
    if (r[10] !== '' && (gp === null || !_hlIs(gp.children[ni + 1], r[10], ''))) continue;
    return r;
  }
  return undefined;
}
// an identifier leaf: the position rules, the \`.name\` overrides after a property access, and the
// name hints where no rule but a reference one places it
function _hlIdent(n: Node, gp: Node | null, ni: number, i: number, text: string, base: number): number {
  const r = _hlRule('', n, gp, ni, i);
  if (r !== undefined && (r[12] & 1) !== 0) { const p = _hlProp.get(text); if (p !== undefined) return p; }
  if (r !== undefined && (r[12] & 2) === 0) return r[11];
  const h = _hlName.get(text);
  return h !== undefined ? h : r !== undefined ? r[11] : base;
}
// a token's role by its kind alone: a literal's, a declared token's, else (a character no token
// begins with) invalid; a template piece is written by its parts (and gives -1)
function _hlBase(kind: string, a: number, b: number): number {
  if (_hlIsLit(kind)) return _hlLitRole(_hlSrc.slice(a, b));${tpl ? `
  if (kind === '$templateHead' || kind === '$templateMiddle' || kind === '$templateTail') { _hlTemplate(a, b, kind); return -1; }` : ''}
  const r = _hlTok.get(kind);
  return r === undefined ? ${invalid} : r;
}
function _hlLeaf(k: Leaf, n: Node, gp: Node | null, ni: number, i: number): void {
  _hlGap(k.offset);
  const t = k.tokenType;
  if (k.end > k.offset) {
    let role = _hlBase(t, k.offset, k.end);
    if (_hlIsLit(t)) { const r = _hlRule(_hlSrc.slice(k.offset, k.end), n, gp, ni, i); if (r !== undefined) role = r[11]; }
${ident ? `    else if (t === ${J(ident)}) role = _hlIdent(n, gp, ni, i, _hlSrc.slice(k.offset, k.end), role);
` : ''}    const c = ${ctxLit.size ? '_hlIsLit(t) ? _hlCtxLit.get(_hlSrc.slice(k.offset, k.end)) : ' : ''}_hlCtx.get(t);
    if (c !== undefined) for (const [rule, r] of c) if (rule === n.rule) { role = r; break; }
    if (role >= 0) _hlSpan(k.offset, k.end, role);
  }
  _hlEnd = k.end;
}${tpl ? `
// a template piece: its text is the template's, the hole delimiters at its ends the hole's
function _hlTemplate(a: number, b: number, t: string): void {
  const open = t === '$templateHead' ? 0 : Math.min(${tpl.interpClose.length}, b - a);
  const close = t === '$templateTail' ? 0 : Math.min(${tpl.interpOpen.length}, b - a - open);
  _hlSpan(a, a + open, ${tplRoles![1]});
  _hlSpan(a + open, b - close, ${tplRoles![0]});
  _hlSpan(b - close, b, ${tplRoles![1]});
}` : ''}
// node n, child ni of gp
function _hlNode(n: Node, gp: Node | null, ni: number): void {
  const kids = n.children;
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i]!;
    if ('rule' in k) _hlNode(k, n, i);
    else _hlLeaf(k, n, gp, ni, i);
  }
}
/**
 * highlight: the role of every token and comment of src, as flat data: \`spans\` holds (start, end,
 * role) triples in source order, role an index into HIGHLIGHT_ROLES. Any text gives an output:
 * the tree is parseTotal's, so a rejected text is highlighted through its repairs. Where no tree
 * exists (\`tree\` false: a lexer error total lexing does not continue past, such as an invalid
 * escape in a template), the roles are the tokens' own up to that error and nothing after it.
 */
export function highlight(src: string): { spans: Uint32Array; tree: boolean } {
  _hlSrc = src; _hlN = 0; _hlEnd = 0;
  const { root } = parseTotal(src, cstBuilder);
  if (root !== null && 'rule' in root) {
    _hlNode(root, null, 0);
    _hlGap(src.length);
  } else {
    // no tree: a literal's text (a word the identifier token read, too) has the literal's role
    for (const t of tokenizeTotal(src)) {
      _hlGap(t.off);
      const lit = t.kind === '' || t.kind === ${J(ident)} ? _hlLit.get(t.text) : undefined;
      const role = lit ?? _hlBase(t.kind, t.off, t.end);
      if (role >= 0) _hlSpan(t.off, t.end, role);
      _hlEnd = t.end;
    }
  }
  const spans = _hlOut.slice(0, _hlN);
  _hlSrc = '';
  return { spans, tree: root !== null };
}
`.concat(HTML_LAYER);
}

// The output layer: the same for every grammar (it reads only HIGHLIGHT_ROLES and highlight).
// A theme is data: role-name prefix -> style key; the longest prefix at a dot boundary wins (as a
// TextMate theme selects scopes); null, or no matching prefix, leaves the role unstyled. The spans
// become runs of one style: touching spans of one style are merged. Whitespace between two runs of
// one style is NOT merged: a style that paints a background, underline or border would then show
// on it, and the layer cannot know the caller's CSS. Without a theme the style is the role and its
// class is the HIGHLIGHT_CLASSES entry (the role's name, stable across grammars and role tables).
// The element's class is the style key itself, not an inline colour: the caller owns the CSS, and
// the same names serve as CSS Custom Highlight names for a caller that paints `highlightRuns`.
const HTML_LAYER = `
// ─── The output layer: spans to styled runs and HTML (language-independent) ───
/** The class of each role: \`hl-\` and the role name with its dots as dashes (\`hl-keyword-control-loop\`). */
export const HIGHLIGHT_CLASSES: readonly string[] = HIGHLIGHT_ROLES.map((r) => 'hl-' + r.replace(/[.]/g, '-'));
/**
 * A theme: role-name prefix (\`keyword\`, \`keyword.operator\`) -> style key, or null for unstyled. A
 * prefix matches a role equal to it or starting with it and a dot; the longest matching prefix
 * wins; a role no prefix matches is unstyled.
 */
export type HighlightTheme = { readonly [prefix: string]: string | null };
/**
 * highlightRuns: the styled runs of src: \`runs\` holds (start, end, index into \`styles\`) triples in
 * order, touching spans of one style merged, unstyled text in no run. With a theme the styles are
 * its keys; without one they are HIGHLIGHT_CLASSES and a run's style index is its role.
 */
export function highlightRuns(src: string, theme?: HighlightTheme): { runs: Uint32Array; styles: readonly string[] } {
  const { spans } = highlight(src);
  let styles: readonly string[] = HIGHLIGHT_CLASSES, of: number[] | null = null;
  if (theme) {
    const keys: string[] = [];
    of = HIGHLIGHT_ROLES.map((r) => {
      let len = -1, key: string | null = null;
      for (const p in theme) if (p.length > len && (r === p || r.startsWith(p + '.'))) { len = p.length; key = theme[p] ?? null; }
      return key === null ? -1 : keys.includes(key) ? keys.indexOf(key) : keys.push(key) - 1;
    });
    styles = keys;
  }
  const runs = new Uint32Array(spans.length);
  let n = 0;
  for (let i = 0; i < spans.length; i += 3) {
    const s = of ? of[spans[i + 2]!]! : spans[i + 2]!;
    if (s < 0) continue;
    if (n > 0 && runs[n - 1] === s && runs[n - 2] === spans[i]) runs[n - 2] = spans[i + 1]!;
    else { runs[n++] = spans[i]!; runs[n++] = spans[i + 1]!; runs[n++] = s; }
  }
  return { runs: runs.slice(0, n), styles };
}
function _hlEsc(s: string): string {
  return /[&<>]/.test(s) ? s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;')) : s;
}
/**
 * highlightToHtml: src as HTML, one \`<span class="…">\` per run of highlightRuns(src, theme), the
 * class its style (the theme's key, or the role's HIGHLIGHT_CLASSES entry), the text between runs as
 * it is; every text escaped (\`&\`, \`<\`, \`>\`).
 */
export function highlightToHtml(src: string, theme?: HighlightTheme): string {
  const { runs, styles } = highlightRuns(src, theme);
  const open = styles.map((s) => '<span class="' + s.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '">');
  let out = '', pos = 0;
  for (let i = 0; i < runs.length; i += 3) {
    const a = runs[i]!, b = runs[i + 1]!;
    if (a > pos) out += _hlEsc(src.slice(pos, a));
    out += open[runs[i + 2]!] + _hlEsc(src.slice(a, b)) + '</span>';
    pos = b;
  }
  return pos < src.length ? out + _hlEsc(src.slice(pos)) : out;
}
`;
