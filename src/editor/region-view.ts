// region-view.ts — what a grammar's element region declares, normalised for the editor
// generators (TextMate, Monarch, tree-sitter). docs/REGIONS.md, "What the generators need".
//
// Every fact here is read from the grammar: the region declaration (`elements`) and the rules
// that use it. Nothing is a built-in element vocabulary: a grammar that declares no region gets
// no view (null), so no element layer, whatever tokens or rules it has.
import { codeRegionOf, type CodeElementRegion } from '../grammar/markup-view.ts';
import type { ContextualScope, Grammar, ElementHighlight, RuleExpr, TokenDecl, TokenPattern } from '../grammar/types.ts';
import { tagOpenOnlyOpensTags } from '../grammar/grammar-analysis.ts';
import { tokenPatternLiteralText, tokenPatternSource, tokenPatternStringDelimiters } from '../grammar/token-pattern.ts';
import { escapeRegex, isZeroWidthMarker } from '../grammar/grammar-utils.ts';
import { armGraph, armsFrom } from './arm-graph.ts';
import { quoteScope } from './highlight-roles.ts';

/** The shape of a tag or attribute NAME: the identifier token at its head, and the literals that
 *  join further identifiers to it (`.` / `:` / `-` in JSX's `a.b`, `svg:rect`, `data-id`), in rule order.
 *  Each joiner is one of three kinds, read from the grammar:
 *   - `prefix`: the joiner the region declares in `highlight.nameJoiners` (an XML namespace `:`);
 *   - `member`: a joiner that is one of the grammar's `regexContext.memberAccessTexts` (`.`: the
 *     same datum the lexer reads for "an identifier after this is a property name");
 *   - `within`: any other joiner, joining within one name (`-` in `data-id`). */
export interface NameShape {
  rule: string;
  joiners: string[];
  prefix: { text: string; scope: string; prefix: string } | null;
  member: string[];
  within: string[];
}

/** The arms of the tag-name rule that are no identifier: `sigils`, a literal before the name (`<@then>`, `<:head>`);
 *  `words`, a literal that is a whole name (`<slot>`); `tokens`, a token that is a whole name. Each with the scope the
 *  grammar gives it (its `contextualScopes` entry in that rule, else its own), if any. */
export interface TagHead { sigils: HeadItem[]; words: HeadItem[]; tokens: HeadItem[] }
export interface HeadItem { text: string; scope: string | undefined; entry: ContextualScope | undefined }

export interface RegionView {
  region: CodeElementRegion;
  /** The region's name: the prefix of the generators' own names for it (TextMate repository keys). */
  name: string;
  /** Literal texts of the close-tag (`</`) and self-close (`/>`) tokens. */
  closeTagText: string;
  selfCloseText: string;
  /** How code enters an element: at every `tagOpen` ('always'), or only where an operand may start. */
  entry: 'always' | 'operand';
  /** The element arms, opt / alt / repetition expanded (each a flat item list starting with `tagOpen`). */
  arms: RuleExpr[][];
  /** The rule right after `tagOpen` in an element arm (the tag name), with its name shape. */
  tagName: NameShape | null;
  /** What a tag's name may be beside a name of that shape. */
  tagHead: TagHead;
  /** The rule repeated after the tag name (an attribute: `many(Attr)`, or a list `sep(Attr, ',')`), with the shape of its name arm. */
  attr: NameShape | null;
  /** The attribute rule itself (whose arms hold the name, the assign literal and the value). */
  attrRule: string | null;
  /** The literal between an attribute's name and its value (`=`), if any. */
  attrAssign: string | null;
  /** An arm `tagOpen tagClose …`: a nameless element (JSX's fragment `<>…</>`). */
  fragment: boolean;
  /** The tag-name rule has an arm that is a hole (`<{expr}>…</{expr}>`): a dynamic tag. */
  dynamicTag: boolean;
  /** An arm has attributes after its close tag's name (`</a b="c">`). */
  closeAttrs: boolean;
  /** The rule inside a tag's type-argument list `tagOpen Name tagOpen sep(T) tagClose` (TSX), or null. */
  typeArgRule: string | null;
  /** Tokens lexed only in the region (text, close tag, self-close, tag tokens, raw-text bodies). */
  ownTokens: Set<string>;
  tagTokens: TokenDecl[];
  highlight: ElementHighlight;
}

/** Flatten a SMALL expression into its item sequences: alt / group expanded, a repetition as zero
 *  or one occurrence (`+` as one), a `not` as nothing. The arms are the full cross product of a
 *  body's options (TypeScript's rule bodies have 6,668,459: Expr 2,481,620, Prop 1,995,841,
 *  ClassMember 1,787,551), so a question about a whole grammar's adjacencies is asked of the arm
 *  graph (src/editor/arm-graph.ts: windows, folds, whole-arm paths) instead; this expansion is kept for the
 *  few small bodies a detector reads arm by arm (a tag or attribute name rule, a type-parameter
 *  rule) and refuses a body of more than MAX_ARMS arms, loudly, so the cross product cannot come
 *  back unnoticed. Each expansion is built once per expression node and kept, its arms frozen. */
const MAX_ARMS = 1000;
const counts = new WeakMap<RuleExpr, number>();
/** How many arms expandArms(expr) has, without building them. */
function armCount(expr: RuleExpr): number {
  let n = counts.get(expr);
  if (n !== undefined) return n;
  switch (expr.type) {
    case 'seq': n = expr.items.reduce((a, it) => a * armCount(it), 1); break;
    case 'alt': n = expr.items.reduce((a, it) => a + armCount(it), 0); break;
    case 'group': n = armCount(expr.body); break;
    case 'quantifier': n = armCount(expr.body) + (expr.kind === '+' ? 0 : 1); break;
    default: n = 1;
  }
  counts.set(expr, n);
  return n;
}
// The arms in order: a seq's earlier items vary slowest; an alt's alternatives in order; a `?` / `*`
// first absent, then present.
function* streamArms(expr: RuleExpr): Generator<RuleExpr[]> {
  switch (expr.type) {
    case 'seq': yield* seqArms(expr.items, 0, []); return;
    case 'alt': for (const it of expr.items) yield* streamArms(it); return;
    case 'group': yield* streamArms(expr.body); return;
    case 'quantifier': if (expr.kind !== '+') yield []; yield* streamArms(expr.body); return;
    case 'not': yield []; return;   // a negative lookahead consumes nothing: adjacency sees through it
    default: yield [expr];   // literal, ref, sep, op, prefix, postfix
  }
}
function* seqArms(items: RuleExpr[], i: number, prefix: RuleExpr[]): Generator<RuleExpr[]> {
  if (i === items.length) { yield prefix; return; }
  for (const b of streamArms(items[i]!)) yield* seqArms(items, i + 1, b.length ? [...prefix, ...b] : prefix);
}
const expansions = new WeakMap<RuleExpr, readonly RuleExpr[][]>();
export function expandArms(expr: RuleExpr): readonly RuleExpr[][] {
  const hit = expansions.get(expr);
  if (hit) return hit;
  const n = armCount(expr);
  if (n > MAX_ARMS) throw new Error(`expandArms: a body of ${n} arms (more than ${MAX_ARMS}); ask the arm graph (src/editor/arm-graph.ts) instead`);
  const out = Object.freeze([...streamArms(expr)].map(a => Object.freeze(a) as RuleExpr[]));
  expansions.set(expr, out);
  return out;
}

/** What follows the first identifier of a name whose further parts `joiners` join (`any` matches one of a list of them), as a regex:
 *  each part an identifier, or a token the region tries only after that joiner inside a name (`elements.tagTokens` `inner`). */
export function joinedParts(grammar: Grammar, view: RegionView, joiners: readonly string[], any: (joiners: readonly string[]) => string, ident: string): string {
  if (!joiners.length) return '';
  const own = (j: string) => (view.region.innerTagTokens ?? []).filter((t) => t.after === j).map((t) => tokenPatternSource(grammar.tokens.find((x) => x.name === t.token)!));
  const plain = joiners.filter((j) => !own(j).length);
  // (a joiner stands once in the pattern: it is tested at the end of every name)
  const arms = [...plain.length ? [`${any(plain)}${ident}`] : [], ...joiners.filter((j) => own(j).length).map((j) => `${escapeRegex(j)}(?:${[ident, ...own(j)].join('|')})`)];
  return `(?:${arms.join('|')})*`;
}

const isLit = (e: RuleExpr | undefined, v: string): boolean => e?.type === 'literal' && e.value === v;

/** The `contextualScopes` entry that scopes an element region's tag name: the first TOKEN entry
 *  within the tag-name rule (a literal there is no name), or undefined. TextMate and Monarch read
 *  this one answer. */
export function tagNameContextualScope(grammar: Grammar, view: RegionView | null): ContextualScope | undefined {
  const rule = view?.tagName?.rule;
  return rule === undefined ? undefined : (grammar.contextualScopes ?? []).find(s => 'token' in s && s.within.includes(rule) && !view!.tagHead.tokens.some(t => t.entry === s));
}

export function regionView(grammar: Grammar): RegionView | null {
  const region = codeRegionOf(grammar);
  if (!region) return null;
  const tok = (n: string) => grammar.tokens.find((t) => t.name === n);
  const text = (n: string): string => {
    const t = tok(n);
    const s = t ? tokenPatternLiteralText(t) : null;
    if (s === null) throw new Error(`element region: token \`${n}\` must be a literal text`);
    return s;
  };
  const rules = new Map(grammar.rules.map((r) => [r.name, r]));
  const closers = new Set([region.closeTag, region.selfClose]);
  const refsCloser = (items: RuleExpr[]) => items.some((x) => x.type === 'ref' && closers.has(x.name));
  // The element arms: every rule-body arm that begins with the tag opener and references a closer.
  const g = armGraph(grammar);
  const arms: RuleExpr[][] = [];
  for (let r = 0; r < g.body.length; r++) if (g.rootKind[r] === 'rule')
    for (const w of armsFrom(g, g.first[r].filter(p => isLit(g.node[p], region.tagOpen)))) { const a = w.map(p => g.node[p]); if (refsCloser(a)) arms.push(a); }

  const nameJoiners = region.highlight?.nameJoiners ?? [];
  if (nameJoiners.length > 1) throw new Error(`element region: \`highlight.nameJoiners\` declares ${nameJoiners.length} joiners; a name has at most one prefix joiner`);
  const memberAccess = grammar.tokens.find((t) => t.regexContext)?.regexContext?.memberAccessTexts ?? [];
  // The identifier token a name rule begins with, through rule references at its head.
  const identTokens = new Set(grammar.tokens.filter((t) => t.identifier).map((t) => t.name));
  const partTokens = new Set((region.innerTagTokens ?? []).map((t) => t.token));   // (a further part of a name that is no identifier: `1p` in `data-1p`)
  const nameShape = (ruleName: string): NameShape | null => {
    const seen = new Set<string>();
    let cur = ruleName;
    for (;;) {
      if (seen.has(cur)) return null;
      seen.add(cur);
      const r = rules.get(cur);
      if (!r) return null;
      // (an arm that is another token is a name of its own, not of this shape)
      const heads = expandArms(r.body).flatMap((a) => a[0]?.type === 'ref' ? [a[0]] : []);
      const head = heads.find((h) => identTokens.has(h.name)) ?? heads.find((h) => rules.has(h.name));
      if (!head) return null;
      if (identTokens.has(head.name)) {
        // the joiners: the literals, no words, that stand between two identifiers in the arms of the name rule (an arm
        // may begin with a sigil, `@a.b`), and only there: one that something else may follow too joins no name
        // (`=` before a string or an identifier)
        const isIdent = (e: RuleExpr | undefined) => e?.type === 'ref' && (identTokens.has(e.name) || partTokens.has(e.name));
        const joiners: string[] = [], others = new Set<string>();
        for (const arm of expandArms(r.body)) for (let i = 1, a = arm.filter((x) => !isZeroWidthMarker(x.type)); i < a.length; i++) {
          const j = a[i];
          if (j.type !== 'literal' || !isIdent(a[i - 1]) || /\w/.test(j.value[0])) continue;
          if (!isIdent(a[i + 1])) others.add(j.value);
          else if (!joiners.includes(j.value)) joiners.push(j.value);
        }
        for (const o of others) if (joiners.includes(o)) joiners.splice(joiners.indexOf(o), 1);
        const prefix = nameJoiners.find((j) => joiners.includes(j.text)) ?? null;
        const member = joiners.filter((j) => j !== prefix?.text && memberAccess.includes(j));
        const within = joiners.filter((j) => j !== prefix?.text && !member.includes(j));
        return { rule: cur, joiners, prefix, member, within };
      }
      cur = head.name;
    }
  };
  const tagHead: TagHead = { sigils: [], words: [], tokens: [] };
  const readHead = (ruleName: string, seen: Set<string>): void => {
    if (seen.has(ruleName)) return;
    seen.add(ruleName);
    const put = (list: HeadItem[], text: string, declared: string | undefined) => {
      if (list.some((x) => x.text === text)) return;
      const entry = (grammar.contextualScopes ?? []).find((e) => ('token' in e ? e.token : e.literal) === text && e.within.includes(ruleName));
      list.push({ text, scope: entry?.scope ?? declared, entry });
    };
    for (const arm of expandArms(rules.get(ruleName)!.body)) {
      const [x, next] = arm.filter((e) => !isZeroWidthMarker(e.type));
      if (x?.type === 'ref' && !next) { if (rules.has(x.name)) readHead(x.name, seen); else if (!identTokens.has(x.name)) put(tagHead.tokens, x.name, tok(x.name)?.scope); }
      else if (x?.type === 'literal' && x.value !== region.hole.open) {
        if (!next && /\w/.test(x.value[0])) put(tagHead.words, x.value, grammar.scopeOverrides.get(x.value)?.[0]);
        else if (next?.type === 'ref' && identTokens.has(next.name) && !/\w/.test(x.value[0])) put(tagHead.sigils, x.value, grammar.scopeOverrides.get(x.value)?.[0]);
      }
    }
  };
  let tagName: NameShape | null = null, attr: NameShape | null = null, attrRule: string | null = null, attrAssign: string | null = null, fragment = false, dynamicTag = false, typeArgRule: string | null = null;
  for (const a of arms) {
    const n = a[1];
    if (isLit(n, region.tagClose)) fragment = true;
    if (n?.type !== 'ref') continue;
    // (a tag name written as the identifier token itself has no rule, so no shape of its own: one identifier)
    if (rules.has(n.name)) { tagName ??= nameShape(n.name); readHead(n.name, new Set()); }
    // an arm of the tag-name rule that begins with the hole opener (through rule references)
    const holeHeaded = (ruleName: string, seen: Set<string>): boolean => {
      if (seen.has(ruleName)) return false;
      seen.add(ruleName);
      return expandArms(rules.get(ruleName)?.body ?? { type: 'seq', items: [] }).some((x) =>
        isLit(x[0], region.hole.open) || (x[0]?.type === 'ref' && rules.has(x[0].name) && x.length === 1 && holeHeaded(x[0].name, seen)));
    };
    if (holeHeaded(n.name, new Set())) dynamicTag = true;
    let i = 2;
    if (isLit(a[2], region.tagOpen) && a[3]?.type === 'sep' && isLit(a[4], region.tagClose)) {
      const el = (a[3] as { element: RuleExpr }).element;
      if (el.type === 'ref') typeArgRule ??= el.name;
      i = 5;
    }
    const at = a[i]?.type === 'sep' ? (a[i] as { element: RuleExpr }).element : a[i];
    if (at?.type === 'ref' && rules.has(at.name) && !attr) {
      attr = nameShape(at.name);
      if (attr) attrRule = at.name;
      // the literal between a name and its value: in an attribute arm that begins with its name,
      // the first literal that is no name joiner
      if (attr) for (const arm of expandArms(rules.get(at.name)!.body)) {
        if (arm[0]?.type !== 'ref') continue;
        const l = arm.find((x) => x.type === 'literal' && !attr!.joiners.includes(x.value));
        if (l) { attrAssign = (l as { value: string }).value; break; }
      }
    }
  }
  for (const j of nameJoiners) if (!tagName?.joiners.includes(j.text) && !attr?.joiners.includes(j.text))
    throw new Error(`element region: \`highlight.nameJoiners\` declares \`${j.text}\`, which joins no tag or attribute name in the rules`);
  const tagTokens = (region.tagTokens ?? []).map((n) => tok(n)).filter((t): t is TokenDecl => !!t);
  return {
    region,
    name: region.name ?? grammar.name,
    closeTagText: text(region.closeTag),
    selfCloseText: text(region.selfClose),
    entry: tagOpenOnlyOpensTags(grammar, region) ? 'always' : 'operand',
    arms, tagName, tagHead, attr, attrRule, attrAssign, fragment, dynamicTag, typeArgRule,
    closeAttrs: attrRule !== null && arms.some((a) => { const at = a.findIndex((e) => e.type === 'ref' && e.name === region.closeTag); return at >= 0 && a.slice(at).some((e) => e.type === 'ref' && e.name === attrRule); }),
    ownTokens: new Set([region.text, region.closeTag, region.selfClose, ...region.tagTokens ?? [], ...(region.rawText ?? []).map((r) => r.token)].filter((x): x is string => x !== undefined)),
    tagTokens,
    highlight: region.highlight ?? {},
  };
}

/** A literal of a tag's items beside the name shape's joiners, with the texts of what may come right after it
 *  (`next`; null when something there has no text or identifier to test), whether an identifier may (`ident`) and
 *  whether the tag may end there (`last`). */
export interface AttributeLiteral { text: string; rule: string; next: string[] | null; ident: boolean; last: boolean }

/** What a tag holds between its name and its end, item by item, derived from the element arms and the attribute rule
 *  (docs/REGIONS.md, "What the generators need"). The highlighters tokenize a tag without an order between items, so
 *  each item is told by its own text or by the literal right before it. */
export interface AttributePlan {
  /** Literals an attribute's name may begin with (`@` in `@click`), each with the rule that writes it. */
  sigils: { text: string; rule: string }[];
  /** Tokens, no identifiers, that are an attribute's name (`@click` as one token). */
  nameTokens: { token: string; rule: string }[];
  /** The literals between a name and its value (`=`, `:=`: every alternative of the first one met). */
  assigns: string[];
  /** The texts a value begins with after an assign, in rule order (a quote, a bracket, the element's `tagOpen`). */
  valueOpeners: string[];
  /** Whether a value may also begin with something that has no such text (an identifier, a number). */
  openValue: boolean;
  /** Every other literal (a keyword `bind`, a separator `,`, a spread `...`). */
  literals: AttributeLiteral[];
  /** Bracket pairs in the items whose content is code (`[ … ]`, `( … )`), other than the hole. */
  groups: { open: string; close: string }[];
  /** The literals right after which an identifier is code, not a name (`x=foo`, `...rest`, `as T`). */
  codeAfter: string[];
  /** The literals right after which a value may be an element. */
  elementAfter: string[];
  /** Tokens that stand in a tag by themselves outside the region's own (a code string or number as a value). */
  tokens: string[];
  /** The texts, no words, that may touch the end of a name: what follows it, and what may begin the next item. */
  afterName: string[];
  /** The `contextualScopes` entries within the rules of these items that name one of them: the identifier of a name
   *  (`name`), and those of the sigils, name tokens and literals. */
  name: ContextualScope | undefined;
  contextual: ContextualScope[];
}

/** The attribute plan of a region (AttributePlan). A rule that contains itself, or an operator in its own body, is code: a highlighter
 *  reads it by the code grammar, so only what it can begin with counts here. */
export function attributePlan(grammar: Grammar, view: RegionView): AttributePlan {
  const { region } = view;
  const rules = new Map(grammar.rules.map((r) => [r.name, r]));
  const tokens = new Map(grammar.tokens.map((t) => [t.name, t]));
  const elementRules = new Set(grammar.rules.filter((r) => { const alts = r.body.type === 'alt' ? r.body.items : [r.body]; return alts.some((a) => isLit(a.type === 'seq' ? a.items[0] : a, region.tagOpen) && (a.type === 'seq' ? a.items : []).some((x) => x.type === 'ref' && (x.name === region.closeTag || x.name === region.selfClose))); }).map((r) => r.name));
  const CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}', [region.hole.open]: region.hole.close };
  /** The index of the literal that closes the bracket literal items[i], or -1. */
  const closerOf = (items: readonly RuleExpr[], i: number): number => {
    const open = items[i];
    if (open.type !== 'literal' || CLOSE[open.value] === undefined) return -1;
    let depth = 0;
    for (let j = i; j < items.length; j++) {
      if (isLit(items[j], open.value)) depth++;
      else if (isLit(items[j], CLOSE[open.value]) && --depth === 0) return j;
    }
    return -1;
  };
  const isCode = (name: string): boolean => {
    let code = false;
    const seen = new Set<string>();
    const visit = (e: RuleExpr, own: boolean): void => {
      if (code) return;
      switch (e.type) {
        case 'op': case 'prefix': case 'postfix': code = own; return;
        case 'seq': for (let i = 0; i < e.items.length; i++) { const j = closerOf(e.items, i); if (j > 0) i = j; else visit(e.items[i], own); } return;
        case 'alt': e.items.forEach((x) => visit(x, own)); return;
        case 'quantifier': case 'group': visit(e.body, own); return;
        case 'sep': visit(e.element, own); return;
        case 'ref':
          if (e.name === name) { code = true; return; }
          if (!rules.has(e.name) || elementRules.has(e.name) || seen.has(e.name)) return;
          seen.add(e.name); visit(rules.get(e.name)!.body, false); return;
      }
    };
    visit(rules.get(name)!.body, true);
    return code;
  };

  // The items as a graph of leaves: which may come right after which (rules inlined, a bracket pair one leaf).
  type Leaf = { kind: 'literal' | 'token' | 'ident' | 'group' | 'element'; text: string; rule: string; name: boolean; start: boolean; last: boolean; next: Set<Leaf>; prev: Set<Leaf> };
  type Part = { first: Leaf[]; last: Leaf[]; nullable: boolean };
  const leaves: Leaf[] = [];
  const nameRule = view.attr && view.attr.rule !== view.attrRule ? view.attr.rule : null;
  const EMPTY: Part = { first: [], last: [], nullable: true };
  const link = (a: Leaf[], b: Leaf[]) => { for (const x of a) for (const y of b) { x.next.add(y); y.prev.add(x); } };
  const leaf = (kind: Leaf['kind'], text: string, path: string[]): Part => {
    const l: Leaf = { kind, text, rule: path[path.length - 1] ?? '', name: kind === 'ident' && nameRule !== null && path.includes(nameRule), start: false, last: false, next: new Set(), prev: new Set() };
    leaves.push(l);
    return { first: [l], last: [l], nullable: false };
  };
  const either = (parts: Part[]): Part => ({ first: parts.flatMap((p) => p.first), last: parts.flatMap((p) => p.last), nullable: parts.some((p) => p.nullable) });
  const joined = (parts: Part[]): Part => parts.reduce((a, b) => {
    link(a.last, b.first);
    return { first: a.nullable ? [...a.first, ...b.first] : a.first, last: b.nullable ? [...a.last, ...b.last] : b.last, nullable: a.nullable && b.nullable };
  }, EMPTY);
  // what a code rule can begin with: its leaves, each also its end (what follows it is read by the code grammar)
  const codeFirst = (name: string, path: string[]): Part => {
    const seen = new Set<string>();
    const out: Part[] = [];
    const first = (e: RuleExpr): boolean /* nullable */ => {
      switch (e.type) {
        case 'literal': if (CLOSE[e.value] !== undefined) out.push(leaf('group', e.value, path)); return false;
        case 'seq': for (const it of e.items) if (!first(it)) return false; return true;
        case 'alt': return e.items.map(first).some(Boolean);
        case 'group': return first(e.body);
        case 'quantifier': return first(e.body) || e.kind !== '+';
        case 'sep': return first(e.element);
        case 'ref': {
          if (seen.has(e.name)) return false;
          seen.add(e.name);
          if (elementRules.has(e.name)) { out.push(leaf('element', region.tagOpen, path)); return false; }
          const r = rules.get(e.name);
          if (r) return first(r.body);
          out.push(leaf(tokens.get(e.name)?.identifier || view.region.innerTagTokens?.some((t) => t.token === e.name) ? 'ident' : 'token', e.name, path));
          return false;
        }
        case 'op': case 'prefix': case 'postfix': return false;
        default: return true;
      }
    };
    first(rules.get(name)!.body);
    return either(out);
  };
  const build = (e: RuleExpr, path: string[]): Part => {
    switch (e.type) {
      case 'literal': return leaf('literal', e.value, path);
      case 'seq': return seq(e.items, path);
      case 'alt': return either(e.items.map((x) => build(x, path)));
      case 'group': return build(e.body, path);
      case 'quantifier': {
        const p = build(e.body, path);
        if (e.kind !== '?') link(p.last, p.first);
        return e.kind === '+' ? p : { ...p, nullable: true };
      }
      case 'sep': {
        const p = build(e.element, path), d = leaf('literal', e.delimiter, path);
        link(p.last, d.first); link(d.last, p.first);
        return p;
      }
      case 'ref': {
        if (elementRules.has(e.name)) return leaf('element', region.tagOpen, path);
        const r = rules.get(e.name);
        if (!r) return leaf(tokens.get(e.name)?.identifier || view.region.innerTagTokens?.some((t) => t.token === e.name) ? 'ident' : 'token', e.name, path);
        if (isCode(e.name)) return codeFirst(e.name, path);
        const p = build(r.body, [...path, e.name]);
        if (e.name === view.attrRule) for (const l of p.first) l.start = true;
        return p;
      }
      default: return EMPTY;
    }
  };
  const seq = (items: readonly RuleExpr[], path: string[]): Part => {
    const parts: Part[] = [];
    for (let i = 0; i < items.length; i++) {
      const j = closerOf(items, i);
      if (j > 0) { parts.push(leaf('group', (items[i] as { value: string }).value, path)); i = j; }
      else parts.push(build(items[i], path));
    }
    return joined(parts);
  };
  for (const a of view.arms) {
    // the items after the tag name (and its type arguments) up to the tag's end
    const from = isLit(a[2], region.tagOpen) && a[3]?.type === 'sep' && isLit(a[4], region.tagClose) ? 5 : 2;
    const to = a.findIndex((x, i) => i >= from && (isLit(x, region.tagClose) || (x.type === 'ref' && x.name === region.selfClose)));
    if (isLit(a[1], region.tagClose) || to < 0) continue;
    const p = seq(a.slice(from, to), []);
    // an arm holds a repetition's body once: attributes follow each other
    for (const l of p.last) l.last = true;
    const starts = p.first.filter((l) => l.start);
    if (starts.length && !a.slice(from, to).some((x) => x.type === 'sep')) link(p.last, starts);
  }

  // Which identifiers are names: in the name rule; at an attribute's start; joined to a name by a joiner; after a
  // literal at the attribute's start when the assign may follow (`@x=…` written in the attribute rule itself).
  const joiners = new Set(view.attr?.joiners ?? []);
  const isAssignText = (l: Leaf) => l.kind === 'literal' && l.text === view.attrAssign;
  const wordy = (s: string) => /\w/.test(s[0]);
  for (let grew = true; grew;) {
    grew = false;
    for (const l of leaves) {
      if (l.kind !== 'ident' || l.name) continue;
      const lead = (p: Leaf) => p.kind === 'literal' && !wordy(p.text) && p.start && [...l.next].some(isAssignText);
      if (l.start || [...l.prev].some((p) => (p.kind === 'literal' && joiners.has(p.text) && [...p.prev].some((q) => q.name)) || lead(p))) { l.name = true; grew = true; }
    }
  }
  const quoted = (name: string) => { const t = tokens.get(name); return t ? tokenPatternStringDelimiters(t).filter((q) => t.string || view.tagTokens.includes(t) || quoteScope(q)) : []; };
  const isNameToken = (l: Leaf) => l.kind === 'token' && !quoted(l.text).length && !view.ownTokens.has(l.text) && (l.start || (nameRule !== null && l.rule === nameRule));
  const isName = (l: Leaf) => l.name || isNameToken(l);
  const isJoiner = (l: Leaf) => l.kind === 'literal' && joiners.has(l.text) && [...l.prev].some((p) => p.name);
  const isSigil = (l: Leaf) => l.kind === 'literal' && !wordy(l.text) && l.next.size > 0 && [...l.next].every((n) => n.name) && (l.start || (nameRule !== null && l.rule === nameRule && ![...l.prev].some((p) => p.name && p.rule === nameRule)));
  // the texts a leaf begins with (null: none to test)
  const texts = (l: Leaf): string[] | null => l.kind === 'token' ? (quoted(l.text).length ? quoted(l.text) : null) : l.kind === 'ident' ? null : [l.text];

  const plan: AttributePlan = { sigils: [], nameTokens: [], assigns: [], valueOpeners: [], openValue: false, literals: [], groups: [], codeAfter: [], elementAfter: [], tokens: [], afterName: [], name: undefined, contextual: [] };
  const context = (l: Leaf): void => { const e = (grammar.contextualScopes ?? []).find((c) => ('token' in c ? l.kind !== 'literal' && c.token === l.text : l.kind === 'literal' && c.literal === l.text) && c.within.includes(l.rule)); if (e) { add(plan.contextual, e); if (l.name) plan.name ??= e; } };
  const add = <T>(list: T[], x: T): void => { if (!list.some((y) => JSON.stringify(y) === JSON.stringify(x))) list.push(x); };
  // the assigns: the first one, and the literals that take the same place before a value (`alt('=', ':=')`)
  const key = (l: Leaf) => [...l.next].map((n) => leaves.indexOf(n)).sort((a, b) => a - b).join(' ');
  const firstAssigns = leaves.filter((l) => isAssignText(l) && !isJoiner(l) && !isSigil(l) && [...l.prev].some(isName));
  const isAssign = (l: Leaf) => l.kind === 'literal' && !wordy(l.text) && !isJoiner(l) && !isSigil(l) && firstAssigns.some((f) => f === l || key(f) === key(l));
  for (const l of leaves) {
    context(l);
    if (l.kind === 'group' && l.text !== region.hole.open) add(plan.groups, { open: l.text, close: CLOSE[l.text] });
    else if (l.kind === 'token' && isNameToken(l)) add(plan.nameTokens, { token: l.text, rule: l.rule });
    else if (l.kind === 'token' && !view.ownTokens.has(l.text)) add(plan.tokens, l.text);
    else if (isAssign(l)) {
      add(plan.assigns, l.text);
      for (const n of l.next) { const t = texts(n); if (t) t.forEach((x) => add(plan.valueOpeners, x)); else plan.openValue = true; }
    } else if (l.kind === 'literal' && isSigil(l)) add(plan.sigils, { text: l.text, rule: l.rule });
    else if (l.kind === 'literal' && !isJoiner(l)) {
      const next = [...l.next].filter((n) => n.kind !== 'ident').map(texts);
      const had = plan.literals.find((x) => x.text === l.text && x.rule === l.rule);
      const lit: AttributeLiteral = { text: l.text, rule: l.rule, next: next.includes(null) || !l.next.size ? null : [...new Set((next as string[][]).flat())], ident: [...l.next].some((n) => n.kind === 'ident'), last: l.last };
      if (!had) plan.literals.push(lit);
      else { had.next = had.next && lit.next && [...new Set([...had.next, ...lit.next])]; had.ident ||= lit.ident; had.last ||= lit.last; }
    }
    if (l.kind === 'literal') for (const n of l.next) {
      if (n.kind === 'ident' && !n.name) add(plan.codeAfter, l.text);
      if (n.kind === 'element') add(plan.elementAfter, l.text);
    }
    if (isName(l)) for (const n of l.next) if (!isJoiner(n)) for (const t of texts(n) ?? []) if (!wordy(t)) add(plan.afterName, t);
  }
  plan.assigns.sort((a, b) => b.length - a.length);
  return plan;
}

/** Whether a match of `p` can end with the unit `ch` (conservative: true when unsure). */
function canEndWith(p: TokenPattern, ch: string): boolean {
  if (typeof p === 'string') return p.endsWith(ch);
  switch (p.type) {
    case 'anyChar': return true;
    case 'charClass': {
      const inItems = p.items.some((it) => (it.type === 'char' ? it.value === ch : it.from <= ch && ch <= it.to));
      return p.negate ? !inItems : inItems;
    }
    case 'seq': {
      for (let i = p.items.length - 1; i >= 0; i--) {
        if (canEndWith(p.items[i], ch)) return true;
        if (!nullable(p.items[i])) return false;
      }
      return false;
    }
    case 'alt': return p.items.some((x) => canEndWith(x, ch));
    case 'repeat': return (p.max ?? 1) > 0 && canEndWith(p.body, ch);
    default: return false;
  }
}
function nullable(p: TokenPattern): boolean {
  if (typeof p === 'string') return p === '';
  switch (p.type) {
    case 'seq': return p.items.every(nullable);
    case 'alt': return p.items.some(nullable);
    case 'repeat': return p.min === 0 || nullable(p.body);
    case 'lookahead': case 'lookbehind': case 'anchor': return true;
    default: return false;
  }
}
/** A pattern that runs to the end of its line: its last item a repetition of a class without `\n`. */
function runsToLineEnd(p: TokenPattern): boolean {
  if (typeof p === 'string' || p.type !== 'seq') return false;
  const last = p.items[p.items.length - 1];
  return typeof last !== 'string' && last.type === 'repeat' && typeof last.body !== 'string' && last.body.type === 'charClass'
    && last.body.negate && last.body.items.some((it) => it.type === 'char' && it.value === '\n');
}
/** The literal text a pattern always ends with, or null. */
function closingText(p: TokenPattern): string | null {
  if (typeof p === 'string') return p || null;
  if (p.type === 'seq') { const last = p.items[p.items.length - 1]; return typeof last === 'string' && last ? last : null; }
  if (p.type === 'alt') { const c = p.items.map(closingText); return c.every((x) => x !== null && x === c[0]) ? c[0] : null; }
  return null;
}

/**
 * Where an element entered at an OPERAND position may start, as texts a highlighter tests BEFORE
 * the `tagOpen` (docs/REGIONS.md, "Entry from code"): the complement of the lexer's `prevIsValue`
 * (the regex / division decision, read from the grammar's `regexContext`).
 *   - `after`: the texts after which an operand may start: every non-word literal of the rules and
 *     operator tables that is not a value text (`divisionAfterTexts`), and the expression-head
 *     keywords (`regexAfterTexts`);
 *   - `notAfter`: value and postfix-after-value texts that end with one of `after` (`++` ends with `+`), and the closing
 *     text of a skip token whose last unit is one of `after`'s (a block comment's `*` `/`);
 *   - `dropped`: what the complement holds that a test of the text before the `tagOpen` cannot
 *     tell from a value, each with its reason: a text that is postfix after a value and prefix
 *     otherwise (`!`), and a text whose last unit can end a value token (`.` ends the number `1.`).
 * A skip token that runs to its line's end (a line comment) never stands before a `tagOpen` on its
 * own line, so it is no conflict. Null when the grammar declares no `regexContext`.
 */
export interface OperandEntry { after: string[]; notAfter: string[]; dropped: { text: string; reason: string }[] }
export function operandEntry(grammar: Grammar): OperandEntry | null {
  const rc = grammar.tokens.find((t) => t.regexContext)?.regexContext;
  if (!rc) return null;
  const lits: string[] = [];
  const add = (s: string) => { if (!lits.includes(s)) lits.push(s); };
  const walk = (e: RuleExpr): void => {
    switch (e.type) {
      case 'literal': add(e.value); return;
      case 'seq': case 'alt': e.items.forEach(walk); return;
      case 'quantifier': case 'group': case 'not': walk(e.body); return;
      case 'sep': walk(e.element); add(e.delimiter); return;
      default: return;
    }
  };
  for (const r of grammar.rules) walk(r.body);
  for (const l of grammar.precs) for (const o of l.operators) add(o.value);
  const isWord = (s: string) => /^\w/.test(s);
  const values = new Set(rc.divisionAfterTexts);
  const postfix = new Set(rc.postfixAfterValueTexts ?? []);
  const valueTokens = grammar.tokens.filter((t) => rc.divisionAfterTypes.includes(t.name));
  const skipTokens = grammar.tokens.filter((t) => t.flags.includes('skip') && !runsToLineEnd(t.pattern));
  const after: string[] = [], notAfter: string[] = [], dropped: { text: string; reason: string }[] = [];
  for (const l of lits) {
    if (isWord(l) || values.has(l)) continue;
    if (postfix.has(l)) { dropped.push({ text: l, reason: 'postfix after a value, prefix otherwise: its reading depends on what precedes it' }); continue; }
    const v = valueTokens.find((t) => canEndWith(t.pattern, l[l.length - 1]));
    if (v) { dropped.push({ text: l, reason: `its last unit can end a \`${v.name}\`` }); continue; }
    after.push(l);
  }
  for (const w of rc.regexAfterTexts) if (!after.includes(w)) after.push(w);
  // a postfix-or-prefix text that ends with one of `after` (`++` after a value) is a value text as often as not:
  // an element must not open after it either (`i++ <n`)
  for (const v of [...values, ...postfix]) if (!isWord(v) && after.some((a) => v.length > a.length && v.endsWith(a)) && !notAfter.includes(v)) notAfter.push(v);
  for (const t of skipTokens) {
    const ends = after.filter((a) => !isWord(a) && canEndWith(t.pattern, a[a.length - 1]));
    if (!ends.length) continue;
    const closing = closingText(t.pattern);
    if (closing !== null) { if (!notAfter.includes(closing)) notAfter.push(closing); continue; }
    for (const a of ends) { after.splice(after.indexOf(a), 1); dropped.push({ text: a, reason: `its last unit can end the skip token \`${t.name}\`` }); }
  }
  return { after, notAfter, dropped };
}
