// DIRECT PLANS: a construct plan (shape-plan.ts) whose children never go onto the child stack.
//
// A construct plan reads its arm's children from the child stack's slots. Where the engine can hold them in
// locals instead, the slots are only a detour. This module gives, for such an arm:
// - its CAPTURES (captureSteps): the arm's steps as a tree a printer turns into straight code. What leaves one
//   slot is one numbered capture (a token: its span; a rule's value; one of several of them: which one is the
//   capture's tag); an optional and an alternation hold their branches' captures (absent: tag -1); a repetition
//   is a list, whose iterations leave words on the builder's list stack;
// - its DIRECT PLAN (directPlan): the slot plan's own statements with every slot read replaced by a parameter.
//   Nothing is compiled twice: the slot plan is the one source, and a read that no parameter can stand for
//   makes the arm keep its slots (null).
//
// How a slot read finds its capture: by the tags it searches (a grammar node's tags are its own within an arm, so
// a search's bounds never decide it: shape-plan.ts `bounds`), or by the position it computes, which the walk over
// the steps knows for each capture (Place). Whether the capture is there is a test of its tag; under a test that
// held, the captures of the same branch are there too (Group).
//
// TRANSITION (two forms of a plan). End state: every arm of every target takes captures, and slots, tags, marks
// and records are gone. Owed: the Rust target's arms this form refuses and its candidates (they still read slots),
// then the TypeScript target. Which form runs is the arm's: one in `directArms` is built from captures at every
// site that captures, else from slots.
import type { Expr, Fn, Param, Stmt } from '../ir/algo-ir.ts';
import { isFirstGuardable, stepKey, type FirstSig, type RuleIR, type Step } from '../ir/parser-ir.ts';

/** What a step that takes one token or one rule's value matches, and the tag its slot would carry (-1: none). A
 * template (its holes make it a node) is a value too: its matcher's slot, taken off the stack at once. */
export type Item = { step: Extract<Step, { t: 'lit' | 'tok' | 'rule' | 'ruleBp' }>; tag: number; ahead: number | null };
/** A branch of an alternation, tried when its guard admits the next token (memo, here and below: the attempt's failure-memo site, Step.fmemo). An attempt that is `clean` has advanced nothing
 * where it fails, one with `leaves` only has built nothing. */
export type Branch = { memo: number | null; set: number | null; first: NonNullable<FirstSig> | null; clean: boolean; leaves: boolean; body: Capture[]; group: Group };
/** An arm's steps; captures and lists are numbered over the arm (0..first-1: the children before the steps). */
export type Capture =
  | { c: 'test'; step: Step }
  | { c: 'one'; n: number; items: Item[] }
  | { c: 'opt'; memo: number | null; guard: number | null; clean: boolean; leaves: boolean; body: Capture[] }
  // predictive: the branch the next token starts is the only one tried; total: with none taken the step matches.
  | { c: 'alt'; branches: Branch[]; predictive: boolean; total: boolean }
  // some: one iteration at least, or the step does not match.
  | { c: 'list'; n: number; memo: number | null; some: boolean; guard: number | null; clean: boolean; leaves: boolean; delim: string | null; body: Capture[] }
  | { c: 'ctx'; keep: number; set: number; body: Capture[] }
  | { c: 'mk'; body: Capture[] };

// The captures of one optional's or one branch's steps: there together or not at all, apart from the groups inside.
type Group = { up: Group | null; rivals: Group[] };
// Slots before a position, counted from a base (the scope's first slot, or a record): `least` when some may be absent.
type Place = { base: string; o: number; least: boolean };
type Cap = { n: number; ord: number; items: Item[]; group: Group; at: Place[] };
type List = { n: number; ord: number; some: boolean; mark: number | null; at: Place[]; body: Scope; steps: Capture[]; group: Group };
/** What is read together: the arm's captures, or one iteration's. */
type Scope = { caps: Cap[]; lists: List[]; root: Group };
export type Captured = { caps: Capture[]; scope: Scope; first: number };

const ZERO = new Set<Step['t']>(['look', 'ahead', 'aheadCtx', 'adjacent', 'sameLine', 'when', 'follow', 'mkTest', 'recode', 'retag', 'passed']);
const isLeaf = (s: Step): boolean => s.t === 'lit' || (s.t === 'tok' && s.hole === undefined);
export const leafItems = (xs: Item[]): boolean => isLeaf(xs[0]!.step);

/** Whether the steps, where they match, leave a slot with a tag of lo..hi whatever they took. */
const always = (cs: Capture[], lo: number, hi: number): boolean => cs.some((c) => {
  switch (c.c) {
    case 'one': return c.items.every((x) => x.tag >= lo && x.tag <= hi);
    case 'alt': return !c.total && c.branches.every((b) => always(b.body, lo, hi));
    case 'list': return c.some && always(c.body, lo, hi);
    case 'ctx': case 'mk': return always(c.body, lo, hi);
    default: return false;
  }
});

/** The rules that may match no token: a capture's span is its tokens', so none is a capture's value, and none hands one over. */
export function emptyRules(rules: RuleIR[]): Set<string> {
  const out = new Set<string>();
  for (let n = -1; n !== out.size;) {
    n = out.size;
    for (const r of rules) if ((r.kind === 'pratt' ? [...r.nudSeqs, ...r.nudCapped.map((x) => x.steps)] : r.alts).some((x) => mayBeEmpty(x, out))) out.add(r.name);
  }
  return out;
}
const mayBeEmpty = (steps: Step[], empty: Set<string>): boolean => steps.every((s) => {
  switch (s.t) {
    case 'lit': case 'tok': case 'altlit': return false;
    case 'rule': case 'ruleBp': return empty.has(s.name);
    case 'alt': return s.branches.some((b) => mayBeEmpty(b, empty));
    case 'seq': case 'ctx': case 'mk': return mayBeEmpty(s.steps, empty);
    default: return true;
  }
});
// A one-or-more repetition (x x*, parser-ir.ts): its x*.
const someOf = (s: Step): Extract<Step, { t: 'star' }> | null => { const [x, more] = s.t === 'seq' && s.steps.length === 2 ? s.steps : []; return more?.t === 'star' && stepKey(more.step) === stepKey(x!) ? more : null; };
/** The steps as captures, after the `first` children before them (empty: emptyRules); null: a step this form has no capture for. */
export function captureSteps(steps: Step[], first: number, empty: Set<string>): Captured | null {
  if (first === 0 && mayBeEmpty(steps, empty)) return null;
  const root: Group = { up: null, rivals: [] };
  let n = first, lists = 0, ord = first;
  const none = (g: Group): Group => ({ up: g, rivals: [] });
  const item = (s: Step, ahead: number | null): Item[] | null => {
    if (s.inh !== undefined || s.threadInit !== undefined) return null;
    if (s.t === 'altlit') return s.opts.map((o): Item => ({ step: { t: 'lit', ...o }, tag: s.tag ?? -1, ahead: null }));
    if (s.t !== 'lit' && s.t !== 'tok' && s.t !== 'rule' && s.t !== 'ruleBp') return null;
    if (s.t === 'lit' && s.accSep) return null;
    if ((s.t === 'rule' || s.t === 'ruleBp') && (empty.has(s.name) || s.acc !== undefined || s.dfix !== undefined)) return null;
    return [{ step: s, tag: s.tag ?? -1, ahead }];
  };
  type Alt = Extract<Step, { t: 'alt' }>;
  // The order an alternation's branches are tried in, each with its guard; an empty unguarded one ends it.
  const order = (s: Alt): number[] => { const o = s.branches.map((_, i) => i); if (s.lead !== undefined) o.unshift(...o.splice(s.lead, 1)); return o; };
  // One slot of an alternation: every branch one item, told apart by its first token (leaves) or tried in the disjunction's order.
  const items = (s: Step): Item[] | null => {
    if (s.t !== 'alt') return item(s, null);
    const out: Item[] = [];
    for (const i of order(s)) {
      const b = s.branches[i]!;
      if (b.length !== 1 || b[0]!.tag === undefined || b[0]!.mark !== undefined || b[0]!.rec !== undefined) return null;
      const x = item(b[0]!, s.or?.[i] ?? null);
      if (x === null || (s.or === undefined && !isLeaf(x[0]!.step)) || (s.clean !== undefined && !s.clean[i])) return null;
      out.push(...x);
    }
    return out.length > 0 && (out.every((x) => isLeaf(x.step)) || out.every((x) => !isLeaf(x.step))) ? out : null;
  };
  const moved = (at: Place[], by: number): Place[] => at.map((p) => ({ ...p, o: p.o + by }));
  const same = (a: Place[], b: Place[]): boolean => JSON.stringify(a) === JSON.stringify(b);
  // Where the step after one that may leave several numbers of slots starts: at least as far as the nearest of its ends.
  const joined = (ends: Place[][]): Place[] => (ends.every((e) => same(e, ends[0]!)) ? ends[0]!
    : ends[0]!.flatMap((p) => { const os = ends.map((e) => e.find((x) => x.base === p.base)?.o); return os.includes(undefined) ? [] : [{ base: p.base, o: Math.min(...(os as number[])), least: true }]; }));
  const seq = (ss: Step[], scope: Scope, group: Group, at0: Place[]): { out: Capture[]; at: Place[] } | null => {
    const out: Capture[] = [];
    let at = at0;
    for (const s of ss) {
      if (s.inh !== undefined || s.threadInit !== undefined) return null;
      if (s.mark !== undefined && s !== ss[0]) return null;
      if (ZERO.has(s.t)) out.push({ c: 'test', step: s });
      else if (s.t === 'ctx') { const b = seq(s.steps, scope, group, at); if (b === null) return null; at = b.at; out.push({ c: 'ctx', keep: s.keep, set: s.set, body: b.out }); }
      else if (s.t === 'mk') { const b = seq(s.steps, scope, group, at); if (b === null) return null; at = b.at; out.push({ c: 'mk', body: b.out }); }
      else if (s.t === 'seq' && someOf(s) === null) { const b = seq(s.steps, scope, group, at); if (b === null) return null; at = b.at; out.push(...b.out); }
      else if (s.t === 'opt') {
        const b = seq(s.steps, scope, none(group), at);
        if (b === null) return null;
        at = joined([at, b.at]);
        out.push({ c: 'opt', memo: s.fmemo ?? null, guard: s.guard ?? null, clean: s.clean === true, leaves: s.leaves === true, body: b.out });
      } else if (s.t === 'star' || s.t === 'sep' || s.t === 'seq') {
        const some = s.t === 'seq', r = s.t === 'seq' ? someOf(s)! : s, el = r.t === 'star' ? r.step : r.elem;
        if (r.t === 'sep' && (r.accSep || !r.clean)) return null;
        if (r.t === 'star' && r.empty) return null;   // (its iterations are asked whether they took a token: the slots' loop)
        const body: Scope = { caps: [], lists: [], root: { up: null, rivals: [] } }, k = lists++;
        const b = seq([el], body, body.root, [{ base: '', o: 0, least: false }]);
        if (b === null) return null;
        scope.lists.push({ n: k, ord: ord++, some, mark: el.mark ?? null, at, body, steps: b.out, group });
        out.push({ c: 'list', n: k, memo: r.fmemo ?? null, some, guard: r.guard ?? null, clean: r.clean === true, leaves: r.leaves === true, delim: r.t === 'sep' ? r.delim : null, body: b.out });
        at = at.map((p) => ({ ...p, least: true }));
      } else {
        const xs = items(s);
        if (xs !== null) {
          scope.caps.push({ n, ord: ord++, items: xs, group, at });
          out.push({ c: 'one', n: n++, items: xs });
          at = moved(at, 1);
        } else {
          if (s.t !== 'alt') return null;
          const groups = s.branches.map(() => none(group)), or = s.or, firsts = s.firsts ?? [], branches: Branch[] = [], ends: Place[][] = [];
          let total = false;
          for (const i of order(s)) {
            const f = firsts[i] ?? null, set = or?.[i] ?? null, first = or === undefined && (s.predictive || isFirstGuardable(f, s.branches.length)) ? f : null;
            groups[i]!.rivals = groups.filter((_, j) => j !== i);
            if (s.predictive && f === null) continue;
            if (s.branches[i]!.length === 0 && set === null && first === null) { total = true; ends.push(at); break; }
            const b = seq(s.branches[i]!, scope, groups[i]!, at);
            if (b === null) return null;
            ends.push(b.at);
            branches.push({ memo: s.fmemos?.[i] ?? null, set, first, clean: or !== undefined || s.clean?.[i] === true, leaves: false, body: b.out, group: groups[i]! });
          }
          if (ends.length === 0) return null;
          at = joined(ends);
          out.push({ c: 'alt', branches, predictive: s.predictive === true, total });
        }
      }
      if (s.rec !== undefined) at = [...at, { base: `q${s.rec}`, o: 0, least: false }];
    }
    return { out, at };
  };
  const scope: Scope = { caps: Array.from({ length: first }, (_, i): Cap => ({ n: i, ord: i, items: [], group: root, at: [{ base: '', o: i, least: false }] })), lists: [], root };
  const r = seq(steps, scope, root, [{ base: '', o: first, least: false }]);
  return r && { caps: r.out, scope, first };
}

/** `stride` (the words an iteration of a list leaves) and `word` (where one of them is), once every end's plan is made. */
function laid(ss: Stmt[], lists: Map<number, ListPlan>): Stmt[] {
  const ex = (e: Expr): Expr => {
    if (e.k === 'bin' && e.b.k === 'call' && e.b.fn === 'word') { const j = ex(e.b) as { v: number }; return j.v === 0 ? e.a : { ...e, b: { k: 'int', v: j.v } }; }
    if (e.k !== 'call' || (e.fn !== 'stride' && e.fn !== 'word')) return mapExpr(e, ex);
    const l = lists.get(int(e.args[0]!))!, first = l.elem ? 1 : 0;
    return { k: 'int', v: e.fn === 'word' ? first + int(e.args[1]!) : Math.max(1, first + l.words.length) };
  };
  return ss.map((s) => mapStmt(s, ex, (b) => laid(b, lists)));
}

/** Where a parameter comes from: capture `at`'s value word, span start / end, tag (-1: absent) or synthesized
 * attribute k, the name of the arm that built it; list `at`'s words on the list stack (from lo, to hi), its first element's start, its last
 * element's end (0: it has none), its first missing element (vAbsent: none), and where the iteration under way ends. */
export type Source = { f: 'val' | 'off' | 'end' | 'tag' | 'arm' | 'lo' | 'hi' | 'loff' | 'lend' | 'miss' | 'iend'; at: number } | { f: 'syn'; at: number; k: number };
/** The words one iteration of a list leaves: the element's, computed from its captures (miss: it may be a missing
 * value), then those of its captures the plan's other loops read. */
export type ListPlan = { elem: { fn: Fn; from: Source[]; miss: boolean } | null; words: Source[] };
/** What a node is made of where its arm's steps end: the plan ((its sources in order, off, end) to the node's value) and
 * its synthesized attributes: a constant, a capture's, or a function of the captures. arm: the engine arm it is a node of. */
export type DirectEnd = { arm: number; fn: Fn; from: Source[]; syn: DirectSyn[] };
export type DirectPlan = {
  /** Several: a group of arms that begin alike (parser-ir.ts AltShare), each arm's node made where its own steps end. */
  arms: number[];
  caps: Capture[];
  /** By list number; a list of which the plan reads only whether it is empty leaves one word an iteration too. */
  lists: Map<number, ListPlan>;
  /** Where the arm ends, by the steps that are the last there: the arm's own, or, where its last step is an alternation
   * of branches that hold more than an item (splits), each branch's (and the alternation's list of branches, for none
   * taken): in a branch's own end what the branch holds is there, and nothing of the others is asked for. */
  ends: Map<Capture[] | Branch[], DirectEnd>;
};
export type DirectSyn = { c: boolean } | { at: number; k: number } | { fn: Fn; from: Source[] };
/** The list stack's words and spans, and a list made of them (rust-shape.ts RS_SLOT). */
export const DIRECT_EXTERNS: Fn[] = ([
  ['lsVal', [['i', 'idx']], 'val_any'], ['lsPos', [['i', 'idx']], 'pos'], ['lsTag', [['i', 'idx']], 'int'], ['lsList', [['lo', 'idx'], ['hi', 'idx'], ['by', 'idx']], 'val_any'], ['lsCopy', [['lo', 'idx'], ['hi', 'idx'], ['by', 'idx']], null],
  // a where the capture with tag t is there, else b
  ['pickVal', [['t', 'int'], ['a', 'val_any'], ['b', 'val_any']], 'val_any'], ['pickPos', [['t', 'int'], ['a', 'pos'], ['b', 'pos']], 'pos'],
] as [string, [string, string][], string | null][]).map(([name, ps, ret]) => ({ name, doc: '', params: ps.map(([n, ty]) => ({ name: n, ty: ty as never })), ret: ret === null ? [] : [ret as never], body: [], extern: true, method: true, reads: true }));

// A slot index of the plan: a position; the slot a search by tag finds, one of these captures' with a tag of lo..hi
// (`only`: none it left out stands before it, the search from the end: after it; lists: or these lists' elements, for a test alone) or a list's element; the arm's last
// slot, or the one `back` before it; an iteration's marker, the marker after it, its last slot; a bound of a search.
type Ix = { x: 'at'; scope: Scope; base: string; o: number } | { x: 'caps'; caps: Cap[]; lists: List[]; lo: number; hi: number; only: boolean } | { x: 'list'; list: List; cap: Cap; last: boolean }
  | { x: 'last'; scope: Scope; back: number } | { x: 'close'; list: List } | { x: 'mark'; list: List; last?: true } | { x: 'next' } | { x: 'bound'; scope: Scope };
type Env = Map<string, Ix>;
class Slots extends Error {}
const slots = (why: string): never => { throw new Slots(why); };
const v = (name: string): Expr => ({ k: 'var', name });
const int = (e: Expr): number => (e.k === 'int' ? e.v : slots('an index that is no constant'));
const bin = (op: Extract<Expr, { k: 'bin' }>['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });
const INDEX = new Set(['slotSep', 'slotAt', 'slotFind', 'slotFindLast', 'slotRec', 'slotTop']);

class Direct {
  readonly used = new Map<string, Source>();
  readonly lists: Map<number, ListPlan>;     // (one for all the ends of an arm)
  // What the tests around a statement decided: whether a group is there, the tags a capture may still have.
  private there = new Map<Group, boolean>();
  private tags = new Map<Cap, number[]>();
  // Inside a list's element (its parameters), or its loop (its words on the list stack, from the index).
  private el: { scope: Scope; from: Map<string, Source> } | { scope: Scope; n: number; words: Source[]; i: string } | null = null;
  private made = new Map<string, List>();    // the plan's locals that are a captured list: under construction, or its value
  private copied = new Set<string>();   // the plan's locals read by a copy of their items alone
  private id: number; private top: Scope; private own: (k: number) => Expr;
  constructor(c: Captured, id: number, lists: Map<number, ListPlan>, known: [Group, boolean][], own: (k: number) => Expr) {
    this.top = c.scope; this.id = id; this.lists = lists; this.own = own;
    this.there.set(c.scope.root, true);
    for (const [g, on] of known) if (on) this.set(this.there, g); else this.there.set(g, false);
  }

  private param(scope: Scope, s: Source): Expr {
    // (c<capture>_, l<list>_: apart from the names a slot plan gives its locals)
    const name = `${OF_LIST.has(s.f) ? 'l' : 'c'}${s.at}_${s.f}${s.f === 'syn' ? s.k : ''}`;
    if (this.el !== null && this.el.scope === scope) {
      if ('from' in this.el) { this.el.from.set(name, s); return v(name); }
      if (s.f === 'lo' || s.f === 'hi' || s.f === 'miss') return slots('the words of a list inside a list, after its iteration');
      let j = this.el.words.findIndex((x) => JSON.stringify(x) === JSON.stringify(s));
      if (j < 0) j = this.el.words.push(s) - 1;
      const at = bin('add', v(this.el.i), call('word', { k: 'int', v: this.el.n }, { k: 'int', v: j }));
      return call(TY[s.f] === 'pos' ? 'lsPos' : s.f === 'tag' ? 'lsTag' : 'lsVal', at);
    }
    if (scope !== this.top || (this.el !== null && 'from' in this.el)) return slots('a list element that reads outside it');
    this.used.set(name, s);
    return v(name);
  }
  private scopeOf(c: Cap): Scope { return this.top.caps.includes(c) ? this.top : this.el !== null && this.el.scope.caps.includes(c) ? this.el.scope : slots('a capture of another list'); }
  private inn(g: Group): boolean { return this.there.get(g) ?? false; }
  private out(g: Group): boolean { return this.there.get(g) === false || (g.up !== null && this.out(g.up)); }
  private may(c: Cap): number[] { return this.tags.get(c) ?? [...new Set(c.items.map((x) => x.tag))]; }
  /** fn with group g there, and so the groups around it, their rivals not. */
  private set(m: Map<Group, boolean>, g: Group): void { for (let x: Group | null = g; x !== null; x = x.up) { m.set(x, true); for (const y of x.rivals) m.set(y, false); } }
  private under<T>(there: Map<Group, boolean>, tags: Map<Cap, number[]>, f: () => T): T {
    const was = [this.there, this.tags] as const;
    this.there = new Map([...was[0], ...there]); this.tags = new Map([...was[1], ...tags]);
    try { return f(); } finally { [this.there, this.tags] = was; }
  }
  private tagged(scope: Scope, lo: number, hi: number, last: boolean, p: Ix | null = null): Ix {
    const has = (c: Cap): boolean => c.items.some((x) => x.tag >= lo && x.tag <= hi), hasIn = (b: Scope): boolean => b.caps.some(has) || b.lists.some((l) => hasIn(l.body));
    const mark = scope.lists.find((l) => l.mark === lo && lo === hi);
    if (mark) return last ? { x: 'mark', list: mark, last } : { x: 'mark', list: mark };
    // At a position: not what is past it. What is there only with a capture that is found too (a branch's first slot) adds nothing.
    const past = (at: Place[]): boolean => p?.x === 'at' && at.some((q) => q.base === p.base && q.o > p.o);
    const all = scope.caps.filter((c) => has(c) && !past(c.at));
    const within = (g: Group | null, c: Cap): boolean => g !== null && (g === c.group || within(g.up, c));
    // (each iteration of the list has one)
    const each = (l: List): boolean => always(l.steps, lo, hi);
    const inside = (g: Group, l: List): boolean => g === l.group || (g.up !== null && inside(g.up, l));
    const held = scope.lists.filter((l) => hasIn(l.body) && !past(l.at)), sure = held.filter((l) => l.some && each(l));
    const caps = all.filter((c, i) => !all.some((d, j) => d !== c && within(c.group, d) && (c.group !== d.group || (last ? j > i : j < i))) && !sure.some((l) => inside(c.group, l)));
    const lists = held.filter((l) => !caps.some((c) => within(l.group, c)) && !sure.some((m) => m !== l && inside(l.group, m)));
    const only = [...all, ...held].every((x) => { const c = caps.find((d) => d !== x && within(x.group, d)); return c === undefined || (last ? x.ord < c.ord : x.ord > c.ord); });
    if (lists.length === 0) return { x: 'caps', caps: last ? caps.reverse() : caps, lists, lo, hi, only };
    // (the elements: one capture each iteration has, and its last)
    const { body } = lists[0]!, cap = body.caps[body.caps.length - 1]!;
    if (caps.length > 0 || lists.length > 1 || body.lists.length > 0 || cap.group !== body.root || !cap.items.every((x) => x.tag >= lo && x.tag <= hi) || body.caps.filter(has).length > 1) return lists.every(each) ? { x: 'caps', caps, lists, lo, hi, only: false } : slots('a search over a list and more');
    return { x: 'list', list: lists[0]!, cap, last };
  }
  private isIx(e: Expr, env: Env): boolean {
    return e.k === 'var' ? env.has(e.name) : e.k === 'call' ? INDEX.has(e.fn) : e.k === 'bin' && (e.op === 'add' || e.op === 'sub') && this.isIx(e.a, env);
  }
  private ix(e: Expr, env: Env): Ix {
    if (e.k === 'var') return env.get(e.name) ?? slots(`the index ${e.name}`);
    if (e.k === 'bin' && e.op === 'add') {
      const a = this.ix(e.a, env), by = int(e.b);
      if (a.x === 'at') return { ...a, o: a.o + by };
      if (a.x === 'mark') return a.last ? slots('the last iteration of a list') : by === 1 ? { x: 'at', scope: a.list.body, base: '', o: 0 } : { x: 'next' };
    }
    if (e.k === 'bin' && e.op === 'sub') { const a = this.ix(e.a, env), back = int(e.b) - 1; if (a.x === 'bound') return { x: 'last', scope: a.scope, back }; }
    if (e.k === 'call') switch (e.fn) {
      case 'slotTop': return { x: 'bound', scope: this.top };
      // The last slot of what a search found, or the separator after it: an iteration's last, where nothing else follows.
      case 'slotSep': {
        const seps = new Set<string>(), el = this.el;
        let from: Expr = e;
        while (from.k === 'call' && from.fn === 'slotSep') { seps.add((from.args[4] as { v: string }).v); from = from.args[0]!; }
        if (from.k !== 'call' || from.fn !== 'slotFindLast' || el === null) return slots('a separator after no search');
        const [lo, hi] = from.args.slice(-2).map(int) as [number, number], list = this.all(this.top).find((l) => l.body === el.scope)!;
        // (what stands in the iteration from the first of them on is theirs, or a separator)
        const theirs = (x: Cap | List): boolean => ('items' in x ? x.items.every((i) => i.tag >= lo && i.tag <= hi) : x.body.caps.every(theirs) && x.body.lists.every(theirs));
        const there = [...list.body.caps, ...list.body.lists].filter((x) => !this.out(x.group)), first = Math.min(...there.filter(theirs).map((x) => x.ord));
        return there.every((x) => x.ord < first || theirs(x) || ('items' in x && x.items.every((i) => i.step.t === 'lit' && seps.has(i.step.value)))) ? { x: 'close', list } : slots('a separator that ends no iteration');
      }
      case 'slotRec': return { x: 'at', scope: this.top, base: `q${int(e.args[0]!)}`, o: 0 };
      case 'slotFind': case 'slotFindLast': case 'slotAt': {
        const at = e.fn === 'slotAt', [i, lo] = at ? e.args : [null, e.args[0]!], [t0, t1] = e.args.slice(-2).map(int) as [number, number];
        const from = this.ix(lo!, env), p = i && !(i.k === 'bin' && i.op === 'sub') ? this.ix(i, env) : null;
        if (p?.x === 'next' || (from.x === 'mark' && !at)) return { x: 'next' };
        const scope = from.x === 'at' || from.x === 'bound' ? from.scope : from.x === 'caps' && from.caps.length > 0 ? this.scopeOf(from.caps[0]!) : slots('a search from no position');
        return this.tagged(scope, t0, t1, e.fn === 'slotFindLast', p);
      }
    }
    return slots(`the index ${e.k === 'call' ? e.fn : e.k}`);
  }
  /** The captures of which one stands at the place: alternatives, where nothing before them varies. */
  private either(a: Ix & { x: 'at' }): Cap[] {
    const at = (x: Cap | List, exact: boolean): boolean => !this.out(x.group) && x.at.some((q) => q.base === a.base && (exact ? q.o === a.o && !q.least : q.o <= a.o));
    const cs = a.scope.caps.filter((c) => at(c, true));
    return cs.some((c) => this.inn(c.group)) || a.scope.lists.some((l) => at(l, false)) || a.scope.caps.some((c) => at(c, false) && c.at.some((q) => q.base === a.base && q.least)) ? [] : cs;
  }
  /** The one capture index a stands for, there. */
  private at(a: Ix): Cap {
    const caps = a.x === 'last' ? [] : a.x === 'caps' && a.only ? a.caps : a.x === 'at' ? a.scope.caps.filter((c) => c.at.some((q) => q.base === a.base && q.o === a.o && !q.least)) : slots('a read of no slot');
    if (a.x === 'last') {
      const xs = [...a.scope.caps, ...a.scope.lists].filter((y) => !this.out(y.group)).sort((p, q) => q.ord - p.ord).slice(0, a.back + 1), x = xs[a.back];
      return x !== undefined && 'items' in x && xs.every((y) => 'items' in y && this.inn(y.group)) ? x : slots('a read of a last slot that may be absent');
    }
    const left = caps.filter((c) => !this.out(c.group)), sure = left.filter((c) => this.inn(c.group));
    return (sure.length === 1 ? sure[0] : undefined) ?? slots(left.length ? 'a read of a slot that may be absent' : 'a read of no capture');
  }
  /** e over the parameters. */
  private ex(e: Expr, env: Env): Expr {
    if (e.k === 'call') {
      const read = (f: 'val' | 'off' | 'end', i: Expr): Expr => {
        const a = this.ix(i, env);
        if (a.x === 'close') return f === 'end' ? this.param(a.list.body, { f: 'iend', at: a.list.n }) : slots('a read of a separator');
        if (a.x === 'list') return (f === 'end' ? a.last : f === 'off' && !a.last && a.cap === a.list.body.caps[0]) ? this.param(this.listScope(a.list), { f: f === 'end' ? 'lend' : 'loff', at: a.list.n }) : slots('a read of a list\'s element');
        // (the plan reads only a slot that is there: of the captures it may be, the first present one's)
        const of = (c: Cap): Expr => this.param(this.scopeOf(c), { f, at: c.n });
        const cs = a.x === 'caps' && a.only ? a.caps.filter((c) => !this.out(c.group)) : a.x === 'at' ? this.either(a) : [];
        if (cs.length === 0 || (cs.length > 1 && cs.some((c) => this.may(c).includes(-1)))) return of(this.at(a));
        const pick = f === 'val' ? 'pickVal' : 'pickPos';
        return cs.slice(0, -1).reduceRight((rest, c) => call(pick, this.param(this.scopeOf(c), { f: 'tag', at: c.n }), of(c), rest), of(cs[cs.length - 1]!));
      };
      switch (e.fn) {
        case 'slotVal': return read('val', e.args[0]!);
        case 'slotOff': return read('off', e.args[0]!);
        case 'slotEnd': return read('end', e.args[0]!);
        case 'slotSyn': { const c = this.at(this.ix(e.args[1]!, env)); return this.param(this.scopeOf(c), { f: 'syn', at: c.n, k: int(e.args[0]!) }); }
        case 'slotArmName': { const c = this.at(this.ix(e.args[0]!, env)); return this.param(this.scopeOf(c), { f: 'arm', at: c.n }); }
        case 'selfSyn': return this.own(int(e.args[0]!));
      }
      if (/^(slot|named|inh|alt|top)/.test(e.fn)) return slots(e.fn);
    }
    if (e.k === 'vList' && e.e.k === 'var' && this.made.has(e.e.name)) return this.listOf('lsList', this.made.get(e.e.name)!);
    if (e.k === 'var' && this.made.has(e.name)) return slots(`the list ${e.name} as a value`);
    if (e.k === 'bin' && e.op === 'ge' && e.a.k === 'var' && env.has(e.a.name)) { const c = this.cond(e, env); return 's' in c ? { k: 'bool', v: c.s } : c.c; }
    if (e.k === 'var' && env.has(e.name)) return slots(`the index ${e.name} as a value`);
    return mapExpr(e, (x) => this.ex(x, env));
  }
  private listOf(fn: string, l: List): Expr & { k: 'call' } { return call(fn, ...this.range(l), call('stride', { k: 'int', v: l.n })); }
  private all(s: Scope): List[] { return s.lists.flatMap((l) => [l, ...this.all(l.body)]); }
  private listScope(l: List): Scope { return this.top.lists.includes(l) ? this.top : this.el !== null && this.el.scope.lists.includes(l) ? this.el.scope : slots('a list inside a list'); }
  private range(l: List): [Expr, Expr] {
    if (!this.lists.has(l.n)) this.lists.set(l.n, { elem: null, words: [] });
    const s = this.listScope(l);
    return [this.param(s, { f: 'lo', at: l.n }), this.param(s, { f: 'hi', at: l.n })];
  }
  /** A test the captures decide, or its form over them, and what is known where it holds and where it does not. */
  private cond(c: Expr, env: Env): { s: boolean } | { c: Expr; then?: [Map<Group, boolean>, Map<Cap, number[]>]; else?: [Map<Group, boolean>, Map<Cap, number[]>] } {
    if (c.k === 'bin' && c.op === 'ge' && c.a.k === 'var' && c.b.k === 'int' && c.b.v === 0 && env.has(c.a.name)) {
      const a = env.get(c.a.name)!;
      if (a.x === 'at') return { s: true };
      if (a.x === 'list' && !a.list.some && this.listScope(a.list) === this.top) { const [lo, hi] = this.range(a.list); return { c: bin('lt', lo, hi) }; }
      if (a.x === 'list') return this.cond(c, new Map([[c.a.name, { x: 'caps', caps: [], lists: [a.list], lo: 0, hi: 0, only: false }]]));
      if (a.x !== 'caps') return slots('a test of a bound');
      const within = (t: number): boolean => t >= a.lo && t <= a.hi;
      const caps = a.caps.filter((x) => !this.out(x.group) && this.may(x).some(within));
      const lists = a.lists.filter((l) => !this.out(l.group));
      if (caps.length + lists.length === 0) return { s: false };
      if (lists.some((l) => l.some && this.inn(l.group)) || caps.some((x) => this.inn(x.group) && this.may(x).every(within))) return { s: true };
      const tests = caps.flatMap((x) => this.may(x).filter(within).map((t) => bin('eq', this.param(this.scopeOf(x), { f: 'tag', at: x.n }), { k: 'int', v: t })));
      for (const l of lists) tests.push(bin('gt', this.param(this.listScope(l), { f: 'lend', at: l.n }), { k: 'int', v: 0 }));
      const then = new Map<Group, boolean>(), els = new Map<Group, boolean>(), tThen = new Map<Cap, number[]>(), tElse = new Map<Cap, number[]>();
      // Where it holds one of them is there, and so what is around all of them; where not, none is.
      const around = (g: Group | null): Group[] => (g === null ? [] : [g, ...around(g.up)]);
      const found = [...caps, ...lists], common = around(found[0]!.group).find((g) => found.every((x) => around(x.group).includes(g)));
      if (common) this.set(then, common);
      if (caps.length === 1 && lists.length === 0) tThen.set(caps[0]!, this.may(caps[0]!).filter(within));
      for (const x of caps) if (this.may(x).every(within)) els.set(x.group, false); else tElse.set(x, this.may(x).filter((t) => !within(t)));
      for (const l of lists) if (l.some) els.set(l.group, false);
      return { c: tests.reduce((p, q) => bin('or', p, q)), then: [then, tThen], else: [els, tElse] };
    }
    if (c.k === 'not') { const d = this.cond(c.e, env); return 's' in d ? { s: !d.s } : { c: { k: 'not', e: d.c }, then: d.else, else: d.then }; }
    return { c: this.ex(c, env) };
  }
  body(ss: Stmt[], env: Env): Stmt[] {
    const out: Stmt[] = [];
    for (const s of ss) {
      switch (s.k) {
        case 'let': {
          if ((s.ty === 'idx' || s.ty === 'int') && this.isIx(s.init, env)) { env.set(s.name, this.ix(s.init, env)); break; }
          // (a list only copied to the end of another is never made)
          if (s.init.k === 'vList' && s.init.e.k === 'var' && this.made.has(s.init.e.name) && this.copied.has(s.name)) { this.made.set(s.name, this.made.get(s.init.e.name)!); break; }
          out.push({ ...s, init: this.ex(s.init, env) });
          break;
        }
        case 'set': out.push({ ...s, e: this.ex(s.e, env) }); break;
        case 'vPush': if (this.made.has(s.list)) slots('a push after a captured list'); out.push({ ...s, e: this.ex(s.e, env) }); break;
        case 'run': out.push({ ...s, call: this.ex(s.call, env) as Expr & { k: 'call' } }); break;
        case 'return': out.push({ ...s, es: s.es.map((e) => this.ex(e, env)) }); break;
        case 'switch': { const on = this.ex(s.on, env); out.push({ k: 'switch', on, cases: s.cases.map((c) => ({ v: c.v, body: this.body(c.body, new Map(env)) })), else: this.body(s.else, new Map(env)) }); break; }
        case 'if': {
          const c = this.cond(s.c, env);
          if ('s' in c) { out.push(...this.body((c.s ? s.then : s.else) ?? [], env)); break; }
          const arm = (b: Stmt[], k: [Map<Group, boolean>, Map<Cap, number[]>] | undefined): Stmt[] => this.under(k?.[0] ?? new Map(), k?.[1] ?? new Map(), () => this.body(b, new Map(env)));
          const then = arm(s.then, c.then), els = s.else && arm(s.else, c.else);
          out.push({ k: 'if', c: c.c, then, ...(els?.length ? { else: els } : {}) });
          break;
        }
        // A list's values copied to the end of another: the captured words themselves.
        case 'forEach': {
          const l = s.list.k === 'vItems' && s.list.e.k === 'var' ? this.made.get(s.list.e.name) : undefined, b = s.body[0];
          if (l === undefined) { out.push({ ...s, list: this.ex(s.list, env), body: this.body(s.body, new Map(env)) }); break; }
          if (s.body.length !== 1 || b!.k !== 'vPush' || b!.e.k !== 'var' || b!.e.name !== s.v || this.made.has(b!.list)) slots('a loop over a list\'s values');
          out.push({ k: 'run', call: this.listOf('lsCopy', l) });
          break;
        }
        case 'while': this.loop(s, env, out); break;
        default: slots(`a ${s.k} statement`);
      }
    }
    return out;
  }
  /** A loop over a captured list: a `map` leaves its element's word at each iteration, any other reads the words
   * its captures left. */
  private loop(s: Extract<Stmt, { k: 'while' }>, env: Env, out: Stmt[]): void {
    const i = s.c.k === 'bin' && s.c.a.k === 'var' ? s.c.a.name : '', a = env.get(i), step = s.body[s.body.length - 1];
    if (a === undefined || step?.k !== 'set' || step.name !== i) return slots('a loop over no captured list');
    let list: List, head: Stmt[], from: Ix;
    // From the end (a `foldRight`): the two last statements go to the iteration before.
    const right = a.x === 'mark' && a.last === true;
    if (right) {
      const to = s.body[s.body.length - 2];
      if (to?.k !== 'set' || to.e.k !== 'var' || to.e.name !== i || !(step.e.k === 'call' && step.e.fn === 'slotFindLast')) return slots('a walk over a list from its end');
      list = a.list; from = { x: 'mark', list };
      head = s.body.slice(0, -2);
    } else if (a.x === 'mark') {
      list = a.list; from = a;
      // The iteration's bounds are its own words': the statement that narrows them reads only indices.
      head = s.body.slice(0, -1).filter((x) => !(x.k === 'if' && x.then.length === 1 && x.then[0]!.k === 'set' && s.body.some((y) => y.k === 'let' && y.ty === 'idx' && y.name === (x.then[0] as { name: string }).name)));
    } else {
      // (every slot of the list's own extent, or those with its tag)
      const b = s.body[0]!, t = b.k === 'if' && b.c.k === 'bin' && b.c.op === 'eq' && b.c.a.k === 'call' && b.c.a.fn === 'slotTag' ? int(b.c.b) : null;
      const r = t !== null ? this.tagged(a.x === 'at' ? a.scope : this.top, t, t, false) : a;
      const at = r.x === 'at' ? r.scope.lists.find((l) => l.at.some((q) => q.base === r.base && q.o === r.o && !q.least)) : r.x === 'list' ? r.list : undefined;
      if (at === undefined || s.body.length !== 2 || (r.x === 'at' && at.body.caps.length !== 1)) return slots('a loop over more than a list');
      list = at; from = r.x === 'list' ? { x: 'caps', caps: [r.cap], lists: [], lo: -Infinity, hi: Infinity, only: true } : { x: 'at', scope: list.body, base: '', o: 0 };
      head = t !== null ? (b as Extract<Stmt, { k: 'if' }>).then : [b];
    }
    const scope = this.listScope(list), outer = this.el;
    const inner = (): Env => new Map([...env, [i, from]]);
    const push = head[head.length - 1], open = out[out.length - 1];
    const was = this.lists.get(list.n), root = new Map([[list.body.root, true]]);
    if (!right && push?.k === 'vPush' && open?.k === 'let' && open.init.k === 'vNewList' && open.name === push.list) {
      const p = { scope: list.body, from: new Map<string, Source>() }, into = outer !== null && 'from' in outer ? outer.from : this.used, used = new Map(into);
      this.el = p;
      try {
        const env1 = inner(), body = this.under(root, new Map(), () => [...this.body(head.slice(0, -1), env1), { k: 'return', es: [this.ex(push.e, env1)] } as Stmt]);
        // (an item is made before its arm has ended)
        if (/"k":"var","name":"(off|end)"/.test(JSON.stringify(body))) return slots('a list item that reads the arm\'s span');
        const elem = { fn: fnOf(`direct_elem${this.id}_${list.n}`, p.from, renamed(body), []), from: [...p.from.values()], miss: JSON.stringify(body).includes('"vNeed"') };
        if (was?.elem && JSON.stringify(was.elem) !== JSON.stringify(elem)) slots('two values of one list');
        this.el = outer;
        this.lists.set(list.n, { elem, words: was?.words ?? [] });
        out.pop();
        if (elem.miss) out.push({ k: 'let', name: `_ms${out.length}_${list.n}`, ty: 'val_any', init: { k: 'vNeed', e: this.param(scope, { f: 'miss', at: list.n }) } });
        this.made.set(open.name, list);
        return;
      } catch (e) {
        this.el = outer;
        if (!(e instanceof Slots) || outer !== null) throw e;
        into.clear(); for (const [k, x] of used) into.set(k, x);
      }
    }
    if (outer !== null) return slots('the words of a list inside a list');
    const w = { scope: list.body, n: list.n, words: was?.words ?? [], i };
    this.lists.set(list.n, { elem: was?.elem ?? null, words: w.words });
    const [lo, hi] = this.range(list);
    this.el = w;
    try {
      const body = this.under(root, new Map(), () => this.body(head, inner()));
      const stride = call('stride', { k: 'int', v: list.n });
      if (right) out.push({ k: 'let', name: i, ty: 'idx', init: hi }, { k: 'while', c: bin('gt', v(i), lo), body: [{ k: 'set', name: i, e: bin('sub', v(i), stride) }, ...body] });
      else out.push({ k: 'let', name: i, ty: 'idx', init: lo }, { k: 'while', c: bin('lt', v(i), hi), body: [...body, { k: 'set', name: i, e: bin('add', v(i), stride) }] });
    } finally { this.el = null; }
  }
  /** The arm's plan over the parameters. */
  plan(ss: Stmt[]): Stmt[] {
    const other = new Set<string>();
    const ex = (e: Expr): Expr => { if (e.k === 'vItems' && e.e.k === 'var') this.copied.add(e.e.name); else { if (e.k === 'var') other.add(e.name); mapExpr(e, ex); } return e; };
    const go = (b: Stmt[]): Stmt[] => { b.forEach((s) => mapStmt(s, ex, go)); return b; };
    const kept = live(ss);
    go(kept);
    for (const n of other) this.copied.delete(n);
    return this.body(kept, new Map([['b', { x: 'at', scope: this.top, base: '', o: 0 }]]));
  }
  synParam(n: number, k: number): Expr { return this.param(this.top, { f: 'syn', at: n, k }); }
}
const OF_LIST = new Set<Source['f']>(['lo', 'hi', 'loff', 'lend', 'miss', 'iend']);
const TY: Record<Source['f'], Param['ty']> = { val: 'val_any', off: 'pos', end: 'pos', tag: 'int', arm: 'val_any', syn: 'val_any', lo: 'idx', hi: 'idx', loff: 'pos', lend: 'pos', miss: 'val_any', iend: 'pos' };
const fnOf = (name: string, from: Map<string, Source>, body: Stmt[], more: Param[]): Fn => {
  const params = [...[...from].map(([n, s]): Param => ({ name: n, ty: TY[s.f] })), ...more];
  return {
    name, doc: '', params, ret: ['val_any'], body: noCopies(body, params), method: true,
    // a match over texts (an operator's) is large: out of line, the rest where it is read
    ...(JSON.stringify(body).includes('"switch"') ? {} : { inline: true }),
  };
};
/** A plan without the locals that only name another value (a parameter, a constant, a local of the same block that is
 * final by then), nor what sets a local, right after its `let`, to what it holds. */
function noCopies(ss: Stmt[], params: Param[]): Stmt[] {
  const sets = new Map<string, number>(), is = new Map<string, Expr>(), fixed = new Set(params.map((p) => p.name));
  let n = 0;
  const count = (b: Stmt[]): Stmt[] => { for (const s of b) { n++; if (s.k === 'set') sets.set(s.name, n); mapStmt(s, (e) => e, count); } return b; };
  count(ss);
  const same = (a: Expr, b: Expr): boolean => JSON.stringify(a) === JSON.stringify(b), plain = (e: Expr): boolean => e.k === 'vConst' || e.k === 'vAbsent' || e.k === 'int';
  const ex = (e: Expr): Expr => (e.k === 'var' && is.has(e.name) ? is.get(e.name)! : mapExpr(e, ex));
  n = 0;
  const go = (b: Stmt[]): Stmt[] => {
    const out: Stmt[] = [], here = new Set<string>();
    for (const s of b) {
      n++;
      const was = out[out.length - 1];
      if (s.k === 'let') {
        const e = ex(s.init);
        here.add(s.name);
        if (!sets.has(s.name) && (plain(e) || (e.k === 'var' && (fixed.has(e.name) || (here.has(e.name) && (sets.get(e.name) ?? 0) < n))))) { is.set(s.name, e); continue; }
      }
      let x = mapStmt(s, ex, go);
      if (x.k === 'if' && was?.k === 'let' && plain(was.init)) {
        const held = (y: Stmt): boolean => y.k === 'set' && y.name === was.name && same(y.e, was.init);
        if (x.else?.every(held)) x = { ...x, else: undefined };
      }
      out.push(x);
    }
    return out;
  };
  return go(ss);
}
/** e with f applied to each expression directly inside it. */
function mapExpr(e: Expr, f: (x: Expr) => Expr): Expr {
  const o = { ...e } as Record<string, unknown>;
  for (const [k, x] of Object.entries(o)) {
    if (Array.isArray(x)) o[k] = x.map((y) => (y && typeof y === 'object' ? ('k' in y ? f(y as Expr) : 'e' in y ? { ...y, e: f((y as { e: Expr }).e) } : y) : y));
    else if (x && typeof x === 'object' && 'k' in x) o[k] = f(x as Expr);
  }
  return o as Expr;
}
/** s with f applied to its expressions, g to the statement lists inside it. */
function mapStmt(s: Stmt, f: (x: Expr) => Expr, g: (b: Stmt[]) => Stmt[]): Stmt {
  const o = { ...s } as Record<string, unknown>;
  for (const [k, x] of Object.entries(o)) {
    if (k === 'cases') o[k] = (x as { v: string; body: Stmt[] }[]).map((c) => ({ v: c.v, body: g(c.body) }));
    else if (k === 'es') o[k] = (x as Expr[]).map(f);
    else if (Array.isArray(x)) o[k] = g(x as Stmt[]);
    else if (x && typeof x === 'object' && 'k' in x) o[k] = f(x as Expr);
  }
  return o as Stmt;
}
/** The statements that a value the plan returns or pushes depends on: a fold keeps its span where no equation reads it. */
function live(ss: Stmt[]): Stmt[] {
  const used = new Set<string>();
  const reads = (e: Expr): void => { mapExpr(e, (x) => { reads(x); return x; }); if (e.k === 'var') used.add(e.name); };
  // (a value nobody reads still ends the plan where it is missing: vNeed)
  const ends = (e: Expr): boolean => { let is = e.k === 'vNeed'; mapExpr(e, (x) => { is ||= ends(x); return x; }); return is; };
  const keep = (s: Stmt): boolean => {
    switch (s.k) {
      case 'let': return used.has(s.name) || ends(s.init);
      case 'set': return used.has(s.name) || ends(s.e);
      case 'vPush': return used.has(s.list) || ends(s.e);
      case 'if': return s.then.some(keep) || (s.else ?? []).some(keep);
      case 'while': return s.body.some((x) => x !== s.body[s.body.length - 1] && keep(x));
      case 'switch': return [...s.cases.map((c) => c.body), s.else].some((b) => b.some(keep));
      case 'forEach': return s.body.some(keep);
      default: return true;
    }
  };
  const mark = (b: Stmt[]): void => b.forEach((s) => {
    if (!keep(s)) return;
    // (a loop kept for what may be missing in it stays the list it makes: its element is then one function of the iteration)
    if (s.k === 'while') for (const x of s.body) if (x.k === 'vPush') used.add(x.list);
    mapStmt(s, (e) => { reads(e); return e; }, (x) => { mark(x); return x; });
  });
  for (let n = -1; n !== used.size;) { n = used.size; mark(ss); }
  const cut = (b: Stmt[]): Stmt[] => b.filter(keep).map((s) => mapStmt(s, (e) => e, cut));
  return cut(ss);
}
/** The locals of an element's body numbered in their order: two loops over one list then compute one element. */
function renamed(body: Stmt[]): Stmt[] {
  const names = new Map<string, string>();
  const nm = (n: string): string => names.get(n) ?? n;
  const ex = (e: Expr): Expr => (e.k === 'var' ? v(nm(e.name)) : mapExpr(e, ex));
  const go = (ss: Stmt[]): Stmt[] => ss.map((s) => {
    if (s.k === 'let') { const init = ex(s.init); names.set(s.name, `e${names.size}`); return { ...s, name: nm(s.name), init }; }
    const r = mapStmt(s, ex, go) as Stmt & { name?: string; list?: unknown };
    if (r.k === 'set') return { ...r, name: nm(r.name) };
    return r.k === 'vPush' ? { ...r, list: nm(r.list) } : r;
  });
  return go(body);
}

/** An engine arm and its slot plan, with its synthesized attributes' (fn null: the default). */
export type ArmPlan = { id: number; plan: Fn; syn: { fn: Fn | null; dflt: unknown }[] };
/** The direct plan of an engine arm over its captures `c`, or of a group of arms: `c` then ends with the alternation of
 * what follows their common start, a branch per arm. null: it needs its slots (`why` is told the reason). */
export function directPlan(arms: ArmPlan[], c: Captured | null, why: (reason: string) => void = () => {}): DirectPlan | null {
  if (c === null) { why('a step with no capture'); return null; }
  const lists = new Map<number, ListPlan>(), ends: DirectPlan['ends'] = new Map(), first = arms[0]!.id;
  const end = ({ id, plan, syn }: ArmPlan, at: Capture[] | Branch[], known: [Group, boolean][]): void => {
    const name = ends.size === 0 ? `${first}` : `${first}_${ends.size}`;
    const d = new Direct(c, first, lists, known, (k) => own(k));
    const syns = syn.map((a, k): DirectSyn => {
      if (a.fn === null) return typeof a.dflt === 'boolean' ? { c: a.dflt } : slots('an attribute that is no bool');
      const s = new Direct(c, first, new Map(), known, () => slots('an attribute of an attribute')), b = s.plan(a.fn.body), r = b[0];
      const e = b.length === 1 && r!.k === 'return' ? r!.es[0]! : null;
      if (e?.k === 'vConst' && typeof e.v === 'boolean') return { c: e.v };
      const src = e?.k === 'var' ? s.used.get(e.name) : undefined;
      if (src?.f === 'syn') return { at: src.at, k: src.k };
      return s.lists.size > 0 ? slots('an attribute of a list') : { fn: fnOf(`direct_syn${k}_${name}`, s.used, b, []), from: [...s.used.values()] };
    });
    const own = (k: number): Expr => { const a = syns[k]!; return 'c' in a ? { k: 'vConst', v: a.c } : 'at' in a ? d.synParam(a.at, a.k) : slots('its own computed attribute'); };
    const body = d.plan(plan.body);
    ends.set(at, { arm: id, fn: fnOf(`direct${name}`, d.used, body, [{ name: 'off', ty: 'pos' }, { name: 'end', ty: 'pos' }]), from: [...d.used.values()], syn: syns });
  };
  // of: whose steps they are (several: their alternation is still to come).
  const walk = (of: ArmPlan[], cs: Capture[], known: [Group, boolean][]): void => {
    const x = cs[cs.length - 1];
    if (x?.c === 'ctx' || x?.c === 'mk') return walk(of, x.body, known);
    if (of.length > 1 && (x?.c !== 'alt' || x.branches.length !== of.length)) return slots('arms that do not each have a branch');
    if (x?.c !== 'alt' || (of.length === 1 && !splits(x))) return end(of[0]!, cs, known);
    x.branches.forEach((b, i) => walk(of.length === 1 ? of : [of[i]!], b.body, [...known, [b.group, true]]));
    if (x.total) end(of[0]!, x.branches, [...known, ...x.branches.map((b): [Group, boolean] => [b.group, false])]);
  };
  try {
    walk(arms, c.caps, []);
    for (const e of ends.values()) e.fn.body = laid(e.fn.body, lists);
    for (const l of lists.values()) if (l.elem) l.elem.fn.body = laid(l.elem.fn.body, lists);
    return { arms: arms.map((a) => a.id), caps: c.caps, lists, ends };
  } catch (e) {
    if (e instanceof Slots) { why(e.message); return null; }
    throw e;
  }
}
/** The captures of steps, those inside their optionals and alternations too (not a list's: they are its iterations'). */
export const inside = (cs: Capture[]): Capture[] => cs.flatMap((c) => [c, ...(c.c === 'alt' ? c.branches.flatMap((b) => inside(b.body)) : c.c === 'opt' || c.c === 'ctx' || c.c === 'mk' ? inside(c.body) : [])]);
const splits = (a: Extract<Capture, { c: 'alt' }>): boolean => a.branches.some((b) => { const xs = inside(b.body); return xs.some((x) => x.c === 'list') || xs.filter((x) => x.c === 'one' && x.items[0]!.tag >= 0).length > 1; });
