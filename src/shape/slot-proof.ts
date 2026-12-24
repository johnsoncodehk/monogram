// slotFaults: a construct plan (shape-plan.ts) reads the children its shape names, shown from the plan.
//
// A plan finds a child at a position the generator computes. A wrong position is seen only after certain texts: past
// the arm's last child stands whatever an abandoned attempt left, and a parser reads it without an error (a wrong node
// in TypeScript, in Rust the id of one). Here every plan is run over LAYOUTS its arm's own steps can leave: an optional
// there or not, each branch, a repetition 0, 1 and 2 times (layoutsOf: which of their combinations). What a layout decides
// is exact (each slot's grammar node and tag, each marker, each record, the height); what the text decides (a word, a
// child's kind) is not known, and both ways are run. A fault is
// - a read below the arm's first slot, or at its height or past it, or at an index the text decides;
// - a CLAIM that does not hold: wherever the compiler looks for a child (`present`, `child`, a branch, a span's end, an
//   iteration) it notes which grammar node it means and where (Claim); the slot found must be that node's, and one is
//   found exactly where the layout has one.
// Not shown here: what is made of the children found (the terms, cooking, the engine's steps themselves), the end of an
// iteration's last named child (shape-plan.ts namedEndOf), and a repetition beyond 2 (a plan reads one by a loop over its markers or
// items, whose steps are the same from each iteration to the next). The gates that compare with the evaluator read those.
import type { Expr, Fn, Stmt } from '../ir/algo-ir.ts';
import type { RuleIR, Step } from '../ir/parser-ir.ts';
import type { RuleExpr } from '../grammar/types.ts';

/** What the compiler says of an expression, of the slots of the grammar nodes numbered t0..t1: `first` / `last`: its value (a
 * slot read's: the index it reads) is the index of the first / last of them in from..to, -1 where there is none; `end`: the last
 * slot the child has, a delimiter and a marker of a repetition in it (`bodies`: the bodies of those) too; `first` with `bodies`:
 * the first such slot, or the first of the nodes' own where only markers stand before it (they start where it does); `all`: the
 * list it closes has an item for each of them; `in`: the slot it reads is one of them. */
export type Claim = { is: 'first' | 'last' | 'end' | 'all'; t0: number; t1: number; from: Expr; to: Expr; bodies?: Set<RuleExpr> } | { is: 'in'; t0: number; t1: number };

/** The slots an arm's steps leave: each one's grammar node by number (a marker's is below -1), the tag it carries (-1: the
 * step writes none), of a delimiter and a marker the body of their repetition, whether it is the marker of an item that took
 * nothing, and the height at each record. */
type Layout = { ids: number[]; tags: number[]; own: (RuleExpr | undefined)[]; none: boolean[]; recs: Map<number, number> };
const NONE: Layout = { ids: [], tags: [], own: [], none: [], recs: new Map() };
const keyOf = (l: Layout): string => `${l.ids.join()}|${l.tags.join()}|${l.none.join()}|${[...l.recs].join(';')}`;
const distinct = (ls: Layout[]): Layout[] => [...new Map(ls.map((l) => [keyOf(l), l])).values()];
/** One after the other. */
function joined(ls: Layout[]): Layout {
  const ids: number[] = [], tags: number[] = [], own: (RuleExpr | undefined)[] = [], none: boolean[] = [];
  let recs = NONE.recs;
  for (const l of ls) {
    if (l.recs.size) { recs = new Map(recs); for (const [k, n] of l.recs) (recs as Map<number, number>).set(k, n + ids.length); }
    ids.push(...l.ids); tags.push(...l.tags); own.push(...l.own); none.push(...l.none);
  }
  return { ids, tags, own, none, recs };
}
/** The id of a list's delimiter. */
const DELIM = -1e9;
const slot = (id: number, tag = id, own?: RuleExpr, none = false): Layout => ({ ids: [id], tags: [tag], own: [own], none: [none], recs: NONE.recs });
/** Whether an iteration took a token (one that took none is no iteration: Step.empty). */
const took = (l: Layout): boolean => l.none.some((x) => !x);

/** What the layouts are made with: the literals a lexer may compose (they may leave no slot), and a step's grammar node (-1: none a plan names). */
type Of = { gtComps: readonly string[]; id: (s: Step) => number; rest: (ls: Layout[]) => Layout };
const short = (ls: Layout[]): Layout => ls.reduce((a, b) => (b.ids.length < a.ids.length ? b : a));
const long = (ls: Layout[]): Layout => ls.reduce((a, b) => (b.ids.length > a.ids.length ? b : a));
/** The layouts of an arm: each item of a sequence in all of its own, everything else at its shortest, then at its longest (`rest`).
 *
 * Why not every combination (they multiply: 10 optionals are 1,024, a class member of TypeScript is millions): where a child
 * stands is the number of slots before its item plus its place in the item, and a plan computes it as a fixed distance from
 * the arm's start, its end or a record. An item before (or after) makes that distance wrong only by its length, lengths add,
 * and from shortest to longest none shrinks: a distance that is wrong for some combination is wrong at one of the two ends. */
function layoutsOf(steps: Step[], of: Omit<Of, 'rest'>): Layout[] {
  return distinct([...inTurn(steps, { ...of, rest: short }), ...inTurn(steps, { ...of, rest: long })]);
}
function inTurn(steps: Step[], of: Of): Layout[] {
  const items = steps.map((s) => { const ls = one(s, of); return s.rec === undefined ? ls : ls.map((l) => ({ ...l, recs: new Map([...l.recs, [s.rec!, l.ids.length]]) })); });
  const at = items.map(of.rest), out = [joined(at)];
  items.forEach((ls, i) => { for (const l of ls) if (l !== at[i]) out.push(joined(at.map((x, j) => (j === i ? l : x)))); });
  return out;
}
/** Two iterations: each layout of the item before the next one of them, round (so for every child of the item there is a pair where
 * only the first iteration has it, and one where only the second), and the shortest with the longest both ways. */
function twice(x: Layout[], between: Layout[]): Layout[] {
  const a = short(x), b = long(x), pair = (l: Layout, m: Layout): Layout => joined([l, ...between, m]);
  return [...x.map((l, i) => pair(l, x[(i + 1) % x.length]!)), pair(a, b), pair(b, a)];
}
function one(s: Step, of: Of): Layout[] {
  const { gtComps } = of, leaf = (): Layout => slot(of.id(s), s.tag ?? -1);
  const own = ((): Layout[] => {
    switch (s.t) {
      case 'lit': return gtComps.includes(s.value) ? [NONE, leaf()] : [leaf()];
      case 'altlit': return s.opts.some((o) => gtComps.includes(o.value)) ? [NONE, leaf()] : [leaf()];
      case 'tok': case 'rule': case 'ruleBp': return [leaf()];
      case 'opt': return [NONE, ...inTurn(s.steps, of)];
      case 'seq': case 'ctx': case 'mk': return inTurn(s.steps, of);
      case 'alt': return distinct(s.branches.flatMap((b) => inTurn(b, of)));
      case 'star': { const x = one(s.step, of).filter((l) => !s.empty || took(l)); return x.length === 0 ? [NONE] : [NONE, ...x, ...twice(x, [])]; }
      case 'sep': { const x = one(s.elem, of), d = slot(DELIM, -1, s.elem.src); return [NONE, ...x, joined([short(x), d]), joined([long(x), d]), ...twice(x, [d]), joined([short(x), d, long(x), d])]; }
      default: return [NONE];
    }
  })();
  if (s.mark === undefined) return own;
  return own.map((l) => joined([slot(s.mark!, s.mark, s.src, !took(l)), l]));
}

// ── A plan run over one layout ──
// The plan is made into closures once and run over each layout (an arm of TypeScript's shape has hundreds). What has no slot read, no
// claim and nothing a layout decides is left out: an expression that is `null` here is the text's, and has nothing to check.
/** A value: a known number or bool, else one only the text decides. */
const TEXT = Symbol('the text decides it');
type Val = number | boolean | typeof TEXT;
type Run = { ids: number[]; tags: number[]; own: Layout['own']; recs: Map<number, number>; n: number; env: Val[]; fault: string | null };
type Get = (r: Run) => Val;
type Do = (r: Run) => void;
const bad = (r: Run, why: string): void => { r.fault ??= why; };
const num = (r: Run, x: Val, what: string): number => { if (typeof x === 'number') return x; bad(r, `${what} at an index the text decides`); return 0; };
const within = (t: number, t0: Val, t1: Val): boolean => t >= (t0 as number) && t <= (t1 as number);
/** The slots a search covers: all the arm's own. */
const range = (r: Run, what: string, lo: number, hi: number): void => { if (hi > r.n || (lo < 0 && lo < hi)) bad(r, `${what} searches ${lo}..${hi} of ${r.n}`); };
const read = (r: Run, what: string, i: number): number => { if (i < 0 || i >= r.n) bad(r, `${what} reads slot ${i} of ${r.n}`); return i; };
/** The plans' functions whose result a layout decides (shape-plan.ts EXTERNS). */
const FINDS: Record<string, (r: Run, a: Val[]) => Val> = {
  slotTop: (r) => r.n,
  slotRec: (r, [k]) => { const x = r.recs.get(k as number); if (x === undefined) { bad(r, `slotRec ${String(k)} is not recorded`); return 0; } return x; },
  slotTag: (r, [i]) => r.tags[read(r, 'slotTag', num(r, i!, 'slotTag'))] ?? -1,
  slotAt: (r, a) => {
    const i = num(r, a[0]!, 'slotAt'), lo = num(r, a[1]!, 'slotAt'), hi = num(r, a[2]!, 'slotAt');
    range(r, 'slotAt', lo, hi);
    return i >= lo && i < hi && within(r.tags[i]!, a[3]!, a[4]!) ? i : -1;
  },
  slotFind: (r, a) => {
    const lo = num(r, a[0]!, 'slotFind'), hi = num(r, a[1]!, 'slotFind');
    range(r, 'slotFind', lo, hi);
    for (let i = lo; i < hi; i++) if (within(r.tags[i]!, a[2]!, a[3]!)) return i;
    return -1;
  },
  slotFindLast: (r, a) => {
    const lo = num(r, a[0]!, 'slotFindLast'), hi = num(r, a[1]!, 'slotFindLast');
    range(r, 'slotFindLast', lo, hi);
    for (let i = hi - 1; i >= lo; i--) if (within(r.tags[i]!, a[2]!, a[3]!)) return i;
    return -1;
  },
  // The delimiter after the last item, where the text has one there: taken for one wherever an unnumbered slot follows.
  slotSep: (r, a) => { const i = num(r, a[0]!, 'slotSep'), hi = num(r, a[1]!, 'slotSep'); range(r, 'slotSep', 0, hi); return i >= 0 && i + 1 < hi && within(r.tags[i]!, a[2]!, a[3]!) && r.tags[i + 1] === -1 ? i + 1 : i; },
};
/** Those that read one slot: which argument is its index. */
const READS: Record<string, number> = { slotOff: 0, slotEnd: 0, slotVal: 0, slotValV: 0, slotValT: 0, slotIsNode: 0, slotArmName: 0, slotSyn: 1 };

/** `f` made to run over a layout: the first fault, or null. (The arm's first slot is 0; a thread's plan reads one iteration's slots.) */
function prover(f: Fn, claims: Map<Expr, Claim>): (l: Layout) => string | null {
  const at = new Map<string, number>();
  const varOf = (name: string): number => { let i = at.get(name); if (i === undefined) at.set(name, i = at.size); return i; };
  // The variables a layout decides: those some assignment of which it decides. A list's length (`#<list>`) where a claim asks for it.
  const known = new Set(['b', 'lo', 'hi'].filter((p) => f.params.some((x) => x.name === p))), counted = new Set<string>(), sets: { name: string; e: Expr }[] = [];
  const gather = (x: unknown): void => {
    if (x === null || typeof x !== 'object') return;
    const s = x as Stmt;
    if (s.k === 'let') sets.push({ name: s.name, e: s.init });
    else if (s.k === 'set') sets.push({ name: s.name, e: s.e });
    if (claims.get(x as Expr)?.is === 'all') counted.add((x as { e: { name: string } }).e.name);
    Object.values(x).forEach(gather);
  };
  gather(f.body);
  const decided = (e: Expr): boolean => {
    switch (e.k) {
      case 'int': case 'bool': return true;
      case 'var': return known.has(e.name);
      case 'not': return decided(e.e);
      case 'bin': return e.op === 'and' || e.op === 'or' ? decided(e.a) || decided(e.b) : decided(e.a) && decided(e.b);
      case 'call': return e.fn in FINDS;
      default: return false;
    }
  };
  for (let n = -1; n !== known.size;) { n = known.size; for (const s of sets) if (decided(s.e)) known.add(s.name); }

  const seq = (ds: (Do | null)[]): Do | null => {
    const own = ds.filter((d) => d !== null);
    return own.length === 0 ? null : own.length === 1 ? own[0]! : (r) => { for (const d of own) { if (r.fault !== null) return; d(r); } };
  };
  /** The parts of a value that only the text decides: each is read. */
  const parts = (x: unknown): (Do | null)[] => {
    if (x === null || typeof x !== 'object') return [];
    if (typeof (x as Expr).k === 'string') return [ex(x as Expr)];
    return Object.values(x).flatMap(parts);
  };
  const ex = (e: Expr): Get | null => {
    const g = plain1(e), c = claims.get(e);
    if (c === undefined) return g;
    const says = `(${c.t0}..${c.t1})`, bodies = c.is === 'in' ? undefined : c.bodies;
    const named = (r: Run, i: number): boolean => r.ids[i]! >= c.t0 && r.ids[i]! <= c.t1, its = (r: Run, i: number): boolean => named(r, i) || (r.own[i] !== undefined && bodies?.has(r.own[i]!) === true);
    // What it is about: a slot read's index, else its value.
    const inner = e.k === 'vNeed' ? e.e : e, of = inner.k === 'call' && inner.fn in READS ? ex(inner.args[READS[inner.fn]!]!) : g;
    if (c.is === 'in') return (r) => { const x = g?.(r) ?? TEXT, i = of?.(r) ?? TEXT; if (r.fault === null && (typeof i !== 'number' || !named(r, i))) bad(r, `the child read at slot ${String(i)} is not the one named ${says}`); return x; };
    const from = ex(c.from)!, to = ex(c.to)!, list = c.is === 'all' ? varOf(`#${(e as unknown as { e: { name: string } }).e.name}`) : -1;
    return (r) => {
      const x = g?.(r) ?? TEXT;
      if (r.fault !== null) return x;
      const lo = num(r, from(r), 'a claim'), hi = num(r, to(r), 'a claim');
      range(r, 'a claim', lo, hi);
      let first = -1, last = -1, k = 0, mark = -1;   // mark: the first of a repetition's own, before any of the nodes'
      for (let i = lo; i < hi && r.fault === null; i++) {
        if (!its(r, i)) continue;
        if (c.is === 'first' && !named(r, i)) { if (mark < 0) mark = i; if (r.ids[i] === DELIM) break; continue; }
        if (first < 0) first = i;
        last = i; k++;
        if (c.is === 'first') break;
      }
      if (c.is === 'all') { if (r.env[list] !== k) bad(r, `a list has ${String(r.env[list])} of the ${k} items named ${says}`); return x; }
      const want = c.is !== 'first' ? last : first < 0 ? mark : first, got = of?.(r) ?? TEXT;
      if (got !== want && !(mark >= 0 && got === mark)) bad(r, `the ${c.is} slot of the child named ${says} is ${want < 0 ? 'not there' : want}, the plan has ${got === -1 ? 'not there' : String(got)}`);
      return x;
    };
  };
  const plain1 = (e: Expr): Get | null => {
    switch (e.k) {
      case 'int': case 'bool': { const x = e.v; return () => x; }
      case 'var': { if (!known.has(e.name)) return null; const i = varOf(e.name); return (r) => r.env[i] ?? TEXT; }
      case 'not': { const g = ex(e.e); return g && ((r) => { const x = g(r); return typeof x === 'boolean' ? !x : TEXT; }); }
      case 'call': {
        const as = e.args.map(ex), g = FINDS[e.fn], i = READS[e.fn];
        if (g) return (r) => g(r, as.map((a) => a?.(r) ?? TEXT));
        if (i !== undefined) { const own = as[i], rest = seq(as.filter((_, j) => j !== i)); return (r) => { rest?.(r); read(r, e.fn, num(r, own?.(r) ?? TEXT, e.fn)); return TEXT; }; }
        if (e.fn === 'namedEnd') { const [lo, hi] = as; return (r) => { range(r, 'namedEnd', num(r, lo?.(r) ?? TEXT, 'namedEnd'), num(r, hi?.(r) ?? TEXT, 'namedEnd')); return TEXT; }; }
        if (e.fn.startsWith('slot')) throw new Error(`slotFaults: the slot read ${e.fn} is not known here`);
        const all = seq(as);
        return all && ((r) => { all(r); return TEXT; });
      }
      case 'bin': {
        const a = ex(e.a), b = ex(e.b);
        if (a === null && b === null) return null;
        const { op } = e;
        return (r) => {
          const x = a?.(r) ?? TEXT;
          if (op === 'and' ? x === false : op === 'or' && x === true) return x;
          const y = b?.(r) ?? TEXT;
          if (op === 'and' || op === 'or') return typeof x === 'boolean' && typeof y === 'boolean' ? y : TEXT;   // (x decided nothing)
          if (typeof x !== 'number' || typeof y !== 'number') return TEXT;
          switch (op) {
            case 'add': return x + y; case 'sub': return x - y;
            case 'lt': return x < y; case 'le': return x <= y; case 'gt': return x > y; case 'ge': return x >= y; case 'eq': return x === y; case 'ne': return x !== y;
            default: throw new Error(`slotFaults: a plan computes with ${op}`);
          }
        };
      }
      default: { const all = seq(Object.values(e).flatMap(parts)); return all && ((r) => { all(r); return TEXT; }); }
    }
  };
  const put = (name: string, e: Expr): Do | null => { const g = ex(e); if (!known.has(name)) return g; const i = varOf(name); written.add(i); return (r) => { r.env[i] = g?.(r) ?? TEXT; }; };
  /** The variables of a layout that the statements set (noted while they are made: put, vPush). */
  const setIn = new Map<Stmt[], Set<number>>();
  let written = new Set<number>();
  /** Each way from here: what they leave different is the text's. */
  const either = (ds: (Do | null)[], ways: Stmt[][]): Do | null => {
    const vars = [...new Set(ways.flatMap((w) => [...setIn.get(w)!]))];
    if (ds.every((d) => d === null)) return null;
    if (vars.length === 0) return seq(ds);
    return (r) => {
      const was = vars.map((i) => r.env[i]!), ends = ds.map((d) => { vars.forEach((i, k) => { r.env[i] = was[k]!; }); d?.(r); return vars.map((i) => r.env[i]!); });
      vars.forEach((i, k) => { r.env[i] = ends.every((x) => x[k] === ends[0]![k]) ? ends[0]![k]! : TEXT; });
    };
  };
  const run = (ss: Stmt[]): Do | null => {
    const outer = written;
    written = new Set();
    const d = seq(ss.map(stmt));
    setIn.set(ss, written);
    for (const i of written) outer.add(i);
    written = outer;
    return d;
  };
  const stmt = (s: Stmt): Do | null => {
    switch (s.k) {
      case 'let': {
        const d = put(s.name, s.init);
        if (!counted.has(s.name)) return d;
        const i = varOf(`#${s.name}`);
        return (r) => { d?.(r); r.env[i] = 0; };
      }
      case 'set': return put(s.name, s.e);
      case 'vPush': {
        const g = ex(s.e);
        if (!counted.has(s.list)) return g;
        const i = varOf(`#${s.list}`);
        written.add(i);
        return (r) => { g?.(r); const k = r.env[i]; r.env[i] = typeof k === 'number' ? k + 1 : TEXT; };
      }
      case 'run': return ex(s.call);
      case 'return': return seq(s.es.map(ex));
      case 'if': {
        const c = ex(s.c), a = run(s.then), b = run(s.else ?? []), both = either([a, b], s.else ? [s.then, s.else] : [s.then]);
        if (c === null) return both;
        return (r) => { const x = c(r); if (x === true) a?.(r); else if (x === false) b?.(r); else both?.(r); };
      }
      case 'switch': { const ways = [...s.cases.map((c) => c.body), s.else]; return seq([ex(s.on), either(ways.map(run), ways)]); }
      case 'forEach': return seq([ex(s.list), put(s.v, { k: 'var', name: '' }), either([run(s.body), null], [s.body])]);
      case 'while': {
        const c = ex(s.c), d = run(s.body);
        return (r) => {
          for (let i = 0; ; i++) {
            const x = c?.(r) ?? TEXT;
            if (x === false || r.fault !== null) return;
            if (x === TEXT) { bad(r, 'a loop the text ends'); return; }
            if (i > r.n) { bad(r, 'a loop with no end'); return; }
            d?.(r);
          }
        };
      }
      case 'comment': return null;
      default: throw new Error(`slotFaults: a plan has the statement ${s.k}`);
    }
  };
  const all = run(f.body), params = f.params.map((p) => [varOf(p.name), p.name] as const);
  if (all === null) return () => null;
  return (l) => {
    const r: Run = { ids: l.ids, tags: l.tags, own: l.own, recs: l.recs, n: l.ids.length, env: Array<Val>(at.size).fill(TEXT), fault: null };
    for (const [i, p] of params) r.env[i] = p === 'b' || p === 'lo' ? 0 : p === 'hi' ? r.n : TEXT;
    all(r);
    return r.fault;
  };
}

/** The slots a rule's arm `key` (armKeys) has before its steps, and the steps: a Pratt rule's operator and token forms, and a led's left. */
export function childrenOf(r: RuleIR, key: string): { first: number; steps: Step[] } {
  const i = Number(/\d+$/.exec(key)?.[0]);
  if (r.kind === 'rd') return { first: 0, steps: r.alts[i]! };
  if (key === 'bin') return { first: 3, steps: [] };
  if (key.startsWith('post')) return { first: 2, steps: [] };   // `postop`, and a postfix token's `post<i>`
  if (key.startsWith('led')) return { first: 1, steps: r.leds[i]!.steps };
  const o = r.nudOrder[i]!;
  switch (o.kind) {
    case 'prefix': return { first: 2, steps: [] };
    case 'tok': return { first: 1, steps: [] };
    case 'bracket': return { first: 0, steps: r.nudBrackets[o.index]!.steps };
    case 'seq': return { first: 0, steps: r.nudSeqs[o.index]! };
    case 'capped': return { first: 0, steps: r.nudCapped[o.index]!.steps };
  }
}

/** One arm to prove: its plans, the rule and key it has in the engine (null: a template with holes), the number of a step's grammar
 * node, and of the children before the steps. */
export type SlotArm = { where: string; fns: (Fn | undefined)[]; asked?: Fn; at: { rule: RuleIR; key: string } | null; id: (s: Step) => number; first: Map<number, number> };
/** The plans that read what some layout of their arm does not have: one line for each. */
export function slotFaults(arms: SlotArm[], claims: Map<Expr, Claim>, fnOf: (name: string) => Fn | undefined, gtComps: readonly string[]): string[] {
  const out: string[] = [];
  // The grammar nodes the plans at hand name: a layout tells only those apart.
  const named = new Set<number>();
  const check = (where: string, fns: (Fn | undefined)[], layouts: () => Layout[]): void => {
    named.clear();
    const own = fns.filter((f) => f !== undefined && says(f.body, claims, named)) as Fn[];
    if (own.length === 0) return;
    const ls = layouts();
    for (const f of own) { const faultIn = prover(f, claims); for (const l of ls) {
      const why = faultIn(l);
      if (why !== null) { out.push(`${where} (${f.name}): ${why}, where the arm leaves ${l.ids.length} slots [${l.ids.map((i) => (i === DELIM ? ',' : i)).join(' ')}]`); break; }
    } }
  };
  for (const a of arms) {
    const plain = (n: number): Layout => { const ids = Array.from({ length: n }, (_, i) => a.first.get(i) ?? -1); return { ids, tags: ids.map(() => -1), own: ids.map(() => undefined), none: ids.map(() => false), recs: NONE.recs }; };
    // A template with holes: its head, then each hole with the part after it.
    if (a.at === null) { check(a.where, a.fns, () => [plain(3), plain(5), plain(7)]); continue; }
    const { first, steps } = childrenOf(a.at.rule, a.at.key), of = { gtComps, id: (s: Step) => { const i = a.id(s); return named.has(i) ? i : -1; } };
    check(a.where, a.fns, () => (first === 0 ? layoutsOf(steps, of) : layoutsOf(steps, of).map((l) => joined([plain(first), l]))));
    check(a.where, [a.asked], () => [plain(2)]);   // (asked when the operator was just pushed)
    const threads = (s: Step): void => {
      if (s.thread) { const { mark: _, ...body } = s; check(a.where, [fnOf(s.thread.next)], () => layoutsOf([body as Step], of)); }
      inner(s).forEach(threads);
    };
    steps.forEach(threads);
  }
  return out;
}
const inner = (s: Step): Step[] => {
  switch (s.t) {
    case 'star': return [s.step];
    case 'sep': return [s.elem];
    case 'opt': case 'seq': case 'ctx': case 'mk': return s.steps;
    case 'alt': return s.branches.flat();
    default: return [];
  }
};
/** Whether `x` holds a slot read or a claim; the nodes its claims name go into `named`. */
const says = (x: unknown, claims: Map<Expr, Claim>, named: Set<number>): boolean => {
  if (x === null || typeof x !== 'object') return false;
  const c = claims.get(x as Expr);
  if (c) for (let t = c.t0; t <= c.t1; t++) named.add(t);
  let any = c !== undefined || ((x as Expr).k === 'call' && /^(slot|namedEnd)/.test((x as Expr & { k: 'call' }).fn));
  for (const y of Object.values(x)) if (says(y, claims, named)) any = true;
  return any;
};
