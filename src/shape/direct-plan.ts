// DIRECT PLANS: a construct plan (shape-plan.ts) whose children never go onto the child stack.
//
// A construct plan reads its arm's children from the child stack's slots. Where the engine can hold them in
// locals instead (a Pratt rule's left operand, an operator, an operand's value), the slots are only a detour.
// This module gives, for such an arm:
// - its CAPTURES (captureSteps): what each step leaves, one numbered capture per slot the step would have
//   pushed: a token (its span), a rule's value, one of several of them (an alternation: which one is the
//   capture's tag), or a list (the last capture: each element's word is computed when it is read and kept on
//   the builder's list stack);
// - its DIRECT PLAN (directPlan): the slot plan's own statements with every slot read replaced by a parameter.
//   Nothing is compiled twice: the slot plan is the one source, and a read that no parameter can stand for
//   makes the arm keep its slots (null).
//
// TRANSITION (two forms of a plan). End state: every arm of every target takes captures, and slots, tags, marks
// and records are gone. Owed: the Rust target's rd rules (they still read slots), then the TypeScript target.
// Which form runs is the arm's: one in `directArms` is built from captures at every site that captures, else from slots.
import type { Expr, Fn, Param, Stmt } from '../ir/algo-ir.ts';
import type { Step } from '../ir/parser-ir.ts';

/** What a step that takes one token or one rule's value matches, and the tag its slot would carry (-1: none). */
export type Item = { step: Extract<Step, { t: 'lit' | 'tok' | 'rule' | 'ruleBp' }>; tag: number; ahead: number | null };
/** An arm's steps with their captures numbered as the slots are (from the arm's first child, 0). */
export type Capture =
  | { c: 'test'; step: Step }
  | { c: 'one'; at: number; items: Item[] }
  | { c: 'list'; at: number; mark: number; delim: string; items: Item[] }
  | { c: 'ctx'; keep: number; set: number; body: Capture[] };

const ZERO = new Set<Step['t']>(['look', 'ahead', 'aheadCtx', 'adjacent', 'sameLine', 'when', 'follow', 'recode', 'retag']);
const isLeaf = (s: Step): boolean => s.t === 'lit' || s.t === 'tok';

/** The steps as captures, the first numbered `from`; null: a step this form has no capture for. */
export function captureSteps(steps: Step[], from: number): Capture[] | null {
  let at = from, open = false;   // open: a list was read (what follows it has no fixed number, and none is read)
  const item = (s: Step, ahead: number | null): Item | null => {
    if (s.t !== 'lit' && s.t !== 'tok' && s.t !== 'rule' && s.t !== 'ruleBp') return null;
    if (s.t === 'tok' && s.hole !== undefined) return null;   // a template may be a node of many tokens
    if (s.t === 'lit' && s.accSep) return null;
    if ((s.t === 'rule' || s.t === 'ruleBp') && (s.acc !== undefined || s.dfix !== undefined)) return null;
    if (s.inh !== undefined || s.mark !== undefined) return null;
    return { step: s, tag: s.tag ?? -1, ahead };
  };
  // One slot of an alternation: every branch one item, told apart by its first token (leaves) or tried in the disjunction's order.
  const items = (s: Step): Item[] | null => {
    if (s.t !== 'alt') { const x = item(s, null); return x && [x]; }
    const order = s.branches.map((_, i) => i);
    if (s.lead !== undefined) order.unshift(...order.splice(s.lead, 1));
    const out: Item[] = [];
    for (const i of order) {
      const b = s.branches[i]!;
      if (b.length !== 1 || b[0]!.tag === undefined) return null;
      const x = item(b[0]!, s.or?.[i] ?? null);
      if (x === null || (s.or === undefined && !isLeaf(x.step)) || (s.clean !== undefined && !s.clean[i])) return null;
      out.push(x);
    }
    return out.every((x) => isLeaf(x.step)) || out.every((x) => !isLeaf(x.step)) ? out : null;
  };
  const seq = (ss: Step[]): Capture[] | null => {
    const out: Capture[] = [];
    for (const s of ss) {
      if (s.inh !== undefined || s.threadInit !== undefined) return null;
      if (ZERO.has(s.t)) { out.push({ c: 'test', step: s }); continue; }
      if (s.t === 'ctx') { const body = seq(s.steps); if (body === null) return null; out.push({ c: 'ctx', keep: s.keep, set: s.set, body }); continue; }
      if (s.t === 'sep') {
        const xs = s.elem.mark === undefined || !s.clean || s.accSep || open ? null : items({ ...s.elem, mark: undefined } as Step);
        if (xs === null || xs.some((x) => isLeaf(x.step))) return null;
        out.push({ c: 'list', at, mark: s.elem.mark!, delim: s.delim, items: xs });
        open = true;
        continue;
      }
      const xs = items(s);
      if (xs === null) return null;
      out.push({ c: 'one', at: open ? -1 : at, items: xs });
      at++;
    }
    return out;
  };
  return seq(steps);
}

/** Where a direct plan's parameter comes from: capture `at`'s value word, span start / end, tag or synthesized
 * attribute k; the list's start on the list stack; the first missing element (vAbsent: none). */
export type Source = { f: 'val' | 'off' | 'end' | 'tag'; at: number } | { f: 'syn'; at: number; k: number } | { f: 'list' } | { f: 'miss' };
export type DirectPlan = {
  caps: Capture[];
  /** The plan: (its sources in order, off, end) to the node's value. */
  fn: Fn; from: Source[];
  /** The list's element: its item's value (and tag) to the word pushed. `miss`: that word may be a missing value. */
  elem: { fn: Fn; from: Source[]; miss: boolean } | null;
  /** The node's synthesized attributes: a constant, or a capture's. */
  syn: ({ c: boolean } | { at: number; k: number })[];
};

// A slot index the arm's structure fixes: `at` slots past the arm's first (or the element's first), or an item
// that may be there: the slot when its tag is one of `tags`; a repetition's first marker; the marker after an element.
type Ix = { x: 'at'; el: boolean; at: number } | { x: 'if'; el: boolean; at: number; tags: number[] } | { x: 'none' } | { x: 'mark' } | { x: 'next' } | { x: 'bound' };
class Slots extends Error {}
const slots = (why: string): never => { throw new Slots(why); };
const v = (name: string): Expr => ({ k: 'var', name });

class Direct {
  private one = new Map<number, number[]>();   // capture -> the tags it may have
  private list: Extract<Capture, { c: 'list' }> | null = null;
  private used = new Map<string, Source>();
  private el = new Map<string, Source>();
  elem: DirectPlan['elem'] = null;
  private id: number; private own: (k: number) => Expr;
  constructor(caps: Capture[], first: number, id: number, own: (k: number) => Expr) {
    this.id = id; this.own = own;
    for (let i = 0; i < first; i++) this.one.set(i, [-1]);
    const walk = (cs: Capture[]): void => cs.forEach((c) => {
      if (c.c === 'ctx') walk(c.body);
      else if (c.c === 'one' && c.at >= 0) this.one.set(c.at, c.items.map((x) => x.tag));
      else if (c.c === 'list') this.list = c;
    });
    walk(caps);
  }
  private param(el: boolean, s: Exclude<Source, { f: 'list' }>): Expr {
    // (c<capture>_: apart from the names a slot plan gives its locals)
    const name = s.f === 'miss' ? 'c_miss' : `c${s.at}_${s.f}${s.f === 'syn' ? s.k : ''}`;
    (el ? this.el : this.used).set(name, s);
    return v(name);
  }
  private tags(el: boolean, at: number): number[] {
    if (el) return at === 0 ? this.list!.items.map((x) => x.tag) : slots('a list element of more than one slot');
    return this.one.get(at) ?? slots(`slot ${at} is no capture`);
  }
  private ix(e: Expr, env: Map<string, Ix>): Ix {
    if (e.k === 'var') return env.get(e.name) ?? slots(`the index ${e.name}`);
    if (e.k === 'bin' && e.op === 'add' && e.b.k === 'int') {
      const a = this.ix(e.a, env);
      if (a.x === 'at') return { ...a, at: a.at + e.b.v };
      if (a.x === 'mark' && e.b.v === 1) return { x: 'at', el: true, at: 0 };
      if (a.x === 'mark') return { x: 'next' };
    }
    if (e.k === 'call' && (e.fn === 'slotTop' || e.fn === 'slotRec')) return { x: 'bound' };
    if (e.k === 'call' && e.fn === 'slotAt') {
      const [i, , , t0, t1] = e.args, lo = (t0 as { v: number }).v, hi = (t1 as { v: number }).v;
      const a = this.ix(i!, env);
      if (a.x === 'next') return a;
      if (a.x !== 'at') return slots('a search from no fixed slot');
      if (!a.el && this.list?.at === a.at && lo === this.list.mark && hi === lo) return { x: 'mark' };
      const all = this.tags(a.el, a.at), tags = all.filter((t) => t >= lo && t <= hi);
      return tags.length === 0 ? { x: 'none' } : tags.length === all.length ? a : { x: 'if', el: a.el, at: a.at, tags };
    }
    return slots(`the index ${e.k === 'call' ? e.fn : e.k}`);
  }
  private at(e: Expr, env: Map<string, Ix>): { el: boolean; at: number } {
    const a = this.ix(e, env);
    if (a.x !== 'at' && a.x !== 'if') return slots('a read of no slot');
    this.tags(a.el, a.at);
    return a;
  }
  /** e over the parameters. */
  private ex(e: Expr, env: Map<string, Ix>): Expr {
    if (e.k === 'call') {
      const read = (f: 'val' | 'off' | 'end', i: Expr): Expr => { const a = this.at(i, env); return this.param(a.el, { f, at: a.at }); };
      switch (e.fn) {
        case 'slotVal': return read('val', e.args[0]!);
        case 'slotOff': return read('off', e.args[0]!);
        case 'slotEnd': return read('end', e.args[0]!);
        case 'slotSyn': { const a = this.at(e.args[1]!, env); return this.param(a.el, { f: 'syn', at: a.at, k: (e.args[0] as { v: number }).v }); }
        case 'selfSyn': return this.own((e.args[0] as { v: number }).v);
      }
      if (/^(slot|named|inh|alt|top)/.test(e.fn)) return slots(e.fn);
    }
    if (e.k === 'var' && env.has(e.name)) return slots(`the index ${e.name} as a value`);
    return mapExpr(e, (x) => this.ex(x, env));
  }
  /** A test the captures decide, or its form over them. `not`: what an index is where the test fails. */
  private cond(c: Expr, env: Map<string, Ix>): { s: boolean } | { c: Expr; tag?: { el: boolean; at: number; tags: number[] } } {
    if (c.k === 'bin' && c.op === 'ge' && c.a.k === 'var' && c.b.k === 'int' && c.b.v === 0 && env.has(c.a.name)) {
      const a = env.get(c.a.name)!;
      if (a.x === 'at') return { s: true };
      if (a.x === 'none') return { s: false };
      if (a.x !== 'if') return slots('a test of a bound');
      const g = this.param(a.el, { f: 'tag', at: a.at });
      return { c: a.tags.map((t): Expr => ({ k: 'bin', op: 'eq', a: g, b: { k: 'int', v: t } })).reduce((p, q) => ({ k: 'bin', op: 'or', a: p, b: q })), tag: a };
    }
    return { c: this.ex(c, env) };
  }
  private narrowed<T>(t: { el: boolean; at: number } | undefined, tags: number[], f: () => T): T {
    if (t === undefined) return f();
    if (t.el) { const was = this.list!; this.list = { ...was, items: was.items.filter((x) => tags.includes(x.tag)) }; try { return f(); } finally { this.list = was; } }
    const was = this.one.get(t.at)!; this.one.set(t.at, tags); try { return f(); } finally { this.one.set(t.at, was); }
  }
  body(ss: Stmt[], env: Map<string, Ix>): Stmt[] {
    const out: Stmt[] = [];
    for (const s of ss) {
      switch (s.k) {
        case 'let': {
          if (s.ty === 'idx' || (s.ty === 'int' && s.init.k === 'call' && s.init.fn === 'slotAt') || (s.ty === 'int' && this.isIx(s.init, env))) { env.set(s.name, this.ix(s.init, env)); break; }
          out.push({ ...s, init: this.ex(s.init, env) });
          break;
        }
        case 'set': out.push({ ...s, e: this.ex(s.e, env) }); break;
        case 'vPush': out.push({ ...s, e: this.ex(s.e, env) }); break;
        case 'run': out.push({ ...s, call: this.ex(s.call, env) as Expr & { k: 'call' } }); break;
        case 'return': out.push({ ...s, es: s.es.map((e) => this.ex(e, env)) }); break;
        case 'switch': { const on = this.ex(s.on, env); out.push({ k: 'switch', on, cases: s.cases.map((c) => ({ v: c.v, body: this.body(c.body, new Map(env)) })), else: this.body(s.else, new Map(env)) }); break; }
        case 'if': {
          const c = this.cond(s.c, env);
          if ('s' in c) { out.push(...this.body((c.s ? s.then : s.else) ?? [], env)); break; }
          const all = c.tag && this.tags(c.tag.el, c.tag.at);
          const then = this.narrowed(c.tag, c.tag?.tags ?? [], () => this.body(s.then, new Map(env)));
          const els = s.else && this.narrowed(c.tag, (all ?? []).filter((t) => !c.tag!.tags.includes(t)), () => this.body(s.else!, new Map(env)));
          out.push({ k: 'if', c: c.c, then, ...(els?.length ? { else: els } : {}) });
          break;
        }
        case 'while': this.loop(s, env, out); break;
        default: slots(`a ${s.k} statement`);
      }
    }
    return out;
  }
  private isIx(e: Expr, env: Map<string, Ix>): boolean {
    if (e.k === 'var') return env.has(e.name);
    return e.k === 'bin' && e.op === 'add' && e.b.k === 'int' && this.isIx(e.a, env);
  }
  /** The loop of a `map` over the captured list (shape-plan.ts iterations): its body, for one element, is the
   * element's plan; here the list is the one the captures pushed. */
  private loop(s: Extract<Stmt, { k: 'while' }>, env: Map<string, Ix>, out: Stmt[]): void {
    const m = s.c.k === 'bin' && s.c.op === 'ge' && s.c.a.k === 'var' ? s.c.a.name : '';
    if (env.get(m)?.x !== 'mark' || this.elem !== null) return slots('a loop over no captured list');
    const open = out.pop(), push = s.body[s.body.length - 2], step = s.body[s.body.length - 1];
    if (open?.k !== 'let' || open.init.k !== 'vNewList' || push?.k !== 'vPush' || push.list !== open.name || step?.k !== 'set' || step.name !== m) return slots('a loop that is no map');
    const inner = new Map(env);
    // The element's bounds are its own capture: the statement that sets them reads only indices.
    const head = s.body.slice(0, -2).filter((x) => !(x.k === 'if' && x.then.length === 1 && x.then[0]!.k === 'set' && s.body.some((y) => y.k === 'let' && y.ty === 'idx' && y.name === (x.then[0] as { name: string }).name)));
    const body = [...this.body(head, inner), { k: 'return', es: [this.ex(push.e, inner)] } as Stmt];
    const miss = JSON.stringify(body).includes('"vNeed"');
    this.elem = { fn: fnOf(`direct_elem${this.id}`, this.el, body, []), from: [...this.el.values()], miss };
    if (miss) out.push({ k: 'let', name: '_ms', ty: 'val_any', init: { k: 'vNeed', e: this.param(false, { f: 'miss' }) } });
    // the list the plan would open is the parameter: it keeps the local's name
    this.used.set(open.name, { f: 'list' });
  }
  sources(): Map<string, Source> { return this.used; }
  synParam(at: number, k: number): Expr { return this.param(false, { f: 'syn', at, k }); }
}
const TY: Record<Source['f'], Param['ty']> = { val: 'val_any', off: 'pos', end: 'pos', tag: 'int', syn: 'val_any', list: 'vals_any', miss: 'val_any' };
const fnOf = (name: string, from: Map<string, Source>, body: Stmt[], more: Param[]): Fn => ({
  name, doc: '', params: [...[...from].map(([n, s]): Param => ({ name: n, ty: TY[s.f] })), ...more], ret: ['val_any'], body, method: true,
  // a match over texts (an operator's) is large: out of line, the rest where it is read
  ...(JSON.stringify(body).includes('"switch"') ? {} : { inline: true }),
});
/** e with f applied to each expression directly inside it. */
function mapExpr(e: Expr, f: (x: Expr) => Expr): Expr {
  const o = { ...e } as Record<string, unknown>;
  for (const [k, x] of Object.entries(o)) {
    if (Array.isArray(x)) o[k] = x.map((y) => (y && typeof y === 'object' ? ('k' in y ? f(y as Expr) : 'e' in y ? { ...y, e: f((y as { e: Expr }).e) } : y) : y));
    else if (x && typeof x === 'object' && 'k' in x) o[k] = f(x as Expr);
  }
  return o as Expr;
}

/** The direct plan of engine arm `id` over `caps`, whose children before them (`first`: a led's left operand) are
 * captures too; `plan`, `syn`: its slot plan and synthesized attributes' (null: the default). null: it needs its slots. */
export function directPlan(id: number, caps: Capture[] | null, first: number, plan: Fn, syn: { fn: Fn | null; dflt: unknown }[]): DirectPlan | null {
  if (caps === null) return null;
  try {
    const d = new Direct(caps, first, id, (k) => own(k));
    const arm = (): Map<string, Ix> => new Map([['b', { x: 'at', el: false, at: 0 }]]);
    const syns = syn.map((a): DirectPlan['syn'][number] => {
      if (a.fn === null) return typeof a.dflt === 'boolean' ? { c: a.dflt } : slots('an attribute that is no bool');
      const s = new Direct(caps, first, id, () => slots('an attribute of an attribute')), b = s.body(a.fn.body, arm()), r = b[0];
      const e = b.length === 1 && r!.k === 'return' ? r!.es[0]! : slots('a computed attribute');
      if (e.k === 'vConst' && typeof e.v === 'boolean') return { c: e.v };
      const src = e.k === 'var' ? s.sources().get(e.name) : undefined;
      return src?.f === 'syn' ? { at: src.at, k: src.k } : slots('a computed attribute');
    });
    const own = (k: number): Expr => { const a = syns[k]!; return 'c' in a ? { k: 'vConst', v: a.c } : d.synParam(a.at, a.k); };
    const body = d.body(plan.body, arm());
    return { caps, fn: fnOf(`direct${id}`, d.sources(), body, [{ name: 'off', ty: 'pos' }, { name: 'end', ty: 'pos' }]), from: [...d.sources().values()], elem: d.elem, syn: syns };
  } catch (e) {
    if (e instanceof Slots) return null;
    throw e;
  }
}
