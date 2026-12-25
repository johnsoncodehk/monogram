// The REFERENCE INTERPRETER of ShapeSpec v2 (src/shape/shape2-schema.ts): (spec, interpreter CST) ->
// value. It is the executable definition printers will be checked against, so it is written to
// be small and obviously correct, not fast: an arm is found by a match of the CST node's children
// against the grammar's arms in declaration order, as the parser matches (nothing is given back; the
// first arm that consumes every child wins: the parser's own tie-break), and every name comes
// from the one deriver (src/grammar/grammar-names.ts).
//
//   defineShape(grammar, spec)     type-checks the spec against the grammar and rejects anything
//                                  outside the calculus (ShapeSpecError lists every problem)
//   evaluateShape(shape, cst, src) the value of a CST node (a Program, or any node: e.g. a Stmt)
//   shapeCoverage(shape)           which (rule, arm) pairs the spec maps; what a left-out one does
//   dependencies(shape)            per (rule, arm): which inherited attributes its value reads
import type { CstChild, CstLeaf, CstNode } from '../interpreter/interpreter.ts';
import type { Grammar, RuleDecl, RuleExpr, TemplateDelimiters } from '../grammar/types.ts';
import { isKeywordLiteral, ZERO_WIDTH_MARKERS } from '../grammar/grammar-utils.ts';
import { nameRule, OP_FORM_CHILDREN, type RuleNames } from '../grammar/grammar-names.ts';
import { COOK } from './shape-cook.ts';
import * as Bag from './names.ts';
import { CHECK_COOK_FNS, COOK_FNS, CHECK_OPS, OPERATORS, kindFields, nodeKeysOf, type Check, type EmbeddedCheck, type TermTag, type InhAttr, type InhEq, type Scalar, type ShapeSpec, type Span, type Term, type ThreadEq } from './shape2-schema.ts';

// ── Values ──

/** A node value: ONE flat object, its kind and span under the shape's node keys (ShapeSpec.node:
 * by default `kind`, `start`, `end`), then its fields in the term's order (an absent one left out). */
export type ShapeNode = { [key: string]: ShapeValue };
export type ShapeValue = ShapeNode | ShapeValue[] | Scalar | { record: Record<string, ShapeValue> };

/** The spec is outside the calculus or not typed against the grammar: every problem, each
 * `<where>: <what>` (where = the spec table, the rule.arm, and the path into the term). */
export class ShapeSpecError extends Error {
  readonly problems: string[];
  constructor(shape: string, grammar: string, problems: string[]) {
    super(`shape ${JSON.stringify(shape)} does not fit grammar ${JSON.stringify(grammar)} (${problems.length} problem${problems.length > 1 ? 's' : ''}):\n  ${problems.join('\n  ')}`);
    this.problems = problems;
  }
}
/** Evaluation reached an arm the (non-total) spec does not map. */
export class ShapeUnmapped extends Error {
  readonly rule: string;
  readonly arm: string;
  constructor(rule: string, arm: string) { super(`shape: ${rule}.${arm} is not mapped (map it, or see shapeCoverage for every arm left out)`); this.rule = rule; this.arm = arm; }
}

/** `name` is not among `names`: the names, in full when they are few, else the nearest ones. */
export function nearest(names: Iterable<string>, name: string): string {
  const all = [...names];
  if (all.length === 0) return 'there are none';
  if (all.length <= 16) return `${all.length === 1 ? 'the only one is' : 'they are'}: ${all.join(', ')}`;
  const near = all.map((n) => [n, editDistance(n.toLowerCase(), name.toLowerCase())] as const).sort((a, b) => a[1] - b[1]).slice(0, 5).map(([n]) => n);
  return `nearest: ${near.join(', ')} (of ${all.length})`;
}
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// ── The static view of an arm: its named children ──

export type SlotKind = 'node' | 'leaf' | 'branch';
export type Card = 'one' | 'opt' | 'many';
/** A named child. `quants`: the repetitions / optionals around it inside its scope, outer first.
 * `delims`: the opening and closing delimiters of a template part, or of a token that always starts with
 * the same text (the `{ inside }` span). */
export type Slot = { name: string; kind: SlotKind; rule?: string; node: RuleExpr; quants: RuleExpr[]; branches?: Map<string, ScopeInfo>; delims?: [string, string] };
export type ScopeInfo = { where: string; slots: Map<string, Slot>; literals?: Slot[] };
/** The child a term's name stands for in a scope: a named one, or a literal the grammar gives no name (schema `literal`). */
export function slotIn(info: ScopeInfo, name: string): Slot | undefined {
  const own = info.slots.get(name);
  if (own || name[0] !== "'") return own;
  const [, value, i, n] = /^'(.*)'(?: (\d+) of (\d+))?$/s.exec(name) ?? [], same = (info.literals ?? []).filter((s) => s.name === value);
  const slot = same.length === Number(n ?? 1) ? same[Number(i ?? 1) - 1] : undefined;
  return slot && { ...slot, name };
}
/** The names of a scope's unnamed literals. */
const literalNames = (info: ScopeInfo): string[] => (info.literals ?? []).map((s, k, all) => {
  const n = all.filter((x) => x.name === s.name).length;
  return `'${s.name}'${n === 1 ? '' : ` ${all.slice(0, k + 1).filter((x) => x.name === s.name).length} of ${n}`}`;
});
export type ArmInfo = ScopeInfo & { rule: string; arm: string; form?: 'binary' | 'prefix' | 'postfix'; items?: RuleExpr[] };

const ZERO_WIDTH = ZERO_WIDTH_MARKERS;
const isList = (q: RuleExpr): boolean => q.type === 'sep' || (q.type === 'quantifier' && q.kind !== '?');
export const cardOf = (quants: RuleExpr[]): Card => (quants.some(isList) ? 'many' : quants.length ? 'opt' : 'one');

export type GrammarView = {
  /** The text every token of a kind starts with, for those whose pattern says so. */
  prefixes: Map<string, string>;
  rules: Map<string, RuleDecl>; tokens: Set<string>; templates: Map<string, TemplateDelimiters>; arms: Map<string, ArmInfo[]>;
  names: Map<string, RuleNames>;
  /** Each structural alternation's branch scopes, in branch order. */
  branchScopes: Map<RuleExpr, ScopeInfo[]>;
  /** Each template reference's fixed scope structure (see TemplateView). */
  templateViews: Map<RuleExpr, TemplateView>;
  expressionRule?: string;
};

/** A TEMPLATE reference (a `template` token) is read as a fixed inline alternation:
 *   noSubstitution   quasi (the whole token: a leaf)
 *   substitution     head (a leaf), then one iteration per hole: expr (the hole's rule node:
 *                    the reference's `hole` rule, else the grammar's expression rule) and part,
 *                    an alternation `middle` / `tail` holding the leaf `literal`
 * The nodes below are this view's own (no grammar node holds them); every part leaf carries its
 * delimiters from the token's template config, for the `{ inside }` span. A hole is a fresh
 * expression context: its node takes every inherited attribute's DEFAULT. */
export type TemplateView = {
  noSub: ScopeInfo; sub: ScopeInfo; middle: ScopeInfo; tail: ScopeInfo;
  quasi: RuleExpr; head: RuleExpr; iter: RuleExpr; expr: RuleExpr; part: RuleExpr; middleLit: RuleExpr; tailLit: RuleExpr;
};
function templateView(where: string, token: TemplateDelimiters, holeRule: string): TemplateView {
  const leaf = (value: string): RuleExpr => ({ type: 'literal', value });
  const quasi = leaf('$quasi'), head = leaf('$templateHead'), middleLit = leaf('$templateMiddle'), tailLit = leaf('$templateTail');
  const expr: RuleExpr = { type: 'ref', name: holeRule };
  const part: RuleExpr = { type: 'alt', items: [middleLit, tailLit] };
  const iter: RuleExpr = { type: 'quantifier', kind: '+', body: { type: 'seq', items: [expr, part] } } as RuleExpr;
  const slot = (name: string, node: RuleExpr, quants: RuleExpr[], delims: [string, string]): [string, Slot] => [name, { name, kind: 'leaf', node, quants, delims }];
  const middle: ScopeInfo = { where: `${where}.substitution part.middle`, slots: new Map([slot('literal', middleLit, [], [token.interpClose, token.interpOpen])]) };
  const tail: ScopeInfo = { where: `${where}.substitution part.tail`, slots: new Map([slot('literal', tailLit, [], [token.interpClose, token.open])]) };
  const noSub: ScopeInfo = { where: `${where}.noSubstitution`, slots: new Map([slot('quasi', quasi, [], [token.open, token.open])]) };
  const sub: ScopeInfo = {
    where: `${where}.substitution`, slots: new Map<string, Slot>([
      slot('head', head, [], [token.open, token.interpOpen]),
      ['expr', { name: 'expr', kind: 'node', rule: holeRule, node: expr, quants: [iter] }],
      ['part', { name: 'part', kind: 'branch', node: part, quants: [iter], branches: new Map([['middle', middle], ['tail', tail]]) }],
    ]),
  };
  return { noSub, sub, middle, tail, quasi, head, iter, expr, part, middleLit, tailLit };
}

function viewOf(grammar: Grammar): GrammarView {
  const g: GrammarView = {
    rules: new Map(grammar.rules.map((r) => [r.name, r])),
    tokens: new Set(grammar.tokens.map((t) => t.name)),
    templates: new Map(grammar.tokens.filter((t) => t.template).map((t) => [t.name, t.template!])),
    prefixes: new Map(grammar.tokens.flatMap((t) => { const p = t.pattern, x = typeof p === 'object' && p.type === 'seq' ? p.items[0] : null; return typeof x === 'string' && x !== '' ? [[t.name, x] as [string, string]] : []; })),
    arms: new Map(),
    names: new Map(),
    branchScopes: new Map(),
    templateViews: new Map(),
    expressionRule: grammar.expressionRule,
  };
  for (const r of grammar.rules) g.arms.set(r.name, armsOf(g, r));
  return g;
}

function armsOf(g: GrammarView, rule: RuleDecl): ArmInfo[] {
  const names = nameRule(rule);
  g.names.set(rule.name, names);
  const alts = rule.body.type === 'alt' ? rule.body.items : [rule.body];
  const out: ArmInfo[] = [];
  const opMarker = (e: RuleExpr): boolean => e.type === 'op' || e.type === 'prefix' || e.type === 'postfix';
  for (const alt of alts) {
    const raw = alt.type === 'seq' ? alt.items : [alt];
    const items = raw[0]?.type === 'notLeftLeaf' ? raw.slice(1) : raw;
    if (items.some(opMarker)) continue;
    const arm = names.armOf.get(alt)!.name;
    const info: ArmInfo = { rule: rule.name, arm, where: `${rule.name}.${arm}`, slots: new Map(), items };
    for (const it of items) walk(g, names, it, [], info);
    out.push(info);
  }
  if (names.ops) {
    for (const form of ['binary', 'prefix', 'postfix'] as const) {
      const arm = names.ops[form];
      const info: ArmInfo = { rule: rule.name, arm, where: `${rule.name}.${arm}`, slots: new Map(), form };
      for (const nm of OP_FORM_CHILDREN[form]) {
        info.slots.set(nm, nm === 'op'
          ? { name: nm, kind: 'leaf', node: { type: 'literal', value: '' }, quants: [] }
          : { name: nm, kind: 'node', rule: rule.name, node: { type: 'ref', name: rule.name }, quants: [] });
      }
      out.push(info);
    }
  }
  return out;
}

function walk(g: GrammarView, names: RuleNames, it: RuleExpr, quants: RuleExpr[], scope: ScopeInfo): void {
  const add = (kind: SlotKind, rule?: string, branches?: Map<string, ScopeInfo>): void => {
    const slot = names.childOf.get(it);
    if (!slot) return;
    scope.slots.set(slot.name, { name: slot.name, kind, rule, node: it, quants, branches });
  };
  switch (it.type) {
    case 'ref': {
      const delims = g.templates.get(it.name);
      if (delims) {
        const holeRule = it.hole ?? g.expressionRule;
        if (!holeRule) throw new Error(`shape2: ${scope.where}: the template ${it.name} has no hole rule (the grammar declares no expression rule)`);
        const v = templateView(`${scope.where} ${names.childOf.get(it)?.name ?? it.name}`, delims, holeRule);
        g.templateViews.set(it, v);
        add('branch', undefined, new Map([['noSubstitution', v.noSub], ['substitution', v.sub]]));
      } else if (g.tokens.has(it.name)) { add('leaf'); if (g.prefixes.has(it.name) && names.childOf.has(it)) scope.slots.get(names.childOf.get(it)!.name)!.delims = [g.prefixes.get(it.name)!, '']; }
      else add('node', it.name);
      return;
    }
    case 'literal':
      if (names.childOf.has(it)) add('leaf');
      else (scope.literals ??= []).push({ name: it.value, kind: 'leaf', node: it, quants });
      return;
    case 'group': walk(g, names, it.body, quants, scope); return;
    case 'seq': for (const s of it.items) walk(g, names, s, quants, scope); return;
    case 'quantifier': walk(g, names, it.body, [...quants, it], scope); return;
    case 'sep': walk(g, names, it.element, [...quants, it], scope); return;
    case 'alt': {
      if (it.items.length > 0 && it.items.every((x) => x.type === 'literal')) { add('leaf'); return; }
      const branches = new Map<string, ScopeInfo>();
      for (const b of it.items) {
        const bn = names.armOf.get(b)!.name;
        const bs: ScopeInfo = { where: `${scope.where} ${names.childOf.get(it)!.name}.${bn}`, slots: new Map() };
        walk(g, names, b, [], bs);
        branches.set(bn, bs);
      }
      g.branchScopes.set(it, [...branches.values()]);
      add('branch', undefined, branches);
      return;
    }
    default:
      if (!ZERO_WIDTH.has(it.type)) throw new Error(`shape2: unexpected grammar item ${it.type}`);
  }
}

// ── Matching a CST node to its arm ──

type Item =
  | { k: 'node'; node: CstNode; hole?: true }
  | { k: 'leaf'; leaf: CstLeaf }
  | { k: 'branch'; name: string; info: ScopeInfo; frame: Frame; start: number; end: number };
/** What one scope (an arm, a branch, one iteration) matched: its captures by grammar node, and
 * the iterations of each repetition / optional directly inside it. */
type Frame = { caps: Map<RuleExpr, Item>; iters: Map<RuleExpr, Frame[]> };
const newFrame = (): Frame => ({ caps: new Map(), iters: new Map() });
type Matched = { info: ArmInfo; frame: Frame };

const isLeaf = (c: CstChild | undefined): c is CstLeaf => c !== undefined && 'tokenType' in c;
const spanOfItem = (it: Item): { start: number; end: number } =>
  it.k === 'node' ? { start: it.node.offset, end: it.node.end }
  : it.k === 'leaf' ? { start: it.leaf.offset, end: it.leaf.end }
  : { start: it.start, end: it.end };

/** A template reference's item: the fixed alternation of TemplateView over the token (a leaf: no
 * substitution) or the `$template` node the parser builds (head, then hole / middle pairs, then
 * the last hole and the tail). */
function templateItem(v: TemplateView, c: CstChild): Item {
  const frame = newFrame();
  if (isLeaf(c)) {
    frame.caps.set(v.quasi, { k: 'leaf', leaf: c });
    return { k: 'branch', name: 'noSubstitution', info: v.noSub, frame, start: c.offset, end: c.end };
  }
  const kids = c.children;
  frame.caps.set(v.head, { k: 'leaf', leaf: kids[0] as CstLeaf });
  const its: Frame[] = [];
  for (let k = 1; k < kids.length; k += 2) {
    const it = newFrame();
    it.caps.set(v.expr, { k: 'node', node: kids[k] as CstNode, hole: true });
    const lit = kids[k + 1] as CstLeaf;
    const tail = lit.tokenType === '$templateTail';
    const pf = newFrame();
    pf.caps.set(tail ? v.tailLit : v.middleLit, { k: 'leaf', leaf: lit });
    it.caps.set(v.part, { k: 'branch', name: tail ? 'tail' : 'middle', info: tail ? v.tail : v.middle, frame: pf, start: lit.offset, end: lit.end });
    its.push(it);
  }
  frame.iters.set(v.iter, its);
  return { k: 'branch', name: 'substitution', info: v.sub, frame, start: c.offset, end: c.end };
}

const tested = new WeakMap<RuleExpr, boolean>();
/** Whether `e` holds a zero-width test. */
function hasTest(e: RuleExpr): boolean {
  let t = tested.get(e);
  if (t === undefined) {
    t = ZERO_WIDTH.has(e.type) || (e.type === 'seq' || e.type === 'alt' ? e.items.some(hasTest) : e.type === 'sep' ? hasTest(e.element) : e.type === 'group' || e.type === 'quantifier' ? hasTest(e.body) : false);
    tested.set(e, t);
  }
  return t;
}

function matchArm(g: GrammarView, n: CstNode, src: string): Matched {
  const all = g.arms.get(n.rule);
  if (!all) throw new Error(`shape2: no rule ${n.rule} in the grammar`);
  const kids = n.children;
  // A node that carries its arm (the parser's decision, `parse(…, { arms: true })`) is bound in
  // that arm only; its children not deriving from it is a defect, not a reason to try another.
  const arms = n.arm === undefined ? all : all.filter((a) => a.arm === n.arm);
  if (n.arm !== undefined && arms.length !== 1) throw new Error(`shape2: ${n.rule} has no arm ${n.arm} (the node at ${n.offset}..${n.end} records it)`);
  const opAt = kids.findIndex((c) => isLeaf(c) && c.tokenType === '$operator');
  const opForm = n.arm !== undefined ? arms[0]!.form : opAt < 0 ? undefined : kids.length === 3 ? 'binary' : opAt === 0 ? 'prefix' : 'postfix';
  if (opForm !== undefined) {
    const info = arms.find((a) => a.form === opForm)!;
    const frame = newFrame();
    OP_FORM_CHILDREN[opForm].forEach((nm, i) => {
      const s = info.slots.get(nm)!;
      frame.caps.set(s.node, nm === 'op' ? { k: 'leaf', leaf: kids[i] as CstLeaf } : { k: 'node', node: kids[i] as CstNode });
    });
    return { info, frame };
  }
  const names = g.names.get(n.rule)!;
  // The recorded arm: its children are bound by the choices the parser recorded with it (CstNode.took), none made again. A
  // choice read off the children can be another one: the parser gave a match up for what failed behind it, and the children
  // do not say so.
  let took: number[] | null = null, t = 0;
  if (n.arm !== undefined) {
    const info = arms[0]!, frame = newFrame();
    took = n.took ?? [];
    if (info.items && greedySeq(info.items, 0, frame) === kids.length && t === took.length) return { info, frame };
  }
  // Not recorded: the first arm whose greedy path takes every child. An arm with a zero-width test (`not`, `sameLine`) is searched: the
  // children do not say where the test ended a repetition. So is every arm when no greedy path does.
  else for (const search of [false, true]) for (const info of arms) {
    if (!info.items) continue;
    const frame = newFrame();
    if (search || info.items.some(hasTest) ? seqM(info.items, 0, 0, frame, (i) => i === kids.length) : greedySeq(info.items, 0, frame) === kids.length) return { info, frame };
  }
  throw new Error(`shape2: ${n.arm !== undefined ? `the recorded arm ${n.arm} of ${n.rule} does not match` : `no arm of ${n.rule} matches`} the CST node at ${n.offset}..${n.end}`);

  /** The binder: where `e` matched from child i ends (-1: no match), its captures in `f`. A choice is the recorded one, else it is
   *  greedy (every repetition and option takes what it can, an alternation its first match, nothing is given back), as
   *  gen-cst-match.ts binds. */
  function greedySeq(items: RuleExpr[], i: number, f: Frame): number {
    for (const it of items) { i = greedy(it, i, f); if (i < 0) return -1; }
    return i;
  }
  function greedy(e: RuleExpr, i: number, f: Frame): number {
    const c = kids[i];
    const take = (item: Item): number => { if (names.childOf.has(e) || e.type === 'literal') f.caps.set(e, item); return i + 1; };
    const isLit = (value: string, x: CstChild | undefined): x is CstLeaf =>
      isLeaf(x) && x.tokenType === (isKeywordLiteral(value) ? '$keyword' : '$punct') && src.slice(x.offset, x.end) === value;
    switch (e.type) {
      case 'literal': return isLit(e.value, c) ? take({ k: 'leaf', leaf: c }) : -1;
      case 'ref': {
        if (c === undefined) return -1;
        if (g.tokens.has(e.name)) {
          if (isLeaf(c) ? c.tokenType !== e.name : !(g.templates.has(e.name) && c.rule === '$template')) return -1;
          const v = g.templateViews.get(e);
          return take(v ? templateItem(v, c) : { k: 'leaf', leaf: c as CstLeaf });
        }
        return isLeaf(c) || c.rule !== e.name ? -1 : take({ k: 'node', node: c });
      }
      case 'group': return greedy(e.body, i, f);
      case 'seq': return greedySeq(e.items, i, f);
      case 'alt': {
        if (e.items.length > 0 && e.items.every((x) => x.type === 'literal')) {
          t++;   // (which literal it was is the leaf's text)
          return e.items.some((x) => isLit((x as { value: string }).value, c)) ? take({ k: 'leaf', leaf: c as CstLeaf }) : -1;
        }
        const tags = names.branches.get(e)!;
        for (let b = took ? took[t++]! : 0; b < e.items.length; b++) {
          const bf = newFrame();
          const j = greedy(e.items[b], i, bf);
          if (j < 0 && took) return -1;
          if (j < 0) continue;
          const start = j > i ? kids[i].offset : (c?.offset ?? n.end);
          if (names.childOf.has(e)) f.caps.set(e, { k: 'branch', name: tags[b].name, info: g.branchScopes.get(e)![b], frame: bf, start, end: j > i ? kids[j - 1].end : start });
          return j;
        }
        return -1;
      }
      case 'quantifier': {
        const max = took ? took[t++]! : e.kind === '?' ? 1 : Infinity;
        const its: Frame[] = [];
        let j = i, none = took !== null;
        while (its.length < max) {
          const it = newFrame();
          const j2 = greedy(e.body, j, it);
          if (j2 < 0 && took) return -1;
          if (j2 < 0 || j2 === j) { none = j2 === j; break; }   // no match, or a zero-width iteration, which is none: the repetition ends
          its.push(it);
          j = j2;
        }
        if (e.kind === '+' && its.length === 0 && !none) return -1;   // (one that can match nothing did: no iteration, and a match)
        f.iters.set(e, its);
        return j;
      }
      case 'sep': {
        // element (delimiter element)* delimiter?, or nothing (the parsers' sep).
        const its: Frame[] = [];
        let j = i;
        for (let left = took ? took[t++]! : Infinity; left > 1; left -= 2) {   // (1: a delimiter ended the list)
          const it = newFrame();
          const j2 = greedy(e.element, j, it);
          if (j2 < 0) { if (took) return -1; break; }
          its.push(it);
          j = j2;
          const d = kids[j];
          if (left === 2 || !isLit(e.delimiter, d)) { f.caps.delete(e); break; }
          f.caps.set(e, { k: 'leaf', leaf: d });   // the delimiter no element follows (`trailing`)
          j++;
        }
        f.iters.set(e, its);
        return j;
      }
      default:
        if (ZERO_WIDTH.has(e.type)) return i;
        throw new Error(`shape2: unexpected grammar item ${e.type}`);
    }
  }
  function seqM(items: RuleExpr[], k: number, i: number, f: Frame, done: (i: number) => boolean): boolean {
    if (k === items.length) return done(i);
    return m(items[k], i, f, (j) => seqM(items, k + 1, j, f, done));
  }
  function cap(e: RuleExpr, f: Frame, item: Item, i: number, done: (i: number) => boolean): boolean {
    const named = names.childOf.has(e) || e.type === 'literal';
    if (named) f.caps.set(e, item);
    if (done(i)) return true;
    if (named) f.caps.delete(e);
    return false;
  }
  function iterate(q: RuleExpr, f: Frame, its: Frame[], done: () => boolean): boolean {
    f.iters.set(q, its);
    if (done()) return true;
    f.iters.delete(q);
    return false;
  }
  function m(e: RuleExpr, i: number, f: Frame, done: (i: number) => boolean): boolean {
    const c = kids[i];
    switch (e.type) {
      case 'literal': {
        const tt = isKeywordLiteral(e.value) ? '$keyword' : '$punct';
        if (!isLeaf(c) || c.tokenType !== tt || src.slice(c.offset, c.end) !== e.value) return false;
        return cap(e, f, { k: 'leaf', leaf: c }, i + 1, done);
      }
      case 'ref': {
        if (c === undefined) return false;
        if (g.tokens.has(e.name)) {
          if (isLeaf(c) ? c.tokenType !== e.name : !(g.templates.has(e.name) && c.rule === '$template')) return false;
          const v = g.templateViews.get(e);
          return cap(e, f, v ? templateItem(v, c) : { k: 'leaf', leaf: c as CstLeaf }, i + 1, done);
        }
        if (isLeaf(c) || c.rule !== e.name) return false;
        return cap(e, f, { k: 'node', node: c }, i + 1, done);
      }
      case 'group': return m(e.body, i, f, done);
      case 'seq': return seqM(e.items, 0, i, f, done);
      case 'alt': {
        if (e.items.length > 0 && e.items.every((x) => x.type === 'literal')) {
          for (const x of e.items) {
            const tt = isKeywordLiteral((x as { value: string }).value) ? '$keyword' : '$punct';
            if (isLeaf(c) && c.tokenType === tt && src.slice(c.offset, c.end) === (x as { value: string }).value) {
              return cap(e, f, { k: 'leaf', leaf: c }, i + 1, done);
            }
          }
          return false;
        }
        const tags = names.branches.get(e)!;
        for (let b = 0; b < e.items.length; b++) {
          const bf = newFrame();
          const ok = m(e.items[b], i, bf, (j) => {
            const start = j > i ? kids[i].offset : (c?.offset ?? n.end);
            const end = j > i ? kids[j - 1].end : start;
            return cap(e, f, { k: 'branch', name: tags[b].name, info: g.branchScopes.get(e)![b], frame: bf, start, end }, j, done);
          });
          if (ok) return true;
        }
        return false;
      }
      case 'quantifier': {
        const min = e.kind === '+' ? 1 : 0;
        const max = e.kind === '?' ? 1 : Infinity;
        const its: Frame[] = [];
        let none = false;   // a `+` whose body can match nothing
        const loop = (j: number): boolean => {
          if (its.length < max) {
            const it = newFrame();
            const more = m(e.body, j, it, (j2) => {
              if (j2 === j) { none = true; return false; }   // a zero-width iteration ends the repetition
              its.push(it);
              if (loop(j2)) return true;
              its.pop();
              return false;
            });
            if (more) return true;
          }
          return (its.length >= min || none) && iterate(e, f, [...its], () => done(j));
        };
        return loop(i);
      }
      case 'sep': {
        // element (delimiter element)* delimiter?, or nothing (the parsers' sep).
        const its: Frame[] = [];
        const isDelim = (j: number): boolean => {
          const d = kids[j];
          return isLeaf(d) && d.tokenType === (isKeywordLiteral(e.delimiter) ? '$keyword' : '$punct') && src.slice(d.offset, d.end) === e.delimiter;
        };
        const element = (j: number): boolean => {
          const it = newFrame();
          return m(e.element, j, it, (j2) => {
            its.push(it);
            if (isDelim(j2) && (element(j2 + 1) || iterate(e, f, [...its], () => done(j2 + 1)))) return true;
            if (iterate(e, f, [...its], () => done(j2))) return true;
            its.pop();
            return false;
          });
        };
        return element(i) || iterate(e, f, [], () => done(i));
      }
      default:
        if (ZERO_WIDTH.has(e.type)) return done(i);
        throw new Error(`shape2: unexpected grammar item ${e.type}`);
    }
  }
}

/** A slot's items under a frame: `quants` are the slot's repetitions below that frame. An absent
 * optional is `undefined` (a hole inside a repetition) or nothing (when a repetition is inside). */
function collect(f: Frame, quants: RuleExpr[], node: RuleExpr): (Item | undefined)[] {
  if (quants.length === 0) return [f.caps.get(node)];
  const [q, ...rest] = quants;
  const its = f.iters.get(q) ?? [];
  if (q.type === 'quantifier' && q.kind === '?' && its.length === 0) return rest.some(isList) ? [] : [undefined];
  return its.flatMap((it) => collect(it, rest, node));
}

// ── Loading: the static check ──

/** An inherited equation that reads a leaf to the RIGHT of the child it hands context to (not
 * L-attributed): a parser that builds nodes as it goes has built that child before it reads the
 * deciding leaf. `reads`: those leaves. */
export type RightDependent = { rule: string; arm: string; child: string; attr: string; reads: string[] };
/** A shape: its spec, checked once against its grammar (`defineShape`). Every consumer (the
 * evaluator, coverage, the dependency analysis, and the emitted builders next) reads this, never
 * an unchecked spec. */
export type Shape = { spec: ShapeSpec; source: Grammar; grammar: GrammarView; rightDependent: RightDependent[] };

/** A static scope: an arm, a branch, or one iteration (`base`: the repetitions consumed to reach
 * it), with the variables bound around it. */
type SScope = { info: ScopeInfo; base: RuleExpr[]; outer?: SScope; vars: Set<string>; nodeVars?: Set<string> };
const startsWith = (a: RuleExpr[], p: RuleExpr[]): boolean => p.every((q, i) => a[i] === q);

function resolveStatic(s: SScope, name: string): { slot: Slot; card: Card; scope: SScope } | undefined {
  const slot = slotIn(s.info, name);
  if (slot && startsWith(slot.quants, s.base)) return { slot, card: cardOf(slot.quants.slice(s.base.length)), scope: s };
  return s.outer ? resolveStatic(s.outer, name) : undefined;
}
/** The child names a term in scope `s` can read: its own, then the enclosing scopes'. */
function visibleNames(s: SScope): string[] {
  const out: string[] = [];
  for (let x: SScope | undefined = s; x; x = x.outer) for (const [n, sl] of x.info.slots) if (startsWith(sl.quants, x.base) && !out.includes(n)) out.push(n);
  for (let x: SScope | undefined = s; x; x = x.outer) out.push(...literalNames(x.info).filter((n) => !out.includes(n)));
  return out;
}
const hasVar = (s: SScope, name: string): boolean => s.vars.has(name) || (s.outer ? hasVar(s.outer, name) : false);
/** Whether `name` is bound (innermost binding first) to a nodes attribute. */
const hasNodesVar = (s: SScope, name: string): boolean => s.vars.has(name) ? (s.nodeVars?.has(name) ?? false) : (s.outer ? hasNodesVar(s.outer, name) : false);

type Ty = 'string' | 'number' | 'bool' | 'null' | 'node' | 'list' | 'nodes' | 'record' | 'names' | 'any';

/** Check `spec` against `grammar` and return the shape. The grammar's TYPE carries its rule names
 * (`Grammar<R>` from defineGrammar), so a rule key that is not one is a TypeScript error; every
 * other name (arm, child, attribute, field) and every term is checked here, and every problem is
 * reported at once (ShapeSpecError). An arm the spec leaves out is UNMAPPED: evaluating it throws
 * ShapeUnmapped (it is never passed through implicitly: a pass-through is written `child(x)`);
 * with `total: true` a left-out arm of a mapped rule is a load error instead. */
export function defineShape<const R extends string>(grammar: Grammar & { rules: readonly { name: R }[] }, spec: ShapeSpec<NoInfer<R>>): Shape;
export function defineShape(grammar: Grammar, spec: ShapeSpec): Shape { return loadSpec(grammar, spec); }

/** The loader of a shape, and of a checks spec (src/shape/checks.ts) when `checks` is given: then
 * `spec` holds its attributes and no values, inherited equations and checks are scalars over the
 * whole parent arm ('checkeq': the tree is finished when they are read, so no L-attributed limit),
 * synthesized equations may fold, and an inherited attribute may be `copy`. */
export function loadSpec(grammar: Grammar, spec: ShapeSpec, checks?: Record<string, Record<string, Check[]>>): Shape {
  const forChecks = checks !== undefined;
  const keys = nodeKeysOf(spec);
  const nodeKeyNames = [keys.kind, keys.start, keys.end];
  const g = viewOf(grammar);
  const problems: string[] = [];
  const err = (where: string, msg: string): void => { problems.push(`${where}: ${msg}`); };
  const syns = spec.synthesized ?? {};
  const inhs = spec.inherited ?? {};
  // Every attribute's type, before anything that reads one: a term over an attribute without a type would pass for any type, and
  // what the attribute is where no equation gives it, and how a generated check holds its value, come from the type.
  const scalars = ['string', 'number', 'bool'], types = forChecks ? [...scalars, 'names'] : scalars;
  for (const [kind, attrs, may] of [['synthesized', syns, types], ['inherited', inhs, forChecks ? types : [...types, 'nodes']]] as const) {
    for (const [attr, d] of Object.entries(attrs)) if (!may.includes(d.type)) err(`${kind} ${attr}`, `the type is one of ${may.join(', ')}; it ${d.type === undefined ? 'has none' : `is ${JSON.stringify(d.type)}`}`);
  }
  if (problems.length) throw new ShapeSpecError(spec.name, grammar.name, problems);
  const armIn = (rule: string, arm: string): ArmInfo | undefined => g.arms.get(rule)?.find((a) => a.arm === arm);
  const known = new Set(Object.keys(OPERATORS));
  const rightDependent: RightDependent[] = [];
  // The RECORD-VALUED rules (see `get` in shape2-schema.ts): rule -> its field names.
  const recordRules = new Map<string, Set<string>>();
  const nodeFields = kindFields(spec);
  /** Whether a term reads the whole value of the child `name`. */
  const uses = (x: unknown, name: string): boolean => x !== null && typeof x === 'object' && ((((x as Term).t === 'child' || (x as Term).t === 'with') && (x as { name: string }).name === name) || Object.values(x).some((y) => uses(y, name)));
  for (const [rule, arms] of Object.entries(spec.rules ?? {})) {
    if (arms === null || typeof arms !== 'object') continue;
    const terms = Object.entries(arms as Record<string, Term>);
    const recs = terms.filter(([, t]) => t?.t === 'record');
    if (recs.length === 0) continue;
    if (recs.length < terms.length) { err(`rules ${rule}`, `a record-valued rule maps every arm to a record (${terms.filter(([, t]) => t?.t !== 'record').map(([a]) => a).join(', ')} ${terms.length - recs.length > 1 ? 'are' : 'is'} not)`); continue; }
    const fieldsOf = (t: Term): string => Object.keys((t as { fields: object }).fields ?? {}).sort().join(', ');
    const want = fieldsOf(recs[0][1]);
    for (const [a, t] of recs) if (fieldsOf(t) !== want) err(`rules ${rule}.${a}`, `a record-valued rule's arms all have the same fields (${recs[0][0]}: ${want}; ${a}: ${fieldsOf(t)}); write \`absent\` for a field an arm has no value for`);
    recordRules.set(rule, new Set(Object.keys((recs[0][1] as { fields: object }).fields ?? {})));
  }

  // Every rule / arm key must exist; under `total` every arm of a mapped rule must be mapped.
  const eachArmKey = (where: string, table: Record<string, Record<string, unknown>>, visit: (a: ArmInfo, v: unknown, w: string) => void): void => {
    for (const [rule, arms] of Object.entries(table)) {
      if (!g.arms.has(rule)) { err(`${where} ${rule}`, `the grammar has no rule ${rule} (${nearest(g.arms.keys(), rule)})`); continue; }
      if (arms === null || typeof arms !== 'object') { err(`${where} ${rule}`, 'must map arm names to terms'); continue; }
      for (const [arm, v] of Object.entries(arms)) {
        const a = armIn(rule, arm);
        if (!a) { err(`${where} ${rule}.${arm}`, `${rule} has no arm ${arm} (its arms: ${nearest(g.arms.get(rule)!.map((x) => x.arm), arm)})`); continue; }
        visit(a, v, `${where} ${rule}.${arm}`);
      }
    }
  };
  eachArmKey('rules', spec.rules, (a, v, w) => term(v, { info: a, base: [], vars: new Set() }, w, 'value', a));
  if (spec.total) {
    for (const rule of Object.keys(spec.rules)) for (const a of g.arms.get(rule) ?? []) {
      if (!(a.arm in spec.rules[rule])) err(`rules ${rule}.${a.arm}`, 'not mapped (the spec is total)');
    }
  }
  for (const [attr, d] of Object.entries(syns)) {
    eachArmKey(`synthesized ${attr}`, d.rules, (a, v, w) => {
      const ty = term(v, { info: a, base: [], vars: new Set() }, w, 'syn', a);
      if (!scalarOk(ty, d.type)) err(w, `a ${d.type} attribute's equation has type ${ty}`);
    });
  }
  for (const [attr, d] of Object.entries(inhs)) {
    if (d.type === 'nodes') { nodesAttr(attr, d); continue; }
    if (d.copy !== undefined && typeof d.copy !== 'boolean') err(`inherited ${attr}`, 'copy is true or false');
    // A shape's dependency analysis (`dependencies`) reads equations only; an autocopy would hide a
    // context dependency from it, so a shape has none.
    if (d.copy && !forChecks) err(`inherited ${attr}`, 'copy (autocopy) is a checks spec\'s (src/shape/checks.ts); a shape writes each copy as an equation');
    eachArmKey(`inherited ${attr}`, d.rules, (a, v, w) => {
      if (v === null || typeof v !== 'object') { err(w, 'must map child names to equations'); return; }
      const eqs = Object.entries(v as Record<string, InhEq>);
      if (eqs.length > 1 && eqs.some(([, e]) => e?.t === 'thread')) err(w, `an arm threading ${attr} has no other equation for it (its elements take the threaded state)`);
      for (const [kid, eq] of eqs) {
        if (eq?.t === 'thread') { threadEq(a, kid, eq, d, `${w}.${kid}`); continue; }
        if (eq?.t === 'own' && !forChecks) { err(`${w}.${kid}`, 'own is a checks spec\'s equation (src/shape/checks.ts)'); continue; }
        const r = findSlotAnywhere(a, kid);
        if (!r) err(`${w}.${kid}`, `${a.where} has no child ${kid} (its children: ${nearest(slotOrder(a).keys(), kid)})`);
        else if (r.kind !== 'node') err(`${w}.${kid}`, `the child ${kid} is a ${r.kind}; only a rule node has inherited attributes`);
        const e = eq as Term;
        if (e?.t === 'const') { if (!scalarOk(constTy(e.value), d.type)) err(`${w}.${kid}`, `a ${d.type} attribute's equation is ${JSON.stringify(e.value)}`); }
        else if (e?.t === 'inh') { if (!(e.attr in inhs)) err(`${w}.${kid}`, `no inherited attribute ${e.attr}`); else if (inhs[e.attr].type !== d.type) err(`${w}.${kid}`, `copies ${e.attr} (${inhs[e.attr].type}) into a ${d.type} attribute`); }
        else if (forChecks) {
          for (const s of eq.t === 'own' ? scopesHolding(a, kid) : [{ info: a, base: [], vars: new Set<string>() }]) {
            const ty = term(eq.t === 'own' ? eq.of : e, s, `${w}.${kid}`, 'checkeq', a);
            if (!scalarOk(ty, d.type)) err(`${w}.${kid}`, `a ${d.type} attribute's equation has type ${ty}`);
          }
        } else {
          // A scalar over the parent arm's own LEAVES and its inherited attributes (INH_EQ_OPS).
          const reads = new Set<string>();
          const ty = term(e, { info: a, base: [], vars: new Set() }, `${w}.${kid}`, 'inheq', a, reads);
          if (!scalarOk(ty, d.type)) err(`${w}.${kid}`, `a ${d.type} attribute's equation has type ${ty}`);
          if (r) {
            const order = slotOrder(a);
            const right = [...reads].filter((nm) => (order.get(nm) ?? -1) > (order.get(kid) ?? Infinity)).sort();
            if (right.length) rightDependent.push({ rule: a.rule, arm: a.arm, child: kid, attr, reads: right });
          }
        }
      }
    });
    if ((d.type as string) !== 'names' && !scalarOk(constTy(d.default), d.type)) err(`inherited ${attr}`, `default ${JSON.stringify(d.default)} is not a ${d.type}`);
  }
  // A scalar attribute's `inh` copy or thread init of a nodes attribute fails the type check above
  // (`copies modifiers (nodes) into a bool attribute`).
  if (checks) {
    eachArmKey('checks', checks, (a, v, w) => {
      if (!Array.isArray(v)) { err(w, 'must map an arm to a list of checks'); return; }
      v.forEach((ch: Check, i) => {
        const at = `${w}[${i}]`;
        if (ch === null || typeof ch !== 'object') { err(at, 'a check is { id, when, at?, message }'); return; }
        if (typeof ch.id !== 'string' || !ch.id) err(at, 'id is a non-empty string');
        if ('leaf' in ch) { embedded(ch, a, at); return; }
        if (typeof ch.message !== 'string' || !ch.message) err(at, 'message is a non-empty string');
        if ('at' in ch && ch.at !== undefined) {
          const r = typeof ch.at === 'string' ? findSlotAnywhere(a, ch.at) : undefined;
          if (!r) err(at, `at: ${a.where} has no child ${String(ch.at)} (its children: ${nearest(slotOrder(a).keys(), String(ch.at))})`);
          else if (r.kind === 'branch') err(at, `at: ${ch.at} is an inline alternation; a diagnostic spans a leaf or a rule node`);
        }
        const [of, key, want] = 'each' in ch ? [ch.each, 'each', 'names'] as const : [ch.when, 'when', 'bool'] as const;
        const ty = term(of, { info: a, base: [], vars: new Set() }, `${at} ${key}`, 'checkeq', a);
        if (ty !== want && ty !== 'any') err(`${at} ${key}`, `must be a ${want}, is a ${ty}`);
      });
    });
  }
  if (problems.length) throw new ShapeSpecError(spec.name, grammar.name, problems);
  return { spec, source: grammar, grammar: g, rightDependent };

  /** A node-valued attribute (NodesAttr): every equation is a list built from children strictly
   * to the LEFT of the child it feeds (so L-attributed by construction: never right-dependent). */
  function nodesAttr(attr: string, d: InhAttr): void {
    if ('default' in d && !(Array.isArray(d.default) && d.default.length === 0)) err(`inherited ${attr}`, `a nodes attribute's default is the empty list (it has no other), not ${JSON.stringify(d.default)}`);
    eachArmKey(`inherited ${attr}`, d.rules, (a, v, w) => {
      if (v === null || typeof v !== 'object') { err(w, 'must map child names to equations'); return; }
      const order = slotRanges(a);
      for (const [kid, eq] of Object.entries(v as Record<string, InhEq>)) {
        const at = `${w}.${kid}`;
        if (eq?.t === 'thread') { err(at, `a nodes attribute is not threaded (its equation is a list built from the children left of ${kid})`); continue; }
        const r = findSlotAnywhere(a, kid);
        if (!r) { err(at, `${a.where} has no child ${kid} (its children: ${nearest(slotOrder(a).keys(), kid)})`); continue; }
        if (r.kind !== 'node') { err(at, `the child ${kid} is a ${r.kind}; only a rule node has inherited attributes`); continue; }
        const reads = new Set<Slot>();
        const ty = term(eq, { info: a, base: [], vars: new Set() }, at, 'nodeseq', a, undefined, reads);
        if (ty !== 'list' && ty !== 'any') err(at, `a nodes attribute's equation is a list (of the nodes it hands ${kid}), not a ${ty}`);
        const fed = order.get(r)!;
        for (const s of reads) {
          const o = order.get(s);
          if (o && o.last >= fed.first) err(at, `reads ${s.name}, which is not to the LEFT of ${kid}: a nodes attribute is built from what the parser has consumed before it calls ${kid} (L-attributed by construction)`);
        }
      }
    });
  }

  /** A threaded equation: on a repeated child of the arm's own scope; `init` as any inherited
   * equation; `next` a scalar of the attribute's type over the accumulator and the element. */
  function threadEq(a: ArmInfo, kid: string, eq: ThreadEq, d: InhAttr, w: string): void {
    const slot = a.slots.get(kid);
    const at = slot ? slot.quants.map(isList).lastIndexOf(true) : -1;
    if (!slot) { err(w, `thread: ${a.where} has no child ${kid} of its own (a thread runs over a repetition of the arm itself; its children: ${nearest(a.slots.keys(), kid)})`); return; }
    if (at < 0) { err(w, `thread: ${kid} is not repeated; a thread runs over the elements of a repetition`); return; }
    if (slot.kind !== 'node' && slot.kind !== 'branch') err(w, `thread: ${kid} is a ${slot.kind}; the elements must hold rule nodes`);
    const init = eq.init as Term;
    if (init?.t === 'const') { if (!scalarOk(constTy(init.value), d.type)) err(`${w} init`, `a ${d.type} attribute's initial state is ${JSON.stringify(init.value)}`); }
    else if (init?.t === 'inh') { if (!(init.attr in inhs)) err(`${w} init`, `no inherited attribute ${init.attr}`); else if (inhs[init.attr].type !== d.type) err(`${w} init`, `copies ${init.attr} (${inhs[init.attr].type}) into a ${d.type} attribute`); }
    else err(`${w} init`, 'a thread\'s initial state is a constant or `inh` of the parent\'s attribute');
    if (typeof eq.acc !== 'string') { err(w, 'thread: acc is a variable name'); return; }
    const ty = term(eq.next, { info: a, base: slot.quants.slice(0, at + 1), vars: new Set([eq.acc]) }, `${w} next`, 'thread', a);
    if (!scalarOk(ty, d.type)) err(`${w} next`, `a ${d.type} attribute's next state has type ${ty}`);
  }

  /** A check of a leaf in another grammar's text (schema `EmbeddedCheck`). */
  function embedded(ch: EmbeddedCheck, a: ArmInfo, at: string): void {
    const r = findSlotAnywhere(a, ch.leaf);
    if (!r) err(at, `leaf: ${a.where} has no child ${ch.leaf} (its children: ${nearest(slotOrder(a).keys(), ch.leaf)})`);
    else if (r.kind !== 'leaf' || cardOf(r.quants) === 'many') err(at, `leaf: ${ch.leaf} is ${r.kind === 'leaf' ? 'a list' : `a ${r.kind}`}; one token is a text of another grammar`);
    const own = ch.as?.shape?.source;
    if (!own || !('checks' in ch.as.spec)) { err(at, 'as: the checks of the text\'s own grammar (defineChecks)'); return; }
    if (!own.goals) err(at, `as: the grammar ${own.name} declares no goals; a check names the one its text is parsed in`);
    if ((ch.as.spec.inherited?.goal as { type?: string } | undefined)?.type !== 'string') err(at, `as: the checks of ${own.name} have no inherited string attribute \`goal\` to take the goal`);
    const ty = term(ch.goal, { info: a, base: [], vars: new Set() }, `${at} goal`, 'checkeq', a);
    if (ty !== 'string' && ty !== 'any') err(`${at} goal`, `must be a string, is a ${ty}`);
  }

  /** The scopes of an arm (itself, a branch, a branch of a branch) that hold a child `name`. */
  function scopesHolding(info: ScopeInfo, name: string, outer?: SScope): SScope[] {
    const s: SScope = { info, base: [], outer, vars: new Set() };
    return [...(slotIn(info, name) ? [s] : []), ...[...info.slots.values()].flatMap((sl) => [...(sl.branches?.values() ?? [])].flatMap((b) => scopesHolding(b, name, s)))];
  }
  function findSlotAnywhere(s: ScopeInfo, name: string): Slot | undefined {
    const own = slotIn(s, name);
    if (own) return own;
    for (const sl of s.slots.values()) for (const b of sl.branches?.values() ?? []) {
      const r = findSlotAnywhere(b, name);
      if (r) return r;
    }
    return undefined;
  }

  /** Check one term in a scope; returns its type. `ctx`: a value term, or a synthesized
   * attribute's equation (scalars over the subtree only). */
  /** `slotReads`: in a nodes equation, every slot the term reads (children, leaves, spans,
   * repetitions). `allowNodes`: this position may hold a nodes-typed term (a `spread` item, a
   * `let` value); anywhere else one is a load error (a nodes attribute is placed, never read). */
  function term(raw: unknown, s: SScope, w: string, ctx: Ctx, arm: ArmInfo, reads?: Set<string>, slotReads?: Set<Slot>, allowNodes = false): Ty {
    const ty = term1(raw, s, w, ctx, arm, reads, slotReads);
    if (ty === 'nodes' && !allowNodes) err(w, 'a nodes attribute (or a variable bound to one) is placed only: as a `spread` item of a list, a span endpoint, or under `present`; it is never read as a value');
    return ty;
  }
  function term1(raw: unknown, s: SScope, w: string, ctx: Ctx, arm: ArmInfo, reads?: Set<string>, slotReads?: Set<Slot>): Ty {
    if (typeof raw === 'function') { err(w, 'a function is not a term: the calculus has no escape to code (v2 has no `custom`)'); return 'any'; }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { err(w, `${JSON.stringify(raw)} is not a term`); return 'any'; }
    const e = raw as Term;
    if (!known.has(e.t)) { err(w, `\`${String((e as { t: unknown }).t)}\` is not an operator of the calculus (${[...known].join(', ')})`); return 'any'; }
    if (ctx === 'nodeseq' && NODES_EQ_EXCLUDED.has(e.t)) { err(w, `\`${e.t}\` cannot appear in a nodes attribute's equation (a list of nodes built from the children left of the child it feeds)`); return 'any'; }
    if (CHECK_OPS.has(e.t) && !forChecks) { err(w, `\`${e.t}\` is an operator of a checks spec (src/shape/checks.ts)`); return 'any'; }
    if (ctx === 'checkeq' && !OPERATORS[e.t].synAttr && !CHECK_EQ_EXTRA.has(e.t)) { err(w, `\`${e.t}\` cannot appear in a check or a checks spec's inherited equation (a scalar over the arm: ${[...Object.keys(OPERATORS).filter((k) => OPERATORS[k as TermTag].synAttr), ...CHECK_EQ_EXTRA].join(', ')})`); return 'any'; }
    if (ctx === 'syn' && !OPERATORS[e.t].synAttr && !(forChecks && SYN_FOLD.has(e.t))) { err(w, `\`${e.t}\` cannot appear in a synthesized attribute's equation (scalars over the subtree only)`); return 'any'; }
    if (ctx === 'thread' && !OPERATORS[e.t].synAttr && e.t !== 'var') { err(w, `\`${e.t}\` cannot appear in a thread's next state (a scalar over the state and the element's own children only)`); return 'any'; }
    if (ctx === 'inheq' && !INH_EQ_OPS.has(e.t)) { err(w, `\`${e.t}\` cannot appear in an inherited equation (a scalar over the parent arm's own leaves and its inherited attributes: ${[...INH_EQ_OPS].join(', ')})`); return 'any'; }
    if (ctx === 'inheq' && (e.t === 'text' || e.t === 'cook' || e.t === 'present' || e.t === 'armOf' || e.t === 'branch')) {
      const nm = (e as { name?: string }).name;
      const r = nm === undefined ? undefined : resolveStatic(s, nm);
      if (nm === undefined) err(w, `${e.t} of the whole arm reads its subtrees; an inherited equation reads named leaves only`);
      else if (r) {
        const leafy = r.slot.kind === 'leaf' || (r.slot.kind === 'branch' && (e.t === 'armOf' || e.t === 'branch') && leavesOnly(r.slot));
        if (!leafy) err(w, `${e.t}(${nm}): ${nm} is a ${r.slot.kind}${r.slot.kind === 'branch' ? ' holding a rule node' : ''}; an inherited equation reads the parent's own leaves only (never into a sibling subtree)`);
        if (r.scope.info === arm) reads?.add(nm);
      }
    }
    const sub = (x: unknown, at: string, sc: SScope = s, allowNodes = false): Ty => term(x, sc, `${w} ${at}`, ctx, arm, reads, slotReads, allowNodes);
    const need = (x: unknown, at: string, want: Ty): void => {
      const ty = sub(x, at);
      if (ty !== want && ty !== 'any') err(`${w} ${at}`, `must be a ${want}, is a ${ty}`);
    };
    const slotOf = (name: unknown, op: string): { slot: Slot; card: Card; scope: SScope } | undefined => {
      if (typeof name !== 'string') { err(w, `${op}: a child name is a string`); return undefined; }
      const r = resolveStatic(s, name);
      if (!r && ctx === 'thread' && findSlotAnywhere(arm, name)) err(w, `${op}(${name}): ${name} is not in the element: a thread's next state reads only the element's own children (no other sibling)`);
      else if (!r) err(w, `${op}(${name}): ${s.info.where} has no child ${name} (its children: ${nearest(visibleNames(s), name)})`);
      if (r) slotReads?.add(r.slot);
      return r;
    };
    switch (e.t) {
      case 'const': return constTy(e.value);
      case 'absent': return 'any';
      case 'child': {
        const r = slotOf(e.name, 'child');
        if (!r) return 'any';
        if (r.slot.kind === 'leaf') err(w, `child(${e.name}): ${e.name} is a leaf, which has no value of its own: use text / cook, or build a node with its span`);
        if (r.slot.kind === 'branch') err(w, `child(${e.name}): ${e.name} is an inline alternation: use branch(${e.name}, {...})`);
        if (r.slot.rule && recordRules.has(r.slot.rule)) err(w, `child(${e.name}): ${r.slot.rule} is record-valued (an interface, not a node): read its fields with get(${e.name}, field)`);
        return r.card === 'many' ? 'list' : 'any';
      }
      case 'get': {
        const r = slotOf(e.name, 'get');
        if (!r) return 'any';
        if (r.slot.kind !== 'node') { err(w, `get(${e.name}, ${e.field}): ${e.name} is a ${r.slot.kind}; only a child of a record-valued rule is projectable`); return 'any'; }
        if (r.card === 'many') err(w, `get(${e.name}, ${e.field}): ${e.name} is a list`);
        const fields = recordRules.get(r.slot.rule!);
        if (!fields) err(w, `get(${e.name}, ${e.field}): ${r.slot.rule} is not record-valued; a node's fields are not projectable`);
        else if (!fields.has(e.field)) err(w, `get(${e.name}, ${e.field}): ${r.slot.rule} has no field ${e.field} (its fields: ${[...fields].join(', ')})`);
        return 'any';
      }
      case 'onKind': case 'field': case 'with': {
        const r = slotOf(e.name, e.t);
        if (r && (r.slot.kind !== 'node' || recordRules.has(r.slot.rule!))) err(w, `${e.t}(${e.name}): ${e.name} is ${r.slot.kind === 'node' ? 'record-valued' : `a ${r.slot.kind}`}; only a child built as a node has a kind and fields`);
        if (r && r.card === 'many') err(w, `${e.t}(${e.name}): ${e.name} is a list`);
        if (e.t === 'field') {
          if (![...nodeFields.values()].some((fs) => fs.includes(e.field))) err(w, `field(${e.name}, ${e.field}): no node term has a field ${e.field}`);
          return 'any';
        }
        if (e.t === 'with') {
          const names = Object.keys(e.fields ?? {});
          if (![...nodeFields.values()].some((fs) => names.every((f) => fs.includes(f)))) err(w, `with(${e.name}): no kind has the fields ${names.join(', ')}`);
          if (uses(e.fields, e.name)) err(w, `with(${e.name}): its fields read the value of ${e.name}, which it takes over (read a field of it with field(${e.name}, ...))`);
          for (const f of names) sub(e.fields[f], `.${f}`);
          if (e.span !== undefined) { if (!('from' in e.span)) err(w, 'with: span is { from, to }'); span(e.span, s, w, slotReads); }
          return 'node';
        }
        const tys = Object.entries(e.cases ?? {}).map(([k, x]) => { if (!nodeFields.has(k)) err(w, `onKind(${e.name}): no node term builds a ${k} (${nearest(nodeFields.keys(), k)})`); return sub(x, `case ${k}`); });
        if (e.else !== undefined) tys.push(sub(e.else, 'else'));
        return join(tys);
      }
      case 'text': {
        if (e.to !== undefined) { span({ from: e.name as string, to: e.to }, s, w, slotReads); return 'string'; }
        if (e.name === undefined) return 'string';
        const r = slotOf(e.name, 'text');
        if (r && r.card === 'many') err(w, `text(${e.name}): ${e.name} is a list; text takes one child`);
        return 'string';
      }
      case 'cook': {
        const fns: readonly string[] = forChecks ? [...COOK_FNS, ...CHECK_COOK_FNS] : COOK_FNS;
        if (!fns.includes(e.fn)) err(w, `cook: ${JSON.stringify(e.fn)} is not a cooking function of the calculus (${fns.join(', ')})`);
        const r = slotOf(e.name, 'cook');
        if (r && r.slot.kind !== 'leaf' && !(forChecks && r.slot.kind === 'node')) err(w, `cook(${e.fn}, ${e.name}): ${e.name} is a ${r.slot.kind}; cooking reads one ${forChecks ? 'child\'s text' : 'leaf'}`);
        if (r && r.card === 'many') err(w, `cook(${e.fn}, ${e.name}): ${e.name} is a list; cooking reads one leaf`);
        return e.fn === 'numberValue' || e.fn === 'decimalValue' || e.fn === 'hexValue' || e.fn === 'regexpCharacter' || e.fn === 'tsNumericLiteralFlags' || e.fn === 'tsTemplateFlags' ? 'number' : e.fn === 'hasExtendedUnicodeEscape' || e.fn === 'tsJsxBlankText' || e.fn === 'legacyEscape' || e.fn === 'loneSurrogate' ? 'bool' : e.fn === 'templateCooked' ? 'any' : 'string';
      }
      case 'name': {
        const r = slotOf(e.name, 'name');
        if (![...COOK_FNS, ...CHECK_COOK_FNS].includes(e.fn)) err(w, `name: ${JSON.stringify(e.fn)} is not a cooking function of the calculus`);
        if (r && (r.slot.kind === 'branch' || r.card === 'many')) err(w, `name(${e.name}): ${e.name} is a ${r.card === 'many' ? 'list' : r.slot.kind}; a name is one leaf or one rule node`);
        return 'names';
      }
      case 'union': (e.args ?? []).forEach((x, i) => need(x, `union[${i}]`, 'names')); return 'names';
      case 'repeated': need(e.of, 'of', 'names'); return 'names';
      case 'within': case 'without': need(e.of, 'of', 'names'); need(e.in, 'in', 'names'); return 'names';
      case 'count': need(e.of, 'of', 'names'); return 'number';
      case 'less': need(e.a, 'a', 'number'); need(e.b, 'b', 'number'); return 'bool';
      case 'trailing': {
        const r = slotOf(e.name, 'trailing');
        if (r && r.slot.quants[r.scope.base.length]?.type !== 'sep') err(w, `trailing(${e.name}): ${e.name} is not the element of a delimited list of this scope`);
        return 'bool';
      }
      case 'present': {
        // `present(v)` of a variable bound to a nodes attribute: whether the list is non-empty.
        if (typeof e.name === 'string' && hasVar(s, e.name)) {
          if (!hasNodesVar(s, e.name)) err(w, `present(${e.name}): ${e.name} is a variable not bound to a nodes attribute; present tests a child, or whether a nodes variable is non-empty`);
          return 'bool';
        }
        const r = slotOf(e.name, 'present');
        if (r && r.card === 'one') err(w, `present(${e.name}): ${e.name} is a required child (always present)`);
        return 'bool';
      }
      case 'armOf': {
        const r = slotOf(e.name, 'armOf');
        if (r && r.slot.kind !== 'node' && r.slot.kind !== 'branch') err(w, `armOf(${e.name}): ${e.name} is a ${r.slot.kind}; only a rule node or an inline alternation has an arm`);
        if (r && r.card === 'many') err(w, `armOf(${e.name}): ${e.name} is a list`);
        return 'string';
      }
      case 'syn': {
        const d = syns[e.attr];
        if (!d) { err(w, `syn: no synthesized attribute ${e.attr} (the spec's: ${nearest(Object.keys(syns), e.attr)})`); return 'any'; }
        if (e.name === undefined) {
          if (ctx === 'syn') err(w, `syn(${e.attr}) of the node itself inside an equation is a cycle`);
          if (ctx === 'thread') err(w, `syn(${e.attr}) of the parent inside a thread's next state: the next state reads the element's own children only`);
          return d.type === 'bool' ? 'bool' : d.type;
        }
        const r = slotOf(e.name, 'syn');
        if (r && r.slot.kind !== 'node') err(w, `syn(${e.attr}, ${e.name}): ${e.name} is a ${r.slot.kind}; only a rule node has attributes`);
        if (r && r.card === 'many' && (d.type as string) !== 'names') err(w, `syn(${e.attr}, ${e.name}): ${e.name} is a list`);
        return d.type === 'bool' ? 'bool' : d.type;
      }
      case 'inh': {
        const d = inhs[e.attr];
        if (!d) { err(w, `inh: no inherited attribute ${e.attr} (the spec's: ${nearest(Object.keys(inhs), e.attr)})`); return 'any'; }
        return d.type;
      }
      case 'node': {
        need(e.type, 'type', 'string');
        if (e.fields === null || typeof e.fields !== 'object') err(w, 'node: fields is a record of terms');
        else for (const [k, x] of Object.entries(e.fields)) {
          if (nodeKeyNames.includes(k)) err(`${w}.${k}`, `node: the field ${k} is one of the node keys (${nodeKeyNames.join(', ')}; ShapeSpec.node)`);
          sub(x, `.${k}`);
        }
        if (e.span !== undefined) span(e.span, s, w, slotReads);
        return 'node';
      }
      case 'record':
        for (const [k, x] of Object.entries(e.fields ?? {})) sub(x, `.${k}`);
        return 'record';
      case 'list':
        (e.items ?? []).forEach((x, i) => {
          if (x !== null && typeof x === 'object' && 'spread' in x) {
            const ty = sub(x.spread, `[${i}]...`, s, true);
            if (ty !== 'list' && ty !== 'nodes' && ty !== 'any') err(`${w} [${i}]`, `spread of a ${ty}; spread takes a list`);
          } else sub(x, `[${i}]`);
        });
        return 'list';
      case 'dropLastIf': {
        need(e.cond, 'cond', 'bool');
        const ty = sub(e.list, 'list');
        if (ty !== 'list') err(`${w} list`, `dropLastIf takes a list (a list, map or repeated child), not a ${ty}`);
        return 'list';
      }
      case 'match': {
        need(e.on, 'on', 'string');
        const tys = Object.entries(e.cases ?? {}).map(([k, x]) => sub(x, `case ${JSON.stringify(k)}`));
        if (e.else !== undefined) tys.push(sub(e.else, 'else'));
        return join(tys);
      }
      case 'if': need(e.cond, 'cond', 'bool'); return join([sub(e.then, 'then'), sub(e.else, 'else')]);
      case 'and': case 'or': (e.args ?? []).forEach((x, i) => need(x, `${e.t}[${i}]`, 'bool')); return 'bool';
      case 'not': need(e.arg, 'not', 'bool'); return 'bool';
      case 'orElse': return join([sub(e.of, 'of'), sub(e.else, 'else')]);
      case 'branch': {
        const r = slotOf(e.name, 'branch');
        if (!r) return 'any';
        if (r.slot.kind !== 'branch') { err(w, `branch(${e.name}): ${e.name} is a ${r.slot.kind}, not an inline alternation`); return 'any'; }
        if (r.card === 'many') err(w, `branch(${e.name}): ${e.name} is a list: map over it`);
        const tys: Ty[] = [];
        for (const [bn, x] of Object.entries(e.cases ?? {})) {
          const info = r.slot.branches!.get(bn);
          if (!info) { err(w, `branch(${e.name}): no branch ${bn} (its branches: ${nearest(r.slot.branches!.keys(), bn)})`); continue; }
          tys.push(sub(x, `case ${bn}`, { info, base: [], outer: s, vars: new Set() }));
        }
        if (spec.total) for (const bn of r.slot.branches!.keys()) if (!(bn in (e.cases ?? {}))) err(w, `branch(${e.name}): branch ${bn} not mapped (the spec is total)`);
        return join(tys);
      }
      case 'map': case 'fold': {
        const r = slotOf(e.over, e.t);
        if (!r) return 'any';
        const inner = r.slot.quants.slice(r.scope.base.length);
        const at = inner.map(isList).lastIndexOf(true);
        if (at < 0) { err(w, `${e.t}(${e.over}): ${e.over} is not repeated`); return 'any'; }
        const it: SScope = { info: r.scope.info, base: [...r.scope.base, ...inner.slice(0, at + 1)], outer: s, vars: new Set() };
        if (e.t === 'map') { sub(e.body, 'body', it); return 'list'; }
        sub(e.init, 'init');
        it.vars.add(e.acc);
        sub(e.body, 'body', it);
        return 'any';
      }
      case 'let': {
        const vt = sub(e.value, 'value', s, true);
        const nodeVars = new Set([...(s.nodeVars ?? [])].filter((x) => x !== e.name));
        if (vt === 'nodes') nodeVars.add(e.name);
        return sub(e.body, 'body', { info: s.info, base: s.base, outer: s.outer, vars: new Set([...s.vars, e.name]), nodeVars });
      }
      case 'var':
        if (!hasVar(s, e.name)) err(w, `var(${e.name}) is not bound here`);
        return hasNodesVar(s, e.name) ? 'nodes' : 'any';
    }
  }
  function span(sp: Span, s: SScope, w: string, slotReads?: Set<Slot>): void {
    if (sp !== null && typeof sp === 'object' && 'inside' in sp) {
      const nm = sp.inside;
      if (typeof nm !== 'string') { err(w, 'span.inside is a child name'); return; }
      const r = resolveStatic(s, nm);
      if (r) slotReads?.add(r.slot);
      if (!r) err(w, `span.inside: ${s.info.where} has no child ${nm} (its children: ${nearest(visibleNames(s), nm)})`);
      else if (!r.slot.delims) err(w, `span.inside: ${nm} is neither a template part (a template's quasi / head / literal) nor a token that always starts with the same text`);
      else if (r.card !== 'one') err(w, `span.inside: ${nm} is ${r.card === 'opt' ? 'optional' : 'a list'}`);
      return;
    }
    if (sp !== null && typeof sp === 'object' && 'after' in sp) {
      const nm = sp.after;
      if (typeof nm !== 'string') { err(w, 'span.after is a child or variable name'); return; }
      if (hasVar(s, nm)) return;
      const r = resolveStatic(s, nm);
      if (r) slotReads?.add(r.slot);
      if (!r) err(w, `span.after: ${s.info.where} has no child or variable ${nm} (its children: ${nearest(visibleNames(s), nm)})`);
      else if (r.card !== 'one') err(w, `span.after: ${nm} is ${r.card === 'opt' ? 'optional' : 'a list'}, so it can be absent: a zero-width node sits after a token that is always there`);
      return;
    }
    for (const k of ['from', 'to'] as const) {
      const nm = sp?.[k];
      if (typeof nm !== 'string') { err(w, `span.${k} is a child or variable name`); continue; }
      if (hasVar(s, nm)) continue;
      const r = resolveStatic(s, nm);
      if (r) slotReads?.add(r.slot);
      else err(w, `span.${k}: ${s.info.where} has no child or variable ${nm} (its children: ${nearest(visibleNames(s), nm)})`);
    }
  }
}
/** The operators an inherited equation may use beyond a constant / copy: a scalar over the
 * parent arm's own LEAF children (text / cook / present, armOf / branch of an alternation of
 * leaves) and the parent's inherited attributes. Never `syn` or anything that reads into a
 * sibling subtree: at worst a LEAF to the right of the child decides its context. */
/** A term's position, for the operators it may use (see `term`). */
type Ctx = 'value' | 'syn' | 'thread' | 'inheq' | 'nodeseq' | 'checkeq';
/** In a checks spec, beyond the synthesized-attribute operators: a check or an inherited equation
 * reads the node's own inherited attributes and folds over a repetition; a synthesized equation
 * folds (SYN_FOLD). */
const CHECK_EQ_EXTRA = new Set<TermTag>(['inh', 'fold', 'var', ...CHECK_OPS]);
const SYN_FOLD = new Set<TermTag>(['fold', 'var', ...CHECK_OPS]);
const INH_EQ_OPS = new Set<TermTag>(['const', 'inh', 'text', 'cook', 'present', 'armOf', 'branch', 'match', 'if', 'and', 'or', 'not', 'orElse']);
/** Whether every slot of a branch slot's scopes, recursively, is a leaf. */
function leavesOnly(slot: Slot): boolean {
  return [...slot.branches!.values()].every((b) => [...b.slots.values()].every((x) => x.kind === 'leaf' || (x.kind === 'branch' && leavesOnly(x))));
}
/** The order of an arm's named children as the CST holds them (a branch before the children of
 * its branches): the left-to-right order an inherited equation is classified by. */
function slotOrder(a: ScopeInfo): Map<string, number> {
  const out = new Map<string, number>();
  const visit = (sc: ScopeInfo): void => {
    for (const sl of sc.slots.values()) {
      if (!out.has(sl.name)) out.set(sl.name, out.size);
      for (const b of sl.branches?.values() ?? []) visit(b);
    }
  };
  visit(a);
  return out;
}
/** Each slot's place in the CST order of an arm (`slotOrder`'s walk, by slot): `first` is its
 * own index, `last` the last index of the slots inside it (a branch's children). A read of slot
 * R is to the LEFT of slot K when `R.last < K.first`; a branch that holds K is not. */
function slotRanges(a: ScopeInfo): Map<Slot, { first: number; last: number }> {
  const out = new Map<Slot, { first: number; last: number }>();
  let n = 0;
  const visit = (sc: ScopeInfo): void => {
    for (const sl of sc.slots.values()) {
      const r = { first: n++, last: 0 };
      out.set(sl, r);
      for (const b of sl.branches?.values() ?? []) visit(b);
      r.last = n - 1;
    }
  };
  visit(a);
  return out;
}
/** The operators a nodes attribute's equation may not use: it builds a list of nodes from the
 * parent arm's children (left of the fed child), its leaves and its inherited attributes. */
const NODES_EQ_EXCLUDED = new Set<TermTag>(['syn', 'get', 'fold', 'let', 'var', 'dropLastIf', 'record']);
const constTy = (v: unknown): Ty => (v === null ? 'null' : typeof v === 'string' ? 'string' : typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'bool' : 'any');
const scalarOk = (ty: Ty, want: string): boolean => ty === 'any' || ty === want;
const join = (tys: Ty[]): Ty => (tys.length && tys.every((t) => t === tys[0]) ? tys[0] : 'any');

// ── Evaluation ──

/** A node's inherited attributes: scalars, and the node lists of the nodes attributes. */
type Inh = Record<string, Scalar | ShapeValue[]>;
/** A run-time scope: what `SScope` is statically, over a matched frame. */
type RScope = { info: ScopeInfo; base: RuleExpr[]; frame: Frame; outer?: RScope; vars: Map<string, Bound>; m: Matched; node: CstNode; inh: Inh };
type Bound = { value: ShapeValue | undefined; start: number; end: number };
/** A scope of an arm by itself: the arm, or a branch it took with the scope around it. */
type Holder = { info: ScopeInfo; frame: Frame; outer?: Holder };

/** The value of `cst` (the root: its context is every inherited attribute's default). */
export function evaluateShape(loaded: Shape, cst: CstNode, src: string): ShapeValue | undefined {
  return evaluator(loaded, cst, src).value(cst);
}

/** An evaluator over one tree: the value of any node under `root`, in the context its
 * ancestors (and, through a thread, its left siblings) give it. Matches and attributes are
 * memoised across calls. */
/** An evaluator over one tree: `value(n)`, a node's value; `arm(n)`, its arm; `at(n, t)`, a scalar
 * term in its arm's scope and context (a check's condition); `names(n, t)`, a names term's occurrences; `span(n, name)`, a named child's span;
 * `enter(n)`, its context computed now: a walk that enters each node before its children computes
 * each from its parent's, however deep the tree is. */
export type TreeEvaluator = {
  value: (n: CstNode) => ShapeValue | undefined;
  arm: (n: CstNode) => string;
  at: (n: CstNode, t: Term) => ShapeValue | undefined;
  names: (n: CstNode, t: Term) => Iterable<Bag.Occurrence>;
  span: (n: CstNode, name: string) => { start: number; end: number } | undefined;
  enter: (n: CstNode) => void;
};
/** What a tree says under a shape whatever context it is read in: each node's binding, its synthesized
 * attributes, its children's names, its parent. Kept with the nodes, so a tree read again in another
 * context (a script's text as strict code) is bound once. */
type Known = { matches: WeakMap<CstNode, Matched>; synMemo: WeakMap<CstNode, Map<string, Scalar>>; kidNames: WeakMap<CstNode, Map<CstNode, { name: string; at: Holder }>>; parents: WeakMap<CstNode, CstNode> };
const known = new WeakMap<Shape, Known>();
function knownOf(s: Shape): Known {
  let k = known.get(s);
  if (!k) known.set(s, k = { matches: new WeakMap(), synMemo: new WeakMap(), kidNames: new WeakMap(), parents: new WeakMap() });
  return k;
}
export function evaluator(loaded: Shape, root: CstNode, src: string, rootValues: Record<string, Scalar> = {}): TreeEvaluator {
  const { spec, grammar: g } = loaded;
  const keys = nodeKeysOf(spec);
  const isNode = (v: ShapeValue | undefined): v is ShapeNode => v !== null && typeof v === 'object' && !Array.isArray(v) && keys.kind in v;
  const { matches, synMemo, kidNames, parents } = knownOf(loaded);
  const threadMemo = new WeakMap<CstNode, Map<string, Map<CstNode, Scalar>>>();
  const inhMemo = new WeakMap<CstNode, Inh>();
  const nodeFields = kindFields(spec);
  const nodesAttrs = Object.entries(spec.inherited ?? {}).filter(([, d]) => d.type === 'nodes').map(([k]) => k);
  /** The nodes attributes each node's arm has read (placed, or handed on). */
  const placed = new WeakMap<CstNode, Set<string>>();
  const inhs = spec.inherited ?? {};
  const defaultOf = (d: InhAttr): Scalar | ShapeValue[] => (d.type === 'nodes' ? [] : d.default);
  const rootInh: Inh = { ...Object.fromEntries(Object.entries(inhs).map(([k, d]) => [k, defaultOf(d)])), ...rootValues };
  const copies = Object.entries(inhs).filter(([, d]) => d.type !== 'nodes' && d.copy).map(([k]) => k);

  function matched(n: CstNode): Matched {
    let r = matches.get(n);
    if (!r) { r = matchArm(g, n, src); matches.set(n, r); }
    return r;
  }
  function scopeOf(n: CstNode, inh: Inh): RScope {
    const m = matched(n);
    return { info: m.info, base: [], frame: m.frame, vars: new Map(), m, node: n, inh };
  }
  // A node's value in each context it was asked for in: a term can read one child several times (`onKind`, then `field`), and
  // evaluated again each time, a union of n members, which nests n deep, took 2^n evaluations.
  const values = new WeakMap<CstNode, { inh: Inh; val: ShapeValue | undefined }[]>();
  const sameContext = (a: Inh, b: Inh): boolean => Object.keys(inhs).every((k) => a[k] === b[k]
    || (Array.isArray(a[k]) && Array.isArray(b[k]) && a[k].length === b[k].length && a[k].every((x, i) => x === (b[k] as ShapeValue[])[i])));
  function valueOf(n: CstNode, inh: Inh): ShapeValue | undefined {
    const known = values.get(n) ?? [];
    for (const x of known) if (sameContext(x.inh, inh)) return x.val;
    const s = scopeOf(n, inh);
    const t = spec.rules[n.rule]?.[s.m.info.arm];
    if (t === undefined) throw new ShapeUnmapped(n.rule, s.m.info.arm);
    const val = ev(t, s);
    // A node handed a non-empty nodes attribute must PLACE it (read it, or hand it on): an arm
    // that drops it would build a node without them. Such a node is outside the mapped subset.
    for (const attr of nodesAttrs) {
      if ((inh[attr] as ShapeValue[]).length > 0 && !placed.get(n)?.has(attr)) throw new ShapeUnmapped(n.rule, `${s.m.info.arm} (handed ${attr})`);
    }
    values.set(n, [...known, { inh, val }]);
    return val;
  }
  function synOf(n: CstNode, attr: string): Scalar {
    const { rules, default: none } = spec.synthesized![attr]!;
    if (none !== undefined && rules[n.rule]?.[matched(n).info.arm] === undefined) return none;
    let memo = synMemo.get(n);
    if (!memo) { memo = new Map(); synMemo.set(n, memo); }
    if (memo.has(attr)) return memo.get(attr)!;
    // An attribute that comes up a deep tree (the names of 1,000 nested blocks) would nest as deep in calls:
    // every so many levels, it is taken from the leaves up instead.
    synDepth++;
    try {
      if (synDepth % 50 === 0) fromLeaves(n, attr);
      return memo.has(attr) ? memo.get(attr)! : synValue(n, attr, memo);
    } finally { synDepth--; }
  }
  let synDepth = 0;
  function fromLeaves(n: CstNode, attr: string): void {
    const rules = spec.synthesized![attr]!.rules, order: CstNode[] = [], open: CstNode[] = [n];
    for (let x; (x = open.pop());) for (const k of x.children) if (!isLeaf(k)) { open.push(k); if (rules[k.rule]) order.push(k); }
    for (let i = order.length; i-- > 0;) if (rules[order[i]!.rule]![matched(order[i]!).info.arm] !== undefined) synOf(order[i]!, attr);
  }
  function synValue(n: CstNode, attr: string, memo: Map<string, Scalar>): Scalar {
    const d = spec.synthesized![attr];
    const s = scopeOf(n, {});
    const eq = d.rules[n.rule]?.[s.m.info.arm];
    let val: Scalar;
    if (eq !== undefined) val = ev(eq, s) as Scalar;
    else if (d.default !== undefined) val = d.default;
    else throw new Error(`shape2: synthesized ${attr} has no equation for ${n.rule}.${s.m.info.arm} and no default`);
    if (val === undefined && (d.type as string) === 'names') val = Bag.NO_NAMES as null;   // `syn` of an absent child: the empty bag
    memo.set(attr, val);
    return val;
  }
  /** The inherited attributes a parent (scope `s`, in its arm) hands its child `kid`, named
   * `name`: by the arm's thread when it threads the attribute, else by the child's equation. */
  function inhFor(s: RScope, name: string, kid: CstNode, at?: Holder): Inh {
    let out = handedOn(s.inh);
    const own = (): Inh => (out = out === handedOn(s.inh) ? { ...out } : out);
    for (const [attr, d, eqs, th] of armEqs(s.m.info)) {
      if (th) {
        const states = threadStates(s, attr, th[0], th[1] as ThreadEq);
        own()[attr] = states.has(kid) ? states.get(kid)! : defaultOf(d);
        continue;
      }
      const eq = eqs[name];
      if (eq === undefined) continue;
      const val = (eq.t === 'own' ? ev(eq.of, at && at.outer ? scopeAt(at, s) : s) : ev(eq as Term, s)) as Scalar | ShapeValue[];
      own()[attr] = val === undefined && (d.type as string) === 'names' ? Bag.NO_NAMES as null : val;   // (as synValue)
    }
    return out;
  }
  /** What a child gets that no equation of its parent's arm names: the parent's autocopy attributes and
   * every other one's default. One record per parent record, shared by all such children. */
  const handed = new WeakMap<Inh, Inh>();
  function handedOn(inh: Inh): Inh {
    let out = handed.get(inh);
    if (!out) {
      out = {};
      let same = true;
      for (const [k, d] of Object.entries(inhs)) { out[k] = d.type !== 'nodes' && d.copy ? inh[k] : defaultOf(d); if (out[k] !== inh[k]) same = false; }
      if (same) out = inh;
      handed.set(inh, out);
      handed.set(out, out);
    }
    return out;
  }
  /** Children of one name in one scope get one record: an equation reads the scope, never which of them it
   * feeds (a thread does). Without it a class of n members reads its n members n times. */
  const alike = new WeakMap<Holder, Map<string, Inh>>();
  const handedTo = (at: Holder): Map<string, Inh> => {
    let m = alike.get(at);
    if (!m) alike.set(at, m = new Map());
    return m;
  };
  /** The attributes an arm has equations for, with them and the thread among them. */
  type ArmEqs = [string, InhAttr, Record<string, InhEq>, [string, InhEq] | undefined][];
  const armEqsMemo = new Map<ArmInfo, ArmEqs>();
  function armEqs(a: ArmInfo): ArmEqs {
    let out = armEqsMemo.get(a);
    if (!out) {
      out = Object.entries(inhs).flatMap(([attr, d]): ArmEqs => {
        const eqs = d.rules[a.rule]?.[a.arm] as Record<string, InhEq> | undefined;
        return eqs ? [[attr, d, eqs, Object.entries(eqs).find(([, e]) => e.t === 'thread')]] : [];
      });
      armEqsMemo.set(a, out);
    }
    return out;
  }
  /** The state a thread hands each rule node of each element of the repetition holding `over`. */
  function threadStates(s: RScope, attr: string, over: string, eq: ThreadEq): Map<CstNode, Scalar> {
    let byAttr = threadMemo.get(s.node);
    if (!byAttr) { byAttr = new Map(); threadMemo.set(s.node, byAttr); }
    const memo = byAttr.get(attr);
    if (memo) return memo;
    const arm = scopeOf(s.node, s.inh);
    const slot = arm.info.slots.get(over)!;
    const base = slot.quants.slice(0, slot.quants.map(isList).lastIndexOf(true) + 1);
    const out = new Map<CstNode, Scalar>();
    let state = ev(eq.init as Term, arm) as Scalar;
    for (const f of iterFrames(arm.frame, base)) {
      for (const n of nodesIn(arm.info, base, f)) out.set(n, state);
      const acc: Bound = { value: state, start: s.node.offset, end: s.node.end };
      state = ev(eq.next, { info: arm.info, base, frame: f, vars: new Map([[eq.acc, acc]]), m: arm.m, node: s.node, inh: s.inh }) as Scalar;
    }
    byAttr.set(attr, out);
    return out;
  }
  /** The rule nodes one scope's frame holds (with the branches taken inside it). */
  function nodesIn(info: ScopeInfo, base: RuleExpr[], f: Frame): CstNode[] {
    const out: CstNode[] = [];
    for (const slot of info.slots.values()) {
      if (!startsWith(slot.quants, base)) continue;
      for (const it of collect(f, slot.quants.slice(base.length), slot.node)) {
        if (it?.k === 'node') out.push(it.node);
        else if (it?.k === 'branch') out.push(...nodesIn(it.info, [], it.frame));
      }
    }
    return out;
  }
  /** The name of each rule-node child of `p` (in its arm, or in a branch it took), and the scope that holds it. */
  function namesOfKids(p: CstNode): Map<CstNode, { name: string; at: Holder }> {
    let out = kidNames.get(p);
    if (out) return out;
    out = new Map();
    const visit = (at: Holder): void => {
      for (const slot of at.info.slots.values()) for (const it of collect(at.frame, slot.quants, slot.node)) {
        if (it?.k === 'node') out!.set(it.node, { name: slot.name, at });
        else if (it?.k === 'branch') visit({ info: it.info, frame: it.frame, outer: at });
      }
    };
    const m = matched(p);
    visit({ info: m.info, frame: m.frame });
    kidNames.set(p, out);
    return out;
  }
  /** The scope of the arm, or of the branch in it, that holds a child: `arm` is the arm's own. */
  const scopeAt = (h: Holder, arm: RScope): RScope => (h.outer ? { info: h.info, base: [], frame: h.frame, outer: scopeAt(h.outer, arm), vars: new Map(), m: arm.m, node: arm.node, inh: arm.inh } : arm);
  /** A node's inherited attributes, from the root down. */
  function inhOf(n: CstNode): Inh {
    const memo = inhMemo.get(n);
    if (memo) return memo;
    if (n !== root && !parents.has(n)) {
      const open = [root];
      for (let x; (x = open.pop());) for (const k of x.children) if (!isLeaf(k)) { parents.set(k, x); open.push(k); }
    }
    const p = parents.get(n);
    let out: Inh;
    // A template hole is a fresh expression context: every inherited attribute's default, but an
    // autocopy attribute's value comes from the arm that holds the template (as for any child).
    if (p?.rule === '$template' && !copies.length) out = rootInh;
    else if (p?.rule === '$template') {
      const holder = parents.get(p);
      const name = holder && namesOfKids(holder).get(n);
      if (!holder || name === undefined) throw new Error(`shape2: the template hole at ${n.offset}..${n.end} is not a named child of the arm holding its template`);
      const seen = inhFor(scopeOf(holder, inhOf(holder)), name.name, n, name.at);
      out = Object.fromEntries(Object.keys(inhs).map((k) => [k, copies.includes(k) ? seen[k] : rootInh[k]]));
    } else if (p === undefined) {
      if (n !== root) throw new Error(`shape2: the node at ${n.offset}..${n.end} is not under the evaluator's root`);
      out = rootInh;
    } else {
      const name = namesOfKids(p).get(n);
      if (name === undefined) throw new Error(`shape2: the node at ${n.offset}..${n.end} is not a named child of its ${p.rule} parent`);
      const byName = handedTo(name.at), known = byName.get(name.name);
      if (known) out = known;
      else {
        out = inhFor(scopeOf(p, inhOf(p)), name.name, n, name.at);
        if (!armEqs(matched(p).info).some(([, , , th]) => th)) byName.set(name.name, out);
      }
    }
    inhMemo.set(n, out);
    return out;
  }
  function resolve(s: RScope, name: string): { items: (Item | undefined)[]; card: Card; scope: RScope } {
    const slot = slotIn(s.info, name);
    if (slot && startsWith(slot.quants, s.base)) {
      const rest = slot.quants.slice(s.base.length);
      return { items: collect(s.frame, rest, slot.node), card: cardOf(rest), scope: s };
    }
    if (!s.outer) throw new Error(`shape2: no child ${name}`);
    return resolve(s.outer, name);
  }
  const lookupVar = (s: RScope, name: string): Bound | undefined => s.vars.get(name) ?? (s.outer ? lookupVar(s.outer, name) : undefined);
  const one = (s: RScope, name: string): Item | undefined => resolve(s, name).items[0];
  const textOf = (it: Item): string => { const sp = spanOfItem(it); return src.slice(sp.start, sp.end); };
  /** The value of one child item, seen from the scope that holds it. */
  function itemValue(it: Item | undefined, holder: RScope, name: string): ShapeValue | undefined {
    if (it === undefined) return undefined;
    if (it.k !== 'node') throw new Error(`shape2: child ${name} is a ${it.k}`);
    return valueOf(it.node, it.hole ? rootInh : inhFor(holder, name, it.node));
  }
  function spanEdge(s: RScope, name: string, edge: 'start' | 'end'): number {
    const b = lookupVar(s, name);
    if (b) return b[edge];
    const items = resolve(s, name).items.filter((x): x is Item => x !== undefined);
    if (!items.length) throw new Error(`shape2: span ${edge} of ${name}: the child is absent`);
    return spanOfItem(edge === 'start' ? items[0] : items[items.length - 1])[edge];
  }

  // A bag travels where every other value does; only the names operators and a check's `each` read one.
  const bag = (b: Bag.Names): ShapeValue => b as unknown as ShapeValue;
  const names = (t: Term, s: RScope): Bag.Names => (ev(t, s) ?? Bag.NO_NAMES) as unknown as Bag.Names;
  function ev(t: Term, s: RScope): ShapeValue | undefined {
    switch (t.t) {
      case 'const': return t.value;
      case 'absent': return undefined;
      case 'child': {
        const r = resolve(s, t.name);
        if (r.card === 'many') return r.items.map((it) => itemValue(it, r.scope, t.name) ?? null);
        return itemValue(r.items[0], r.scope, t.name);
      }
      case 'text': {
        if (t.name === undefined) return src.slice(s.node.offset, s.node.end);
        if (t.to !== undefined) return src.slice(spanEdge(s, t.name, 'start'), spanEdge(s, t.to, 'end'));
        const it = one(s, t.name);
        return it === undefined ? undefined : textOf(it);
      }
      case 'cook': {
        const it = one(s, t.name);
        return it === undefined ? undefined : COOK[t.fn](textOf(it));
      }
      case 'name': {
        const it = one(s, t.name);
        if (it === undefined) return bag(Bag.NO_NAMES);
        const sp = spanOfItem(it);
        return bag(Bag.nameAt(String(COOK[t.fn](textOf(it))), sp.start, sp.end));
      }
      case 'union': return bag(t.args.reduce<Bag.Names>((b, x) => Bag.union(b, names(x, s)), Bag.NO_NAMES));
      case 'repeated': return bag(Bag.repeated(names(t.of, s)));
      case 'within': case 'without': {
        const of = names(t.of, s);
        return bag(of === Bag.NO_NAMES ? of : Bag[t.t](of, names(t.in, s)));   // mostly there is none: `in` is not read
      }
      case 'count': return Bag.size(names(t.of, s));
      case 'less': { const a = ev(t.a, s), b = ev(t.b, s); return typeof a === 'number' && typeof b === 'number' && a < b; }
      case 'trailing': { const r = resolve(s, t.name).scope; return r.frame.caps.has(slotIn(r.info, t.name)!.quants[r.base.length]!); }
      case 'present': {
        const b = lookupVar(s, t.name);
        if (b) return (b.value as ShapeValue[]).length > 0;   // a nodes variable: non-empty
        return resolve(s, t.name).items.some((x) => x !== undefined);
      }
      case 'armOf': {
        const it = one(s, t.name);
        if (it === undefined) return undefined;
        return it.k === 'branch' ? it.name : matched((it as { node: CstNode }).node).info.arm;
      }
      case 'syn': {
        if (t.name === undefined) return synOf(s.node, t.attr);
        const r = resolve(s, t.name);
        if (r.card === 'many') {   // a names attribute (the loader's rule): of all of them
          let all = Bag.NO_NAMES;
          for (const it of r.items) if (it !== undefined) all = Bag.union(all, synOf((it as { node: CstNode }).node, t.attr) as unknown as Bag.Names);
          return bag(all);
        }
        const it = r.items[0];
        return it === undefined ? undefined : synOf((it as { node: CstNode }).node, t.attr);
      }
      case 'inh': {
        if (nodesAttrs.includes(t.attr)) { if (!placed.has(s.node)) placed.set(s.node, new Set()); placed.get(s.node)!.add(t.attr); }
        return s.inh[t.attr] as ShapeValue;
      }
      case 'get': {
        const r = resolve(s, t.name);
        const rec = itemValue(r.items[0], r.scope, t.name) as { record: Record<string, ShapeValue> } | undefined;
        return rec === undefined ? undefined : rec.record[t.field];
      }
      case 'onKind': case 'field': case 'with': {
        const r = resolve(s, t.name);
        const n = itemValue(r.items[0], r.scope, t.name) as ShapeNode | undefined;
        if (n === undefined) return undefined;
        const kind = n[keys.kind] as string;
        if (t.t === 'onKind') {
          const c = Object.hasOwn(t.cases, kind) ? t.cases[kind] : t.else;
          if (c === undefined) throw new ShapeUnmapped(s.info.where, `onKind(${t.name}).${kind}`);
          return ev(c, s);
        }
        const names = nodeFields.get(kind) ?? [], asked = t.t === 'field' ? [t.field] : Object.keys(t.fields);
        for (const f of asked) if (!names.includes(f)) throw new ShapeUnmapped(s.info.where, `${t.t}(${t.name}, ${f}) of a ${kind}`);
        if (t.t === 'field') return n[t.field] as ShapeValue | undefined;
        const out: Record<string, ShapeValue> = {
          [keys.kind]: kind, [keys.start]: t.span && 'from' in t.span ? spanEdge(s, t.span.from, 'start') : s.node.offset, [keys.end]: t.span && 'to' in t.span ? spanEdge(s, t.span.to, 'end') : s.node.end,
        };
        for (const f of names) { const val = f in t.fields ? ev(t.fields[f]!, s) : n[f] as ShapeValue | undefined; if (val !== undefined) out[f] = val; }
        return out as ShapeNode;
      }
      case 'node': {
        const fields: Record<string, ShapeValue> = {};
        for (const [k, x] of Object.entries(t.fields)) {
          const val = ev(x, s);
          if (val !== undefined) fields[k] = val;
        }
        const kind = ev(t.type, s) as string;
        const sp = t.span;
        let start: number, end: number;
        if (!sp) { start = s.node.offset; end = s.node.end; }
        else if ('inside' in sp) {
          const r = resolve(s, sp.inside);
          const [open, close] = r.scope.info.slots.get(sp.inside)!.delims!;
          const it = spanOfItem(r.items[0]!);
          start = it.start + open.length; end = it.end - close.length;
        } else if ('after' in sp) { start = end = spanEdge(s, sp.after, 'end'); }
        else { start = spanEdge(s, sp.from, 'start'); end = spanEdge(s, sp.to, 'end'); }
        return { [keys.kind]: kind, [keys.start]: start, [keys.end]: end, ...fields };
      }
      case 'record': {
        const record: Record<string, ShapeValue> = {};
        for (const [k, x] of Object.entries(t.fields)) { const val = ev(x, s); if (val !== undefined) record[k] = val; }
        return { record };
      }
      case 'list': {
        const out: ShapeValue[] = [];
        for (const x of t.items) {
          if ('spread' in x) out.push(...(ev(x.spread, s) as ShapeValue[]));
          else out.push(ev(x, s) ?? null);
        }
        return out;
      }
      case 'dropLastIf': {
        const l = ev(t.list, s) as ShapeValue[];
        return ev(t.cond, s) === true && l.length > 0 ? l.slice(0, -1) : l;
      }
      case 'match': {
        const on = ev(t.on, s) as string;
        if (Object.hasOwn(t.cases, on)) return ev(t.cases[on], s);
        if (t.else !== undefined) return ev(t.else, s);
        throw new ShapeUnmapped(s.info.where, `match(${JSON.stringify(on)})`);
      }
      case 'if': return ev(ev(t.cond, s) ? t.then : t.else, s);
      case 'and': return t.args.every((x) => ev(x, s) === true);
      case 'or': return t.args.some((x) => ev(x, s) === true);
      case 'not': return ev(t.arg, s) !== true;
      case 'orElse': { const val = ev(t.of, s); return val === undefined ? ev(t.else, s) : val; }
      case 'branch': {
        const it = one(s, t.name) as Extract<Item, { k: 'branch' }> | undefined;
        if (it === undefined) return undefined;
        const c = t.cases[it.name];
        if (c === undefined) throw new ShapeUnmapped(s.info.where, `${t.name}.${it.name}`);
        return ev(c, { info: it.info, base: [], frame: it.frame, outer: s, vars: new Map(), m: s.m, node: s.node, inh: s.inh });
      }
      case 'map': case 'fold': {
        const r = resolve(s, t.over);
        const slot = r.scope.info.slots.get(t.over)!;
        const inner = slot.quants.slice(r.scope.base.length);
        const at = inner.map(isList).lastIndexOf(true);
        const base = [...r.scope.base, ...inner.slice(0, at + 1)];
        const frames = iterFrames(r.scope.frame, inner.slice(0, at + 1));
        const iterScope = (f: Frame, vars: Map<string, Bound>): RScope => ({ info: r.scope.info, base, frame: f, outer: s, vars, m: s.m, node: s.node, inh: s.inh });
        if (t.t === 'map') return frames.map((f) => ev(t.body, iterScope(f, new Map())) ?? null);
        const init = ev(t.init, s);
        let acc: Bound = { value: init, ...(isNode(init) ? { start: (init as ShapeNode)[keys.start] as number, end: (init as ShapeNode)[keys.end] as number } : { start: s.node.offset, end: s.node.end }) };
        if (t.init.t === 'child') acc = { value: init, start: spanEdge(s, t.init.name, 'start'), end: spanEdge(s, t.init.name, 'end') };
        for (const f of t.right ? [...frames].reverse() : frames) {
          const value = ev(t.body, iterScope(f, new Map([[t.acc, acc]])));
          acc = !t.right ? { value, start: acc.start, end: Math.max(acc.end, frameEnd(f)) }
            : isNode(value) ? { value, start: (value as ShapeNode)[keys.start] as number, end: (value as ShapeNode)[keys.end] as number } : { ...acc, value };
        }
        return acc.value;
      }
      case 'let': {
        const val = ev(t.value, s);
        // A node spans itself; a non-empty list of nodes its first start to its last end (as a
        // list-valued child does); anything else the arm.
        const first = Array.isArray(val) ? val[0] : undefined, last = Array.isArray(val) ? val[val.length - 1] : undefined;
        const b: Bound = isNode(val) ? { value: val, start: (val as ShapeNode)[keys.start] as number, end: (val as ShapeNode)[keys.end] as number }
          : isNode(first) && isNode(last) ? { value: val, start: (first as ShapeNode)[keys.start] as number, end: (last as ShapeNode)[keys.end] as number }
          : { value: val, start: s.node.offset, end: s.node.end };
        return ev(t.body, { ...s, vars: new Map([...s.vars, [t.name, b]]) });
      }
      case 'var': {
        const b = lookupVar(s, t.name);
        if (!b) throw new Error(`shape2: var ${t.name} unbound`);
        return b.value;
      }
    }
  }

  return { value: (n) => valueOf(n, inhOf(n)), arm: (n) => matched(n).info.arm, at: (n, t) => ev(t, scopeOf(n, inhOf(n))), names: (n, t) => Bag.occurrences(names(t, scopeOf(n, inhOf(n)))), span: childSpan, enter: inhOf };

  /** The span of the first item named `name` in `n`'s arm or in a branch it took (absent: undefined). */
  function childSpan(n: CstNode, name: string): { start: number; end: number } | undefined {
    const find = (info: ScopeInfo, f: Frame): Item | undefined => {
      for (const slot of info.slots.values()) for (const it of collect(f, slot.quants, slot.node)) {
        if (it === undefined) continue;
        if (slot.name === name) return it;
        if (it.k === 'branch') { const r = find(it.info, it.frame); if (r) return r; }
      }
      return undefined;
    };
    const m = matched(n);
    const it = find(m.info, m.frame);
    return it && spanOfItem(it);
  }
}

/** The end of the last item a frame (with its iterations) captured. */
function frameEnd(f: Frame): number {
  let end = -1;
  for (const it of f.caps.values()) end = Math.max(end, spanOfItem(it).end);
  for (const its of f.iters.values()) for (const x of its) end = Math.max(end, frameEnd(x));
  return end;
}

/** The frames of the iterations reached through `quants` (an optional on the way contributes
 * its one iteration or none). */
function iterFrames(f: Frame, quants: RuleExpr[]): Frame[] {
  if (quants.length === 0) return [f];
  const [q, ...rest] = quants;
  return (f.iters.get(q) ?? []).flatMap((it) => iterFrames(it, rest));
}

// ── Dependencies (what incremental reuse needs) ──

/** Per (rule, arm): the inherited attributes its VALUE depends on: those it reads (`inh`), and
 * those it hands a child by copy (`inh` in an inherited equation, or as a thread's initial
 * state) when that child's value depends on the copied attribute (a fixpoint over the rules).
 * An arm that depends on none is a function of its own subtree: its node is reusable wherever it
 * sits. A constant equation (`chainTop: false` for a link's object) makes the CHILD context-
 * dependent, not the parent.
 *
 * `threads`: the arm's threaded equations. An element of such a repetition depends on its LEFT
 * SIBLINGS through the state only: the state entering element k is a function of the initial
 * state and the `reads` (the synthesized attributes `next` reads, of each element before k). So
 * after an edit, an element is reusable when the state entering it is unchanged; the elements
 * after an edited one are re-evaluated only while the recomputed state differs from the old one,
 * and reused from the first element whose incoming state is equal again. */
export type ArmDeps = { inherited: string[]; threads?: { attr: string; over: string; reads: string[] }[] };
export function dependencies(loaded: Shape): Record<string, ArmDeps> {
  const { spec, grammar: g } = loaded;
  const inhs = spec.inherited ?? {};
  const direct = new Map<string, Set<string>>();
  const walkT = (x: unknown, tag: string, acc: Set<string>): void => {
    if (x === null || typeof x !== 'object') return;
    if ((x as Term).t === tag) acc.add((x as { attr: string }).attr);
    for (const val of Object.values(x)) walkT(val, tag, acc);
  };
  for (const [rule, arms] of Object.entries(spec.rules)) for (const [arm, t] of Object.entries(arms)) {
    const acc = new Set<string>();
    walkT(t, 'inh', acc);
    direct.set(`${rule}.${arm}`, acc);
  }
  const deps = new Map([...direct].map(([k, v2]) => [k, new Set(v2)]));
  const threads = new Map<string, NonNullable<ArmDeps['threads']>>();
  const ofRule = (rule: string): Set<string> => {
    const out = new Set<string>();
    for (const [k, v2] of deps) if (k.startsWith(`${rule}.`)) v2.forEach((x) => out.add(x));
    return out;
  };
  const slotRules = (scope: ScopeInfo, name: string): string[] => {
    const own = scope.slots.get(name);
    if (own) return own.rule ? [own.rule] : [];
    for (const sl of scope.slots.values()) for (const b of sl.branches?.values() ?? []) { const r = slotRules(b, name); if (r.length) return r; }
    return [];
  };
  /** The rules of every rule node an element of the repetition `base` can hold. */
  const elementRules = (scope: ScopeInfo, base: RuleExpr[]): string[] => {
    const out: string[] = [];
    for (const sl of scope.slots.values()) {
      if (!startsWith(sl.quants, base)) continue;
      if (sl.rule) out.push(sl.rule);
      for (const b of sl.branches?.values() ?? []) out.push(...elementRules(b, []));
    }
    return out;
  };
  for (const [attr, d] of Object.entries(inhs)) for (const [rule, arms] of Object.entries(d.rules)) for (const [arm, kids] of Object.entries(arms)) {
    for (const [kid, eq] of Object.entries(kids)) {
      if (eq.t !== 'thread') continue;
      const key = `${rule}.${arm}`;
      const reads = new Set<string>();
      walkT(eq.next, 'syn', reads);
      if (!threads.has(key)) threads.set(key, []);
      threads.get(key)!.push({ attr, over: kid, reads: [...reads].sort() });
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [attr, d] of Object.entries(inhs)) for (const [rule, arms] of Object.entries(d.rules)) for (const [arm, kids] of Object.entries(arms)) {
      const key = `${rule}.${arm}`;
      if (!deps.has(key)) deps.set(key, new Set());   // an unmapped arm that hands its children context
      const info = g.arms.get(rule)!.find((a) => a.arm === arm)!;
      for (const [kid, eq] of Object.entries(kids)) {
        const copiedSet = new Set<string>();
        walkT(eq.t === 'thread' ? eq.init : eq, 'inh', copiedSet);
        for (const copied of copiedSet) {
        const rules = eq.t === 'thread'
          ? elementRules(info, (() => { const q = info.slots.get(kid)!.quants; return q.slice(0, q.map(isList).lastIndexOf(true) + 1); })())
          : slotRules(info, kid);
        if (rules.some((r) => ofRule(r).has(attr)) && !deps.get(key)!.has(copied)) { deps.get(key)!.add(copied); changed = true; }
        }
      }
    }
  }
  const keys = [...new Set([...deps.keys(), ...threads.keys()])];
  return Object.fromEntries(keys.map((k) => [k, { inherited: [...(deps.get(k) ?? [])].sort(), ...(threads.has(k) ? { threads: threads.get(k) } : {}) }]));
}

/** The SPINE of an inherited attribute: the arms whose value reads it (`reads`: `rule.arm`) and
 * the children it is copied into (`copies`: `rule.arm.child`, by an equation that reads the
 * parent's own value of it). For an attribute a right-dependent equation decides, this is the
 * set a parser that builds as it goes must rewrite when the deciding leaf arrives: the nodes
 * reached from the decided child through `copies` whose arm is in `reads`, and nothing below a
 * node whose arm does not pass the attribute on. */
export function spineOf(loaded: Shape, attr: string): { reads: string[]; copies: string[] } {
  const { spec } = loaded;
  const hasInh = (x: unknown): boolean => x !== null && typeof x === 'object' && (((x as Term).t === 'inh' && (x as { attr: string }).attr === attr) || Object.values(x).some(hasInh));
  const reads: string[] = [];
  for (const [rule, arms] of Object.entries(spec.rules)) for (const [arm, t] of Object.entries(arms)) if (hasInh(t)) reads.push(`${rule}.${arm}`);
  const copies: string[] = [];
  const d = spec.inherited?.[attr];
  for (const [rule, arms] of Object.entries(d?.rules ?? {})) for (const [arm, kids] of Object.entries(arms)) {
    for (const [kid, eq] of Object.entries(kids)) if (hasInh(eq.t === 'thread' ? eq.init : eq)) copies.push(`${rule}.${arm}.${kid}`);
  }
  return { reads: reads.sort(), copies: copies.sort() };
}

/** The arm name the reference matcher gives a CST node (for totality checks of the matcher). */
export function armNameOf(loaded: Shape, n: CstNode, src: string): string {
  return matchArm(loaded.grammar, n, src).info.arm;
}
