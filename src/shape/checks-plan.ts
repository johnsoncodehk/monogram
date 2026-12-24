// CHECKS, LOWERED: a checks spec (src/shape/checks.ts) as one table of ints, which the emitted parsers' one evaluator
// (src/ir/check.algo.ts) reads over a finished tree. Everything a spec says is decided here, when the parser is
// generated; a construct this file does not lower is refused by name, never left out.
//
// The arm of a node is not recorded by the parser: it is READ OFF the node's children. Every rule becomes one
// automaton over the kinds of its children (a rule, a token kind, a literal), and `provenApart` shows that no two arms
// of the rule derive the same children, so the arm the automaton ends in is the one the parser took. A grammar with
// two arms that do, one of them named by the spec, is refused.
//
// The table's blocks, each at its offset (0: none):
//   state   [16 c + flags], [FACTS], [arm (0: none)], three lists; numbered from 1 over all rules. arm: the arm that accepts here. Its transitions
//           lie among the other states' in one list, comb: at c + a symbol, 65536 * the state whose transition it is + the state it leads to.
//           Flag 8: no child after this one changes the arm: it is said here already.
//           Flag 4: FACTS depend on the arm, and are at [m, m pairs (arm, facts)].
//   facts   [n, pairs (key, value)] what a child is in its arm: a named child (1), the branch of an alternation it is in
//           (its index), an iteration it starts (1) or is inside (0), the context it is handed (a feed)
//   arm     [its name's value, its checks, flags + 64 its number, s, R, M, W, S, s terms (its stored synthesized values), s sources, n, pairs (attribute, value * 2 | index * 2 + 1),
//           (flag 32) m, m pairs (place that can hold a node, feed or 0: what the node hands on by itself)]
//           flags: 1 it hands a child a context of its own; 8 a check of it is asked on the way up; 32 the contexts it hands are by the child's place. An arm has a block per way to derive it (`wayOf`).
//           R: the attributes (bits) of the children its values and the checks asked on the way up come from: where every child has the defaults
//           of those, so has the node, and none of those checks can hold; a value's source is the same of it alone. M: the attributes that
//           are constants other than the default. W: 1 + leaf function + 2 * place of a child whose text, when it is no word of the spec's,
//           leaves values the default or lets checks not hold that are asked on the way up (0: none): in R and the sources those have bit 29, the others that
//           read more than their children's attributes bit 30. S: the conditions on a context (bits, `conds`) under which one of its checks can hold on any such node.
//   feed    [keep, always, ask, and, or, n, n triples (shift, mask, term), m, m pairs (bag, term)] a child's context: scalars packed in one word, a bag per names attribute.
//           keep, always: of the conditions a child's subtree needs of its context, those that are asked of its parent's as they are, those that can hold whatever it is; ask: a term (0: none)
//           that says which of the latter can on this node
//   checks  [n, u, G, K, m, Z, Q, m times (B, term, g + 2 z + 4 q), n times (condition, term, at key | 1 the node | 0 each occurrence, 4 message + g + 2 z)]   what lets most checks
//           go unread: one can only hold in a context of its condition (a number in `conds`); and one with g = 1 only where the text of
//           child K, read by leaf function G (-1: no such child), is a word the spec names. u: the checks with g = 0.
//           z = 1: it cannot hold where every value the node could store is the attribute's default.
//           Z: the flags all m have. Q: the attributes those with q = 1 read of the children.
//           B: the bit of a condition on a context (`conds`), under which a check can hold where the term does, which does not
//           read the context (B = 0: the term gives the bits). q = 1: it cannot hold where every value of the children is the attribute's default.
//   term    [operator, operands]: OP below, a DAG (equal terms are one block). A block names a term by 2 * its offset, or a constant c by 2 * (c + 1) + 1.
//           A match is [11, on, otherwise, n, n triples (first value, last value, outcome)].
import type { RuleExpr } from '../grammar/types.ts';
import { isKeywordLiteral, ZERO_WIDTH_MARKERS } from '../grammar/grammar-utils.ts';
import type { ArenaIdPlan, LexIdPlan } from '../ir/parser-ir.ts';
import type { Checks } from './checks.ts';
import type { ArmInfo, GrammarView, ScopeInfo, Slot } from './shape2-eval.ts';
import type { Check, InhEq, Scalar, Term } from './shape2-schema.ts';

export const OP = {
  const: 0, inh: 1, inhBag: 2, syn: 3, synSelf: 4, synAll: 5, present: 6, branch: 7, armOf: 8, text: 9, cook: 10, match: 11,
  if: 12, and: 13, or: 14, not: 15, orElse: 16, fold: 17, var: 18, name: 19, union: 20, repeated: 21, within: 22, without: 23, next: 24,
} as const;
/** The leaf functions the evaluator has, by their operand. */
export const COOK_IDS: Record<string, number> = { identifierName: 0, stringValue: 1, legacyEscape: 2, loneSurrogate: 3 };
export const ABSENT = -1;
/** A bit of what a node's children have that is always set; and no value of a term. */
const ALWAYS = 2 ** 30;
// The same of a value that is the default where the text of one child (W) is no word of the spec's.
const WORD = 2 ** 29;

export type ChecksPlan = {
  table: number[];
  /** Offsets and sizes the evaluator takes as constants. */
  at: { rules: number; states: number; facts: number; accepts: number; comb: number; defs: number; conds: number; nConds: number; bagBits: number; keep: number; always: number; firsts: number; buckets: number; words: number; copy: number; init: number; other: number; empty: number; bags: number; copyBags: number; hashLen: number; hashFirst: number; hashMask: number; maxWord: number; nRules: number };
  /** Each message's check id and text (`{name}`: the name of the occurrence). */
  messages: { id: string; message: string }[];
  /** The context a caller may give at the root: each autocopy scalar attribute, where it is in the word, and its values. */
  /** The arms, by the offset of their block (a tool's: nothing emitted reads it). */
  armNames: Map<number, string>;
  /** (`preset`: the value of a string attribute where the caller gives none; it need not be one he may give) */
  inputs: { name: string; type: 'bool' | 'string'; shift: number; mask: number; values?: { text: string; id: number }[]; preset?: { text: string; id: number } }[];
};
/** What the values of a string attribute are called where a language gives each a name (Rust's enum, Go's constants): the value with a
 * capital first, `Empty` for ''. A character no name can have there is U, its code in hexadecimal and _ (`AU2D_b` for `a-b`). Two values
 * that would have one name (`strict` and `Strict`) are refused. */
export function valueNames(attribute: string, values: readonly string[]): Map<string, string> {
  const names = new Map<string, string>(), of = new Map<string, string>();
  for (const v of values) {
    const plain = v.slice(0, 1).toUpperCase() + v.slice(1);
    const name = v === '' ? 'Empty' : plain === 'Self' ? 'Self_' : plain.replace(/[^A-Za-z0-9_]|^[0-9]/gu, (c) => `U${c.codePointAt(0)!.toString(16).toUpperCase()}_`);
    const other = of.get(name);
    if (other !== undefined && other !== v) throw new Error(`checks: the values ${JSON.stringify(other)} and ${JSON.stringify(v)} of ${attribute} would both be called ${name} in Go and Rust; spell one of them another way`);
    of.set(name, v); names.set(v, name);
  }
  return names;
}

const list = (q: RuleExpr): boolean => q.type === 'sep' || (q.type === 'quantifier' && q.kind !== '?');
const litSym = (v: string): string => (isKeywordLiteral(v) ? 'k ' : 'p ') + v;

/** A child position of an arm (Glushkov): the kinds of child it takes, where it stands. */
type Pos = { syms: string[]; expr: RuleExpr; scope: ScopeInfo; path: { alt: RuleExpr; branch: number; scope: ScopeInfo; holder: ScopeInfo }[]; loops: RuleExpr[] };
type Machine = { arm: ArmInfo; pos: Pos[]; first: number[]; last: Set<number>; follow: Set<number>[]; nullable: boolean; starts: Map<RuleExpr, Set<number> | null> };

/** The automaton of one arm over its children. */
function machineOf(g: GrammarView, a: ArmInfo): Machine {
  const names = g.names.get(a.rule)!, pos: Pos[] = [], follow: Set<number>[] = [];
  const starts: Machine['starts'] = new Map();
  type S = { n: boolean; f: number[]; l: number[] };
  type Cx = { scope: ScopeInfo; path: Pos['path']; loops: RuleExpr[] };
  const mk = (syms: string[], expr: RuleExpr, cx: Cx): S => { const i = pos.push({ syms, expr, ...cx }) - 1; follow.push(new Set()); return { n: false, f: [i], l: [i] }; };
  const link = (from: number[], to: number[]): void => { for (const p of from) for (const q of to) follow[p]!.add(q); };
  const seq = (xs: S[]): S => xs.reduce<S>((r, x) => { link(r.l, x.f); return { n: r.n && x.n, f: r.n ? [...r.f, ...x.f] : r.f, l: x.n ? [...r.l, ...x.l] : x.l }; }, { n: true, f: [], l: [] });
  /** A repetition's iteration starts at its first children, unless one of them can also come later in the same iteration. */
  const loop = (e: RuleExpr, from: number, x: S): void => {
    const again = follow.slice(from).some((s) => x.f.some((q) => s.has(q)));
    starts.set(e, again || x.n ? null : new Set(x.f));
  };
  const go = (e: RuleExpr, cx: Cx): S => {
    switch (e.type) {
      case 'literal': return mk([litSym(e.value)], e, cx);
      case 'ref': return mk(g.tokens.has(e.name) ? [`t ${e.name}`, ...(g.templates.has(e.name) ? ['r $template'] : [])] : [`r ${e.name}`], e, cx);
      case 'group': return go(e.body, cx);
      case 'seq': return seq(e.items.map((x) => go(x, cx)));
      case 'alt': {
        if (e.items.length && e.items.every((x) => x.type === 'literal')) return mk(e.items.map((x) => litSym((x as { value: string }).value)), e, cx);
        const scopes = g.branchScopes.get(e)!;
        const ss = e.items.map((x, i) => go(x, { ...cx, scope: scopes[i]!, path: [...cx.path, { alt: e, branch: i, scope: scopes[i]!, holder: cx.scope }] }));
        return { n: ss.some((s) => s.n), f: ss.flatMap((s) => s.f), l: ss.flatMap((s) => s.l) };
      }
      case 'quantifier': {
        const from = pos.length, x = go(e.body, e.kind === '?' ? cx : { ...cx, loops: [...cx.loops, e] });
        if (e.kind !== '?') { loop(e, from, x); link(x.l, x.f); }
        return { ...x, n: x.n || e.kind !== '+' };
      }
      case 'sep': {
        const from = pos.length, x = go(e.element, { ...cx, loops: [...cx.loops, e] });
        loop(e, from, x);
        const d = mk([litSym(e.delimiter)], e, cx);
        link(x.l, d.f); link(d.f, x.f);
        if (x.n) link(d.l, d.f);   // (`[, , a]`: an element that is empty leaves its delimiter first, and after another)
        return { n: true, f: x.n ? [...x.f, ...d.f] : x.f, l: [...x.l, ...d.l] };
      }
      default:
        if (ZERO_WIDTH_MARKERS.has(e.type)) return { n: true, f: [], l: [] };
        throw new Error(`checks: ${a.where}: unexpected grammar item ${e.type}`);
    }
  };
  const cx: Cx = { scope: a, path: [], loops: [] };
  const op = (n: string): S => { const s = a.slots.get(n)!; return mk([n === 'op' ? 't $operator' : `r ${a.rule}`], s.node, cx); };
  const s = a.form ? seq((a.form === 'binary' ? ['left', 'op', 'right'] : a.form === 'prefix' ? ['op', 'operand'] : ['operand', 'op']).map(op)) : seq(a.items!.map((x) => go(x, cx)));
  void names;
  return { arm: a, pos, first: s.f, last: new Set(s.l), follow, nullable: s.n, starts };
}

/** Children two arms both derive, or null: none (a walk of the pairs of their positions). */
function shared(a: Machine, b: Machine): string | null {
  if (a.nullable && b.nullable) return '(no child)';
  const seen = new Set<number>(), open: [number, number, string][] = [];
  const step = (ps: Iterable<number>, qs: Iterable<number>, w: string): void => {
    for (const p of ps) for (const q of qs) {
      const x = a.pos[p]!.syms.find((y) => b.pos[q]!.syms.includes(y)), k = p * b.pos.length + q;
      if (x && !seen.has(k)) { seen.add(k); open.push([p, q, `${w}${x.slice(2)} `]); }
    }
  };
  step(a.first, b.first, '');
  for (let o; (o = open.shift());) {
    if (a.last.has(o[0]) && b.last.has(o[1])) return o[2].trim();
    step(a.follow[o[0]]!, b.follow[o[1]]!, o[2]);
  }
  return null;
}

/** A scope a term is read in: an arm, a branch it took, one iteration of a repetition (`base`: the repetitions consumed);
 * `whole` when its children are looked for among all of the node's, not the current iteration's. */
type Scope = { info: ScopeInfo; base: RuleExpr[]; whole: boolean; outer?: Scope; acc?: string };

export function planChecks(checks: Checks, ids: LexIdPlan, ar: ArenaIdPlan): ChecksPlan {
  const g = checks.shape.grammar, spec = checks.spec, name = spec.name;
  const refuse = (what: string): never => { throw new Error(`checks: ${name}: ${what}: not lowered to the emitted parsers`); };
  // The checks, but for a text of another grammar's (checksLeftOut names those).
  const said = Object.fromEntries(Object.entries(spec.checks as Record<string, Record<string, Check[]>>).map(([rule, arms]) => [rule, Object.fromEntries(Object.entries(arms).map(([arm, cs]) => [arm, cs.filter((c) => !('leaf' in c))]))]));
  const syns = Object.entries((spec.synthesized ?? {}) as Record<string, { type: string; default?: Scalar; rules: Record<string, Record<string, Term>> }>);
  const inhs = Object.entries((spec.inherited ?? {}) as Record<string, { type: string; default?: Scalar; copy?: boolean; values?: readonly string[]; rules: Record<string, Record<string, Record<string, InhEq>>> }>);
  const synAt = new Map(syns.map(([k], i) => [k, i]));

  // ── Values: false, true, then every string the spec compares, OTHER last. The strings an inherited attribute can hold come first (they are packed in a word). ──
  const strings = new Map<string, number>();
  let nextId = 2;
  const strId = (s: string): number => { let i = strings.get(s); if (i === undefined) { while (taken.has(nextId)) nextId++; strings.set(s, i = nextId); taken.add(i); } return i; };
  const taken = new Set<number>();
  const domains = new Map<string, Set<string>>(inhs.filter(([, d]) => d.type === 'string').map(([k, d]) => [k, new Set([String(d.default ?? ''), ...(d.values ?? [])])]));
  const results = (t: Term, into: Set<string>, where: string): void => {
    switch (t.t) {
      case 'const': into.add(String(t.value)); return;
      case 'match': for (const x of [...Object.values(t.cases), ...(t.else ? [t.else] : [])]) results(x, into, where); return;
      case 'if': results(t.then, into, where); results(t.else, into, where); return;
      case 'orElse': results(t.of, into, where); results(t.else, into, where); return;
      case 'branch': for (const x of Object.values(t.cases)) results(x, into, where); return;
      case 'inh': for (const x of domains.get(t.attr) ?? []) into.add(x); return;
      default: refuse(`the string attribute ${where} can hold any text (${t.t})`);
    }
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const [k, d] of inhs) if (d.type === 'string') {
      const into = domains.get(k)!, n = into.size;
      for (const arms of Object.values(d.rules)) for (const kids of Object.values(arms)) for (const e of Object.values(kids)) results(e.t === 'own' ? e.of : e as Term, into, k);
      if (into.size > n) grew = true;
    }
  }
  // (in the word a value and the default differ in the lowest bit, so that one test says the attribute has another than the default)
  for (const [k, d] of domains) { const first = String(inhs.find(([x]) => x === k)![1].default ?? ''); for (const s of d) if (!strings.has(s)) { let i = s === first ? 2 : 3; while (taken.has(i)) i += 2; strings.set(s, i); taken.add(i); } }
  // Every string is numbered before a term is made: OTHER is the number after the last.
  const eachTerm = (x: unknown, f: (t: Term) => void): void => { if (x && typeof x === 'object') { if (typeof (x as Term).t === 'string') f(x as Term); for (const y of Object.values(x)) eachTerm(y, f); } };
  for (const x of [spec.synthesized, spec.inherited, said]) eachTerm(x, (t) => {
    if (t.t === 'const' && typeof t.value === 'string') strId(t.value);
    if (t.t === 'match') for (const k of Object.keys(t.cases)) strId(k);
  });
  for (const [, d] of syns) if (typeof d.default === 'string') strId(d.default);
  const other = Math.max(1, ...strings.values()) + 1;
  const value = (v: Scalar): number => v === false ? 0 : v === true ? 1 : typeof v === 'string' ? strId(v) : refuse(`the constant ${JSON.stringify(v)}`);
  const known = (s: string): number => strings.get(s) ?? other;

  const defs = syns.map(([, d]) => (d.type === 'names' ? 0 : d.default === undefined ? ABSENT : value(d.default)));

  // ── The context word ──
  const bits = new Map<string, { shift: number; mask: number }>(), bagAt = new Map<string, number>();
  let width = 0;
  for (const [k, d] of inhs) {
    if (d.type === 'names') { bagAt.set(k, bagAt.size); continue; }
    if (d.type !== 'bool' && d.type !== 'string') refuse(`the inherited attribute ${k} is a ${d.type}`);
    const w = d.type === 'bool' ? 1 : 32 - Math.clz32(Math.max(...[...domains.get(k)!].map(strId)));
    bits.set(k, { shift: width, mask: 2 ** w - 1 });
    width += w;
  }
  if (width > 30) refuse(`${width} bits of inherited scalars (30 fit)`);
  const field = (k: string): number => bits.get(k)!.mask * 2 ** bits.get(k)!.shift;
  const scalars = inhs.filter(([, d]) => d.type !== 'names');
  const copy = scalars.reduce((m, [k, d]) => (d.copy ? m + field(k) : m), 0);
  const word = (pick: (d: { copy?: boolean }) => boolean): number => scalars.reduce((m, [k, d]) => (pick(d) ? m + value(d.default!) * 2 ** bits.get(k)!.shift : m), 0);
  const copyBags = inhs.reduce((m, [k, d]) => (d.type === 'names' && d.copy ? m | (1 << bagAt.get(k)!) : m), 0);

  // ── The table ──
  const table: number[] = [0], blocks = new Map<string, number>();
  const block = (xs: number[]): number => {
    const k = xs.join();
    let at = blocks.get(k);
    if (at === undefined) { at = table.length; blocks.set(k, at); table.push(...xs); }
    return at;
  };
  // ── Terms, drafted: a DAG in the table's own format (equal terms are one block). Only what an arm needs in the end is copied to the table (`emit`). ──
  const D: number[] = [0], drafts = new Map<string, number>();
  const draft = (xs: number[]): number => {
    const k = xs.join();
    let at = drafts.get(k);
    if (at === undefined) { at = D.length; drafts.set(k, at); D.push(...xs); }
    return at;
  };
  const isConst = (t: number): number | null => (D[t] === OP.const ? D[t + 1]! : null);
  const cst = (v: number): number => draft([OP.const, v]);
  /** The outcomes when they are one constant whichever is taken, else null. */
  const oneConst = (ts: number[]): number | null => (ts.every((t) => t === ts[0] && isConst(t) !== null) ? ts[0]! : null);
  /** x where only its being true is asked: a branch that is false or absent whichever is taken is false. */
  const asked = (x: number): number => (D[x] === OP.branch && D.slice(x + 4, x + 4 + D[x + 3]!).every((y) => { const v = isConst(asked(y)); return v !== null && v <= 0; }) ? cst(0) : x);
  /** The operators, each folded where its operands are constants. */
  const mk = {
    andOr: (op: number, args: number[]): number => {
      const and = op === OP.and, xs = [...new Set(args.map(asked).flatMap((x) => (D[x] === op ? D.slice(x + 2, x + 2 + D[x + 1]!) : [x])))].filter((x) => { const v = isConst(x); return v === null || (and ? v !== 1 : v === 1); });
      if (xs.some((x) => isConst(x) !== null)) return cst(and ? 0 : 1);
      return xs.length === 0 ? cst(and ? 1 : 0) : draft([op, xs.length, ...xs]);
    },
    not: (x: number): number => { const v = isConst(asked(x)); return v !== null ? cst(v === 1 ? 0 : 1) : draft([OP.not, x]); },
    if: (c: number, a: number, b: number): number => { const v = isConst(asked(c)); return v !== null ? (v === 1 ? a : b) : a === b ? a : draft([OP.if, c, a, b]); },
    match: (on: number, none: number, cs: (readonly [number, number])[]): number => {
      const v = isConst(on), left = cs.filter(([, x]) => x !== none);
      return v !== null ? cs.find(([k]) => k === v)?.[1] ?? none : left.length ? draft([OP.match, on, none, left.length, ...left.flat()]) : none;
    },
    branch: (k: number, none: number, ts: number[], absent: boolean): number => (absent && none < 0 ? null : oneConst(ts)) ?? draft([OP.branch, k, none, ts.length, ...ts]),
    union: (args: number[]): number => { const xs = args.filter((x) => { const v = isConst(x); return v === null || v > 0; }); return xs.length === 0 ? cst(0) : xs.length === 1 ? xs[0]! : draft([OP.union, xs.length, ...xs]); },
    repeated: (x: number): number => (isConst(x) !== null ? cst(0) : draft([OP.repeated, x])),
    within: (of: number, names: number): number => (isConst(of) !== null || isConst(names) !== null ? cst(0) : draft([OP.within, of, names])),
    without: (of: number, names: number): number => (isConst(of) !== null ? cst(0) : isConst(names) !== null ? of : draft([OP.without, of, names])),
    orElse: (of: number, other: number): number => { const v = isConst(of); return v === null ? draft([OP.orElse, of, other]) : v < 0 ? other : of; },
    // (its last operand: the one value the body can change; at any other the fold is over. ALWAYS: there is none such)
    fold: (k: number, init: number, body: number): number => {
      const can = new Set<number>([init, body].flatMap((t) => outcomes(t) ?? [-2])), goes = [...can].filter((v) => v === -2 || isConst(rewrite(body, { leaf: (x) => (D[x] === OP.var ? cst(v) : null) })) !== v);
      return draft([OP.fold, k, init, body, can.has(-2) || goes.length !== 1 ? ALWAYS : goes[0]!]);
    },
  };
  /** The constants a term can give, but for the fold's value it may read; null when it can give another. */
  const outcomes = (t: number): number[] | null => {
    const all = (xs: number[]): number[] | null => { const ys = xs.map(outcomes); return ys.some((y) => y === null) ? null : ys.flatMap((y) => y!); };
    switch (D[t]) {
      case OP.const: return [D[t + 1]!];
      case OP.var: return [];
      case OP.inh: return domainAt(D[t + 1]!);
      case OP.and: case OP.or: case OP.not: case OP.next: return [0, 1];
      case OP.if: return all([D[t + 2]!, D[t + 3]!]);
      case OP.match: return all([D[t + 2]!, ...Array.from({ length: D[t + 3]! }, (_, i) => D[t + 5 + 2 * i]!)]);
      case OP.branch: { const vs = all(D.slice(t + 4, t + 4 + D[t + 3]!)); return D[t + 2]! < 0 ? vs && [...vs, ABSENT] : vs; }
      case OP.fold: {
        const vs = outcomes(D[t + 2]!);
        for (const v of vs ?? []) { const more = outcomes(rewrite(D[t + 3]!, { leaf: (x) => (D[x] === OP.var ? cst(v) : null) })); if (!more) return null; for (const x of more) if (!vs!.includes(x)) vs!.push(x); }
        return vs;
      }
      default: return null;
    }
  };
  /** Term t with each leaf read (anything but the operators above, a branch and a fold) replaced as `leaf` says (null: kept), and
   * each branch as `branch` does. */
  type Rewrite = { leaf: (t: number) => number | null; branch?: (t: number) => number | null; fold?: (t: number) => number | null; union?: (t: number) => number | null };
  const rewrite = (t: number, w: Rewrite, memo = new Map<number, number>()): number => {
    const had = memo.get(t);
    if (had !== undefined) return had;
    const go = (x: number): number => rewrite(x, w, memo), op = D[t]!, a = D[t + 1]!, args = (from: number, n: number): number[] => D.slice(from, from + n).map(go);
    const made = ((): number => {
      switch (op) {
        case OP.and: case OP.or: return mk.andOr(op, args(t + 2, a));
        case OP.not: return mk.not(go(a));
        case OP.if: return mk.if(go(a), go(D[t + 2]!), go(D[t + 3]!));
        case OP.match: return mk.match(go(a), go(D[t + 2]!), Array.from({ length: D[t + 3]! }, (_, i) => [D[t + 4 + 2 * i]!, go(D[t + 5 + 2 * i]!)] as const));
        case OP.branch: return w.branch?.(t) ?? mk.branch(a, D[t + 2]!, args(t + 4, D[t + 3]!), true);
        case OP.union: return w.union?.(t) ?? mk.union(args(t + 2, a));
        case OP.repeated: return mk.repeated(go(a));
        case OP.within: return mk.within(go(a), go(D[t + 2]!));
        case OP.without: return mk.without(go(a), go(D[t + 2]!));
        case OP.orElse: return mk.orElse(go(a), go(D[t + 2]!));
        case OP.fold: return w.fold?.(t) ?? mk.fold(a, go(D[t + 2]!), go(D[t + 3]!));
        default: return w.leaf(t) ?? t;
      }
    })();
    memo.set(t, made);
    return made;
  };
  /** Where a term's operands are: the terms it is made of, the key it reads (0: none), its size. */
  const partsOf = (t: number): { terms: number[]; key: number; size: number } => {
    const op = D[t]!, a = D[t + 1]!, span = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i);
    switch (op) {
      case OP.and: case OP.or: case OP.union: return { terms: span(t + 2, a), key: 0, size: 2 + a };
      case OP.not: case OP.repeated: return { terms: [t + 1], key: 0, size: 2 };
      case OP.if: return { terms: span(t + 1, 3), key: 0, size: 4 };
      case OP.within: case OP.without: case OP.orElse: return { terms: span(t + 1, 2), key: 0, size: 3 };
      case OP.match: return { terms: [t + 1, t + 2, ...Array.from({ length: D[t + 3]! }, (_, i) => t + 5 + 2 * i)], key: 0, size: 4 + 2 * D[t + 3]! };
      case OP.branch: return { terms: span(t + 4, D[t + 3]!), key: t + 1, size: 4 + D[t + 3]! };
      case OP.fold: return { terms: span(t + 2, 2), key: t + 1, size: 5 };
      case OP.syn: case OP.synAll: case OP.cook: case OP.name: return { terms: [], key: t + 2, size: 3 };
      case OP.present: case OP.armOf: case OP.text: return { terms: [], key: t + 1, size: 2 };
      case OP.inh: return { terms: [], key: 0, size: 3 };
      case OP.var: return { terms: [], key: 0, size: 1 };
      default: return { terms: [], key: 0, size: 2 };
    }
  };
  /** The keys a term reads. */
  const keysIn = (t: number, into: Set<number> = new Set(), seen: Set<number> = new Set()): Set<number> => {
    if (seen.has(t)) return into;
    seen.add(t);
    const p = partsOf(t);
    if (p.key) into.add(D[p.key]!);
    for (const x of p.terms) keysIn(D[x]!, into, seen);
    return into;
  };
  /** A drafted term copied to the table: 2 * its offset there; a constant c: 2 * (c + 1) + 1. */
  const emitted = new Map<number, number>();
  const emit = (t: number): number => {
    const c = isConst(t);
    if (c !== null) return 2 * (c + 1) + 1;
    let at = emitted.get(t);
    if (at === undefined) {
      const p = partsOf(t), xs = D.slice(t, t + p.size);
      for (const x of p.terms) xs[x - t] = emit(D[x]!);
      if (D[t] === OP.match) {
        // (neighbours with one outcome are one run)
        const runs: number[][] = [];
        for (const [k, y] of Array.from({ length: xs[3]! }, (_, i) => [xs[4 + 2 * i]!, xs[5 + 2 * i]!] as const).sort((a, b) => a[0] - b[0])) { const l = runs[runs.length - 1]; if (l && l[1] === k - 1 && l[2] === y) l[1] = k; else runs.push([k, k, y]); }
        xs.splice(3, xs.length, runs.length, ...runs.flat());
      }
      emitted.set(t, at = block(xs));
    }
    return 2 * at;
  };
  /** The checks' block: what each needs of the context and of a child's text, then the checks. */
  // ── What a check needs of a context ──
  // On the way up every node learns whether a check of it or below it can hold at all, and in which contexts, so that the
  // way down goes only where one can. A context is told by the conditions the checks have on its word: [mask, value], bit
  // 0 the one that always holds (past the 29th there is no bit left, and it stands for the rest); [0, 1 + b] is that bag b of
  // it has a name (never true of a word).
  const conds: (readonly [number, number])[] = [[0, 0]];
  const condBit = (mask: number, want: number): number => {
    let i = conds.findIndex(([m, w]) => m === mask && w === want);
    if (i < 0 && conds.length < 29) i = conds.push([mask, want]) - 1;
    return i < 0 ? 1 : 2 ** i;
  };
  /** The bags of the context a term reads. */
  const bagsIn = (t: number, into = new Set<number>()): Set<number> => { if (D[t] === OP.inhBag) into.add(D[t + 1]!); for (const x of partsOf(t).terms) bagsIn(D[x]!, into); return into; };
  /** The attributes a term reads of the node's children, as bits (past the 29th there is no bit left, and it stands for the rest). */
  const attrBit = (a: number): number => 2 ** Math.min(a, 28);
  const below = (t: number): number => (D[t] === OP.syn || D[t] === OP.synAll ? attrBit(D[t + 1]!) : partsOf(t).terms.reduce((m, x) => m | below(D[x]!), 0));
  const reads = new Map<number, boolean>();
  /** Whether term t reads the context. */
  const outer = (t: number): boolean => {
    let r = reads.get(t);
    if (r === undefined) reads.set(t, r = D[t] === OP.inh || D[t] === OP.inhBag || partsOf(t).terms.some((x) => outer(D[x]!)));
    return r;
  };
  const isBag = (t: number): boolean => D[t] === OP.name || D[t] === OP.repeated || D[t] === OP.union || D[t] === OP.within || D[t] === OP.without || D[t] === OP.synAll || D[t] === OP.inhBag
    || (D[t] === OP.syn || D[t] === OP.synSelf) && syns[D[t + 1]!]![1].type === 'names' || (D[t] === OP.if || D[t] === OP.match || D[t] === OP.orElse || D[t] === OP.branch || D[t] === OP.fold) && partsOf(t).terms.some((x) => isBag(D[x]!));
  /** Term t where only its being true (a bag: not empty) is asked: the names a bag is made of, without what can only be some of them. */
  const lone = (t: number): number => {
    if ((D[t] === OP.and || D[t] === OP.or) && D[t + 1] === 1) return lone(D[t + 2]!);
    if (D[t] !== OP.union) return t;
    const names = (x: number): number[] => (D[x] === OP.union ? D.slice(x + 2, x + 2 + D[x + 1]!).flatMap(names) : [x]), xs = names(t);
    // (each part as what it needs: a name of a; or two of a; or a name of a that b has too)
    type Part = { op: number; a: number[]; b: number[] };
    const parts = xs.flatMap((x): Part[] => {
      const op = D[x]!;
      if (op === OP.within) return names(D[x + 1]!).map((a) => ({ op, a: [a], b: names(D[x + 2]!) }));
      return [{ op: op === OP.repeated || op === OP.without ? op : OP.name, a: op === OP.repeated || op === OP.without ? names(D[x + 1]!) : [x], b: op === OP.without ? names(D[x + 2]!) : [] }];
    });
    const sub = (as: number[], bs: number[]): boolean => as.every((x) => bs.includes(x)), whole = parts.filter((p) => p.op === OP.name).flatMap((p) => p.a);
    const covers = (p: Part, q: Part): boolean => (q.op === OP.repeated ? sub(p.a, q.a) && (p.op === OP.repeated || p.op === OP.within && sub(p.b, q.a) && !p.a.some((x) => p.b.includes(x))) : q.op === OP.within && p.op === OP.within && sub(p.a, q.a) && sub(p.b, q.b));
    const left = parts.filter((p, i) => p.op === OP.name || !sub(p.a, whole) && !(p.op === OP.within && sub(p.b, whole)) && !parts.some((q, j) => j !== i && covers(p, q) && (j < i || !covers(q, p))));
    if (left.length >= xs.length) return t;
    return mk.union(left.map((p) => (p.op === OP.name ? p.a[0]! : p.op === OP.repeated ? mk.repeated(mk.union(p.a)) : p.op === OP.within ? mk.within(p.a[0]!, mk.union(p.b)) : mk.without(mk.union(p.a), mk.union(p.b)))));
  };
  /** Term t without the context: true (a bag: not empty) wherever t is in some context (`may`), or true only where t is in every one. */
  const free = (t: number, may: boolean): number => {
    if (!outer(t)) return t;
    const a = D[t + 1]!, to = (x: number): number => (may ? lone(free(x, may)) : free(x, may)), args = (from: number, n: number): number[] => D.slice(from, from + n).map(to);
    const one = (xs: number[]): number => (!may ? cst(0) : xs.some((x) => isConst(x) === 1) ? cst(1) : xs.some(isBag) ? mk.union(xs) : mk.andOr(OP.or, xs));
    switch (D[t]) {
      case OP.and: case OP.or: return mk.andOr(D[t]!, args(t + 2, a));
      case OP.not: return mk.not(free(a, !may));
      case OP.if: return outer(a) ? one([D[t + 2]!, D[t + 3]!].map(to)) : mk.if(a, to(D[t + 2]!), to(D[t + 3]!));
      case OP.match: { const cs = Array.from({ length: D[t + 3]! }, (_, i) => [D[t + 4 + 2 * i]!, to(D[t + 5 + 2 * i]!)] as const), none = to(D[t + 2]!); return outer(a) ? one([none, ...cs.map(([, x]) => x)]) : mk.match(a, none, cs); }
      case OP.branch: return mk.branch(a, D[t + 2]!, args(t + 4, D[t + 3]!), true);
      case OP.union: return one(args(t + 2, a));
      case OP.repeated: return may ? to(a) : cst(0);
      case OP.within: case OP.without: return may ? to(a) : cst(0);
      default: return cst(may ? 1 : 0);
    }
  };
  /** The values the term of an inherited attribute can give, as the word holds them, when the parent's own context has `v` for the attribute at `own`; null: any. */
  const given = (t: number, mask: number, own = -1, v = 0): number[] | null => outcomes(own < 0 ? t : rewrite(t, { leaf: (x) => (D[x] === OP.inh && D[x + 1] === own ? cst(v) : null) }))?.map((x) => held(x, mask)) ?? null;
  const held = (v: number, mask: number): number => (v < 0 || (mask === 1 && v !== 1) ? 0 : v & mask);
  /** Whether term t can give a value `ok` takes, as a term that does not read the context (1: it can, whatever the node). */
  const giving = (t: number, ok: (v: number) => boolean): number => {
    const go = (x: number): number => giving(x, ok), any = (xs: number[]): number => (xs.map(go).every((x) => isConst(x) === 0) ? cst(0) : cst(1)), a = D[t + 1]!;
    switch (D[t]) {
      case OP.const: return cst(ok(a) ? 1 : 0);
      case OP.if: return outer(a) ? any([D[t + 2]!, D[t + 3]!]) : mk.if(a, go(D[t + 2]!), go(D[t + 3]!));
      case OP.match: { const cs = Array.from({ length: D[t + 3]! }, (_, i) => [D[t + 4 + 2 * i]!, D[t + 5 + 2 * i]!] as const); return outer(a) ? any([D[t + 2]!, ...cs.map(([, x]) => x)]) : mk.match(a, go(D[t + 2]!), cs.map(([k, x]) => [k, go(x)] as const)); }
      default: return cst(1);
    }
  };
  /** What a feed (null: a child's context where nothing is said of it) says of the conditions on the context it makes: those it hands on as they
   *  are asked of the context it is made from; those that can hold whatever that one is; and a term that says which of the latter do on this node (0: all). */
  const passed = (f: Feed | null, and: number, or: number): [number, number, number] => {
    let keep = 0, always = 0;
    const asks = new Map<number, { none: number; of: Map<number, number> }>();
    let sure = 0;
    conds.forEach(([m, w], i) => {
      const bit = 2 ** i, made = f?.bags.find(([b]) => b === w - 1);
      if (m === 0 && w > 0) { if (made) always += isConst(made[1]) === 0 ? 0 : bit; else if (copyBags & 2 ** (w - 1)) keep += bit; if (made && isConst(made[1]) !== 0) sure |= bit; return; }
      const vars = (f?.vars ?? []).filter(([s, mask]) => m & (mask << s)), over = vars.reduce((x, [s, mask]) => x | mask << s, 0), set = m & ~and & ~over;
      if ((or & set) !== (w & set)) return;
      const fits = ([s, mask]: readonly [number, number, number], v: number): boolean => ((v << s) & m) === (w & (mask << s));
      if (vars.some((x) => given(x[2], x[1])?.every((v) => !fits(x, v)))) return;
      // (handed on as it is, when it cannot come to hold where it did not)
      if (set === 0 && vars.every((x) => [...domainAt(x[0])].every((v) => fits(x, v) || given(x[2], x[1], x[0], v)?.every((y) => !fits(x, y))))) { keep += bit; return; }
      always += bit;
      const t = vars.length === 1 ? giving(vars[0]![2], (v) => fits(vars[0]!, held(v, vars[0]![1]))) : 0;
      if (!t || D[t] !== OP.match || isConst(D[t + 2]!) === null) { sure |= bit; return; }
      const had = asks.get(D[t + 1]!) ?? { none: 0, of: new Map<number, number>() }, alts = Array.from({ length: D[t + 3]! }, (_, i) => [D[t + 4 + 2 * i]!, isConst(D[t + 5 + 2 * i]!)] as const), none = isConst(D[t + 2]!)!;
      if (alts.some(([, x]) => x === null) || asks.size > 0 && !asks.has(D[t + 1]!)) { sure |= bit; return; }
      asks.set(D[t + 1]!, had);
      for (const [c] of alts) if (!had.of.has(c)) had.of.set(c, had.none);
      for (const c of had.of.keys()) if ((alts.find(([x]) => x === c)?.[1] ?? none) > 0) had.of.set(c, had.of.get(c)! | bit);
      if (none > 0) had.none |= bit;
    });
    for (const [on, { none, of }] of asks) return [keep, always, emit(mk.match(on, cst(none | sure), [...of].map(([c, b]) => [c, cst(b | sure)] as const)))];
    return [keep, always, 0];
  };
  /** The values of the inherited attribute at a shift of the word. */
  const domainAt = (shift: number): number[] => { const [k, { mask }] = [...bits].find(([, b]) => b.shift === shift)!; return mask === 1 ? [0, 1] : [...domains.get(k)!].map(strId); };
  const checksBlock = (cs: [number, number, number][], self: (attr: number) => number, quiet: (t: number, open?: number) => number, reads: (t: number) => number): { at: number; keys: Set<number>; sure: number; asks: boolean; wake: number; guard: number | null } => {
    const falsy = (t: number): boolean => { const v = isConst(asked(t)); return v !== null && v <= 0; }, keys = new Set<number>();
    const need = cs.map(([t], i) => {
      let mask = 0, want = 0;
      for (const [k, { shift, mask: m }] of bits) {
        const not = (v: number): boolean => falsy(rewrite(t, { leaf: (x) => (D[x] === OP.inh && D[x + 1] === shift ? cst(v) : null) }));
        if (m === 1) { for (const v of [0, 1]) if (not(v)) { mask += 2 ** shift; want += (1 - v) * 2 ** shift; break; } continue; }
        const ids = [...domains.get(k)!].map(strId), can = ids.filter((v) => !not(v)), low = [0, 1].filter((b) => can.some((v) => v % 2 === b));
        if (can.length === 1) { mask += m * 2 ** shift; want += can[0]! * 2 ** shift; } else if (low.length === 1) { mask += 2 ** shift; want += low[0]! * 2 ** shift; }
      }
      // (what the context test has settled is not asked again)
      if (condBit(mask, want) === 1 && mask) return [0, 0] as const;   // (no bit left: the term asks it all)
      cs[i]![0] = rewrite(t, { leaf: (x) => (D[x] === OP.inh && Math.floor(mask / 2 ** D[x + 1]!) % (D[x + 2]! + 1) === D[x + 2] ? cst(Math.floor(want / 2 ** D[x + 1]!) % (D[x + 2]! + 1)) : null) });
      return [mask, want] as const;
    });
    const words = new Map<string, [number, number]>();
    const cooks = (t: number, seen: Set<number>): void => { if (seen.has(t)) return; seen.add(t); if (D[t] === OP.cook && D[t + 1]! < 2) words.set(`${D[t + 1]},${D[t + 2]}`, [D[t + 1]!, D[t + 2]!]); if (D[t] === OP.text) words.set(`0,${D[t + 1]}`, [0, D[t + 1]!]); for (const x of partsOf(t).terms) cooks(D[x]!, seen); };
    for (const [t] of cs) cooks(t, new Set());
    let best: { fn: number; key: number; on: boolean[]; n: number } | null = null;
    for (const [fn, key] of words.values()) {
      const on = cs.map(([t]) => falsy(rewrite(t, { leaf: (x) => ((D[x] === OP.cook && D[x + 1] === fn && D[x + 2] === key) || (fn === 0 && D[x] === OP.text && D[x + 1] === key) ? cst(other) : null) }))), n = on.filter(Boolean).length;
      if (n > (best?.n ?? 0)) best = { fn, key, on, n };
    }
    for (const [t, at] of cs) { keysIn(t, keys); if (at > 1) keys.add(at); }
    if (best) keys.add(best.key);
    const flags = cs.map(([t], i) => (best?.on[i] ? 1 : 0) + (falsy(rewrite(t, { leaf: (x) => (D[x] === OP.synSelf ? cst(self(D[x + 1]!)) : null) })) ? 2 : 0));
    let sure = 0;
    const maybe = new Map<string, number[]>(), tables = new Map<string, { on: number; z: number; none: number; of: Map<number, number> }>();
    // (a check that reads a bag of its context can hold where it does with that bag empty, or where the bag is not)
    const cases = cs.flatMap(([t], i) => { const bags = [...bagsIn(t)]; return [[rewrite(t, { leaf: (x) => (D[x] === OP.inhBag ? cst(0) : null) }), condBit(...need[i]!), i], ...bags.map((b) => [t, condBit(0, 1 + b), i])]; }) as [number, number, number][];
    cases.forEach(([t, bit, i]) => {
      const f = lone(free(t, true)), v = isConst(f), z = flags[i]! + (falsy(quiet(f)) ? 4 : 0);
      if (v !== null && v <= 0) return;
      if (v !== null && !z) { sure |= bit; return; }
      // (what one child's text or value says of several checks is asked once: a table of their bits)
      const alts = D[f] === OP.match ? Array.from({ length: D[f + 3]! }, (_, i) => [D[f + 4 + 2 * i]!, isConst(D[f + 5 + 2 * i]!)] as const) : [], none = D[f] === OP.match ? isConst(D[f + 2]!) : null;
      if (none === null || alts.some(([, x]) => x === null)) { maybe.set(`${bit},${f},${z}`, [bit, f, z]); return; }
      const k = `${D[f + 1]},${z}`, had = tables.get(k) ?? { on: D[f + 1]!, z, none: 0, of: new Map<number, number>() };
      if (!tables.has(k)) tables.set(k, had);
      for (const [c] of alts) if (!had.of.has(c)) had.of.set(c, had.none);
      for (const c of had.of.keys()) if ((alts.find(([x]) => x === c)?.[1] ?? none) > 0) had.of.set(c, had.of.get(c)! | bit);
      if (none > 0) had.none |= bit;
    });
    for (const { on, z, none, of } of tables.values()) {
      const left = (b: number): number => cst(b & ~sure), t = mk.match(on, left(none), [...of].map(([c, b]) => [c, left(b)] as const));
      if (isConst(t) !== 0) maybe.set(`0,${t},${z}`, [0, t, z]);
    }
    const ms = [...maybe.values()].filter(([bit]) => !(sure & bit!) && !(sure & 1));
    // (one that cannot hold on a node of defaults is asked where the values are)
    // (of the attributes a check reads, those that settle it when they are the default, whatever the others are)
    const settles = (t: number): number => { const all = reads(t); let open = 0; for (let b = 1; b <= all; b *= 2) if (all & b && falsy(quiet(t, open | b))) open |= b; return all & ~open; };
    const placed = best !== null && best.key % 4 === 2;
    return { keys, sure, asks: ms.length > 0, wake: ms.reduce((m, x) => m | (x[2]! & 4 ? settles(x[1]!) : x[2]! & 2 ? 0 : x[2]! & 1 && placed ? WORD : ALWAYS), 0),
      guard: !best ? null : placed ? 1 + best.fn + 2 * (best.key >> 2) : 0, at: block([cs.length, cs.length - (best?.n ?? 0), best ? best.fn : -1, best ? best.key : 0, ms.length, ms.reduce((z, x) => z & x[2]!, 7), ms.reduce((m, x) => (x[2]! & 4 ? m | settles(x[1]!) : m), 0), ...ms.flatMap(([bit, f, z]) => [bit!, emit(f!), z!]), ...cs.flatMap(([t, at, m], i) => [Math.log2(condBit(...need[i]!)), emit(t), at, m * 4 + flags[i]!])]) };
  };

  // ── Keys: what a child can be asked for, per arm; the same child name is the same number in every arm where it can be, so that terms are shared.
  // In a term a key is 4 n + how the child is found: 0 in the part looked at, 1 among all the node's children, 2 it is child n. ──
  const keyIds = new Map<string, number>();
  type Keys = { of: Map<string, { label: string; scope: ScopeInfo | null; expr: RuleExpr | null }>; ids: Map<number, string>; ats: Map<string, number> };
  const keyOf = (ks: Keys, label: string, scope: ScopeInfo | null, expr: RuleExpr | null): number => {
    for (let i = 1; ; i++) {
      const l = `${label}${i === 1 ? '' : `#${i}`}`, had = ks.of.get(l);
      if (had && (had.scope !== scope || had.expr !== expr)) continue;
      let id = keyIds.get(l);
      if (id === undefined) keyIds.set(l, id = keyIds.size + 2);   // (0 is no key, 1 the context a child is handed)
      ks.of.set(l, { label, scope, expr });
      ks.ids.set(id, l);
      return id;
    }
  };

  function compiler(a: ArmInfo, ks: Keys) {
    const at = (n: string): string => `${a.where}: ${n}`;
    /** The slot a name stands for from a scope, and that scope. */
    const find = (s: Scope, n: string): { slot: Slot; scope: Scope; quants: RuleExpr[] } => {
      const slot = s.info.slots.get(n);
      if (slot && s.base.every((q, i) => slot.quants[i] === q)) return { slot, scope: s, quants: slot.quants.slice(s.base.length) };
      return s.outer ? find(s.outer, n) : refuse(at(`the child ${n}`));
    };
    const key = (s: Scope, n: string): { k: number; slot: Slot; quants: RuleExpr[] } => {
      const f = find(s, n);
      return { k: keyOf(ks, n, f.scope.info, f.slot.node) * 4 + (f.scope.whole ? 1 : 0), slot: f.slot, quants: f.quants };
    };
    /** A child whose text is read. */
    const span = (s: Scope, n: string): number => { const f = key(s, n); return f.slot.kind === 'branch' ? refuse(at(`the text of the alternation ${n}`)) : f.k; };
    const cookId = (fn: string): number => COOK_IDS[fn] ?? refuse(at(`the leaf function ${fn}`));
    /** The branch an alternation takes with no child of it there: the first that can be empty, when the alternation is not optional; -1: it is absent. */
    const emptyBranch = (slot: Slot, quants: RuleExpr[]): number => (quants.length || slot.node.type !== 'alt' ? -1 : slot.node.items.findIndex(empty));
    const empty = (e: RuleExpr): boolean => e.type === 'group' ? empty(e.body) : e.type === 'seq' ? e.items.every(empty) : e.type === 'alt' ? e.items.some(empty) : e.type === 'sep' || (e.type === 'quantifier' && (e.kind !== '+' || empty(e.body))) || ZERO_WIDTH_MARKERS.has(e.type);
    const branches = (s: Scope, n: string, pick: (branch: string, info: ScopeInfo) => number): number => {
      const { k, slot, quants } = key(s, n);
      if (slot.node.type !== 'alt') refuse(at(`the branches of the template ${n}`));
      const ts = [...slot.branches!].map(([b, info]) => pick(b, info)), none = emptyBranch(slot, quants);
      return mk.branch(k, none, ts, quants.length > 0);
    };
    const term = (t: Term, s: Scope): number => {
      const all = (xs: Term[]): number[] => xs.map((x) => term(x, s));
      switch (t.t) {
        case 'const': return cst(value(t.value));
        case 'inh': return bagAt.has(t.attr) ? draft([OP.inhBag, bagAt.get(t.attr)!]) : draft([OP.inh, bits.get(t.attr)!.shift, bits.get(t.attr)!.mask]);
        case 'syn': {
          const i = synAt.get(t.attr)!;
          if (t.name === undefined) return draft([OP.synSelf, i]);
          const { k, slot, quants } = key(s, t.name);
          if (slot.kind !== 'node') refuse(at(`the attribute of ${t.name}, no rule`));
          return draft([quants.some(list) ? OP.synAll : OP.syn, i, k]);
        }
        case 'present': { const f = key(s, t.name); return f.slot.kind === 'branch' && emptyBranch(f.slot, f.quants) >= 0 ? cst(1) : draft([OP.present, f.k]); }
        case 'armOf': {
          const f = find(s, t.name);
          if (f.slot.kind === 'branch') return branches(s, t.name, (b) => cst(known(b)));
          if (f.slot.kind !== 'node') refuse(at(`the arm of ${t.name}, a leaf`));
          named.add(f.slot.rule!);
          return draft([OP.armOf, key(s, t.name).k]);
        }
        case 'text': return t.name === undefined || t.to !== undefined ? refuse(at('the text of a whole arm or a stretch')) : draft([OP.text, span(s, t.name)]);
        case 'cook': return draft([OP.cook, cookId(t.fn), span(s, t.name)]);
        case 'name': { const fn = cookId(t.fn); return fn > 1 ? refuse(at(`a name by ${t.fn}`)) : draft([OP.name, fn, span(s, t.name)]); }
        case 'match': {
          const on = term(t.on, s), none = t.else ? term(t.else, s) : cst(ABSENT), cs = Object.entries(t.cases).map(([k, x]) => [strId(k), term(x, s)] as const);
          return mk.match(on, none, cs);
        }
        case 'if': return mk.if(term(t.cond, s), term(t.then, s), term(t.else, s));
        case 'and': case 'or': return mk.andOr(t.t === 'and' ? OP.and : OP.or, all(t.args));
        case 'not': return mk.not(term(t.arg, s));
        case 'orElse': return t.of.t === 'syn' && t.of.name !== undefined && syns[synAt.get(t.of.attr)!]![1].type === 'names' ? term(t.of, s) /* an absent child's bag is the empty one */ : mk.orElse(term(t.of, s), term(t.else, s));
        case 'branch': return branches(s, t.name, (b, info) => (t.cases[b] ? term(t.cases[b], { info, base: [], whole: s.whole && find(s, t.name).scope.whole, outer: s }) : refuse(at(`${t.name}.${b} has no case`))));
        case 'fold': {
          if (t.right) refuse(at('a fold from the right'));
          for (let x: Scope | undefined = s; x; x = x.outer) if (x.acc !== undefined) refuse(at('a fold in a fold'));
          const f = find(s, t.over), n = f.quants.map(list).lastIndexOf(true), q = f.quants[n]!;
          const k = keyOf(ks, `each ${t.over}`, f.scope.info, q) * 4 + (f.scope.whole ? 1 : 0);
          return mk.fold(k, term(t.init, s), term(t.body, { info: f.scope.info, base: [...f.scope.base, ...f.quants.slice(0, n + 1)], whole: false, outer: s, acc: t.acc }));
        }
        // (whether the last element is followed by the delimiter: a fold whose every step asks it of its own element)
        case 'trailing': {
          for (let x: Scope | undefined = s; x; x = x.outer) if (x.acc !== undefined) refuse(at('trailing in a fold'));
          const f = find(s, t.name), q = f.quants[f.quants.map(list).lastIndexOf(true)]!;
          if (q.type !== 'sep') return refuse(at(`trailing(${t.name}), no delimited list`));
          return mk.fold(keyOf(ks, `each ${t.name}`, f.scope.info, q) * 4 + (f.scope.whole ? 1 : 0), cst(0), draft([OP.next, symbols.get(litSym(q.delimiter))!]));
        }
        case 'var': {
          for (let x: Scope | undefined = s; x; x = x.outer) if (x.acc === t.name) return draft([OP.var]);
          return refuse(at(`the variable ${t.name}`));
        }
        case 'union': return mk.union(all(t.args));
        case 'repeated': return mk.repeated(term(t.of, s));
        case 'within': return mk.within(term(t.of, s), term(t.in, s));
        case 'without': return mk.without(term(t.of, s), term(t.in, s));
        default: return refuse(at(`the operator ${(t as { t: string }).t}`));
      }
    };
    return { term, at };
  }

  /** The kinds of a child, numbered: a rule, a token kind, a literal. */
  const symbols = new Map<string, number>();
  ar.ruleNames.forEach((r, i) => symbols.set(`r ${r}`, i));
  ar.ttNames.forEach((t, i) => symbols.set(`t ${t}`, ar.ruleNames.length + i));
  ids.lids.forEach((l, i) => { if (i > 0) symbols.set(litSym(l), ar.ruleNames.length + ar.ttNames.length + i); });
  // ── Per arm: its synthesized equations, the contexts it hands its children, its checks ──
  const messages: ChecksPlan['messages'] = [], messageAt = new Map<string, number>();
  const messageOf = (id: string, message: string): number => {
    const k = JSON.stringify([id, message]);
    let i = messageAt.get(k);
    if (i === undefined) { messageAt.set(k, i = messages.length); messages.push({ id, message }); }
    return i;
  };
  const named = new Set<string>();   // the rules whose arm's name a term asks for
  type Feed = { and: number; or: number; vars: (readonly [number, number, number])[]; bags: (readonly [number, number])[] };   // (terms drafted)
  const feedBlock = (f: Feed, as: (t: number) => number = (t) => t): number => { const at = block([0, 0, 0, f.and, f.or, f.vars.length, ...f.vars.flatMap(([s, m, t]) => [s, m, emit(as(t))]), f.bags.length, ...f.bags.flatMap(([i, t]) => [i, emit(as(t))])]); feedsMade.set(at, { ...f, vars: f.vars.map(([s, m, t]) => [s, m, as(t)] as const) }); return at; };
  const feedsMade = new Map<number, Feed>();   // (their first three numbers are filled in when every condition is known)
  type Work = { arm: ArmInfo; keys: Keys; feeds: Map<string, Map<ScopeInfo, Feed>>; syns: [number, number][]; checks: [number, number, number][]; used: Set<number>; byFacts: boolean };   // byFacts: some way of the arm hands its contexts by the facts; used: the keys something reads of a child's facts
  const works = new Map<ArmInfo, Work>();
  const compileArm = (a: ArmInfo): Work | null => {
    const ks: Keys = { of: new Map(), ids: new Map(), ats: new Map() }, { term, at } = compiler(a, ks);
    const top: Scope = { info: a, base: [], whole: true };
    const w: Work = { arm: a, keys: ks, feeds: new Map(), syns: [], checks: [], used: new Set(), byFacts: false };
    // (an equation that reads another attribute of the same node comes after it)
    const eqs = syns.filter(([, d]) => d.rules[a.rule]?.[a.arm] !== undefined), done = new Set<string>();
    const reads = (t: Term): string[] => { const out: string[] = []; eachTerm(t, (x) => { if (x.t === 'syn' && x.name === undefined) out.push(x.attr); }); return out; };
    while (done.size < eqs.length) {
      const next = eqs.find(([k, d]) => !done.has(k) && reads(d.rules[a.rule]![a.arm]!).every((r) => done.has(r) || !eqs.some(([e]) => e === r)));
      if (!next) return refuse(at('synthesized attributes that read each other'));
      w.syns.push([synAt.get(next[0])!, term(next[1].rules[a.rule]![a.arm]!, top)]);
      done.add(next[0]);
    }
    // The contexts, per child name and the scope that holds the child (`own` reads the equation there).
    const kids = new Set(inhs.flatMap(([, d]) => Object.keys(d.rules[a.rule]?.[a.arm] ?? {})));
    const visit = (s: Scope, inLoop: boolean): void => {
      for (const slot of s.info.slots.values()) {
        if (slot.kind === 'branch' && slot.node.type === 'alt') for (const info of slot.branches!.values()) visit({ info, base: [], whole: true, outer: s }, inLoop || slot.quants.some(list));
        else if (slot.kind === 'branch' && (kids.has('expr') || kids.has('part'))) refuse(at('a context for a template\'s holes'));
        if (slot.kind !== 'node' || !kids.has(slot.name)) continue;
        let and = copy, or = word((d) => !d.copy);
        const vars: Feed['vars'] = [], bagsOf: Feed['bags'] = [];
        for (const [k, d] of inhs) {
          const e = d.rules[a.rule]?.[a.arm]?.[slot.name];
          if (e === undefined) continue;
          if (e.t === 'thread') refuse(at('a thread'));
          if (e.t === 'own' && inLoop) refuse(at(`the own context of ${slot.name}, in a repetition`));
          const t = e.t === 'own' ? term(e.of, s) : term(e as Term, top), v = isConst(t);
          if (d.type === 'names') { bagsOf.push([bagAt.get(k)!, t]); continue; }
          const { shift } = bits.get(k)!, f = field(k);
          if (Math.floor(and / 2 ** shift) & bits.get(k)!.mask) and -= f;
          or -= or & f;
          if (v !== null) or += v * 2 ** shift; else vars.push([shift, bits.get(k)!.mask, t]);
        }
        if (and === copy && or === word((d) => !d.copy) && !vars.length && !bagsOf.length) continue;
        if (!w.feeds.has(slot.name)) w.feeds.set(slot.name, new Map());
        w.feeds.get(slot.name)!.set(s.info, { and, or, vars, bags: bagsOf });
      }
    };
    if (kids.size) visit(top, false);
    // The checks. `at` names a child of the arm or of any branch in it: one key for all of that name.
    w.checks = (said[a.rule]?.[a.arm] ?? []).flatMap((c): [number, number, number][] => {
      if (!('when' in c) && !('each' in c)) return refuse(at(`the check ${(c as { id: string }).id}, of a form other than when / each`));
      const t = term('each' in c ? c.each : c.when, top);
      if (isConst(t) === 0) return [];
      const m = messageOf(c.id, c.message);
      if ('each' in c) return [[t, 0, m]];
      if (c.at === undefined) return [[t, 1, m]];
      let k = ks.ats.get(c.at);
      if (k === undefined) ks.ats.set(c.at, k = keyOf(ks, `at ${c.at}`, null, null) * 4 + 1);
      return [[t, k, m]];
    });
    return w.syns.length || w.checks.length || w.feeds.size ? w : null;
  };
  for (const arms of g.arms.values()) for (const a of arms) { const w = compileArm(a); if (w) works.set(a, w); }
  for (const r of named) for (const a of g.arms.get(r)!) if (!works.has(a) && strings.has(a.arm)) works.set(a, { arm: a, keys: { of: new Map(), ids: new Map(), ats: new Map() }, feeds: new Map(), syns: [], checks: [], used: new Set(), byFacts: false });

  const childName = (M: Machine, p: number): string | undefined => g.names.get(M.arm.rule)!.childOf.get(M.pos[p]!.expr)?.name ?? (M.arm.form ? [...M.arm.slots.values()].find((s) => s.node === M.pos[p]!.expr)?.name : undefined);
  /** What a child at position p says of a key: a value, null: nothing, `free`: it is in another branch, where nobody asks. */
  const says = (M: Machine, ks: Keys, id: number, p: number): number | null | 'free' => {
    const { label, scope, expr } = ks.of.get(ks.ids.get(id)!)!, P = M.pos[p]!;
    if (scope === null) return childName(M, p) === label.slice(3) ? 1 : null;
    if (label.startsWith('each ')) return P.loops.includes(expr!) ? (M.starts.get(expr!)?.has(p) ? 1 : 0) : null;
    if (scope !== M.arm && P.scope !== scope && !P.path.some((x) => x.scope === scope)) return 'free';
    const alt = P.path.find((x) => x.alt === expr);
    if (alt) return alt.branch;
    return P.scope === scope && P.expr === expr && expr!.type !== 'sep' ? 1 : null;
  };
  const has = new Map<number, Set<string>>();
  /** The rules a node of which can have another value of attribute a than the default. */
  const having = (a: number): Set<string> => {
    if (!has.has(a)) has.set(a, new Set([...works].filter(([, w]) => w.syns.some(([x, t]) => x === a && isConst(t) !== defs[a])).map(([m]) => m.rule)));
    return has.get(a)!;
  };
  /** Whether every term that reads attribute a gives with the value v what it gives with the default (then nobody can tell them apart). */
  const idle = new Map<string, boolean>();
  const isDefault = (a: number, v: number | null): boolean => {
    if (v === null || v === defs[a]) return v !== null;
    const k = `${a},${v}`;
    if (!idle.has(k)) {
      // (each place that reads it alone: another place of the same term may have another value)
      const same = (t: number): boolean => {
        const at = new Set<number>(), seek = (y: number): void => { if ((D[y] === OP.syn || D[y] === OP.synAll || D[y] === OP.synSelf) && D[y + 1] === a) at.add(y); for (const x of partsOf(y).terms) seek(D[x]!); };
        seek(t);
        const as = (y: number, c: number): number => rewrite(t, { leaf: (x) => (x === y ? cst(c) : null) });
        return [...at].every((y) => as(y, v) === as(y, defs[a]!));
      };
      idle.set(k, [...works.values()].every((w) => [...w.syns.map((x) => x[1]), ...w.checks.map((x) => x[0]), ...[...w.feeds.values()].flatMap((m) => [...m.values()]).flatMap((f) => [...f.vars.map((x) => x[2]), ...f.bags.map((x) => x[1])])].every(same)));
    }
    return idle.get(k)!;
  };
  // An arm's block is per WAY to derive it: the places its last child can be at (`ends`) tell which optional parts and which branches a
  // node can have had, so a term asks nothing that is known, and a child that is always at one place is read there.
  const ways = new Map<string, number>();
  const wayOf = (M: Machine, ends: number[], no: number): number => {
    const w = works.get(M.arm)!, k = `${M.arm.where}|${ends.join()}`, had = ways.get(k);
    if (had !== undefined) return had;
    type Env = { avoid: Set<number>; via: Set<number> | null };
    const reach = (from: Iterable<number>, not: (p: number) => boolean): Set<number> => { const seen = new Set<number>(), open = [...from].filter((p) => !not(p)); for (let p; (p = open.pop()) !== undefined;) if (!seen.has(p)) { seen.add(p); for (const q of M.follow[p]!) if (!not(q)) open.push(q); } return seen; };
    const infos = new Map<Env, Map<number, { vals: Set<number>; absent: boolean; at: number }>>();   // (at: a key read at a place, or 0)
    const info = (E: Env, id: number): { vals: Set<number>; absent: boolean; at: number } => {
      if (!infos.has(E)) infos.set(E, new Map());
      const had = infos.get(E)!.get(id);
      if (had) return had;
      const no = (p: number): boolean => E.avoid.has(p), there = reach(M.first, no), alive = new Set([...there].filter((p) => { const r = reach([p], no); return ends.some((e) => r.has(e)); }));
      const mine = new Set([...alive].filter((p) => typeof says(M, w.keys, id, p) === 'number')), skip = (p: number): boolean => no(p) || mine.has(p), past = reach(M.first, skip);
      const absent = ends.length === 0 || (E.via ? [...E.via].some((p) => { if (!past.has(p)) return false; const r = reach([p], skip); return ends.some((e) => r.has(e)); }) : ends.some((e) => past.has(e)));
      // (its place counted from the first child, or from the last)
      const placeOf = (from: Iterable<number>, on: (p: number) => Iterable<number>): number => {
        const places = new Set<number>();
        let step = new Set([...from].filter((p) => alive.has(p)));
        for (let i = 0; i <= 2 * M.pos.length && step.size && places.size < 2; i++) { if ([...step].some((p) => mine.has(p))) places.add(i); step = new Set([...step].flatMap((p) => [...on(p)].filter((q) => alive.has(q)))); }
        return places.size === 1 ? [...places][0]! : -1;
      };
      const first = absent ? -1 : placeOf(M.first, (p) => M.follow[p]!), last = absent || first >= 0 ? -1 : placeOf(ends, (p) => M.pos.map((_, q) => q).filter((q) => M.follow[q]!.has(p)));
      const made = { vals: new Set([...mine].map((p) => says(M, w.keys, id, p) as number)), absent, at: first >= 0 ? first * 4 + 2 : last >= 0 ? last * 4 + 3 : 0 };
      infos.get(E)!.set(id, made);
      return made;
    };
    const within = (E: Env): Rewrite => {
      const found = (k: number): { k: number; none: boolean; sure: boolean; vals: Set<number> } => {
        const i = info(E, k >> 2), all = (k & 3) === 1;
        return { k: all && i.at ? i.at : k, none: i.vals.size === 0, sure: all && !i.absent, vals: i.vals };
      };
      return {
        // (the names of several children, each of them once, in the order they stand in, and no other with a name: those of all)
        union: (t) => {
          const xs = D.slice(t + 2, t + 2 + D[t + 1]!), a = D[xs[0]! + 1]!, of = (x: number): number[] => M.pos.map((_, p) => p).filter((p) => says(M, w.keys, D[x + 2]! >> 2, p) === 1);
          if (!xs.every((x) => (D[x] === OP.synAll || D[x] === OP.syn && of(x).length === 1 && !M.pos[of(x)[0]!]!.loops.length) && D[x + 1] === a && (D[x + 2]! & 3) === 1)) return null;
          const ps = xs.flatMap(of), after = (p: number): Set<number> => reach(M.follow[p]!, () => false);
          if (xs.some((x, i) => i > 0 && of(x).some((p) => { const later = after(p); return xs.slice(0, i).some((y) => of(y).some((q) => later.has(q))); }))) return null;
          return new Set(ps).size === ps.length && M.pos.every((P, p) => ps.includes(p) || !P.syms.some((y) => y[0] === 'r' && having(a).has(y.slice(2)))) ? draft([OP.synAll, a, 2]) : null;
        },
        leaf: (t) => {
          const at = partsOf(t).key;
          if (!at) return null;
          const f = found(D[at]!), op = D[t]!;
          if (f.none) return cst(op === OP.synAll || op === OP.present || op === OP.name ? 0 : ABSENT);
          if (op === OP.present && f.sure) return cst(1);
          // (every child of the name: where no other can have the attribute, nothing is asked of a child)
          if (op === OP.synAll) return (D[at]! & 3) === 1 && M.pos.every((P, p) => says(M, w.keys, D[at]! >> 2, p) === 1 || !P.syms.some((y) => y[0] === 'r' && having(D[t + 1]!).has(y.slice(2)))) ? draft([OP.synAll, D[t + 1]!, 2]) : null;
          const xs = D.slice(t, t + partsOf(t).size);
          xs[at - t] = f.k;
          return draft(xs);
        },
        branch: (t) => {
          const k = D[t + 1]!, f = found(k), none = D[t + 2]!, n = D[t + 3]!;
          const of = (b: number): number => {
            const ps = new Set(M.pos.map((_, p) => p).filter((p) => says(M, w.keys, k >> 2, p) === b)), rest = M.pos.map((_, p) => p).filter((p) => { const v = says(M, w.keys, k >> 2, p); return typeof v === 'number' && v !== b; });
            // (a term in the branch is read where the branch was taken; an empty branch is no child's)
            return rewrite(D[t + 4 + b]!, within(f.sure && (k & 3) === 1 ? { avoid: new Set([...E.avoid, ...rest]), via: b === none ? null : ps } : E));
          };
          if (f.none) return none < 0 ? cst(ABSENT) : of(none);
          const can = (b: number): boolean => f.vals.has(b) || (b === none && !f.sure);
          if (f.sure && f.vals.size === 1) return of([...f.vals][0]!);
          const ts = Array.from({ length: n }, (_, b) => (can(b) ? of(b) : 0)), some = ts.find((x) => x > 0)!;
          // (always there: the branch it takes when it is not is any)
          return mk.branch(k, f.sure && none < 0 ? [...f.vals][0]! : none, ts.map((x) => x || some), !f.sure);
        },
      };
    };
    // (`trailing` tells the delimiter by its kind: nothing else that can follow an element may be of it)
    const asksNext = (t: number): boolean => D[t] === OP.next || partsOf(t).terms.some((x) => asksNext(D[x]!));
    if ([...w.syns.map((x) => x[1]), ...w.checks.map((x) => x[0])].some(asksNext)) M.follow.forEach((qs) => { for (const d of qs) if (M.pos[d]!.expr.type === 'sep') for (const q of qs) if (q !== d && M.pos[q]!.syms.some((y) => M.pos[d]!.syms.includes(y))) refuse(`${M.arm.where}: trailing, where what follows the list can be its delimiter`); });
    const all: Env = { avoid: new Set(), via: null }, special = (t: number): number => rewrite(t, within(all));
    const facts = (keys: Set<number>): number => { let need = 0; for (const k of keys) if (!(k & 2)) { need = 1; w.used.add(k >> 2); } return need; };
    const syns = w.syns.map(([a, t]) => [a, special(t)] as const), stored = syns.filter(([a, t]) => isConst(t) === null || (isConst(t)! < 0 && !isDefault(a, isConst(t)))), consts = syns.filter(([a, t]) => isConst(t) !== null && isConst(t)! >= 0 && !isDefault(a, isConst(t)));   // (an equation with no value is stored as one: a constant's place holds no such)
    const cs = w.checks.map(([t, at, m]): [number, number, number] => {
      if (at <= 1) return [special(t), at, m];
      const i = info(all, at >> 2);
      return [special(t), i.vals.size === 0 ? 1 : i.at || at, m];
    }).filter(([t]) => { const v = isConst(asked(t)); return v === null || v > 0; });
    // Whether a value is the default whenever every child's are: then a node over such children is not evaluated.
    // (a value of the node itself is what its own term says then)
    const ownTerm = (a: number): number | null => stored.find((x) => x[0] === a)?.[1] ?? null, ownConst = (a: number): number => { const c = consts.find((x) => x[0] === a); return c ? isConst(c[1])! : defs[a]!; };
    const quiet = (t: number, open = 0): number => rewrite(t, {
      leaf: (x) => { const own = D[x] === OP.synSelf ? ownTerm(D[x + 1]!) : null; return own !== null ? quiet(own, open) : D[x] === OP.synSelf ? cst(ownConst(D[x + 1]!)) : (D[x] === OP.syn || D[x] === OP.synAll) && !(attrBit(D[x + 1]!) & open) ? cst(defs[D[x + 1]!]!) : null; },
      fold: (x) => { const v = quiet(D[x + 2]!, open), kept = isConst(v) === null ? null : quiet(rewrite(D[x + 3]!, { leaf: (y) => (D[y] === OP.var ? v : null) }), open); return kept === v ? v : null; },
    });
    const reads = (t: number): number => { const own = D[t] === OP.synSelf ? ownTerm(D[t + 1]!) : null; return own !== null ? reads(own) : D[t] === OP.syn || D[t] === OP.synAll ? attrBit(D[t + 1]!) : partsOf(t).terms.reduce((m, x) => m | reads(D[x]!), 0); };
    const checks = cs.length ? checksBlock(cs, ownConst, quiet, reads) : { at: 0, keys: new Set<number>(), sure: 0, asks: false, wake: 0, guard: null };
    const sources = stored.map(([a, t]) => (outcomes(quiet(t))?.every((v) => isDefault(a, v)) ? below(t) : ALWAYS));
    // The contexts by the child's place, where a place is always the same child.
    const byPlace: number[] = [];
    let step = new Set(M.first.filter((p) => { const x = reach([p], () => false); return ends.some((e) => x.has(e)); })), placed = w.feeds.size > 0;
    for (let i = 0; placed && step.size; i++) {
      const fs = new Set([...step].map((p) => { const n = childName(M, p); return n === undefined ? undefined : w.feeds.get(n)?.get(M.pos[p]!.scope); }));
      const f = [...fs][0], ts = f ? [...f.vars.map((x) => x[2]), ...f.bags.map((x) => x[1])] : [];
      if (fs.size > 1 || i >= M.pos.length || ts.some((t) => [...keysIn(special(t))].some((k) => !(k & 2)))) placed = false;
      else if (f || [...step].some((p) => M.pos[p]!.syms.some((y) => y[0] === 'r'))) byPlace.push(i, f ? feedBlock(f, special) : 0);
      step = new Set([...step].flatMap((p) => [...M.follow[p]!].filter((q) => { const x = reach([q], () => false); return ends.some((e) => x.has(e)); })));
    }
    if (w.feeds.size && !placed) w.byFacts = true;
    if (w.feeds.size && !placed) for (const at of w.feeds.values()) for (const f of at.values()) for (const t of [...f.vars.map((x) => x[2]), ...f.bags.map((x) => x[1])]) for (const k of keysIn(t)) w.used.add(k >> 2);
    const read = facts(new Set([...checks.keys, ...stored.flatMap(([, t]) => [...keysIn(t)])])), feeds = !w.feeds.size ? 0 : !placed ? 1 : byPlace.some((x, i) => i % 2 && x) ? 32 : 0;
    // A child whose text, when it is no word of the spec's, leaves values the default: the one the checks ask, or the one that says it of most values.
    const plain = (w: number, a: number, t: number): boolean => { const fn = (w - 1) % 2, k = 4 * ((w - 1) >> 1) + 2; return w > 0 && outcomes(rewrite(t, { leaf: (y) => ((D[y] === OP.cook && D[y + 1] === fn && D[y + 2] === k) || (fn === 0 && D[y] === OP.text && D[y + 1] === k) ? cst(other) : null) }))?.every((v) => isDefault(a, v)) === true; };
    const cooked = new Set<number>(), cooks = (t: number): void => { const fn = D[t] === OP.text ? 0 : D[t] === OP.cook ? D[t + 1]! : 2, k = fn < 2 ? D[t + (D[t] === OP.text ? 1 : 2)]! : 0; if ((k & 3) === 2) cooked.add(1 + fn + 2 * (k >> 2)); partsOf(t).terms.forEach((x) => cooks(D[x]!)); };
    stored.forEach(([, t]) => cooks(t));
    const spares = (w: number): number => stored.filter(([a, t]) => plain(w, a, quiet(t))).length;
    let word = (checks.asks ? checks.guard : null) ?? [...cooked].sort((a, b) => spares(b) - spares(a))[0] ?? 0;
    const from = stored.map(([a, t], i) => (sources[i] !== ALWAYS ? sources[i]! : plain(word, a, t) ? WORD : plain(word, a, quiet(t)) ? WORD | below(t) : ALWAYS));
    if (![...from, checks.wake].some((m) => m & WORD)) word = 0;
    const name = named.has(M.arm.rule) ? known(M.arm.arm) : other;
    const at = !stored.length && !consts.length && !checks.at && !feeds && name === other ? 0
      : block([name, checks.at, feeds + (checks.asks ? 8 : 0) + (feeds === 1 || read ? 64 * no : 0), stored.length,
        from.reduce((m, x) => m | x, checks.wake), consts.reduce((m, [a]) => m | attrBit(a), 0), word, checks.sure, ...stored.map(([, t]) => emit(t)), ...from, stored.length + consts.length, ...stored.flatMap(([a], i) => [a, i * 2 + 1]), ...consts.flatMap(([a, t]) => [a, isConst(t)! * 2]), ...(feeds === 32 ? [byPlace.length / 2, ...byPlace] : [])]);
    ways.set(k, at);
    return at;
  };

  // ── The automata ──
  const none = block([0]);
  const made: { flags: number; facts: number; arm: number; next: [number, number][] }[] = [];   // a state's number is its place + 1
  const starts = new Map<string, number>();   // per rule its automaton's first state
  for (const [rule, arms] of g.arms) {
    if (!arms.some((a) => works.has(a))) continue;
    const all = arms.map((a) => machineOf(g, a));
    // (proof that the children tell the arm: a pair neither of which has anything to do need not be told apart)
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      if (!works.has(all[i]!.arm) && !works.has(all[j]!.arm)) continue;
      const w = shared(all[i]!, all[j]!);
      if (w !== null) refuse(`${rule}: the arms ${all[i]!.arm.arm} and ${all[j]!.arm.arm} both derive ${w}, so a tree does not tell them apart`);
    }
    // (twice: the first time to know every way an arm ends, and by that which keys the facts must hold)
    automaton(all.filter((m) => works.has(m.arm)), [], works, true);
    starts.set(rule, automaton(all.filter((m) => works.has(m.arm)), all.filter((m) => !works.has(m.arm)), works, false));
  }

  /** The automaton of a rule's arms: its states added to the list, the first one's number. rest: the arms with nothing to do, which it has no state for. */
  function automaton(ms: Machine[], rest: Machine[], works: Map<ArmInfo, Work>, dry: boolean): number {
    type State = { set: [number, number[]][]; facts: Map<number, number>; ends: boolean; accept: number; next: Map<number, State>; at: number };
    /** The facts of a child of arm m at one of the positions ps (which only what follows can tell apart); null when they contradict each other. */
    const factsOf = (m: number, ps: number[]): number | null => {
      if (dry) return none;
      const M = ms[m]!, w = works.get(M.arm)!, out = new Map<number, number>();
      for (const id of w.used) {
        const { label, expr } = w.keys.of.get(w.keys.ids.get(id)!)!, each = label.startsWith('each ');
        if (each && M.starts.get(expr!) === null) refuse(`${M.arm.where}: where an iteration of ${label.slice(5)} starts`);
        const sure = ps.map((p) => says(M, w.keys, id, p)).filter((x) => x !== 'free');
        if (!sure.length) continue;
        if (sure.some((x) => x !== sure[0])) {
          // A separator that starts an iteration or ends the list (`many(',', x), opt(',')`): it says nothing. The iteration then
          // starts at its next child, which ckEv's fold takes for a start after a child that says nothing; no term reads the separator.
          if (each && ps.every((p) => M.pos[p]!.expr.type === 'literal' && childName(M, p) === undefined)) continue;
          // A branch some later child of it settles is left to that child.
          if (!each && expr?.type === 'alt' && ps.some((p) => M.pos[p]!.path.some((x) => x.alt === expr)) && ps.every((p) => settledLater(M, p, expr, new Set()))) continue;
          return null;
        }
        if (sure[0] !== null) out.set(id, sure[0] as number);
      }
      // The context the child is handed.
      const feeds = ps.map((p) => { const n = childName(M, p), f = n === undefined || !w.byFacts ? undefined : w.feeds.get(n)?.get(M.pos[p]!.scope); return f ? feedBlock(f) : 0; });
      if (feeds.some((x) => x !== feeds[0])) return null;
      if (feeds[0]) out.set(1, feeds[0]);
      return out.size ? block([out.size, ...[...out].sort((x, y) => x[0] - y[0]).flat()]) : none;
    };
    /** Whether every way on from p stays in the branch of `alt` that p is in (so a later child of the branch says which it is). */
    const settledLater = (M: Machine, p: number, alt: RuleExpr, seen: Set<number>): boolean => {
      if (seen.has(p)) return false;
      seen.add(p);
      const mine = M.pos[p]!.path.find((x) => x.alt === alt)?.branch;
      if (mine === undefined || M.last.has(p) || M.follow[p]!.size === 0) return false;
      return [...M.follow[p]!].every((q) => M.pos[q]!.path.find((x) => x.alt === alt)?.branch === mine);
    };
    const states = new Map<string, State>(), order: State[] = [];
    const stateOf = (set: State['set']): State => {
      const k = set.map(([m, ps]) => `${m}:${ps.join()}`).join('|');
      let s = states.get(k);
      if (s) return s;
      s = { set, facts: new Map(), ends: false, accept: 0, next: new Map(), at: 0 };
      states.set(k, s);
      order.push(s);
      const acc = set.filter(([m, ps]) => ps.some((p) => ms[m]!.last.has(p)));
      if (acc.length > 1) throw new Error(`checks: ${ms[0]!.arm.rule}: two arms accept the same children`);   // (excluded by the proof above)
      s.ends = acc.length > 0;   // (an arm that has nothing to do where it ends here is 0, as no arm is)
      if (acc.length) s.accept = wayOf(ms[acc[0]![0]]!, acc[0]![1].filter((p) => ms[acc[0]![0]]!.last.has(p)), acc[0]![0] + 1);
      for (const [m, ps] of set) s.facts.set(m + 1, factsOf(m, ps) ?? refuse(`${ms[m]!.arm.where}: a child that is two things at once`));
      const by = new Map<string, Map<number, Set<number>>>();
      for (const [m, ps] of set) for (const p of ps) for (const q of ms[m]!.follow[p]!) for (const y of ms[m]!.pos[q]!.syms) {
        if (!by.has(y)) by.set(y, new Map());
        const b = by.get(y)!;
        if (!b.has(m)) b.set(m, new Set());
        b.get(m)!.add(q);
      }
      for (const [y, b] of by) {
        const sym = symbols.get(y);
        if (sym === undefined) continue;   // (a literal or a kind no parse of this grammar gives)
        s.next.set(sym, stateOf([...b].map(([m, qs]) => [m, [...qs].sort((p, q) => p - q)] as [number, number[]])));
      }
      return s;
    };
    const root: State = { set: [], facts: new Map(), ends: ms.some((m) => m.nullable), accept: 0, next: new Map(), at: 0 };
    ms.forEach((m) => { if (m.nullable) root.accept = wayOf(m, [], ms.indexOf(m) + 1); });
    const firsts = new Map<string, Map<number, number[]>>();
    ms.forEach((m, i) => { for (const p of m.first) for (const y of m.pos[p]!.syms) { if (!firsts.has(y)) firsts.set(y, new Map()); const b = firsts.get(y)!; b.set(i, [...(b.get(i) ?? []), p]); } });
    for (const [y, b] of firsts) { const sym = symbols.get(y); if (sym !== undefined) root.next.set(sym, stateOf([...b])); }
    order.push(root);
    if (dry) return 0;
    // Equal states are one (Moore: split by what they say until no transition splits them further).
    let cls = new Map<State, number>();
    const number = (k: (s: State) => string): number => { const m = new Map<string, number>(); const next = new Map<State, number>(); for (const s of order) { const x = k(s); if (!m.has(x)) m.set(x, m.size); next.set(s, m.get(x)!); } cls = next; return m.size; };
    const own = (s: State): string => { const fs = [...s.facts]; return `${s.accept}|${fs.every(([, f]) => f === fs[0]?.[1]) ? fs[0]?.[1] ?? none : fs.map((x) => x.join(':')).sort().join()}`; };
    for (let n = number(own), m = 0; n !== m;) { m = n; n = number((s) => `${cls.get(s)}|${[...s.next].map(([y, t]) => `${y}:${cls.get(t)}`).sort().join()}`); }
    const reps = new Map<number, State>();
    for (const s of order) if (!reps.has(cls.get(s)!)) reps.set(cls.get(s)!, s);
    const laid = [...reps.values()].map((s) => {
      const fs = [...s.facts], one = fs.every(([, f]) => f === fs[0]?.[1]);
      return { s, facts: one ? fs[0]?.[1] ?? none : block([fs.length, ...fs.flat()]), one };
    });
    // The arm of a state after which every way on ends in the same one.
    const stops = new Set(order.filter((s) => s.ends || !s.next.size).map((s) => cls.get(s)!));
    const ends = new Map<State, Set<number>>(laid.map((l) => [l.s, new Set(stops.has(cls.get(l.s)!) ? [l.s.accept] : [])]));
    for (let more = true; more;) { more = false; for (const l of laid) for (const [, t] of l.s.next) for (const a of ends.get(reps.get(cls.get(t)!)!)!) if (!ends.get(l.s)!.has(a)) { ends.get(l.s)!.add(a); more = true; } }
    // (not while the node can still be one of the arms with nothing to do)
    const idle = new Map<State, Set<string>>([[root, new Set()]]), open: State[] = [root];
    const go = (t: State, xs: string[]): void => { const had = idle.get(t); if (had && xs.every((x) => had.has(x))) return; idle.set(t, new Set([...(had ?? []), ...xs])); open.push(t); };
    for (let s; (s = open.pop());) for (const [y, t] of s.next) {
      const from = (m: Machine, i: number): Iterable<number> => (s === root ? m.first : [...idle.get(s!)!].filter((x) => x.startsWith(`${i} `)).flatMap((x) => [...m.follow[Number(x.split(' ')[1])]!]));
      go(t, rest.flatMap((m, i) => [...from(m, i)].filter((p) => m.pos[p]!.syms.some((x) => symbols.get(x) === y)).map((p) => `${i} ${p}`)));
    }
    const both = new Set(order.filter((s) => idle.get(s)?.size).map((s) => reps.get(cls.get(s)!)!));
    const settled = (s: State): number | null => { const e = ends.get(s)!; return both.has(s) || s === reps.get(cls.get(root)!) ? null : e.size === 1 ? [...e][0]! : null; };
    for (const l of laid) l.s.at = made.length + laid.indexOf(l) + 1;
    made.push(...laid.map((l) => ({
      flags: (l.one ? 0 : 4) + (settled(l.s) === null ? 0 : 8), facts: l.facts, arm: settled(l.s) ?? l.s.accept,
      next: [...l.s.next].map(([y, t]): [number, number] => [y, reps.get(cls.get(t)!)!.at]),
    })));
    return reps.get(cls.get(root)!)!.at;
  }
  // The transitions of all states in one list, each state's where they fit between the others' (first fit, the largest first). Its
  // first place is no one's, and it is as long as the last state's symbols can reach.
  if (made.length > 32767) throw new Error('checks: more than 32767 states');
  const comb: number[] = [0], combAt = made.map(() => 1), top = Math.max(...symbols.values()) + 1;
  for (const [s, i] of made.map((s, i) => [s, i] as const).sort((a, b) => b[0].next.length - a[0].next.length)) {
    let c = 1;
    while (s.next.some(([y]) => comb[c + y])) c++;
    combAt[i] = c;
    for (const [y, t] of s.next) comb[c + y] = (i + 1) * 65536 + t;
  }
  const combEnd = Math.max(...combAt) + top;
  for (let i = 0; i < combEnd; i++) comb[i] ??= 0;

  // ── The words: every string the spec compares, found by a hash of its length, first and last character ──
  const words = [...strings].filter(([s]) => s !== '');
  for (const [s] of words) if (/[^\x20-\x7e]/.test(s)) refuse(`the string ${JSON.stringify(s)} (not ASCII)`);
  const mask = 255;
  let best: { a: number; b: number; cost: number } | null = null;
  const hash = (s: string, a: number, b: number): number => (s.length * 2 ** a + s.charCodeAt(0) * 2 ** b + s.charCodeAt(s.length - 1)) & mask;
  for (let a = 0; a < 8; a++) for (let b = 0; b < 8; b++) {
    const n = new Array<number>(mask + 1).fill(0);
    for (const [s] of words) n[hash(s, a, b)]!++;
    const cost = n.reduce((x, y) => x + y * y, 0);
    if (!best || cost < best.cost) best = { a, b, cost };
  }
  const buckets = new Array<number>(mask + 1).fill(0);
  for (let h = 0; h <= mask; h++) {
    const ws = words.filter(([s]) => hash(s, best!.a, best!.b) === h);
    if (ws.length) buckets[h] = block([...ws.flatMap(([s, id]) => [s.length, id, ...[...s].map((c) => c.charCodeAt(0))]), 0]);
  }
  for (const [at, f] of feedsMade) { const xs = passed(f, f.and, f.or); xs.forEach((x, i) => { table[at + i] = x; }); }
  const [keep, always] = passed(null, copy, word((d) => !d.copy));
  const push = (xs: number[]): number => { const at = table.length; table.push(...xs); return at; };
  // (ckPlain: per first character, modulo 128, the lengths of the words that have it, as bits; of a backslash every length)
  const firsts = new Array<number>(128).fill(0);
  for (const [s] of words) if (s.length > 30) refuse(`the string ${JSON.stringify(s)} (longer than 30)`); else firsts[s.charCodeAt(0)]! |= 1 << s.length;
  firsts[92] = 2 ** 31 - 2;
  const at: ChecksPlan['at'] = {
    bagBits: push(Array.from(bagAt, (_, b) => { const i = conds.findIndex(([m, w]) => m === 0 && w === 1 + b); return i < 0 ? 0 : 2 ** i; })),
    rules: push(ar.ruleNames.map((r) => starts.get(r) ?? 0)), states: push([0, ...made.map((s, i) => 16 * combAt[i]! + s.flags)]), facts: push([0, ...made.map((s) => s.facts)]), accepts: push([0, ...made.map((s) => s.arm)]), comb: push(comb),
    defs: push(defs), conds: push(conds.flat()), nConds: conds.length, keep, always,
    firsts: push(firsts), buckets: push(buckets), words: push([...words.flatMap(([s, id]) => [s.length, id, ...[...s].map((c) => c.charCodeAt(0))]), 0]),
    copy, init: word((d) => !d.copy), other, empty: known(''), bags: bagAt.size, copyBags,
    hashLen: best!.a, hashFirst: best!.b, hashMask: mask, maxWord: Math.max(...words.map(([s]) => s.length)), nRules: ar.ruleNames.length,
  };
  // (unpackInts adds 1 in 32 bits; one number past them would also make every read of the table in JavaScript a double's)
  if (table.some((x) => x < -1 || x > 2 ** 31 - 2)) throw new Error('checks: a number of the table is outside 32 bits');
  const inputs = scalars.filter(([, d]) => d.copy).map(([k, d]) => ({ name: k, type: d.type as 'bool' | 'string', ...bits.get(k)!, ...(d.type === 'string' ? { values: [...(d.values ?? domains.get(k)!)].map((text) => ({ text, id: strId(text) })), preset: { text: String(d.default ?? ''), id: strId(String(d.default ?? '')) } } : {}) }));
  return { table, at, messages, inputs, armNames: new Map([...ways].map(([k, w]) => [w, k])) };
}
/** The ids of the checks no plan has: those of a text of another grammar (schema `EmbeddedCheck`), which need that grammar's
 * parser beside this one. Whoever prints the plan says so. */
export const checksLeftOut = (checks: Checks): string[] =>
  [...new Set(Object.values(checks.spec.checks as Record<string, Record<string, Check[]>>).flatMap((arms) => Object.values(arms).flat()).filter((c) => 'leaf' in c).map((c) => c.id))];
/** The context word at the root when the caller gives nothing: every scalar attribute's default. */
export function rootWord(checks: Checks, plan: ChecksPlan): number {
  let w = plan.at.init;
  for (const i of plan.inputs) {
    const d = (checks.spec.inherited as Record<string, { default: Scalar }>)[i.name]!.default;
    w += (i.type === 'bool' ? (d === true ? 1 : 0) : i.preset!.id) * 2 ** i.shift;
  }
  return w;
}
