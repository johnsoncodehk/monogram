// WHAT A RULE'S PARSE READS beside the kinds and literals of its own tokens, computed from the plan: what a result that is
// kept (a reuse row, a memo entry) depends on, so what the condition for using it again has to hold.
//
// Named in the tables below, so that a new one does not compile until it is named: every step kind and each of its fields,
// every field of a rule, and every field of the entries a Pratt rule lists (its operators, brackets, capped and cut arms). A
// step the table does not know (a plan built by hand) makes the rule `unknown`, never silently nothing. Where the tables stop:
// a field named as read nowhere is believed, and the plan's own tables (Guard, Dispatch, Commit, AltGroup, ParserIR's fields
// beside the rules) are not walked: they choose arms by the tests the arms' own steps make. The sets are the least fixed
// point over the calls: a callee's reads are its caller's, less what the way to the call fixes.
//
// Two places. BEFORE: what the parse before the rule's first token left (the context word, a register, the break before that
// token). INSIDE: what lies in the rule's own tokens but is not their kind or literal. A callee's read of what stands before
// it (`line`, `gap`, `flag`, `node`) is INSIDE its caller once the caller has taken a token; the parser's own state (the word,
// the goal, a register, the demands, the levels) is BEFORE wherever it is read.
// How far a parse reads past its END is not here: it has no bound a grammar could state (docs/CORRECTNESS.md, "How far a kept
// tree looks"), so a parse records it (a row's `ext`).
import type { ArmForm } from './assign-targets.ts';
import { ctxSetBits, ctxWordBits, type NudRef, type ParserIR, type PrattRule, type RdRule, type RuleIR, type Step } from './parser-ir.ts';

/** word: the context word (which bits: Reads.word). goal: the goal word. name: the element-name register. demands: the log of
 *  re-read slashes and regions. power: the binding power asked for. levels: the levels left of the nesting limit. line, gap,
 *  flag: the break, the space and the comment marks before a token. node: the form of a node just made (whether it is a target, which target contexts it passes: a
 *  constant of the arm that made it, or taken from its children's forms; it reads no text and no word but the arm's tests). text: a token's own
 *  characters. source: characters read from the source. again: tokens read a second time (a re-bind's operand, cut short; a
 *  demand operator's left operand, by its twin). */
export type Input = Before | Inside | 'unknown';
/** What can lie before the first token, and what inside a rule's own tokens. */
export type Before = 'word' | 'goal' | 'name' | 'demands' | 'power' | 'levels' | Place;
export type Inside = 'text' | 'source' | 'again' | Place;
type Place = 'line' | 'gap' | 'flag' | 'node';
/** Each input with the way the rule comes to it (the shortest found first), for the message that names it. */
export type Reads = { before: Map<Input, string>; inside: Map<Input, string>; word: number };
export type ReadsPlan = Pick<ParserIR, 'rules' | 'lookaheads' | 'ctxWords' | 'gtComps' | 'slash' | 'tpl' | 'assignTargets'>;

// Where a step stands: whether a token was taken on every way to it, the word bits that are fixed there (a `ctx` body on the way set
// them, or no step of the plan sets them: such a parameter has one value for the whole parse), whether it
// is in a container's body whose `open` ran, and whether its arm began here (in a body inside an arm the arm's accumulator, and the
// form of the child before, are the outside's).
type Mode = { first: boolean; fixed: number; inMk: boolean; opened: boolean; arm: boolean };
type Call = { rule: string; mode: Mode; via: string };
type Scan = {
  P: ReadsPlan; via: string;
  read(x: Input, m: Mode): void; word(mask: number, m: Mode): void; call(rule: string, m: Mode): void;
  lit(text: string, m: Mode): void; list(steps: readonly Step[], m: Mode): Mode;
};
const taken = (m: Mode): Mode => (m.first ? { ...m, first: false } : m);
const hole = (c: Scan, rule: string, m: Mode): void => c.call(rule, { ...taken(m), fixed: m.fixed | (c.P.tpl?.holeCtx ? ~c.P.tpl.holeCtx.keep : 0) });
/** A body that may run no time, or again after itself. */
const loop = (c: Scan, steps: readonly Step[], m: Mode): Mode => { c.list(steps, m); c.list(steps, taken(m)); return m; };

const childForm = (s: { acc?: number; dfix?: string }, m: Mode, c: Scan): void => { if (s.acc !== undefined || s.dfix !== undefined) c.read('node', m.arm ? taken(m) : { ...m, first: true }); };
// (the arm's own accumulator, which the form of a child, `acc`, reads: its arm's own matter, a body's inside one not)
const armSep = (s: { accSep?: true }, m: Mode, c: Scan): void => { if (s.accSep && !m.arm) c.read('node', { ...m, first: true }); };

// Each step kind: what it reads, and where the step after it stands.
const STEP_READS: { [T in Step['t']]: (s: Extract<Step, { t: T }>, m: Mode, c: Scan) => Mode } = {
  lit: (s, m, c) => { c.lit(s.value, m); armSep(s, m, c); return taken(m); },
  altlit: (s, m, c) => { for (const o of s.opts) c.lit(o.value, m); return taken(m); },
  tok: (s, m, c) => { c.lit(s.name, m); if (s.hole !== undefined) hole(c, s.hole, m); return taken(m); },
  rule: (s, m, c) => { c.call(s.name, m); childForm(s, m, c); return taken(m); },
  ruleBp: (s, m, c) => { c.call(s.name, m); childForm(s, m, c); return taken(m); },
  star: (s, m, c) => loop(c, [s.step], m),
  opt: (s, m, c) => { c.list(s.steps, m); return m; },
  sep: (s, m, c) => { c.lit(s.delim, taken(m)); armSep(s, m, c); return loop(c, [s.elem], m); },
  seq: (s, m, c) => c.list(s.steps, m),
  alt: (s, m, c) => { const ends = s.branches.map((b) => c.list(b, m)); return ends.length > 0 && ends.every((e) => !e.first) ? taken(m) : m; },
  ctx: (s, m, c) => ({ ...c.list(s.steps, { ...m, fixed: m.fixed | ~s.keep }), fixed: m.fixed }),
  // (a container puts its name in the register before it tests it, and puts the outer one back)
  mk: (s, m, c) => ({ ...c.list(s.steps, { ...m, inMk: true, opened: false }), inMk: m.inMk, opened: m.opened }),
  mkTest: (s, m, c) => {
    if (s.op === 'open' && m.inMk) return { ...m, opened: true };
    if (!m.opened) c.read('name', m);
    if (s.op !== 'open') c.read('text', taken(m));
    return m;
  },
  // Zero-width: the body's reads are the step's, its tokens are not taken.
  look: (s, m, c) => { c.list(c.P.lookaheads[s.id] ?? [], m); return m; },
  cut: (s, m, c) => { c.list(s.ahead, m); return m; },
  ahead: (_, m) => m,
  aheadCtx: (_, m, c) => { c.word(ctxWordBits(c.P), m); return m; },
  when: (s, m, c) => { if (s.goal) c.read('goal', m); else c.word(s.mask, m); return m; },
  sameLine: (s, m, c) => { c.read(s.flag ? 'flag' : 'line', m); return m; },
  adjacent: (_, m, c) => { c.read('gap', m); return m; },
  assignTarget: (_, m, c) => { c.read('node', m.arm ? m : { ...m, first: true }); return m; },
  follow: (_, m) => m,
  // (a shared start's end: a note of the run itself, for whether the led after this one is tried. Skipped, it would have failed as this one
  // did, by the same steps from the same state; a note that is too far on only has it tried: candmemo.algo.ts cfmRetry)
  passed: (_, m) => m,
  // (both ask lgSig, which guesses a signature from the source: text-reads.ts names the engine's function, this the step that calls it)
  recode: (_, m, c) => { c.read('demands', m); c.read('source', m); return m; },
  retag: (_, m, c) => { c.read('demands', m); c.read('source', m); return m; },
};

// Each field of a step: `read` by the entry of its kind above, or not a thing its parse depends on (a name, a plan of how the
// step is printed or guarded; `lv`: every rule reads the levels).
type Common = Exclude<keyof Step, 't'>;
type StepFields = { [T in Step['t']]: { [F in Exclude<keyof Extract<Step, { t: T }>, Common | 't'>]-?: 'read' | 'not' } } & { every: { [F in Common]-?: 'not' } };
const BODY = { guard: 'not', clean: 'not', leaves: 'not', share: 'not' } as const;
export const STEP_FIELDS: StepFields = {
  every: { field: 'not', src: 'not', tag: 'not', mark: 'not', rec: 'not', won: 'not', none: 'not', fmemo: 'not', inh: 'not', threadInit: 'not', thread: 'not' },
  lit: { value: 'read', ttype: 'not', accSep: 'read' }, altlit: { opts: 'read' }, tok: { name: 'read', hole: 'read', tpl: 'not', lv: 'not' },
  rule: { name: 'read', acc: 'read', dfix: 'read', site: 'not', lv: 'not' }, ruleBp: { name: 'read', bp: 'not', acc: 'read', dfix: 'read', lv: 'not' },
  star: { step: 'read', empty: 'not', ...BODY }, opt: { steps: 'read', ...BODY }, sep: { elem: 'read', delim: 'read', accSep: 'read', ...BODY }, seq: { steps: 'read', share: 'not', some: 'not' },
  alt: { branches: 'read', branchNames: 'not', firsts: 'not', predictive: 'not', clean: 'not', lead: 'not', or: 'not', share: 'not', fmemos: 'not' },
  look: { id: 'read', is: 'not', pair: 'not' }, ahead: { set: 'not', is: 'not' }, aheadCtx: { set: 'read', is: 'not' }, cut: { test: 'not', ahead: 'read' },
  adjacent: {}, sameLine: { flag: 'read' }, assignTarget: { ctx: 'read', mask: 'read', since: 'not' }, ctx: { keep: 'read', set: 'not', steps: 'read', share: 'not' }, when: { mask: 'read', val: 'not', goal: 'read' },
  mk: { steps: 'read', close: 'not' }, mkTest: { op: 'read' }, follow: { open: 'not', close: 'not', set: 'not' }, passed: {},
  recode: { text: 'read', open: 'read', close: 'read' }, retag: { open: 'read', sig: 'read' },
};

// Each field of a rule: the steps and operators in it and what it reads itself; null: it reads nothing the parse did not
// already read (names, forms the builder is given, how the arms are reached: a guard or a dispatch tests what its arm's own first steps test).
type Fields<R> = { [F in keyof Required<R>]: ((r: R, m: Mode, c: Scan) => void) | null };
const RD_READS: Fields<RdRule> = {
  alts: (r, m, c) => { const via = c.via; r.alts.forEach((a, i) => { c.via = `${via}.${r.altNames[i]}`; c.list(a, m); }); c.via = via; },
  kind: null, name: null, altNames: null, altFirst: null, emptyAlt: null, predictive: null, altGuard: null, altDispatch: null, altCommit: null, shares: null,
  altForm: (r, m, c) => forms(r.altForm, m, c), twinOf: null, clean: null, pick: null, pickArms: null,
};
// The entries a Pratt rule lists, field by field. A left operand's form can refuse an operator, or go into its node's.
type Entry = 'prefix' | 'binary' | 'postfix' | 'leds' | 'nudCapped';
// (every field any member of a union has)
type Wide<U> = { [K in U extends unknown ? keyof U : never]?: string | number };
const each = <E extends object>(t: Fields<E>, es: readonly E[], m: Mode, c: Scan): void => { for (const e of es) for (const f of Object.keys(t) as (keyof E)[]) t[f]?.(e, m, c); };
const node = <E>(on: (e: E) => unknown) => (e: E, m: Mode, c: Scan): void => { if (on(e)) c.read('node', taken(m)); };
const power = (_: unknown, m: Mode, c: Scan): void => c.read('power', m);
export const ENTRY_READS: { [F in Entry]: Fields<PrattRule[F][number]> } & { nudOrder: Fields<Wide<NudRef>> } = {
  prefix: { op: (p, m, c) => c.lit(p.op, m), rbp: null, requireAssignTarget: node((p) => p.requireAssignTarget), form: null, when: (p, m, c) => { if (p.when) c.word(p.when.mask, m); }, cap: (p, m, c) => { if (p.cap !== undefined) power(p, m, c); } },
  binary: {
    op: (b, m, c) => c.lit(b.op, taken(m)), lbp: power, rbp: null, skipped: null,
    requireAssignTarget: node((b) => b.requireAssignTarget), noUnaryLhs: node((b) => b.noUnaryLhs), operandsAt: node((b) => b.operandsAt),
    assignTargetCtx: node((b) => b.assignTargetCtx), needCtx: node((b) => b.needCtx), accLeft: node((b) => b.accLeft),
  },
  postfix: { op: (p, m, c) => c.lit(p.op, taken(m)), lbp: power, requireAssignTarget: node((p) => p.requireAssignTarget) },
  leds: { first: null, steps: (b, m, c) => { c.list(b.steps, m); } },
  nudCapped: { steps: (s, m, c) => { c.list(s.steps, m); }, capBp: power },
  // (the arms themselves are the lists above)
  nudOrder: { kind: null, index: null, capBp: (a, m, c) => { if (a.capBp !== undefined) power(a, m, c); } },
};
// (run: the arm's own steps once more)
const CUT_READS: Fields<NonNullable<PrattRule['nudCut']>[number]> = { arm: null, keys: null, run: null };
const BIN_FORM: Fields<NonNullable<PrattRule['binForm']>> = { leaf: null, accLeft: node((b) => b.accLeft) };
// An arm's form: a constant, or made from its children's.
const forms = (fs: readonly ArmForm[] | undefined, m: Mode, c: Scan): void => { if (fs?.some((f) => f.k !== 'const')) c.read('node', taken(m)); };
const PRATT_READS: Fields<PrattRule> = {
  nudToks: (r, m, c) => { for (const k of r.nudToks) c.lit(k, m); },
  nudBrackets: (r, m, c) => each(ENTRY_READS.leds, r.nudBrackets, m, c),
  nudSeqs: (r, m, c) => { for (const s of r.nudSeqs) c.list(s, m); },
  nudCapped: (r, m, c) => each(ENTRY_READS.nudCapped, r.nudCapped, m, c),
  nudOrder: (r, m, c) => each(ENTRY_READS.nudOrder, r.nudOrder, m, c),
  nudCut: (r, m, c) => each(CUT_READS, r.nudCut ?? [], m, c),
  prefix: (r, m, c) => each(ENTRY_READS.prefix, r.prefix, m, c),
  binary: (r, m, c) => each(ENTRY_READS.binary, r.binary, m, c),
  postfix: (r, m, c) => each(ENTRY_READS.postfix, r.postfix, m, c),
  postfixSameLine: (r, m, c) => { if (r.postfixSameLine && r.postfix.length) c.read('line', taken(m)); },
  leds: (r, m, c) => { const via = c.via; r.leds.forEach((b, i) => { c.via = `${via}.${r.ledNames[i]}`; each(ENTRY_READS.leds, [b], taken(m), c); }); c.via = via; },
  ledLbp: (r, m, c) => { if (r.ledLbp.some((l) => l !== null)) c.read('power', m); },
  ledSameLine: (r, m, c) => { if (r.ledSameLine.includes(true)) c.read('line', taken(m)); },
  ledNotLeftLeaf: (r, m, c) => { if (r.ledNotLeftLeaf.some((l) => l !== null)) c.read('text', taken(m)); },
  ledWhen: (r, m, c) => { for (const w of r.ledWhen) if (w) c.word(w.mask, m); },
  ledRebind: (r, m, c) => { if (r.ledRebind.some((x) => x !== null)) c.read('again', taken(m)); },
  postfixToks: (r, m, c) => { for (const k of r.postfixToks) c.lit(k, taken(m)); },
  nudTplHole: (r, m, c) => { if (r.nudTplHole !== undefined) hole(c, r.nudTplHole, r.nudTplCtx ? { ...m, fixed: m.fixed | ~r.nudTplCtx.keep } : m); },
  nudTplCooked: (r, m, c) => { if (r.nudTplCooked !== undefined) c.read('source', taken(m)); },
  postfixTplHole: (r, m, c) => { if (r.postfixTplHole !== undefined) hole(c, r.postfixTplHole, m); },
  nudForm: (r, m, c) => forms(r.nudForm, m, c),
  binForm: (r, m, c) => { if (r.binForm) each(BIN_FORM, [r.binForm], m, c); },
  ledAlike: null,   // (`passed`, above)
  kind: null, name: null, nudSeqGuard: null, nudBracketClosesTail: null, nudSeqClosesTail: null, nudBracketForm: null, nudSeqForm: null, nudBracketCapsFromTail: null,
  nudBracketClose: null, nudSeqCapsFromTail: null, nudSeqPredictive: null, nudNames: null, nudDispatch: null, nudCommit: null, nudCappedGuard: null,
  ledNames: null, ledLeftNames: null, ledAccessTail: null, ledForm: null, postfixTokForm: null, postForm: null, preLeaf: null, ledClosesTail: null,
  ledCapsFromTail: null, ledClean: null, postfixTokNames: null, opNames: null, lv: null, nudTplCtx: null,
};

const placed = (x: Input, m: Mode): 'before' | 'inside' => (x === 'text' || x === 'source' || x === 'again' || (!m.first && (x === 'line' || x === 'gap' || x === 'flag' || x === 'node')) ? 'inside' : 'before');
type Found = { me: Reads; to: Call[] };
const top = (P: ReadsPlan): Mode => ({ first: true, fixed: ~ctxSetBits(P), inMk: false, opened: false, arm: true });
// What `run` reads itself, and the rules it calls.
const scanner = (P: ReadsPlan) => {
  const composed = new Set(P.gtComps), slashes = new Set(P.slash ? [...P.slash.lits, P.slash.regex] : []);
  return (name: string, run: (c: Scan) => void): Found => {
    const me: Reads = { before: new Map([['levels', name]]), inside: new Map(), word: 0 }, to: Call[] = [];
    const c: Scan = {
      P, via: name,
      read: (x, m) => { const at: Map<Input, string> = me[placed(x, m)]; if (!at.has(x)) at.set(x, c.via); },
      word: (mask, m) => { const b = mask & ~m.fixed; if (b !== 0) { me.word |= b; c.read('word', m); } },
      call: (rule, mode) => { to.push({ rule, mode, via: c.via }); },
      lit: (text, m) => { if (slashes.has(text)) c.read('demands', m); if (composed.has(text)) c.read('gap', taken(m)); },
      list: (steps, m) => { for (const s of steps) { const f = STEP_READS[s.t] as ((s: Step, m: Mode, c: Scan) => Mode) | undefined; if (f === undefined) c.read('unknown', m); else m = f(s, m, c); } return m; },
    };
    run(c);
    return { me, to };
  };
};
// The called rules' reads put to the caller's; whether that added any.
const join = ({ me, to }: Found, out: ReadonlyMap<string, Reads>): boolean => {
  let more = false;
  for (const { rule, mode, via } of to) {
    const callee = out.get(rule);
    if (callee === undefined) { if (!me.before.has('unknown')) { me.before.set('unknown', `${via} > ${rule}`); more = true; } continue; }
    const bits = callee.word & ~mode.fixed;
    if ((me.word | bits) !== me.word) { me.word |= bits; more = true; }
    const add = (at: Map<Input, string>, x: Input, way: string): void => { if (!at.has(x)) { at.set(x, `${via} > ${way}`); more = true; } };
    for (const [x, way] of callee.inside) add(me.inside, x, way);
    // (the power is the call's own argument)
    for (const [x, way] of callee.before) if (x !== 'power' && !(x === 'word' && bits === 0) && !(x === 'name' && mode.opened)) add(me[placed(x, mode)], x, way);
  }
  return more;
};

/** What each rule of the plan reads. (`levels` is every rule's: any call can meet the nesting limit.) */
export function readsOf(P: ReadsPlan): Map<string, Reads> {
  const scan = scanner(P), found = new Map<string, Found>(), TOP = top(P);
  // On demand (parser-ir.ts DemandIR) an operator's left operand is parsed again by a twin: a rule's twins are read as its own
  // arms, and the twins' rd rules are rules here.
  const D = P.assignTargets?.demand;
  for (const r of [...P.rules, ...(D?.rd ?? [])]) found.set(r.name, scan(r.name, (c) => {
    const run = <R extends RuleIR>(r: R, fields: Fields<R>): void => { for (const f of Object.keys(fields) as (keyof R)[]) fields[f]?.(r, TOP, c); };
    if (r.kind === 'rd') run(r, RD_READS); else run(r, PRATT_READS);
    for (const t of D?.twins ?? []) if (t.rule === r.name) { c.via = `${r.name}.${t.arm} (twin)`; c.list(t.steps, TOP); forms([t.form], TOP, c); }
    for (const o of D?.ops ?? []) if (o.rule === r.name) { c.via = `${r.name}.${o.op}`; c.read('again', taken(TOP)); }
  }));
  const out = new Map([...found].map(([name, f]) => [name, f.me]));
  for (let more = true; more;) { more = false; for (const f of found.values()) if (join(f, out)) more = true; }
  return out;
}

/** Steps that run as one: a call of a rule, an arm, or (`inner`) a body inside an arm. */
export type Body = { name: string; steps: readonly Step[]; inner?: true };
/** What a body reads, from what the rules do (readsOf). A rule reads more than a body of it: the binding power, for one, is read
 *  by a Pratt rule's loops and guards, never by a step. */
export function readsOfBody(P: ReadsPlan, rules: ReadonlyMap<string, Reads>, b: Body): Reads {
  const f = scanner(P)(b.name, (c) => { c.list(b.steps, { ...top(P), arm: b.inner !== true }); });
  join(f, rules);
  return f.me;
}
