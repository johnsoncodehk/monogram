// planShape: a shape (src/shape/shape2-eval.ts `defineShape`) compiled against the portable engine's IR
// (src/ir/parser-ir.ts) into what a printer needs to emit a parser that builds the shape's values
// DIRECTLY, in the one parse, with no CST: per (rule, engine arm) a CONSTRUCT plan (an algo-ir Fn,
// src/ir/algo-ir.ts "Shape values") that runs where the engine accepts that arm (RuleLowering.accept /
// cand / commit, PrattLowering's nud / led / operator sites) in place of the CST builder's node, and
// the shape form of the IR's steps that leaves on the child stack what the plans read.
//
// What a construct plan reads. When arm i is accepted, its children are the child stack's slots b..n
// (n: the height). Each slot carries a TAG: the number of the grammar node that left it, within its
// arm (numberArm: every token / literal / rule reference / literal alternation of the arm, in
// preorder; an even tag is a NAMED child, an odd one an unnamed leaf), set by the step that left it
// (Step.tag; -1 on anything else). A repetition the plan iterates (map / fold) has its body's steps
// marked (Step.mark): each iteration's slots are preceded by a zero-width MARKER slot (tag -2 - m).
// So the plan finds a child by its tag, an inline alternation's branch by the tag range of the
// branch's nodes, and an iteration between two markers: no matching, no backtracking, no CST.
// Positional children are read by position instead: a Pratt rule's operator forms (left / op /
// right, op / operand, operand / op), a led's left operand (slot b), a NUD token arm's token.
//
// Engine arms against grammar arms (the names a shape is written in, src/grammar/grammar-names.ts): an rd
// rule's engine alternative i IS grammar alternative i (RdRule.altNames). A Pratt / left-recursive
// rule's NUD arm i, led i and postfix token i are each one grammar arm (nudNames / ledNames /
// postfixTokNames); every `prefix` / `$ op $` / `$ postfix` grammar alternative is ONE engine path
// per form, and grammar-names gives each form ONE arm name (opNames): one to one again. A NUD or
// postfix token arm whose token is a template token runs as two engine paths (the plain token, the
// interpolated template) for the same arm. A shared step (ParserIR.shared) is printed once for
// every site, so it cannot carry each site's tags: the shape form prints each site in place
// (`share` dropped); passing the site's tag base to the shared function is the end state's answer.
//
// ATTRIBUTES (S2). A synthesized attribute is computed at the accept site, beside the value (it
// reads the arm's own children's synthesized attributes and leaves), and kept per slot.
// An inherited SCALAR attribute reaches a node in one of two ways, and the plan uses each:
// - an rd rule's node is built inside the call its parent makes, so the attribute is CONTEXT the
//   call sets (Step.inh: the parent arm's equation for that child, a constant or a copy of its own
//   attribute, else the default; restored after the call), and a threaded repetition sets the
//   threaded state around each element's calls and computes the next state after each iteration
//   (Step.threadInit / Step.thread, over the iteration's slots between its markers);
// - VARIANTS: a Pratt rule's node can become the LEFT operand of an operator seen after it was
//   built, and the left takes that operator's equation for `left` (or the default), not the
//   context its call had (`a.b.c`: tsc / ESTree `chainTop` is false for `a.b`). So a Pratt arm
//   whose value reads an inherited (bool) attribute is built under BOTH values (what does not
//   depend on it is computed once and shared), and every READER of the node picks the variant by
//   the value it gives the child (its equation, else the default): the led its left, an rd parent
//   its child, parse() the root. Nothing is rebuilt and no children are kept.
// S3: an attribute a Pratt arm reads only in its top layer is READER-APPLIED (topForm: no
// variants), and one a Pratt rule's arms copy into children (a spine: ESTree `pattern`) is CONTEXT
// with RE-PARSE ON DEMAND (Restart). Not yet compiled (an arm needing one is MISSING,
// `unsupported`, which fails only where it is read, as an unmapped arm does): a nodes attribute, a
// template's parts, a Pratt arm reading two variant attributes or handing one down, an inherited
// equation at a call site that reads more than a constant or a copy.
import { ZERO_WIDTH_MARKERS } from '../grammar/grammar-utils.ts';
import type { Expr, Fn, Stmt } from '../ir/algo-ir.ts';
import { altShares, groupSteps, shapeShares, type ParserIR, type PrattRule, type RdRule, type RuleIR, type ShapeInhVal, type Step } from '../ir/parser-ir.ts';
import type { RuleExpr } from '../grammar/types.ts';
import { cardOf, slotIn, type ArmInfo, type ScopeInfo, type Shape, type Slot, type TemplateView } from './shape2-eval.ts';
import { recordKey } from './shape-types.ts';
import { slotFaults, type Claim, type SlotArm } from './slot-proof.ts';
import { captureSteps, directPlan, emptyRules, type ArmPlan, type DirectPlan } from './direct-plan.ts';
import { kindFields, kindsOf, nodeKeysOf, type CookFn, type InhEq, type Scalar, type ScalarType, type Term, type ThreadEq } from './shape2-schema.ts';

/** One engine arm: the rule, the engine's key for it, the grammar arm (null: none maps it). */
export type EngineArm = { id: number; rule: string; key: string; arm: string };
export type ShapePlan = {
  arms: EngineArm[];
  /** The id of the engine arm `key` of `rule` (see armKeys). */
  armId(rule: string, key: string): number;
  /** The arm that builds a template with holes (rule `$template`: one per hole rule and shape of it) where a Pratt rule's
   * NUD or postfix arm (the key) is one; a step's is Step.tpl. A template none of whose readers wants its node has none. */
  nudTemplates: Map<number, number>;
  /** The construct plans (`construct<id>`), and the extern functions they call. */
  fns: Fn[];
  /** The IR whose building steps are the shape form (tagged, marked, unshared; no reuse). */
  ir: ParserIR;
  /** The cooking functions the plans call. */
  cooks: CookFn[];
  /** Per engine arm: the records its plans read (slotRec's k, ascending): the rule function notes
   * the child stack's length after the step carrying Step.rec = k and publishes them where it
   * accepts the arm. */
  recs: number[][];
  /** Arms compiled to a missing value, with the reason. */
  unsupported: Map<number, string>;
  /** The synthesized attributes (index k): per engine arm the function computing it at the
   * arm's accept site (`syn<k>_<id>`), null where the arm takes the default. */
  syn: { name: string; type: ScalarType; dflt: Scalar | undefined; fns: (string | null)[]; slotRead: boolean }[];
  /** The inherited scalar attributes an rd rule reads (index k: the context the engine sets at
   * each call of such a rule, Step.inh), with their defaults. */
  inh: { name: string; dflt: Scalar }[];
  /** Per engine arm: the bit (in its rule's variant attributes) of the one inherited attribute
   * its value is built under both values of (a Pratt arm: see VARIANTS), else -1; and whether
   * that attribute's default is true (the value a reader without an equation takes). */
  variantBit: number[];
  variantDefault: boolean[];
  /** Per engine arm: the function applying its READER-APPLIED TOP layer (topForm) to its value
   * (`top<id>(x, off, end)`: the layer's node, applied where the arm's kept condition under the
   * attribute = true holds, topBit), else null; and whether the attribute's default is true (an observer of the
   * arm's accept sees the default reading). */
  tops: (string | null)[];
  topDefault: boolean[];
  /** The Pratt rules that re-parse a left operand on demand (Restart). */
  restarts: Restart[];
  /** The arms whose plan can take its children from the engine's locals (direct-plan.ts), by arm id; a group of arms that begin alike by its first arm's. */
  direct: Map<number, DirectPlan>;
  /** The rules that may match no token (direct-plan.ts emptyRules). */
  emptyRules: Set<string>;
  /** Slot-leaving steps with a grammar tag, and those that write it (a plan reads it); the marked items that may take no token. */
  tagStats: { sites: number; tagged: number; none: number };
  /** How the plans' slot reads are compiled (FUSED positions; counted per compiled read site). */
  reads: ReadStats;
  /** Child reads checked for a missing value (kept) and those whose rule builds none (dropped). */
  needs: { kept: number; dropped: number };
  /** Per node kind (a record: its recordKey), the fields some construct site may give a MISSING
   * value (a node built with one is missing itself); every other field's value is never missing:
   * a child read through vNeed, a need dropped because its rule builds no missing value, a
   * constant, a text, a list, or a node built of such values. */
  mayMiss: Map<string, Set<string>>;
  /** The keys a node holds its kind and span under, before its fields (ShapeSpec.node): one flat
   * object per node. */
  nodeKeys: { kind: string; start: string; end: string };
};

/** RE-PARSE ON DEMAND for a Pratt rule's spine attribute k (see planShape): per engine arm whether
 * it is a SPINE arm (it reads the attribute or copies it into a child: the trigger's "the left
 * depends on it"; M5's `form & formPass(i)` is the exact form of the same test); the value the
 * binary operator gives its left (a constant, or the function `fn(b, off, end)` over the operator
 * slot just pushed at b + 1); per led its left's value; the context the binary operator's right
 * operand and the prefix operator's operand are called with. */
export type Restart = {
  rule: string; k: number; spine: boolean[];
  bin: { c: Scalar } | { fn: string }; leds: Scalar[]; right: ShapeInhVal; operand: ShapeInhVal;
};

/** The engine's key for each accept site of a rule: rd `alt<i>`; Pratt `nud<i>`, `led<i>`,
 * `post<i>` (postfix token i), `bin`, `postop`. */
export function armKeys(r: RuleIR): { key: string; arm: string }[] {
  if (r.kind === 'rd') return r.alts.map((_, i) => ({ key: `alt${i}`, arm: r.altNames[i]! }));
  const out: { key: string; arm: string }[] = [];
  r.nudOrder.forEach((_, i) => out.push({ key: `nud${i}`, arm: r.nudNames[i]! }));
  r.leds.forEach((_, i) => out.push({ key: `led${i}`, arm: r.ledNames[i]! }));
  r.postfixToks.forEach((_, i) => out.push({ key: `post${i}`, arm: r.postfixTokNames[i]! }));
  // The operator sites are printed for every Pratt rule; one without operator arms (a left-recursive
  // rule) never reaches them: no arm (NO_ARM), a plan that is never run.
  out.push({ key: 'bin', arm: r.opNames?.binary ?? NO_ARM }); out.push({ key: 'postop', arm: r.opNames?.postfix ?? NO_ARM });
  return out;
}

export const NO_ARM = '(no arm)';
class Unsupported extends Error {}
const no = (why: string): never => { throw new Unsupported(why); };

// ── Tags: the grammar nodes of one arm, numbered ──
type Numbering = { tagOf: Map<RuleExpr, number>; branchRange: Map<RuleExpr, [number, number][]>; nullableBranch: Set<RuleExpr> };
const ZERO_WIDTH = ZERO_WIDTH_MARKERS;
function numberArm(items: RuleExpr[], named: (e: RuleExpr) => boolean): Numbering {
  const n: Numbering = { tagOf: new Map(), branchRange: new Map(), nullableBranch: new Set() };
  let k = 0;
  const leaf = (e: RuleExpr) => { n.tagOf.set(e, 2 * k + (named(e) ? 0 : 1)); k++; };
  const visit = (e: RuleExpr): void => {
    switch (e.type) {
      case 'ref': case 'literal': leaf(e); return;
      case 'group': case 'quantifier': visit(e.body); return;
      case 'seq': e.items.forEach(visit); return;
      case 'sep': visit(e.element); return;
      case 'alt': {
        if (e.items.length > 0 && e.items.every((x) => x.type === 'literal')) { leaf(e); return; }
        const rs: [number, number][] = [];
        for (const b of e.items) { const s = k; visit(b); rs.push([2 * s, 2 * k - 1]); if (k === s) n.nullableBranch.add(e); }
        n.branchRange.set(e, rs);
        return;
      }
      default: if (!ZERO_WIDTH.has(e.type)) throw new Error(`planShape: unexpected grammar item ${e.type}`);
    }
  };
  items.forEach(visit);
  return n;
}

// ── Positions: where the arm's structure fixes a grammar node's slot (the FUSED reads) ──
// Every grammar leaf and rule reference the parse matches leaves exactly one slot, in order (a
// literal the lexer composes from several tokens, ParserIR.gtComps, leaves none in a TS parser:
// its width is unknown here). So within one SCOPE (the arm, whose slots start at b; or one
// iteration of a repetition, whose slots start past its marker) a node's slot is at a fixed offset
// from the scope's first slot when every item before it leaves a fixed number of slots, and (the
// arm only: an iteration's upper bound may hold a delimiter or what follows the repetition) at a
// fixed offset from the arm's last slot when every item after it does. `conds`: the alternation
// branches between the scope and the node, which is there for sure when the reading scope knows
// that each of them is taken; null: an optional is between them too, and no taken branch makes the
// node sure. (An optional is not one of the `conds`: a branch can BE an optional, `yield`'s
// `arm('expr', opt($))`, and that it is taken does not say that its item is there.) A node met
// twice in one arm (a grammar object referenced twice) has no fixed offset.
// COMPUTED positions: past an item of the arm's own sequence that leaves a variable number of slots
// (a repetition, an optional, an alternation of unequal branches) the offsets start again from a
// RECORD: the child stack's length the rule function notes right after that item's step
// (Step.rec; `recordable`: the engine has exactly one top-level step for the item) and publishes
// at the accept site, where the construct runs (the extern slotRec). `rec`: the record `lo` counts
// from (null: the scope's first slot); `after`: the record taken right after an item; `top`: the
// item of the arm's own sequence a node is in (a search for the node's slots is bounded by that
// item's extent, where records give it).
type Pos = { lo: number | null; hi: number | null; conds: RuleExpr[] | null; rec: number | null };
type Positions = { pos: Map<RuleExpr, Pos>; width: (e: RuleExpr) => number | null; after: Map<RuleExpr, number>; recs: RuleExpr[]; top: Map<RuleExpr, RuleExpr> };
function slotPositions(items: RuleExpr[], gtComps: readonly string[], recordable: (e: RuleExpr) => boolean = () => false): Positions {
  const pos = new Map<RuleExpr, Pos>();
  const widths = new Map<RuleExpr, number | null>();
  const width = (e: RuleExpr): number | null => {
    if (widths.has(e)) return widths.get(e)!;
    let w: number | null;
    switch (e.type) {
      case 'ref': w = 1; break;
      case 'literal': w = gtComps.includes(e.value) ? null : 1; break;
      case 'group': w = width(e.body); break;
      case 'seq': { w = 0; for (const x of e.items) { const y = width(x); w = w === null || y === null ? null : w + y; } break; }
      case 'quantifier': w = width(e.body) === 0 ? 0 : null; break;
      case 'sep': w = width(e.element) === 0 ? 0 : null; break;
      case 'alt': {
        if (e.items.length > 0 && e.items.every((x) => x.type === 'literal')) { w = e.items.some((x) => gtComps.includes((x as { value: string }).value)) ? null : 1; break; }
        const ws = e.items.map(width);
        w = ws.length > 0 && ws.every((x) => x !== null && x === ws[0]) ? ws[0]! : null;
        break;
      }
      default: w = 0;
    }
    widths.set(e, w);
    return w;
  };
  const twice = new Set<RuleExpr>();
  let anchor: number | null = null;
  const recs: RuleExpr[] = [];
  const after = new Map<RuleExpr, number>();
  const top = new Map<RuleExpr, RuleExpr>();
  let item: RuleExpr | null = null;
  const at = (e: RuleExpr, lo: number | null, conds: Pos['conds']) => { if (pos.has(e)) twice.add(e); pos.set(e, { lo, hi: null, conds, rec: lo === null ? null : anchor }); top.set(e, item!); };
  // A repetition's body is a scope of its own: its offsets count from the iteration's first slot.
  const body = (e: RuleExpr): void => { const a = anchor; anchor = null; fw(e, 0, []); anchor = a; };
  const leafLike = (e: RuleExpr) => e.type === 'ref' || e.type === 'literal' || (e.type === 'alt' && e.items.length > 0 && e.items.every((x) => x.type === 'literal'));
  const plus = (c: number | null, w: number | null) => (c === null || w === null ? null : c + w);
  // Forward: offsets from the scope's first slot; a repetition's body is a scope of its own.
  const fw = (e: RuleExpr, cur: number | null, conds: Pos['conds']): number | null => {
    if (leafLike(e)) { at(e, cur, conds); return plus(cur, width(e)); }
    switch (e.type) {
      case 'group': return fw(e.body, cur, conds);
      case 'seq': { let c = cur; for (const x of e.items) c = fw(x, c, conds); return c; }
      case 'quantifier':
        if (e.kind === '?') { at(e, cur, conds); fw(e.body, cur, null); return plus(cur, width(e)); }
        at(e, cur, conds); body(e.body); return plus(cur, width(e));
      case 'sep': at(e, cur, conds); body(e.element); return plus(cur, width(e));
      case 'alt': at(e, cur, conds); e.items.forEach((b) => fw(b, cur, conds && [...conds, b])); return plus(cur, width(e));
      default: return cur;
    }
  };
  // Backward, the arm's scope only: offsets from the arm's last slot.
  const bw = (e: RuleExpr, cur: number | null): number | null => {
    const p = pos.get(e);
    if (leafLike(e)) { if (p) p.hi = cur; return plus(cur, width(e)); }
    switch (e.type) {
      case 'group': return bw(e.body, cur);
      case 'seq': { let c = cur; for (let i = e.items.length - 1; i >= 0; i--) c = bw(e.items[i]!, c); return c; }
      case 'quantifier': case 'sep':
        if (p) p.hi = cur;
        if (e.type === 'quantifier' && e.kind === '?') bw(e.body, cur);
        return plus(cur, width(e));
      case 'alt': if (p) p.hi = cur; e.items.forEach((b) => bw(b, cur)); return plus(cur, width(e));
      default: return cur;
    }
  };
  // The arm's own sequence through transparent groups and sequences (a group places no slot of its
  // own, so offsets are the same either way): the engine runs such an item's parts as steps of the
  // arm's sequence (a treeSitterRelax group's strict side), so a record can follow each of them. An item
  // the engine runs as one step stays one item.
  const flat = (e: RuleExpr): RuleExpr[] => (recordable(e) ? [e] : e.type === 'group' ? flat(e.body) : e.type === 'seq' ? e.items.flatMap(flat) : [e]);
  items = items.flatMap(flat);
  let c: number | null = 0;
  items.forEach((x, i) => {
    item = x;
    c = fw(x, c, []);
    if (c === null && i < items.length - 1 && recordable(x)) { anchor = recs.length; after.set(x, anchor); recs.push(x); c = 0; }
  });
  c = 0;
  for (let i = items.length - 1; i >= 0; i--) c = bw(items[i]!, c);
  for (const e of twice) { pos.set(e, { lo: null, hi: null, conds: [], rec: null }); top.delete(e); }
  return { pos, width, after, recs, top };
}

// ── algo-ir helpers ──
const v = (name: string): Expr => ({ k: 'var', name });
const int = (x: number): Expr => ({ k: 'int', v: x });
const bin = (op: Extract<Expr, { k: 'bin' }>['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });
const VAL = 'val_any', VALS = 'vals_any';
const EXTERNS: Fn[] = [
  ['slotTag', [['i', 'idx']], 'int'], ['slotOff', [['i', 'idx']], 'pos'], ['slotEnd', [['i', 'idx']], 'pos'],
  // (slotIsNode: whether the slot is a node's, not a token's: which form a template took)
  ['slotVal', [['i', 'idx']], VAL], ['slotIsNode', [['i', 'idx']], 'bool'], ['slotArmName', [['i', 'idx']], VAL], ['slotTop', [], 'idx'],
  ['slotFind', [['lo', 'idx'], ['hi', 'idx'], ['t0', 'int'], ['t1', 'int']], 'int'],
  ['slotFindLast', [['lo', 'idx'], ['hi', 'idx'], ['t0', 'int'], ['t1', 'int']], 'int'],
  ['namedEnd', [['lo', 'idx'], ['hi', 'idx']], 'int'],
  // The fused read of a slot that may not be there: slot i when lo <= i < hi and its tag is in
  // t0..t1, else -1.
  // The slot after i when i is an element (its tag in t0..t1) and that slot, before hi, is the separator d after it, else i:
  // a list's last slot when it has a trailing separator, which has no tag.
  ['slotSep', [['i', 'int'], ['hi', 'idx'], ['t0', 'int'], ['t1', 'int'], ['d', 'str']], 'int'],
  ['slotAt', [['i', 'idx'], ['lo', 'idx'], ['hi', 'idx'], ['t0', 'int'], ['t1', 'int']], 'int'],
  // The child stack's length the rule function recorded after the arm's k-th variable-width item
  // (Step.rec; published at the accept site, so read only by a plan that runs there).
  ['slotRec', [['k', 'int']], 'idx'],
  ['srcText', [['a', 'pos'], ['b', 'pos']], 'str'],
  // The text s[a, b) of the source as a value (vText of srcText, without the string in between).
  ['textSpan', [['a', 'pos'], ['b', 'pos']], VAL],
  // cook_identifierName of s[a, b), one name the lexer read: the span itself when no name of the
  // source has an escape (ParserIR.noteEscapes) or this one has none.
  ['cookIdentSpan', [['a', 'pos'], ['b', 'pos']], VAL],
].map(([name, ps, ret]) => ({ name: name as string, doc: '', params: (ps as [string, string][]).map(([n, ty]) => ({ name: n, ty: ty as never })), ret: [ret as never], body: [], extern: true, method: true, reads: true }));
// The span a value gives a `let` / fold variable: a node's, a non-empty node list's first start /
// last end, else `dflt`.
const SPAN_FNS: Fn[] = ['valStart', 'valEnd'].map((name) => ({ name, doc: '', params: [{ name: 'x', ty: VAL as never }, { name: 'dflt', ty: 'pos' as never }], ret: ['int' as never], body: [], extern: true }));
const cookFn = (fn: CookFn): Fn => ({ name: `cook_${fn}`, doc: '', params: [{ name: 's', ty: 'str' }], ret: [VAL as never], body: [], extern: true });
// The attribute engine methods (S2): an inherited context attribute's current value; a node slot's
// value read with the variant bits its reader gives it; a slot's synthesized attribute k; this
// node's own (computed just before its value); the second variant of a variant arm; a record's
// field; a list without its last element.
const ATTR_FNS: Fn[] = ([
  ['inhVar', [['k', 'int']], VAL, true], ['slotValV', [['i', 'idx'], ['m', 'int']], VAL, true], ['slotSyn', [['k', 'int'], ['i', 'idx']], VAL, true],
  ['selfSyn', [['k', 'int']], VAL, true], ['altVal', [['x', VAL]], null, true], ['recGet', [['x', VAL], ['f', 'str']], VAL, false],
  ['vDropLast', [['x', VAL], ['c', 'bool']], VAL, false],
  // A reader-applied top (topForm): a slot's value read under the attribute = true (its arm's top
  // layer applied when its kept condition holds; m: the variant bits), and the arm's condition kept.
  ['slotValT', [['i', 'idx'], ['m', 'int']], VAL, true], ['topBit', [['c', 'bool']], null, true],
] as [string, [string, string][], string | null, boolean][]).map(([name, ps, ret, method]) => ({
  name, doc: '', params: ps.map(([n, ty]) => ({ name: n, ty: ty as never })), ret: ret === null ? [] : [ret as never], body: [], extern: true,
  ...(method ? { method: true, reads: true } : {}),
}));
const ARM_PARAMS = [{ name: 'b', ty: 'idx' as const }, { name: 'off', ty: 'pos' as const }, { name: 'end', ty: 'pos' as const }];

/** Every term inside a term (itself included). */
function eachTerm(t: unknown, f: (t: Term) => void): void {
  if (t === null || typeof t !== 'object') return;
  if (Array.isArray(t)) { t.forEach((x) => eachTerm(x, f)); return; }
  if (typeof (t as { t?: unknown }).t === 'string') f(t as Term);
  for (const x of Object.values(t)) eachTerm(x, f);
}
/** How often one evaluation of a term reads the value of the child (or, `bound`, of the variable) `name`: a test of its kind
 * or arm reads no value, and what stands in a loop counts as twice. */
function readsOf(t: unknown, name: string, bound = false): number {
  if (t === null || typeof t !== 'object') return 0;
  const all = (x: unknown): number => (x === null || typeof x !== 'object' ? 0 : Object.values(x).reduce((n: number, y) => n + readsOf(y, name, bound), 0));
  const most = (xs: unknown[]): number => Math.max(0, ...xs.map((x) => readsOf(x, name, bound)));
  const y = t as Term;
  switch (y.t) {
    case 'armOf': case 'present': return 0;
    case 'onKind': case 'branch': return most([...Object.values(y.cases), y.t === 'onKind' ? y.else : undefined]);
    case 'match': return readsOf(y.on, name, bound) + most([...Object.values(y.cases), y.else]);
    case 'if': return readsOf(y.cond, name, bound) + most([y.then, y.else]);
    case 'map': return 2 * readsOf(y.body, name, bound);
    case 'fold': return readsOf(y.init, name, bound) + 2 * readsOf(y.body, name, bound);
    default: return ('name' in y && y.name === name && y.t !== 'let' && (y.t === 'var') === bound ? 1 : 0) + all(y);
  }
}
const inhReads = (t: unknown): Set<string> => { const out = new Set<string>(); eachTerm(t, (x) => { if (x.t === 'inh') out.add(x.attr); }); return out; };

/** A READER-APPLIED TOP (docs/SHAPE.md "Inherited equations"): an arm term `let(x, X, iff(c, W[x],
 * x))` (what `wrapIf` writes) whose inherited attribute `attr` is read only in that outermost
 * layer: X reads no inherited attribute, c is a bool over `attr`, the arm's own synthesized
 * attributes and constants, and W is a node of a constant kind over x and constants, spanning the
 * arm. The construct then builds X alone (and keeps c under `attr` = true per slot), and each
 * reader of the slot applies the layer (`wrap`, over the variable `name`) with its own equation
 * value of `attr`: no variants. Null: not that form. */
export function topForm(t: Term, attr: string): { inner: Term; name: string; cond: Term; wrap: Term } | null {
  if (t.t !== 'let' || t.body.t !== 'if') return null;
  const { name, value, body } = t;
  const { cond, then, else: els } = body as Extract<Term, { t: 'if' }>;
  if (els.t !== 'var' || els.name !== name) return null;
  if (inhReads(value).size > 0) return null;
  const condOk = (c: Term): boolean => {
    switch (c.t) {
      case 'const': return typeof c.value === 'boolean';
      case 'inh': return c.attr === attr;
      case 'syn': return c.name === undefined;
      case 'not': return condOk(c.arg);
      case 'and': case 'or': return c.args.every(condOk);
      default: return false;
    }
  };
  if (!condOk(cond) || !inhReads(cond).has(attr)) return null;
  if (then.t !== 'node' || then.type.t !== 'const' || then.span !== undefined) return null;
  if (!Object.values(then.fields).every((f) => f.t === 'const' || f.t === 'absent' || (f.t === 'var' && f.name === name))) return null;
  return { inner: value, name, cond, wrap: then };
}

/** An arm's inherited equations: attribute -> child name -> equation. */
type Eqs = Map<string, Map<string, InhEq>>;
type RuleEqs = Record<string, Record<string, Record<string, InhEq>>>;
function armEqs(shape: Shape, rule: string, arm: string): Eqs {
  const out: Eqs = new Map();
  for (const [attr, d] of Object.entries(shape.spec.inherited ?? {})) {
    const kids = (d.rules as RuleEqs)[rule]?.[arm];
    if (kids) out.set(attr, new Map(Object.entries(kids)));
  }
  return out;
}

/** Compile `shape` against `ir` (built from the shape's own grammar). */
export function planShape(shape: Shape, ir: ParserIR): ShapePlan {
  // The shape's own entry forms do not print RdRule.emptyAlt (the empty entry): refused, not mis-parsed.
  if (ir.rules.some((r) => r.kind === 'rd' && r.emptyAlt !== undefined)) throw new Error(`shape: a grammar whose entry rule matches the empty input (${ir.entry}) has no shape-building parser yet`);
  const arms: EngineArm[] = [];
  const ids = new Map<string, number>();
  const unsupported = new Map<number, string>();
  const cooks = new Set<CookFn>();
  const fns: Fn[] = [];
  const newRules: RuleIR[] = [];
  const spec = shape.spec;
  const inhDecls = Object.entries(spec.inherited ?? {});
  const scalarInh = inhDecls.filter(([, d]) => d.type !== 'nodes').map(([name, d]) => ({ name, dflt: (d as { default: Scalar }).default }));
  const inhK = new Map(scalarInh.map((a, k) => [a.name, k]));
  const nodesAttrs = new Set(inhDecls.filter(([, d]) => d.type === 'nodes').map(([n]) => n));
  const synDecls = Object.entries(spec.synthesized ?? {});
  const synK = new Map(synDecls.map(([n], k) => [n, k]));
  const syn = synDecls.map(([name, d]) => ({ name, type: d.type, dflt: d.default, fns: [] as (string | null)[], slotRead: false }));
  const variantBit: number[] = [], variantDefault: boolean[] = [];
  const tagStats = { sites: 0, tagged: 0, none: 0 };
  // The scalar inherited attributes each rule's arms read (in values and equations): a Pratt
  // rule's are its VARIANT attributes, an rd rule's the context its callers set.
  const kinds = new Map(ir.rules.map((r) => [r.name, r.kind]));
  const reads = new Map<string, string[]>();
  for (const r of ir.rules) {
    const got = inhReads(Object.values(spec.rules[r.name] ?? {}));
    for (const [, d] of inhDecls) for (const kids of Object.values((d.rules as RuleEqs)[r.name] ?? {})) {
      for (const eq of Object.values(kids)) for (const a of inhReads(eq.t === 'thread' ? (eq as ThreadEq).init : eq)) got.add(a);
    }
    reads.set(r.name, scalarInh.map((a) => a.name).filter((a) => got.has(a)));
  }
  // READER-APPLIED TOPS (topForm): a Pratt rule's bool attribute that every arm reading it reads
  // only in its top layer, and that no equation of the rule's arms reads (one per rule). Its
  // readers apply the layer; it is not a variant attribute.
  const topAttr = new Map<string, string>();
  for (const r of ir.rules) {
    if (r.kind !== 'pratt') continue;
    const terms = Object.values(spec.rules[r.name] ?? {});
    const eqReads = new Set<string>();
    for (const [, d] of inhDecls) for (const kids of Object.values((d.rules as RuleEqs)[r.name] ?? {})) for (const eq of Object.values(kids)) for (const a of inhReads(eq.t === 'thread' ? (eq as ThreadEq).init : eq)) eqReads.add(a);
    for (const [, d] of synDecls) for (const eq of Object.values(d.rules[r.name] ?? {})) for (const a of inhReads(eq)) eqReads.add(a);
    const ts = (reads.get(r.name) ?? []).filter((a) => typeof scalarInh[inhK.get(a)!]!.dflt === 'boolean' && !eqReads.has(a)
      && terms.some((t) => inhReads(t).has(a)) && terms.every((t) => !inhReads(t).has(a) || topForm(t, a) !== null));
    if (ts.length === 1) topAttr.set(r.name, ts[0]!);
  }
  // SPINE attributes (RE-PARSE ON DEMAND): a Pratt rule's attribute some arm of the rule copies
  // into a child (ESTree `pattern`: the literals hand it to their elements) is CONTEXT, as an rd
  // rule's is (set at every call of the rule, read as inhVar). A led's equation for its LEFT is
  // known only once the led is seen, after the left was built under the invocation's context: when
  // the two differ and the left's arm reads or copies the attribute (a SPINE arm), the engine
  // re-parses the left under the led's value (restore to the invocation's mark, parse again up to
  // the led's token) and goes on. One per rule.
  const spineAttr = new Map<string, string>();
  for (const r of ir.rules) {
    if (r.kind !== 'pratt') continue;
    const copies = new Set<string>();
    for (const [attr, d] of inhDecls) for (const kids of Object.values((d.rules as RuleEqs)[r.name] ?? {})) for (const eq of Object.values(kids)) if (eq.t === 'inh' && eq.attr === attr) copies.add(attr);
    const ss = (reads.get(r.name) ?? []).filter((a) => copies.has(a) && topAttr.get(r.name) !== a && typeof scalarInh[inhK.get(a)!]!.dflt === 'boolean');
    if (ss.length === 1) spineAttr.set(r.name, ss[0]!);
  }
  const variants = (rule: string): string[] => (kinds.get(rule) === 'pratt' ? (reads.get(rule) ?? []).filter((a) => topAttr.get(rule) !== a && spineAttr.get(rule) !== a) : []);
  // The context attributes a call of `rule` sets (Step.inh).
  const ctxOf = (rule: string): string[] => (kinds.get(rule) === 'rd' ? reads.get(rule) ?? [] : spineAttr.has(rule) ? [spineAttr.get(rule)!] : []);
  const restarts: Restart[] = [];
  const tops: (string | null)[] = [], topDefault: boolean[] = [];
  const cx: AttrCx = { inhK, synK, scalarInh, nodesAttrs, variants, topAttr, ctxOf, synDflt: syn.map((a) => a.dflt), synSlotRead: new Set(), needRule: new Map(), claims: new Map(), kindFields: kindFields(spec), identLike: ir.identLike, identSpans: false, templateArm: (view, term, name, where) => {
    const hole = (view.expr as { name: string }).name;
    if (ctxOf(hole).length) no(`a template hole of ${hole}, which reads inherited context`);
    // Its span is the template's own: what the arm calls `name`.
    const own = JSON.parse(JSON.stringify(term), (_k, x) => { if (x && typeof x === 'object' && x.span?.from === name && x.span?.to === name) { const { span: _, ...y } = x; return y; } return x; }) as Term;
    const key = `${hole} ${JSON.stringify(own)}`, have = templateIds.get(key);
    if (have !== undefined) return have;
    const id = newArm('$template', hole, hole);
    templateIds.set(key, id);
    const info: ArmInfo = { ...view.sub, rule: '$template', arm: hole, where };
    const body = new ArmCompiler(shape, info, numberArm([], () => false), new Map(), 0, new Map(), cooks, cx, new Map(), null, readStats, new Set()).compileTemplate(own, view);
    fns.push({ name: `construct${id}`, doc: `a template with holes of ${hole} (${where})`, params: ARM_PARAMS, ret: [VAL as never], body, method: true, reads: true });
    return id;
  } };
  const templateIds = new Map<string, number>(), nudTemplates = new Map<number, number>();
  const newArm = (rule: string, key: string, arm: string): number => {
    const id = arms.length;
    arms.push({ id, rule, key, arm });
    variantBit.push(-1); variantDefault.push(false); tops.push(null); topDefault.push(false);
    for (const sy of syn) sy.fns.push(null);
    return id;
  };
  const proofs: (Omit<SlotArm, 'at' | 'fns' | 'asked'> & { id0: number; rule: string; key: string })[] = [];
  const readStats: ReadStats = { fixed: 0, checked: 0, scan: 0, list: 0 };
  const recs: number[][] = [];
  for (const r of ir.rules) {
    const view = shape.grammar.arms.get(r.name);
    const names = shape.grammar.names.get(r.name);
    if (!view || !names) throw new Error(`planShape: the IR's rule ${r.name} is not in the shape's grammar (plan a shape against the grammar it was defined on)`);
    const named = (e: RuleExpr) => names.childOf.has(e);
    const marked = new Map<RuleExpr, number>();   // quantifier body / sep element -> marker tag
    const strided = new Set<RuleExpr>();
    const tagsByKey = new Map<string, Numbering>();
    const sitesByKey = new Map<string, ArmSites>();
    for (const { key, arm } of armKeys(r)) {
      const id = newArm(r.name, key, arm);
      ids.set(`${r.name}|${key}`, id);
      if (arm === NO_ARM) {
        tagsByKey.set(key, numberArm([], named));
        fns.push({ name: `construct${id}`, doc: `${r.name} ${key}: no such arm`, params: ARM_PARAMS, ret: [VAL as never], body: [{ k: 'return', es: [{ k: 'vMissing', where: `${r.name} ${key}`, why: 'unmapped' }] }], method: true, reads: true });
        continue;
      }
      const info = view.find((a) => a.arm === arm);
      if (!info) throw new Error(`planShape: ${r.name}: the engine arm ${key} names the arm ${arm}, which the shape's grammar view does not have`);
      const num = numberArm(info.items ?? [], named);
      tagsByKey.set(key, num);
      const eqs = armEqs(shape, r.name, arm);
      const sites: ArmSites = { eqs, childOf: childNames(info), threads: new Map() };
      sitesByKey.set(key, sites);
      const wants: Wants = { all: false, tags: new Set() };
      const sa = spineAttr.get(r.name);
      if (sa !== undefined) {
        let rs = restarts.find((x) => x.rule === r.name);
        if (!rs) { rs = { rule: r.name, k: inhK.get(sa)!, spine: [], bin: { c: false }, leds: [], right: { c: false }, operand: { c: false } }; restarts.push(rs); }
        const dflt = scalarInh[inhK.get(sa)!]!.dflt;
        const kids = eqs.get(sa);
        const t0 = spec.rules[r.name]?.[arm];
        rs.spine[id] = (t0 !== undefined && inhReads(t0).has(sa)) || [...(kids?.values() ?? [])].some((e) => e.t === 'inh' && e.attr === sa);
        const left = kids?.get('left');
        const ctxVal = (e: InhEq | undefined): ShapeInhVal => (e === undefined ? { c: dflt } : inhVal(cx, e as Term));
        if (key.startsWith('led')) {
          if (left !== undefined && left.t !== 'const') throw new Error(`planShape: ${r.name}.${arm}: the left's ${sa} at a led is a constant (re-parse on demand), not ${left.t}`);
          rs.leds[Number(key.slice(3))] = left === undefined ? dflt : (left as { value: Scalar }).value;
        }
        if (key === 'bin') {
          rs.right = ctxVal(kids?.get('right'));
          if (left === undefined || left.t === 'const') rs.bin = { c: left === undefined ? dflt : (left as { value: Scalar }).value };
          else {
            const fnName = `leq${id}`;
            fns.push({ name: fnName, doc: `${r.name}.${arm}: the left's ${sa} (its operator just pushed)`, params: ARM_PARAMS, ret: [VAL as never], body: new ArmCompiler(shape, info, num, positional(r, key, info), 0, marked, cooks, cx, eqs, null, readStats, new Set(), undefined, wants, strided).compile(left as Term), method: true, reads: true });
            rs.bin = { fn: fnName };
          }
        }
        if (info.form === 'prefix') rs.operand = ctxVal(kids?.get('operand'));
      }
      let term = spec.rules[r.name]?.[arm];
      const where = `${r.name}.${arm}`;
      // A record can follow an item the engine runs as exactly one step of the arm's own sequence.
      const top = armTopSteps(r, key);
      // (an arm of a group takes none: what its common start does must not depend on the arm, shapeShares)
      const grouped = r.kind === 'rd' && !!r.shares?.some((g) => g.arms.some((i) => key === `alt${i}`));
      const at = info.form ? null : slotPositions(info.items ?? [], ir.gtComps, (e) => !grouped && top !== null && top.filter((s) => s.src === e).length === 1);
      const usedRecs = new Set<number>();
      const ownSyn = new Set(synDecls.flatMap(([, d], k) => (d.rules[r.name]?.[arm] !== undefined ? [k] : [])));
      const templates = new Map<RuleExpr, number>();
      sites.templates = templates;
      // The left operand of a led arm is read by this arm only: the engine builds the arm once it is accepted, and puts what
      // it built in the operand's place. (A re-bound arm, and one of a rule with variants, can be built again.)
      const i = Number(key.slice(3)), leftOnce = key.startsWith('led') && r.kind === 'pratt' && (r.ledRebind[i] ?? null) === null && variants(r.name).length === 0
        && [term, ...synDecls.map(([, d]) => d.rules[r.name]?.[arm]), ...eqs.values()].reduce((n: number, t) => n + readsOf(t instanceof Map ? [...t.values()] : t, 'left'), 0) === 1;
      const compiler = () => new ArmCompiler(shape, info, num, positional(r, key, info), key.startsWith('led') ? 1 : 0, marked, cooks, cx, eqs, at, readStats, ownSyn, usedRecs, wants, strided, templates, leftOnce);
      // The arm's synthesized attributes and threads (a reason it cannot is the arm's reason too).
      let attrWhy: string | undefined;
      for (const [k, [attr, d]] of synDecls.entries()) {
        const eq = d.rules[r.name]?.[arm];
        if (eq === undefined) continue;
        const name = `syn${k}_${id}`;
        try { fns.push({ name, doc: `${where} synthesized ${attr}`, params: ARM_PARAMS, ret: [VAL as never], body: compiler().compile(eq), method: true, reads: true }); syn[k]!.fns[id] = name; }
        catch (e) { if (!(e instanceof Unsupported)) throw e; attrWhy ??= e.message; }
      }
      for (const [attr, kids] of eqs) for (const [over, eq] of kids) {
        if (eq.t !== 'thread' || !inhK.has(attr)) continue;
        const k = inhK.get(attr)!;
        try {
          if (r.kind !== 'rd') no(`a thread in a Pratt arm (${attr})`);
          const name = `thr${k}_${id}`;
          const { q, body } = compiler().threadNext(eq as ThreadEq, over, k);
          fns.push({ name, doc: `${where} thread ${attr}: the state after an iteration`, params: [{ name: 'lo', ty: 'idx' }, { name: 'hi', ty: 'idx' }], ret: [VAL as never], body, method: true, reads: true });
          sites.threads.set(q, { k, init: inhVal(cx, (eq as ThreadEq).init), next: name });
        } catch (e) { if (!(e instanceof Unsupported)) throw e; attrWhy ??= e.message; }
      }
      let body: Stmt[];
      if (term === undefined) body = [{ k: 'return', es: [{ k: 'vMissing', where, why: 'unmapped' }] }];
      else {
        try {
          if (attrWhy !== undefined) no(attrWhy);
          if ([...nodesAttrs].some((n) => eqs.has(n))) no('a nodes-attribute equation');
          const vs = variants(r.name);
          if (vs.length) for (const kids of eqs.values()) for (const eq of kids.values()) {
            const h = [...inhReads(eq.t === 'thread' ? (eq as ThreadEq).init : eq)].find((a) => vs.includes(a));
            if (h !== undefined) no(`a Pratt arm handing down ${h}, which a later operator may change`);
          }
          const ta = topAttr.get(r.name);
          let topBody: Stmt[] | undefined;
          if (ta !== undefined && inhReads(term).has(ta)) {
            // A reader-applied top: the construct builds the inner value; top<id> the layer.
            const tf = topForm(term, ta)!;
            fns.push({ name: `top${id}`, doc: `${where}: the top layer (applied by a reader giving ${ta} = true)`, params: [{ name: 'x', ty: VAL as never }, { name: 'off', ty: 'pos' }, { name: 'end', ty: 'pos' }], ret: [VAL as never], body: compiler().compileTop(tf), method: true, reads: true });
            tops[id] = `top${id}`;
            topDefault[id] = scalarInh[inhK.get(ta)!]!.dflt === true;
            topBody = compiler().compileWithTop(tf, ta);
            term = tf.inner;
          }
          const own = [...inhReads(term)].filter((a) => vs.includes(a));
          if (vs.length && own.length > 1) no(`a Pratt arm reading two inherited attributes (${own.join(', ')})`);
          if (vs.length && own.length === 1) {
            if (typeof scalarInh[inhK.get(own[0]!)!]!.dflt !== 'boolean') no(`a Pratt arm reading the non-bool inherited ${own[0]}`);
            body = compiler().compileVariants(term, own[0]!);
            variantBit[id] = vs.indexOf(own[0]!);
            variantDefault[id] = scalarInh[inhK.get(own[0]!)!]!.dflt === true;
          } else body = topBody ?? compiler().compile(term);
        } catch (e) {
          if (!(e instanceof Unsupported)) throw e;
          unsupported.set(id, e.message);
          tops[id] = null;
          body = [{ k: 'return', es: [{ k: 'vMissing', where: `${where} (${e.message})`, why: 'unsupported' }] }];
        }
      }
      fns.push({ name: `construct${id}`, doc: where, params: ARM_PARAMS, ret: [VAL as never], body, method: true, reads: true });
      sites.readsTag = wants.all ? () => true : (t) => wants.tags.has(t);
      sites.wanted = wants.tags;
      proofs.push({ where, id0: id, rule: r.name, key, id: (s) => (s.src === undefined ? -1 : num.tagOf.get(leafOf(s.src)) ?? -1), first: new Map([...positional(r, key, info)].map(([e, i]) => [i, num.tagOf.get(leafOf(e)) ?? -1])) });
      // A Pratt rule matches the template of a NUD or postfix arm itself, not by a step.
      if (r.kind === 'pratt' && templates.size === 1 && armSteps(r, key) === null) nudTemplates.set(id, [...templates.values()][0]!);
      if (usedRecs.size) { const ks = [...usedRecs].sort((a, b) => a - b); recs[id] = ks; sites.recs = new Map(ks.map((k) => [at!.recs[k]!, k])); }
    }
    for (const e of strided) if (marked.has(e)) throw new Error(`planShape: ${r.name}: a list read by stride is marked by a later plan`);
    // The arms of a group write the tags any of them reads: one common start for all.
    for (const g of (r.kind === 'rd' ? r.shares : undefined) ?? []) {
      const sites = g.arms.flatMap((i) => sitesByKey.get(`alt${i}`) ?? []), reads = sites.flatMap((s) => s.readsTag ?? []);
      for (const s of sites) s.readsTag = (t) => reads.some((f) => f(t));
    }
    const formed = shapeSteps(r, tagsByKey, marked, sitesByKey, cx, tagStats);
    newRules.push(r.kind === 'rd' ? shapeShares(r, formed as RdRule) : formed);
  }
  for (const k of cx.synSlotRead) syn[k]!.slotRead = true;
  const dn = dropNeeds(fns, arms, unsupported, cx.needRule);
  const needs = { kept: dn.kept, dropped: dn.dropped.size };
  // Every plan finds the children it names, whatever its arm leaves: shown here for this shape, or the shape is refused (no gate sees a user's shape).
  const fnOf = new Map(fns.map((f) => [f.name, f])), formedOf = new Map(newRules.map((r) => [r.name, r]));
  const plansOf = (id: number): (Fn | undefined)[] => [fnOf.get(`construct${id}`), ...syn.map((s) => fnOf.get(s.fns[id] ?? ''))];
  const proven = [
    ...proofs.map((p): SlotArm => ({ ...p, fns: plansOf(p.id0), asked: fnOf.get(`leq${p.id0}`), at: { rule: formedOf.get(p.rule)!, key: p.key } })),
    ...[...templateIds.values()].map((id): SlotArm => ({ where: `$template.${arms[id]!.arm}`, fns: plansOf(id), at: null, id: () => -1, first: new Map() })),
  ];
  const faults = slotFaults(proven, cx.claims, (n) => fnOf.get(n), ir.gtComps);
  if (faults.length > 0) throw new Error(`planShape: ${faults.length} construct plan${faults.length > 1 ? 's' : ''} would read a slot that is not the child it names (a fault of the generator, please report it):\n  ${faults.join('\n  ')}`);
  const mayMiss = fieldsMayMiss(fns, dn.dropped);
  const emptyOnes = emptyRules(newRules), direct = directPlans(newRules, arms, fns, syn, emptyOnes);
  fns.push(...EXTERNS, ...SPAN_FNS, ...ATTR_FNS, ...[...cooks].map(cookFn));
  return {
    arms, fns, cooks: [...cooks], unsupported, syn, inh: scalarInh, variantBit, variantDefault, tops, topDefault, restarts, direct, emptyRules: emptyOnes, tagStats, reads: readStats, needs, mayMiss, nodeKeys: nodeKeysOf(spec),
    recs: arms.map((a) => recs[a.id] ?? []),
    armId: (rule, key) => { const id = ids.get(`${rule}|${key}`); if (id === undefined) throw new Error(`planShape: no engine arm ${rule} ${key}`); return id; },
    nudTemplates,
    ir: { ...ir, rules: newRules, ...(cx.identSpans ? { noteEscapes: true } : {}) },
  };
}

/** The direct plans of the arms: an rd rule's arm and a led or a bracket are read from their steps' captures; an operator
 * form's children and a token arm's token are the engine's own locals (a re-bind led's steps run in the engine). */
function directPlans(rules: RuleIR[], arms: EngineArm[], fns: Fn[], syn: ShapePlan['syn'], empty: Set<string>): Map<number, DirectPlan> {
  const out = new Map<number, DirectPlan>(), byName = new Map(fns.map((f) => [f.name, f])), given: Record<string, number> = { bin: 3, postop: 2 };
  const ruleOf = new Map(rules.map((r) => [r.name, r])), idOf = new Map(arms.map((a) => [`${a.rule}|${a.key}`, a.id]));
  const planOf = (id: number): ArmPlan => ({ id, plan: byName.get(`construct${id}`)!, syn: syn.map((s) => ({ fn: s.fns[id] == null ? null : byName.get(s.fns[id]!)!, dflt: s.dflt })) });
  for (const a of arms) {
    const r = ruleOf.get(a.rule);
    if (r === undefined) continue;
    const group = r.kind === 'rd' ? altShares(r).find((g) => g.arms.some((i) => a.key === `alt${i}`)) : undefined;
    let n = 0, of = [a.id], steps = armSteps(r, a.key);
    if (group !== undefined && r.kind === 'rd') {
      if (a.key !== `alt${group.arms[0]}`) continue;
      of = group.arms.map((i) => idOf.get(`${r.name}|alt${i}`)!);
      steps = [...steps!.slice(0, r.altGuard[group.arms[0]!]?.skip ?? 0), ...groupSteps(group)];
    }
    if (r.kind === 'pratt') {
      const led = a.key.startsWith('led'), i = Number(/\d+$/.exec(a.key)?.[0]), nud = a.key.startsWith('nud') ? r.nudOrder[i]!.kind : null;
      if (led && r.ledRebind[i] != null) continue;
      n = given[a.key] ?? (a.key.startsWith('post') || nud === 'prefix' ? 2 : nud === 'tok' || led ? 1 : 0);
      if (!led && (nud === null || nud === 'prefix' || nud === 'tok')) steps = [];
    }
    const d = steps && directPlan(of.map(planOf), captureSteps(steps, n, empty));
    if (d) out.set(a.id, d);
  }
  return out;
}

/** A rule whose arms can all be built (none unmapped or unsupported, none reading a child that may
 * be missing, no `match` without a case) builds no missing value: a read of its node needs no check
 * (fixpoint over the rules; a TOTAL shape drops every check). Rewrites those vNeed in place. */
function dropNeeds(fns: Fn[], arms: EngineArm[], unsupported: Map<number, string>, needRule: Map<Expr, string | undefined>): { kept: number; dropped: Set<Expr> } {
  const byName = new Map(fns.map((f) => [f.name, f]));
  const mayMiss = new Set<string>();
  const walk = (x: unknown, f: (e: Expr) => void): void => {
    if (x === null || typeof x !== 'object') return;
    if (Array.isArray(x)) { x.forEach((y) => walk(y, f)); return; }
    if (typeof (x as Expr).k === 'string') f(x as Expr);
    for (const y of Object.values(x)) walk(y, f);
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const a of arms) {
      if (mayMiss.has(a.rule) || a.arm === NO_ARM) continue;
      let miss = unsupported.has(a.id);
      walk(byName.get(`construct${a.id}`)?.body, (e) => {
        if (e.k === 'vMissing') miss = true;
        if (e.k === 'vNeed' && needRule.has(e)) { const r = needRule.get(e); if (r === undefined || mayMiss.has(r)) miss = true; }
      });
      if (miss) { mayMiss.add(a.rule); changed = true; }
    }
  }
  let kept = 0;
  const dropped = new Set<Expr>();
  for (const [e, r] of needRule) {
    if (r === undefined || mayMiss.has(r)) { kept++; continue; }
    const inner = (e as { e: Expr }).e;
    for (const k of Object.keys(e)) delete (e as Record<string, unknown>)[k];
    Object.assign(e, inner);
    dropped.add(e);
  }
  return { kept, dropped };
}

/** The calls whose value is never missing (a text or a cooked text). */
/** Whether the first slot of `e` can be an iteration's MARKER (no tag of its items): it can begin with a repetition, and a
 * repetition is marked when some plan iterates it, which can be decided after the plan that asks here is compiled. */
function startsMarked(e: RuleExpr): boolean {
  switch (e.type) {
    case 'group': return startsMarked(e.body);
    case 'seq': { const x = e.items.find((y) => !ZERO_WIDTH.has(y.type)); return x !== undefined && startsMarked(x); }
    case 'quantifier': return e.kind !== '?' || startsMarked(e.body);
    case 'sep': return true;
    case 'alt': return e.items.some(startsMarked);
    default: return false;
  }
}
const NEVER_MISSING_CALLS = /^(textSpan|cookIdentSpan|cook_\w+)$/;
/** ShapePlan.mayMiss: per plan function, which values may be missing (a fixpoint over its locals,
 * flow-insensitive: a local may be missing when any assignment to it may be; a local bound any
 * other way may be), then every mkNode / mkRecord site's fields. Anything not known to be present
 * may be missing. */
function fieldsMayMiss(fns: Fn[], dropped: Set<Expr>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const note = (kind: string, field: string): void => { let s = out.get(kind); if (!s) out.set(kind, s = new Set()); s.add(field); };
  for (const f of fns) {
    if (f.extern) continue;
    const assigns = new Map<string, Expr[]>(), opaque = new Set<string>(), sites: Expr[] = [];
    const bind = (n: string, e: Expr): void => { let a = assigns.get(n); if (!a) assigns.set(n, a = []); a.push(e); };
    const walkE = (e: unknown): void => {
      if (e === null || typeof e !== 'object') return;
      if (Array.isArray(e)) { e.forEach(walkE); return; }
      const x = e as Expr;
      if (x.k === 'mkNode' || x.k === 'mkRecord') sites.push(x);
      for (const y of Object.values(x)) walkE(y);
    };
    const walkS = (ss: Stmt[]): void => {
      for (const st of ss) {
        if (st.k === 'let') bind(st.name, st.init);
        else if (st.k === 'set') bind(st.name, st.e);
        else if (st.k === 'letCall' || st.k === 'setCall') st.names.forEach((n) => opaque.add(n));
        else if (st.k === 'for' || st.k === 'forEach') opaque.add(st.v);
        walkE(st);
        for (const b of [(st as { then?: Stmt[] }).then, (st as { else?: Stmt[] }).else, (st as { body?: Stmt[] }).body]) if (Array.isArray(b)) walkS(b);
        if (st.k === 'switch') st.cases.forEach((c) => walkS(c.body));
      }
    };
    walkS(f.body);
    const missVar = new Set(opaque);
    const miss = (e: Expr): boolean => {
      if (dropped.has(e)) return false;
      switch (e.k) {
        case 'vNeed': case 'vConst': case 'vAbsent': case 'vText': case 'vList': case 'vListOn': return false;
        case 'mkNode': case 'mkRecord': return e.fields.some((x) => miss(x.e));
        // (a node's own fields were checked when it was built; what a printer finds no kind for it checks itself)
        case 'vField': return false;
        case 'var': return missVar.has(e.name);
        case 'call': return !NEVER_MISSING_CALLS.test(e.fn);
        default: return true;
      }
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const [n, es] of assigns) if (!missVar.has(n) && es.some(miss)) { missVar.add(n); changed = true; }
    }
    for (const x of sites) {
      if (x.k === 'mkNode') { for (const fl of x.fields) if (miss(fl.e)) for (const k of x.kinds) note(k, fl.name); }
      else if (x.k === 'mkRecord') { const key = recordKey(x.fields.map((fl) => fl.name)); for (const fl of x.fields) if (miss(fl.e)) note(key, fl.name); }
    }
  }
  return out;
}

type AttrCx = {
  inhK: Map<string, number>; synK: Map<string, number>; scalarInh: { name: string; dflt: Scalar }[];
  nodesAttrs: Set<string>; variants: (rule: string) => string[];
  /** Per Pratt rule, its reader-applied top attribute (topForm), if any. */
  topAttr: Map<string, string>;
  /** The context attributes a call of a rule sets (an rd rule's, a Pratt rule's spine one). */
  ctxOf: (rule: string) => string[];
  synDflt: (Scalar | undefined)[];
  /** The synthesized attributes some arm reads off a child's slot (kept per slot: the rest are not). */
  synSlotRead: Set<number>;
  /** The tokens whose escapes the lexer notes (ParserIR.identLike): a leaf of one is cooked by cookIdentSpan. */
  identLike: readonly string[];
  /** Some leaf is. */
  identSpans: boolean;
  /** Each child read's vNeed and the child's rule (see ArmCompiler.need). */
  needRule: Map<Expr, string | undefined>;
  /** What the plans say of the slots they find (slot-proof.ts, which holds each against every layout). */
  claims: Map<Expr, Claim>;
  kindFields: Map<string, string[]>;
  /** The engine arm that builds a template with holes as `term` says (its `substitution` case, read under the name `name`). */
  templateArm: (view: TemplateView, term: Term, name: string, where: string) => number;
};
/** How a plan's reads of slots are compiled: at a fixed position (fixed), a check of the one slot
 * at a fixed position (checked: an optional item, a branch, a marker), a scan of the scope's slots
 * (scan: what a repetition or an optional before the item makes dynamic), a walk over a
 * repetition's slots (list: a repeated child's items, a fold's iteration end). */
export type ReadStats = { fixed: number; checked: number; scan: number; list: number };
/** What an arm's call sites set: its equations, its children's names (by grammar node), its
 * threaded repetitions (by repetition node). */
type ArmSites = { eqs: Eqs; childOf: Map<RuleExpr, string>; threads: Map<RuleExpr, { k: number; init: ShapeInhVal; next: string }>; templates?: Map<RuleExpr, number>; readsTag?: (t: number) => boolean; wanted?: Set<number>; recs?: Map<RuleExpr, number> };
/** The steps of an engine arm's own sequence (the ones its accept site's condition conjoins), or
 * null where the engine prints the arm another way (an operator form; a led with a re-bind, whose
 * steps are also the cases of the re-bind method). */
function armTopSteps(r: RuleIR, key: string): Step[] | null {
  const own = armSteps(r, key);
  return own && ownSeq(own);
}
/** An arm's own sequence with every `seq` step spliced in: a seq only groups (the arm conjoins its
 * steps either way), so the shape form runs its parts as the arm's steps and a record can follow
 * each of them (a treeSitterRelax group's strict side is one seq step). */
function ownSeq(steps: Step[]): Step[] {
  // (`x+` is `x x*`: its first x is an iteration, which its marker comes before)
  const iteration = (s: Step, next: Step | undefined): boolean => next?.t === 'star' && s.src !== undefined && next.step.src === s.src;
  return steps.some((s) => s.t === 'seq') ? steps.flatMap((s, i) => (s.t === 'seq' && !iteration(s, steps[i + 1]) ? ownSeq(s.steps) : [s])) : steps;
}
function armSteps(r: RuleIR, key: string): Step[] | null {
  const i = Number(key.slice(3));
  if (r.kind === 'rd') return r.alts[i] ?? null;
  if (key.startsWith('led')) return r.ledRebind[i] === null || r.ledRebind[i] === undefined ? r.leds[i]?.steps ?? null : null;
  if (!key.startsWith('nud')) return null;
  const o = r.nudOrder[i];
  if (!o || !('index' in o)) return null;
  return o.kind === 'bracket' ? r.nudBrackets[o.index]!.steps : o.kind === 'seq' ? r.nudSeqs[o.index]! : o.kind === 'capped' ? r.nudCapped[o.index]!.steps : null;
}
/** The slot tags an arm's plans read (ArmCompiler.want; namedEnd reads every named one): only
 * those steps write a tag (Step.tag), the rest of the arm's slots keep -1. */
type Wants = { all: boolean; tags: Set<number> };
/** The separated lists that can be the last thing an item leaves. */
function lastSeps(e: RuleExpr): (RuleExpr & { type: 'sep' })[] {
  switch (e.type) {
    case 'sep': return [e];
    case 'group': case 'quantifier': return lastSeps(e.body);
    case 'alt': return e.items.flatMap(lastSeps);
    case 'seq': { const out: (RuleExpr & { type: 'sep' })[] = []; for (const x of [...e.items].reverse()) { out.push(...lastSeps(x)); if (!mayBeNothing(x)) break; } return out; }
    default: return [];
  }
}
/** The lists at an item's first (last) edge whose items can be empty: no tag shows such an item, its marker does (ArmCompiler.edgeMarks). */
function emptyItemLists(e: RuleExpr, last: boolean): (RuleExpr & { type: 'sep' })[] {
  switch (e.type) {
    case 'sep': return [...(mayBeNothing(e.element) ? [e] : []), ...emptyItemLists(e.element, last)];
    case 'group': case 'quantifier': return emptyItemLists(e.body, last);
    case 'alt': return e.items.flatMap((x) => emptyItemLists(x, last));
    case 'seq': { const out: (RuleExpr & { type: 'sep' })[] = []; for (const x of last ? [...e.items].reverse() : e.items) { out.push(...emptyItemLists(x, last)); if (!mayBeNothing(x)) break; } return out; }
    default: return [];
  }
}
/** The bodies of the repetitions in `e`. */
function repeated(e: RuleExpr, out = new Set<RuleExpr>()): Set<RuleExpr> {
  if (e.type === 'sep') { out.add(e.element); repeated(e.element, out); }
  else if (e.type === 'quantifier') { out.add(e.body); repeated(e.body, out); }
  else if (e.type === 'group') repeated(e.body, out);
  else if (e.type === 'seq' || e.type === 'alt') e.items.forEach((x) => repeated(x, out));
  return out;
}
function mayBeNothing(e: RuleExpr): boolean {
  switch (e.type) {
    case 'ref': case 'literal': return false;
    case 'group': return mayBeNothing(e.body);
    case 'quantifier': return e.kind !== '+' || mayBeNothing(e.body);
    case 'seq': return e.items.every(mayBeNothing);
    case 'alt': return e.items.length === 0 || e.items.some(mayBeNothing);
    default: return true;
  }
}
/** The tags of the leaves an item's first (last: `last`) slot can belong to, and whether it can
 * leave no slot: a read by tag of an alternation's first (last) slot needs no other of its tags. */
function edgeTags(num: Numbering, e: RuleExpr, last: boolean): { tags: number[]; nullable: boolean } {
  const t = num.tagOf.get(e);
  if (t !== undefined) return { tags: [t], nullable: e.type === 'literal' };   // a composed literal (ParserIR.gtComps) may leave none
  switch (e.type) {
    case 'group': return edgeTags(num, e.body, last);
    case 'quantifier': { const b = edgeTags(num, e.body, last); return { tags: b.tags, nullable: e.kind !== '+' || b.nullable }; }
    case 'sep': return { tags: edgeTags(num, e.element, last).tags, nullable: true };
    case 'seq': {
      const tags: number[] = [];
      for (const x of last ? [...e.items].reverse() : e.items) { const y = edgeTags(num, x, last); tags.push(...y.tags); if (!y.nullable) return { tags, nullable: false }; }
      return { tags, nullable: true };
    }
    case 'alt': {
      const ys = e.items.map((x) => edgeTags(num, x, last));
      return { tags: ys.flatMap((y) => y.tags), nullable: ys.length === 0 || ys.some((y) => y.nullable) };
    }
    default: return { tags: [], nullable: true };
  }
}
function childNames(info: ScopeInfo): Map<RuleExpr, string> {
  const out = new Map<RuleExpr, string>();
  const visit = (s: ScopeInfo): void => { for (const slot of s.slots.values()) { out.set(slot.node, slot.name); slot.branches?.forEach(visit); } };
  visit(info);
  return out;
}
/** A call site's value of an inherited attribute: a constant, or a copy of the caller's own. */
function inhVal(cx: AttrCx, eq: Term): ShapeInhVal {
  if (eq.t === 'const') return { c: eq.value };
  if (eq.t === 'inh' && cx.inhK.has(eq.attr)) return { copy: cx.inhK.get(eq.attr)! };
  throw new Error(`planShape: an inherited equation at a call site is a constant or a copy of the caller's attribute (S2), not ${eq.t}`);
}

/** The children an engine arm reads by position (offset from slot b). */
function positional(r: RuleIR, key: string, info: ArmInfo): Map<RuleExpr, number> {
  const m = new Map<RuleExpr, number>();
  if (info.form) {
    const order = info.form === 'binary' ? ['left', 'op', 'right'] : info.form === 'prefix' ? ['op', 'operand'] : ['operand', 'op'];
    order.forEach((nm, i) => m.set(info.slots.get(nm)!.node, i));
    return m;
  }
  const items = info.items ?? [];
  if (r.kind === 'pratt' && (key.startsWith('led') || key.startsWith('post'))) m.set(items[0]!, 0);
  if (r.kind === 'pratt' && key.startsWith('post')) m.set(items[1]!, 1);
  if (r.kind === 'pratt' && key.startsWith('nud') && r.nudOrder[Number(key.slice(3))]!.kind === 'tok') m.set(items[0]!, 0);
  return m;
}

/** The grammar node a slot-leaving step reads: a step takes its source from the outermost group around it. */
const leafOf = (e: RuleExpr): RuleExpr => (e.type === 'group' ? leafOf(e.body) : e);

/** The shape form of a rule's building steps: each slot-leaving step tagged, each marked
 * repetition body marked, every shared step printed in place; each call of an rd rule that
 * reads inherited attributes sets them (Step.inh), each threaded repetition threads its state
 * (Step.threadInit on the repetition, Step.thread on its marked body). */
function shapeSteps(r: RuleIR, tags: Map<string, Numbering>, marked: Map<RuleExpr, number>, sites: Map<string, ArmSites>, cx: AttrCx, tagStats: { sites: number; tagged: number; none: number }): RuleIR {
  const clone = (num: Numbering, site: ArmSites | undefined) => {
    const attached = new Set<RuleExpr>(), written = new Set<number>();
    const bodyOf = new Map<RuleExpr, { k: number; next: string }>();
    // threaded: the attributes whose thread runs around this step (its calls keep the state).
    const c = (s: Step, threaded: Set<number>): Step => {
      const o = { ...s } as Step & { share?: number };
      delete o.share;
      if (s.src && (s.t === 'lit' || s.t === 'tok' || s.t === 'rule' || s.t === 'ruleBp' || s.t === 'altlit')) { const t = num.tagOf.get(leafOf(s.src)); if (t !== undefined) { tagStats.sites++; if (site?.readsTag?.(t)) { o.tag = t; tagStats.tagged++; written.add(t); } } }
      const tpl = s.src && s.t === 'tok' ? site?.templates?.get(leafOf(s.src)) : undefined;
      if (tpl !== undefined) (o as { tpl?: number }).tpl = tpl;
      if (s.src && marked.has(s.src)) { o.mark = marked.get(s.src)!; if (s.none) tagStats.none++; }
      if (site && (s.t === 'rule' || s.t === 'ruleBp') && cx.ctxOf(s.name).length) {
        const kid = s.src ? site.childOf.get(leafOf(s.src)) : undefined;
        const inh: { k: number; v: ShapeInhVal }[] = [];
        for (const attr of cx.ctxOf(s.name)) {
          const k = cx.inhK.get(attr)!;
          if (threaded.has(k)) continue;
          const eq = kid === undefined ? undefined : site.eqs.get(attr)?.get(kid);
          // A Pratt arm handing one down is outside S2 (its construct is missing): the default.
          const v: ShapeInhVal = eq === undefined || eq.t === 'thread' || (eq.t === 'inh' && cx.variants(r.name).includes(eq.attr)) ? { c: cx.scalarInh[k]!.dflt } : inhVal(cx, eq as Term);   // the loader refuses a shape `own`
          inh.push({ k, v });
        }
        if (inh.length) o.inh = inh;
      }
      let inner = threaded;
      const th = site && s.src ? site.threads.get(s.src) : undefined;
      if (th && (s.t === 'star' || s.t === 'sep')) {
        o.threadInit = { k: th.k, v: th.init };
        attached.add(s.src!);
        bodyOf.set(s.t === 'star' ? s.step.src! : s.elem.src!, { k: th.k, next: th.next });
        inner = new Set([...threaded, th.k]);
      }
      const bt = s.src ? bodyOf.get(s.src) : undefined;
      if (bt) { if (o.mark === undefined) throw new Error(`planShape: ${r.name}: a threaded repetition's body is not marked`); o.thread = bt; }
      switch (o.t) {
        case 'star': o.step = c(o.step, inner); break;
        case 'sep': o.elem = c(o.elem, inner); break;
        case 'opt': case 'seq': case 'ctx': case 'mk': o.steps = o.steps.map((x) => c(x, inner)); break;
        case 'alt': o.branches = o.branches.map((b) => b.map((x) => c(x, inner))); break;
      }
      return o;
    };
    return (steps: Step[], own: boolean) => {
      const out = (own ? ownSeq(steps) : steps).map((x) => c(x, new Set()));
      for (const o of out) { const k = o.src ? site?.recs?.get(o.src) : undefined; if (k !== undefined) o.rec = k; }
      for (const [e, t] of num.tagOf) if (site?.wanted?.has(t) && !written.has(t)) throw new Error(`planShape: ${r.name}: a plan finds ${e.type === 'ref' ? e.name : e.type} by a tag no step writes`);
      for (const q of site?.threads.keys() ?? []) if (!attached.has(q)) throw new Error(`planShape: ${r.name}: a threaded repetition has no repetition step`);
      return out;
    };
  };
  const at = (key: string) => (steps: Step[]) => clone(tags.get(key)!, sites.get(key))(steps, armSteps(r, key) !== null);
  if (r.kind === 'rd') return { ...r, alts: r.alts.map((a, i) => at(`alt${i}`)(a)) } as RdRule;
  const p = r as PrattRule;
  const nudKey = (kind: string, index: number) => `nud${p.nudOrder.findIndex((x) => x.kind === kind && 'index' in x && x.index === index)}`;
  return {
    ...p,
    nudBrackets: p.nudBrackets.map((b, i) => ({ ...b, steps: at(nudKey('bracket', i))(b.steps) })),
    nudSeqs: p.nudSeqs.map((s, i) => at(nudKey('seq', i))(s)),
    nudCapped: p.nudCapped.map((c, i) => ({ ...c, steps: at(nudKey('capped', i))(c.steps) })),
    leds: p.leds.map((b, i) => ({ ...b, steps: at(`led${i}`)(b.steps) })),
    // a commit point's run is the plain form's shared step: here the arm's steps print in place
    ...(p.nudCut ? { nudCut: p.nudCut.map(({ run: _, ...c }) => c) } : {}),
  };
}

// ── Terms to construct plans ──
// A scope: the arm, a branch, or one iteration (`base`: the repetitions consumed to reach it), over
// the slots lo..hi (algo-ir variables), with the variables bound around it.
type Bound = { val: string; start: string; end: string; own?: boolean };   // own: a list that the reader may extend in place
// `origin`: the variable a fixed offset (Pos.lo) counts from (the arm's slot b; an iteration's first
// slot); `hiOk`: hi is the arm's last slot + 1 (Pos.hi counts back from it); `taken`: the branches
// (grammar items) known taken in this scope (a branch case's).
type CScope = { info: ScopeInfo; base: RuleExpr[]; lo: string; hi: string; outer?: CScope; vars: Map<string, Bound>; arm: boolean; origin: string; hiOk: boolean; taken: Set<RuleExpr> };
const startsWith = (a: RuleExpr[], p: RuleExpr[]): boolean => p.every((q, i) => a[i] === q);
/** Whether a branch can be taken and leave no slot. */
const canBeEmpty = (e: RuleExpr): boolean => {
  switch (e.type) {
    case 'ref': case 'literal': return false;
    case 'group': return canBeEmpty(e.body);
    case 'quantifier': return e.kind !== '+' || canBeEmpty(e.body);
    case 'seq': return e.items.every(canBeEmpty);
    case 'alt': return e.items.some(canBeEmpty);
    default: return true;   // sep, and what reads nothing
  }
};
const isListQ = (q: RuleExpr): boolean => q.type === 'sep' || (q.type === 'quantifier' && q.kind !== '?');

class ArmCompiler {
  private n = 0;
  private shape: Shape; private info: ArmInfo; private num: Numbering; private pos: Map<RuleExpr, number>; private lo0: number;
  private marked: Map<RuleExpr, number>; private cooks: Set<CookFn>; private cx: AttrCx; private eqs: Eqs;
  // Variants (compileVariants): the inherited attribute fixed to a value while one variant is
  // compiled; the values of terms that do not read it, computed once at the arm's top level.
  private fixed: [string, boolean] | null = null;
  private cache: Map<Term, Expr> | null = null;
  private root: Stmt[] = [];
  private armScope!: CScope;
  private at: Positions | null; private reads: ReadStats; private ownSyn: Set<number>;
  // The records (Positions.recs) this arm's plans read; recOk: this plan runs at the accept site
  // (the records are the ones just published), not later (a reader-applied top) or earlier (a thread).
  private usedRecs: Set<number>; private recOk = false;
  // The slot tags this arm's plans read (Wants): only those steps write a tag (Step.tag).
  private wants: Wants;
  // Under a case of `onKind`: the kinds the child of this name can be.
  private kinds = new Map<string, string[]>();
  // The slots of a template's parts (TemplateView's nodes, which are no grammar nodes: they have no tag).
  private known = new Map<RuleExpr, Expr>();
  private tpl: TemplateView | null = null;
  /** The template arm (AttrCx.templateArm) that builds each template reference of this arm. */
  private templates: Map<RuleExpr, number>;
  /** The arm's left operand is read by one term of it, once, and by nothing else. */
  private leftOnce: boolean;
  // The list items read by stride (a list with no marker): none may be marked by a later plan.
  private strided: Set<RuleExpr>;
  constructor(shape: Shape, info: ArmInfo, num: Numbering, pos: Map<RuleExpr, number>, lo0: number, marked: Map<RuleExpr, number>, cooks: Set<CookFn>, cx: AttrCx, eqs: Eqs, at: Positions | null, reads: ReadStats, ownSyn: Set<number>, usedRecs: Set<number> = new Set(), wants: Wants = { all: false, tags: new Set() }, strided: Set<RuleExpr> = new Set(), templates: Map<RuleExpr, number> = new Map(), leftOnce = false) {
    this.leftOnce = leftOnce;
    this.templates = templates;
    this.shape = shape; this.info = info; this.num = num; this.pos = pos; this.lo0 = lo0; this.marked = marked; this.cooks = cooks; this.cx = cx; this.eqs = eqs;
    this.at = at; this.reads = reads; this.ownSyn = ownSyn; this.usedRecs = usedRecs; this.wants = wants; this.strided = strided;
  }
  /** A read of the slot(s) of `slot` by tag: a node's own tag; an alternation's first (last) slot,
   * the tags its branches can begin (end) with (edgeTags): its other slots need no tag. */
  private want(slot: Slot, edge: 'first' | 'last'): void {
    if (slot.kind !== 'branch') { const t = this.num.tagOf.get(slot.node); if (t !== undefined) this.wants.tags.add(t); return; }
    for (const t of edgeTags(this.num, slot.node, edge === 'last').tags) this.wants.tags.add(t);
  }
  private tmp(): string { return `t${this.n++}`; }
  private kindsWith(child: string, fields: string[]): string[] { return (this.kinds.get(child) ?? [...this.cx.kindFields.keys()]).filter((k) => fields.every((f) => this.cx.kindFields.get(k)!.includes(f))); }

  private open(): Stmt[] {
    this.recOk = true;
    this.root = [
      { k: 'let', name: 'lo', ty: 'idx', init: bin('add', v('b'), int(this.lo0)) },
      { k: 'let', name: 'hi', ty: 'idx', init: call('slotTop') },
    ];
    this.armScope = { info: this.info, base: [], lo: 'lo', hi: 'hi', vars: new Map(), arm: true, origin: 'b', hiOk: true, taken: new Set() };
    return this.root;
  }
  compile(term: Term): Stmt[] {
    const out = this.open();
    const r = this.val(term, this.armScope, out);
    out.push({ k: 'return', es: [r] });
    return out;
  }
  /** A template's node, over the slots its matcher left: the head, then a hole and its part (a middle, last the tail) in turn. */
  compileTemplate(term: Term, view: TemplateView): Stmt[] {
    this.tpl = view;
    this.known.set(view.head, v('b'));
    return this.compile(term);
  }
  /** The value under `attr` = false (returned) and = true (altVal), sharing what does not read it. */
  compileVariants(term: Term, attr: string): Stmt[] {
    const out = this.open();
    this.cache = new Map();
    this.fixed = [attr, false];
    const f = this.bindVal(this.val(term, this.armScope, out), out);
    this.fixed = [attr, true];
    const t = this.bindVal(this.val(term, this.armScope, out), out);
    out.push({ k: 'run', call: call('altVal', v(t)) });
    out.push({ k: 'return', es: [v(f)] });
    return out;
  }
  /** A reader-applied top's construct (topForm): the inner value, and the layer's condition under
   * the attribute = true (topBit: kept per slot; a reader giving true applies the layer when it is
   * set). The condition under false must be false (a reader giving false reads the value). */
  compileWithTop(tf: { inner: Term; cond: Term }, attr: string): Stmt[] {
    const out = this.open();
    const r = this.bindVal(this.val(tf.inner, this.armScope, out), out);
    this.fixed = [attr, false];
    if (this.staticBool(tf.cond) !== false) no(`a reader-applied ${attr} whose layer applies under ${attr} = false`);
    this.fixed = [attr, true];
    out.push({ k: 'run', call: call('topBit', this.bool(tf.cond, this.armScope, out)) });
    this.fixed = null;
    out.push({ k: 'return', es: [v(r)] });
    return out;
  }
  /** A reader-applied top's layer node over the arm's value `x` spanning off..end. */
  compileTop(tf: { name: string; wrap: Term }): Stmt[] {
    this.root = [];
    const out = this.root;
    this.armScope = { info: this.info, base: [], lo: 'off', hi: 'end', vars: new Map([[tf.name, { val: 'x', start: 'off', end: 'end' }]]), arm: true, origin: 'off', hiOk: false, taken: new Set() };
    out.push({ k: 'return', es: [this.val(tf.wrap, this.armScope, out)] });
    return out;
  }
  /** A thread's next state over one iteration's slots lo..hi (the state: the attribute's current
   * value), and the repetition it threads. */
  threadNext(eq: ThreadEq, over: string, k: number): { q: RuleExpr; body: Stmt[] } {
    const slot = this.info.slots.get(over);
    if (!slot) throw new Error(`planShape: ${this.info.where}: thread over ${over}: no such child`);
    const at = slot.quants.map(isListQ).lastIndexOf(true);
    if (at < 0) throw new Error(`planShape: ${this.info.where}: thread over ${over}, which does not repeat`);
    if (slot.quants.slice(0, at).some(isListQ)) no(`a thread over a nested repetition (${over})`);
    const q = slot.quants[at]!;
    const body = q.type === 'sep' ? q.element : (q as { body: RuleExpr }).body;
    if (!this.marked.has(body)) this.marked.set(body, -2 - this.marked.size);
    this.root = [];
    const out = this.root;
    this.armScope = { info: this.info, base: [], lo: 'lo', hi: 'hi', vars: new Map(), arm: true, origin: 'b', hiOk: true, taken: new Set() };
    const acc = this.bindVal(call('inhVar', int(k)), out);
    out.push({ k: 'let', name: 'accS', ty: 'int', init: int(0) }, { k: 'let', name: 'accE', ty: 'int', init: int(0) });
    const it: CScope = { info: this.info, base: slot.quants.slice(0, at + 1), lo: 'lo', hi: 'hi', vars: new Map([[eq.acc, { val: acc, start: 'accS', end: 'accE' }]]), arm: false, origin: 'lo', hiOk: false, taken: new Set() };
    out.push({ k: 'return', es: [this.val(eq.next, it, out)] });
    return { q, body: out };
  }

  /** A statically known bool (a constant, the fixed attribute, and / or / not of them). */
  private staticBool(t: Term): boolean | undefined {
    switch (t.t) {
      case 'const': return typeof t.value === 'boolean' ? t.value : undefined;
      case 'inh': return this.fixed && this.fixed[0] === t.attr ? this.fixed[1] : undefined;
      case 'not': { const x = this.staticBool(t.arg); return x === undefined ? undefined : !x; }
      case 'and': case 'or': {
        const xs = t.args.map((a) => this.staticBool(a));
        if (t.t === 'and') return xs.includes(false) ? false : xs.every((x) => x === true) ? true : undefined;
        return xs.includes(true) ? true : xs.every((x) => x === false) ? false : undefined;
      }
      default: return undefined;
    }
  }
  private readsFixed(t: Term): boolean { if (!this.fixed) return false; let r = false; eachTerm(t, (x) => { if (x.t === 'inh' && x.attr === this.fixed![0]) r = true; }); return r; }
  /** A child slot's value: with its variant bits when its rule is a Pratt rule with variants (the
   * value this arm gives the child: its equation, else the default). */
  private childVal(idx: Expr, slot: Slot, out: Stmt[]): Expr {
    const vs = slot.rule ? this.cx.variants(slot.rule) : [];
    // A reader-applied top: under the value this arm gives the child (its equation, else the
    // default) = true, the read applies the slot's arm's top layer (slotValT).
    const ta = slot.rule ? this.cx.topAttr.get(slot.rule) : undefined;
    if (ta !== undefined) {
      const eq = this.eqs.get(ta)?.get(slot.name);
      if (eq?.t === 'thread') no(`a thread handing ${ta} to a Pratt rule's node`);
      const st = eq === undefined ? this.cx.scalarInh[this.cx.inhK.get(ta)!]!.dflt === true : this.staticBool(eq as Term);
      if (st === undefined) no(`a computed equation for the reader-applied ${ta}`);
      if (st) { const m = this.variantMask(vs, slot, out); return call('slotValT', idx, m); }
    }
    if (!vs.length) return call('slotVal', idx);
    const m = this.variantMask(vs, slot, out);
    return m.k === 'int' && m.v === 0 ? call('slotVal', idx) : call('slotValV', idx, m);
  }
  /** The variant bits this arm gives a child of a rule with variant attributes `vs`. */
  private variantMask(vs: string[], slot: Slot, out: Stmt[]): Expr {
    let mask = 0;
    const dyn: [number, Expr][] = [];
    vs.forEach((attr, j) => {
      const eq = this.eqs.get(attr)?.get(slot.name);
      if (eq?.t === 'thread') no(`a thread handing ${attr} to a Pratt rule's node`);
      const st = eq === undefined ? this.cx.scalarInh[this.cx.inhK.get(attr)!]!.dflt === true : this.staticBool(eq as Term);
      if (st === true) mask |= 1 << j;
      else if (st === undefined) dyn.push([j, this.bool(eq as Term, this.armScope, out)]);
    });
    if (!dyn.length) return int(mask);
    const m = this.bindInt(int(mask), out);
    for (const [j, c] of dyn) out.push({ k: 'if', c, then: [{ k: 'set', name: m, e: bin('add', v(m), int(1 << j)) }] });
    return v(m);
  }

  /** A child's value read as a child (vNeed), its rule noted: the check is dropped where that
   * rule can build no missing value (planShape's reachability pass). */
  private need(item: Expr, slot: Slot): Expr {
    const e: Expr = { k: 'vNeed', e: item };
    this.cx.needRule.set(e, slot.rule);
    this.claim(e, this.numbers(slot), 'in');   // (not on the item: dropNeeds puts it in e's place)
    return e;
  }
  /** Notes which slots `e` finds or reads (Claim), those numbered t0..t1 of the scope: held against every layout of the arm (slot-proof.ts). */
  private claim(e: Expr, range: [number, number] | null, is: Claim['is'], scope?: { lo: string | Expr; hi: string | Expr }, bodies?: Set<RuleExpr>): Expr {
    if (range === null) return e;
    const [t0, t1] = range, x = (y: string | Expr): Expr => (typeof y === 'string' ? v(y) : y);
    this.cx.claims.set(e, is === 'in' ? { is, t0, t1 } : { is, t0, t1, from: x(scope!.lo), to: x(scope!.hi), ...(bodies ? { bodies } : {}) });
    return e;
  }
  /** The slots a claim about a child covers: its scope's, and in the arm's own the children before the steps too (a led's left). */
  private where(r: { slot: Slot; scope: CScope }): { lo: string; hi: string } { return r.scope.arm && this.pos.has(r.slot.node) ? { lo: 'b', hi: r.scope.hi } : r.scope; }
  /** The numbers a claim names a child by; null: an operator form's child or a template's part, whose place is the form's own. */
  private numbers(slot: Slot): [number, number] | null { return this.known.has(slot.node) || (slot.kind !== 'branch' && !this.num.tagOf.has(slot.node)) ? null : this.range(slot); }
  private bindVal(e: Expr, out: Stmt[]): string { const t = this.tmp(); out.push({ k: 'let', name: t, ty: VAL as never, init: e }); return t; }
  private bindInt(e: Expr, out: Stmt[], ty: 'int' | 'idx' = 'int'): string { const t = this.tmp(); out.push({ k: 'let', name: t, ty, init: e }); return t; }

  private resolve(s: CScope, name: string): { slot: Slot; rest: RuleExpr[]; scope: CScope } {
    const slot = slotIn(s.info, name);
    if (slot && startsWith(slot.quants, s.base)) return { slot, rest: slot.quants.slice(s.base.length), scope: s };
    if (!s.outer) throw new Error(`planShape: no child ${name}`);
    return this.resolve(s.outer, name);
  }
  private lookupVar(s: CScope, name: string): Bound | undefined { return s.vars.get(name) ?? (s.outer ? this.lookupVar(s.outer, name) : undefined); }
  /** The tag range of a slot's items (a branch: all its branches). */
  private range(slot: Slot): [number, number] {
    if (slot.kind === 'branch') {
      const tpl = this.shape.grammar.templateViews.has(slot.node) ? this.num.tagOf.get(slot.node) : undefined;
      if (tpl !== undefined) return [tpl, tpl];
      const rs = this.num.branchRange.get(slot.node)!;
      return [rs[0]![0], rs[rs.length - 1]![1]];
    }
    const t = this.num.tagOf.get(slot.node);
    if (t === undefined) throw new Error(`planShape: ${this.info.where}: child ${slot.name} has no tag`);
    return [t, t];
  }
  /** Where the arm's structure fixes the slot of `r` (FUSED: Pos), as an index expression, and
   * whether the item is there for sure in the reading scope; null: its position is dynamic. */
  private fixedAt(r: { slot: Slot; rest: RuleExpr[]; scope: CScope }, node: RuleExpr = r.slot.node): { idx: Expr; sure: boolean } | null {
    const k = this.known.get(node);
    if (k) return { idx: k, sure: true };
    if (r.rest.some(isListQ)) return null;
    const p0 = this.pos.get(node);
    if (p0 !== undefined && r.scope.arm) return { idx: bin('add', v('b'), int(p0)), sure: true };
    const p = this.at?.pos.get(node);
    if (!p) return null;
    const sure = p.conds !== null && p.conds.every((c) => r.scope.taken.has(c));
    if (p.lo !== null && p.rec === null) return { idx: p.lo === 0 ? v(r.scope.origin) : bin('add', v(r.scope.origin), int(p.lo)), sure };
    // Past a variable-width item of the arm: from the stack length recorded after it.
    if (p.lo !== null && this.recOk) { const q = this.rec(p.rec!); return { idx: p.lo === 0 ? q : bin('add', q, int(p.lo)), sure }; }
    // From the end: the slot's last slot, so only for an item of one slot.
    if (p.hi !== null && r.scope.hiOk && this.at!.width(node) === 1) return { idx: bin('sub', v(r.scope.hi), int(p.hi + 1)), sure };
    return null;
  }
  private rec(k: number): Expr { this.usedRecs.add(k); return call('slotRec', int(k)); }
  /** The slots a search for `node`'s items covers: the scope's, narrowed in the arm's own scope
   * to the extent of the item of the arm's sequence the node is in (its start where a record
   * gives it, its end where a record follows it): a node's tags are its own, so the result is the
   * whole scope's. */
  private bounds(scope: CScope, node: RuleExpr): { lo: Expr; hi: Expr } {
    const out = { lo: v(scope.lo) as Expr, hi: v(scope.hi) as Expr };
    const x = this.recOk && scope.origin === 'b' ? this.at?.top.get(node) : undefined;
    if (x === undefined) return out;
    const p = this.at!.pos.get(x), k = this.at!.after.get(x);
    if (p && p.lo !== null && p.rec !== null) out.lo = p.lo === 0 ? this.rec(p.rec) : bin('add', this.rec(p.rec), int(p.lo));
    if (k !== undefined) out.hi = this.rec(k);
    return out;
  }
  /** The marker number of the repetition body `body`, which is marked from here on. */
  private mark(body: RuleExpr): number { if (!this.marked.has(body)) this.marked.set(body, -2 - this.marked.size); return this.marked.get(body)!; }
  /** The first (last) slot in lo..hi of `node`, given the first (last) with a tag of it: a list it can begin (end) with may have empty
   * items there, whose markers say where they are. */
  private edgeMarks(node: RuleExpr, last: boolean, i: Expr, lo: Expr, hi: Expr, out: Stmt[]): Expr {
    const marks = node.type === 'alt' ? emptyItemLists(node, last).map((s) => this.mark(s.element)) : [];
    if (marks.length === 0) return i;
    const name = this.bindInt(i, out), x = v(name);
    for (const mt of marks) {
      const m = v(this.bindInt(call(last ? 'slotFindLast' : 'slotFind', lo, hi, int(mt), int(mt)), out));
      out.push({ k: 'if', c: last ? bin('gt', m, x) : bin('and', bin('ge', m, int(0)), bin('or', bin('lt', x, int(0)), bin('lt', m, x))), then: [{ k: 'set', name, e: m }] });
    }
    return x;
  }
  /** Whether the item `r` (an alternation that may have left no slot) is there: true, or where a slot of the optional it is in is, or a
   * marker of the repetition it is in the body of. */
  private isThere(r: { slot: Slot; rest: RuleExpr[]; scope: CScope }, out: Stmt[]): Expr | true {
    const q = r.rest.at(-1);
    if (q === undefined) return true;
    const body = q.type === 'sep' ? q.element : (q as { body: RuleExpr }).body;
    const w = this.bounds(r.scope, q);
    this.reads.scan++;
    if (isListQ(q)) { const mt = this.mark(body); return bin('ge', v(this.bindInt(this.claim(call('slotFind', w.lo, w.hi, int(mt), int(mt)), [mt, mt], 'first', r.scope), out)), int(0)); }
    // An optional that took no token is not there, so one that is has a slot.
    const tags: number[] = [], walk = (e: RuleExpr): void => { const t = this.num.tagOf.get(e); if (t !== undefined) tags.push(t); else if (e.type === 'group' || e.type === 'quantifier') walk(e.body); else if (e.type === 'sep') walk(e.element); else if (e.type === 'seq' || e.type === 'alt') e.items.forEach(walk); };
    walk(body);
    if (tags.length === 0) return { k: 'bool', v: false };
    for (const t of tags) this.wants.tags.add(t);
    const t0 = Math.min(...tags), t1 = Math.max(...tags);
    return bin('ge', v(this.bindInt(this.claim(call('slotFind', w.lo, w.hi, int(t0), int(t1)), [t0, t1], 'first', r.scope), out)), int(0));
  }
  /** The last slot of an alternation, given the last with a tag of it: the trailing separator of a list it may end with. */
  private separated(node: RuleExpr, i: Expr, hi: Expr): Expr {
    if (node.type !== 'alt') return i;
    for (const s of lastSeps(node)) {
      const tags = edgeTags(this.num, s.element, true).tags;
      i = call('slotSep', i, hi, int(Math.min(...tags)), int(Math.max(...tags)), { k: 'str', v: s.delimiter });
    }
    return i;
  }
  /** The last slot of an alternation whose first slot is `idx`, where the arm's structure gives
   * it: every branch leaves the same number of slots, or a record follows it; else null. */
  private lastOf(slot: Slot, idx: Expr): Expr | null {
    const w = this.at?.width(slot.node) ?? null;
    if (w !== null && w >= 1) return w === 1 ? idx : bin('add', idx, int(w - 1));
    const k = this.recOk ? this.at?.after.get(slot.node) : undefined;
    return k === undefined ? null : bin('sub', this.rec(k), int(1));
  }
  /** The index of the first slot in lo..hi with a tag in t0..t1 (-1: none): at the fixed position
   * when there is one (a check of that one slot when the item may be absent), else a scan. */
  private find(r: { slot: Slot; rest: RuleExpr[]; scope: CScope }, out: Stmt[]): { idx: string; sure: boolean } {
    const f = this.fixedAt(r);
    const nums = this.numbers(r.slot), says = (e: Expr): Expr => this.claim(e, nums, 'first', this.where(r), r.slot.kind === 'branch' ? repeated(r.slot.node) : undefined);
    // (an alternation that is there may have taken a branch that left nothing: its first slot is looked for)
    if (f && f.sure && !this.mayBeNone(r.slot)) { this.reads.fixed++; return { idx: this.bindInt(says({ ...f.idx }), out), sure: true }; }
    const [t0, t1] = this.range(r.slot);
    this.want(r.slot, 'first');
    if (f && !startsMarked(r.slot.node)) { this.reads.checked++; return { idx: this.bindInt(says(call('slotAt', f.idx, v(r.scope.lo), v(r.scope.hi), int(t0), int(t1))), out), sure: false }; }
    this.reads.scan++;
    const w = this.bounds(r.scope, r.slot.node), lo = f ? f.idx : w.lo;
    const e = this.edgeMarks(r.slot.node, false, call('slotFind', lo, w.hi, int(t0), int(t1)), lo, w.hi, out);
    return { idx: this.bindInt(says({ ...e }), out), sure: false };
  }
  /** Whether `slot` is an alternation with a branch that can leave no slot. (A template's part has its own case: branchCase.) */
  private mayBeNone(slot: Slot): boolean { return slot.kind === 'branch' && !this.known.has(slot.node) && canBeEmpty(slot.node); }
  /** The index of the single item of `name` (-1: absent), as an int variable; `sure`: never -1. */
  private one(s: CScope, name: string, out: Stmt[]): { idx: string; slot: Slot; scope: CScope; sure: boolean } {
    const r = this.resolve(s, name);
    if (r.rest.some(isListQ)) no(`one item of the repeated child ${name}`);
    const f = this.find(r, out);
    return { idx: f.idx, slot: r.slot, scope: r.scope, sure: f.sure };
  }
  /** `then` when the item `o` is there, else `otherwise`; just `then` when it is there for sure. */
  private ifThere(o: { idx: string; sure: boolean }, then: (o: Stmt[]) => Expr, otherwise: (o: Stmt[]) => Expr, out: Stmt[]): Expr {
    if (o.sure) return then(out);
    return this.choose(bin('ge', v(o.idx), int(0)), then, otherwise, out);
  }
  /** Statements: `x = then` when cond, else `x = otherwise` (each compiled in its own branch). */
  private choose(cond: Expr, then: (o: Stmt[]) => Expr, otherwise: (o: Stmt[]) => Expr, out: Stmt[]): Expr {
    const x = this.tmp();
    out.push({ k: 'let', name: x, ty: VAL as never, init: { k: 'vAbsent' } });
    const a: Stmt[] = []; a.push({ k: 'set', name: x, e: then(a) });
    const b: Stmt[] = []; b.push({ k: 'set', name: x, e: otherwise(b) });
    out.push({ k: 'if', c: cond, then: a, else: b });
    return v(x);
  }
  private boolVal(c: Expr, out: Stmt[]): Expr { return this.choose(c, () => ({ k: 'vConst', v: true }), () => ({ k: 'vConst', v: false }), out); }

  private bool(t: Term, s: CScope, out: Stmt[]): Expr {
    const st = this.staticBool(t);
    if (st !== undefined) return { k: 'bool', v: st };
    switch (t.t) {
      case 'present': return this.present(s, t.name, out);
      case 'not': return { k: 'not', e: this.bool(t.arg, s, out) };
      case 'and': case 'or': {
        const x = this.tmp();
        out.push({ k: 'let', name: x, ty: 'bool', init: { k: 'bool', v: t.t === 'and' } });
        // Short-circuit: each later argument only while the result is still undecided.
        let level = out;
        for (const a of t.args) {
          if (this.staticBool(a) === (t.t === 'and')) continue;   // decides nothing
          const inner: Stmt[] = [];
          inner.push({ k: 'set', name: x, e: this.bool(a, s, inner) });
          level.push({ k: 'if', c: t.t === 'and' ? v(x) : { k: 'not', e: v(x) }, then: inner });
          level = inner;
        }
        return v(x);
      }
      default: return { k: 'vIs', e: this.val(t, s, out), v: true };
    }
  }
  private present(s: CScope, name: string, out: Stmt[]): Expr {
    if (this.lookupVar(s, name)) no('present of a nodes variable');
    const r = this.resolve(s, name);
    if (this.mayBeNone(r.slot)) {
      // No slot shows that such an alternation is there.
      const is = this.isThere(r, out);
      return is === true ? { k: 'bool', v: true } : is;
    }
    const f = this.find(r, out);
    return f.sure ? { k: 'bool', v: true } : bin('ge', v(f.idx), int(0));
  }
  /** An alternation's text from its first slot to `end`. (Of one empty item alone there is none: its marker starts after the end before it.) */
  private textTo(idx: string, slot: Slot, end: Expr, out: Stmt[]): Expr & { k: 'call' } {
    if (!emptyItemLists(slot.node, true).length) return call('srcText', call('slotOff', v(idx)), end);
    const a = this.bindInt(call('slotOff', v(idx)), out), b = this.bindInt(end, out);
    out.push({ k: 'if', c: bin('lt', v(b), v(a)), then: [{ k: 'set', name: b, e: v(a) }] });
    return call('srcText', v(a), v(b));
  }
  private text(idx: string, slot: Slot, scope: CScope, out: Stmt[]): Expr & { k: 'call' } {
    if (slot.kind === 'branch') {
      // The alternation's last slot: fixed when it ends at a fixed offset from the arm's end.
      const p = this.at?.pos.get(slot.node);
      if (p && p.hi !== null && scope.hiOk && !slot.quants.slice(scope.base.length).some(isListQ)) {
        this.reads.fixed++;
        return this.textTo(idx, slot, this.claim(call('slotEnd', bin('sub', v(scope.hi), int(p.hi + 1))), this.range(slot), 'end', scope, repeated(slot.node)), out);
      }
      const [t0, t1] = this.range(slot);
      const end = slot.quants.slice(scope.base.length).some(isListQ) ? null : this.lastOf(slot, v(idx));
      if (end) { this.reads.fixed++; return this.textTo(idx, slot, this.claim(call('slotEnd', end), this.range(slot), 'end', scope, repeated(slot.node)), out); }
      this.reads.scan++;
      this.want(slot, 'last');
      const hi = this.bounds(scope, slot.node).hi, e = this.edgeMarks(slot.node, true, call('slotFindLast', v(idx), hi, int(t0), int(t1)), v(idx), hi, out);
      const last = this.bindInt(this.separated(slot.node, e, hi), out);
      return this.textTo(idx, slot, call('slotEnd', v(last)), out);
    }
    return call('srcText', call('slotOff', v(idx)), call('slotEnd', v(idx)));
  }
  private spanEdge(s: CScope, name: string, edge: 'start' | 'end', out: Stmt[]): Expr {
    const b = this.lookupVar(s, name);
    if (b) return v(edge === 'start' ? b.start : b.end);
    const r = this.resolve(s, name);
    const f = this.fixedAt(r), nums = this.numbers(r.slot), says = (e: Expr): Expr => this.claim(e, nums, edge === 'start' ? 'first' : 'last', this.where(r));
    if (f && f.sure && (r.slot.kind !== 'branch' || this.known.has(r.slot.node))) { this.reads.fixed++; return says(call(edge === 'start' ? 'slotOff' : 'slotEnd', f.idx)); }
    // An alternation there for sure whose branches all leave the same number of slots (one at least).
    const w = r.slot.kind === 'branch' ? this.at?.width(r.slot.node) ?? null : null;
    if (f && f.sure && w !== null && w >= 1) { this.reads.fixed++; return says(edge === 'start' ? call('slotOff', f.idx) : call('slotEnd', w === 1 ? f.idx : bin('add', f.idx, int(w - 1)))); }
    const [t0, t1] = this.range(r.slot);
    // One item at a known position that may be absent: the check of that slot (the scan's result).
    this.want(r.slot, edge === 'start' ? 'first' : 'last');
    if (f && r.slot.kind !== 'branch') { this.reads.checked++; return call(edge === 'start' ? 'slotOff' : 'slotEnd', v(this.bindInt(says(call('slotAt', f.idx, v(r.scope.lo), v(r.scope.hi), int(t0), int(t1))), out))); }
    this.reads.scan++;
    const sw = this.bounds(r.scope, r.slot.node);
    const i = this.bindInt(edge === 'start' ? call('slotFind', sw.lo, sw.hi, int(t0), int(t1)) : this.separated(r.slot.node, call('slotFindLast', sw.lo, sw.hi, int(t0), int(t1)), sw.hi), out);
    return call(edge === 'start' ? 'slotOff' : 'slotEnd', v(i));
  }
  /** The slots between one item of a list and the next, where the list is the whole extent read
   * (its own item of the arm's sequence, a record or a fixed position on either side) and holds
   * nothing else: a one-slot item repeated (1) or separated by a one-slot delimiter (2); else null
   * (the items are told by their tag). An unmarked list only: a marked one has a marker before
   * each item (ShapePlan: a list read by stride whose repetition another plan marks later fails). */
  private stride(r: { slot: Slot; rest: RuleExpr[]; scope: CScope }): { start: Expr; step: number } | null {
    if (r.rest.length !== 1 || !this.recOk || r.scope.origin !== 'b' || !this.at) return null;
    const q = r.rest[0]!;
    const el = q.type === 'sep' ? q.element : q.type === 'quantifier' ? q.body : null;
    if (el !== r.slot.node || this.at.width(el) !== 1 || this.at.top.get(el) !== q || this.marked.has(el)) return null;
    const p = this.at.pos.get(q);
    if (!p || p.lo === null || p.conds === null || !p.conds.every((c) => r.scope.taken.has(c)) || (this.at.after.get(q) === undefined && p.hi !== 0)) return null;
    this.strided.add(el);
    const o = p.rec === null ? v('b') : this.rec(p.rec);
    return { start: p.lo === 0 ? o : bin('add', o, int(p.lo)), step: q.type === 'sep' ? 2 : 1 };
  }
  /** The end of an iteration's last named slot: where the body's last named leaf is there in
   * every iteration at a fixed offset, that slot's end; else namedEnd (which reads every named tag). */
  private namedEndOf(it: CScope, item: RuleExpr): Expr {
    // (a leaf of a repetition inside this one has its position in THAT one's iteration: null)
    const leaves: (RuleExpr | null)[] = [];
    const walk = (e: RuleExpr, own = true): void => {
      if (this.num.tagOf.has(e)) { if ((this.num.tagOf.get(e)! & 1) === 0) leaves.push(own ? e : null); return; }
      if (e.type === 'group') walk(e.body, own);
      else if (e.type === 'quantifier') walk(e.body, own && !isListQ(e));
      else if (e.type === 'sep') walk(e.element, false);
      else if (e.type === 'seq' || e.type === 'alt') e.items.forEach((x) => walk(x, own));
    };
    walk(item);
    const last = leaves.pop();
    const p = last && this.at?.pos.get(last);
    if (p && p.lo !== null && p.rec === null && p.conds?.length === 0) { this.reads.fixed++; return call('slotEnd', p.lo === 0 ? v(it.origin) : bin('add', v(it.origin), int(p.lo))); }
    this.wants.all = true;
    return call('namedEnd', v(it.lo), v(it.hi));
  }
  /** The iterations of the repetition holding `over`: a loop over its markers, from the last one with `right`. */
  private iterations(s: CScope, over: string, out: Stmt[], each: (it: CScope, body: Stmt[], item: RuleExpr) => void, right = false): void {
    const r = this.resolve(s, over);
    if (this.tpl !== null && r.rest[0] === this.tpl.iter) {
      if (right) no(`a fold from the right over a template's parts (${over})`);
      // A template's holes: the hole's slot, then its part's, up to the last slot.
      const m = this.tmp(), loop: Stmt[] = [], hi = v(this.armScope.hi);
      out.push({ k: 'let', name: m, ty: 'idx', init: bin('add', v('b'), int(1)) });
      this.known.set(this.tpl.expr, v(m)); this.known.set(this.tpl.part, bin('add', v(m), int(1)));
      each({ info: r.scope.info, base: [this.tpl.iter], lo: m, hi: this.armScope.hi, outer: s, vars: new Map(), arm: false, origin: m, hiOk: false, taken: new Set() }, loop, this.tpl.iter);
      loop.push({ k: 'set', name: m, e: bin('add', v(m), int(2)) });
      out.push({ k: 'while', c: bin('lt', v(m), hi), body: loop });
      return;
    }
    const at = r.rest.map(isListQ).lastIndexOf(true);
    // Optionals around the repetition are fine: absent, it has no iteration (no marker).
    if (at < 0 || r.rest.slice(0, at).some(isListQ)) no(at < 0 ? `iterations of ${over}, which repeats in no list` : `iterations of a nested repetition (${over})`);
    const q = r.rest[at]!;
    const body = q.type === 'sep' ? q.element : (q as { body: RuleExpr }).body;
    const mt = this.mark(body);
    const scope = (lo: string, hi: string): CScope => ({ info: r.scope.info, base: [...r.scope.base, ...r.rest.slice(0, at + 1)], lo, hi, outer: s, vars: new Map(), arm: false, origin: lo, hiOk: false, taken: new Set() });
    if (right) {
      // Each marker is searched for from the one after it (from the end: the last); an iteration ends where that one is.
      const m = this.tmp(), hi = this.tmp(), lo = this.tmp(), iw = this.bounds(r.scope, q), before = (): Expr => call('slotFindLast', iw.lo, v(hi), int(mt), int(mt));
      this.reads.scan++;
      out.push({ k: 'let', name: hi, ty: 'idx', init: iw.hi }, { k: 'let', name: m, ty: 'int', init: before() });
      const loop: Stmt[] = [{ k: 'let', name: lo, ty: 'idx', init: bin('add', v(m), int(1)) }];
      each(scope(lo, hi), loop, body);
      loop.push({ k: 'set', name: hi, e: v(m) }, { k: 'set', name: m, e: before() });
      out.push({ k: 'while', c: bin('ge', v(m), int(0)), body: loop });
      return;
    }
    const m = this.tmp(), nx = this.tmp(), ih = this.tmp();
    // The first marker: at the repetition's fixed position when it has one (absent: no iteration);
    // the next: past one iteration's slots when the body leaves a fixed number (and a separated
    // list's delimiter), else a scan of the iteration's slots.
    const f = this.fixedAt({ slot: r.slot, rest: r.rest.slice(0, at), scope: r.scope }, q);
    if (f) this.reads.checked++; else this.reads.scan++;
    const iw = this.bounds(r.scope, q);
    out.push({ k: 'let', name: m, ty: 'int', init: this.claim(f ? call('slotAt', f.idx, v(r.scope.lo), v(r.scope.hi), int(mt), int(mt)) : call('slotFind', iw.lo, iw.hi, int(mt), int(mt)), [mt, mt], 'first', r.scope) });
    const w = this.at?.width(body) ?? null;
    if (w !== null) this.reads.checked++; else this.reads.scan++;
    const loop: Stmt[] = [
      { k: 'let', name: nx, ty: 'int', init: this.claim(w !== null ? call('slotAt', bin('add', v(m), int(1 + w + (q.type === 'sep' ? 1 : 0))), v(r.scope.lo), v(r.scope.hi), int(mt), int(mt)) : call('slotFind', bin('add', v(m), int(1)), iw.hi, int(mt), int(mt)), [mt, mt], 'first', { lo: bin('add', v(m), int(1)), hi: r.scope.hi }) },
      { k: 'let', name: ih, ty: 'idx', init: iw.hi },
      { k: 'if', c: bin('ge', v(nx), int(0)), then: [{ k: 'set', name: ih, e: v(nx) }] },
    ];
    const lo = this.tmp();
    loop.push({ k: 'let', name: lo, ty: 'idx', init: bin('add', v(m), int(1)) });
    each(scope(lo, ih), loop, body);
    loop.push({ k: 'set', name: m, e: v(nx) });
    out.push({ k: 'while', c: bin('ge', v(m), int(0)), body: loop });
  }

  /** Term t's value. A list term opens its list (vNewList), pushes each item only once the item's
   * own value is bound, and returns the vList that closes it, which every caller reads (binds,
   * returns, tests) before a list opened earlier gets another push or is closed: so a plan's lists
   * nest last-in first-out (a list opened later is closed first), and a
   * printer may keep them all on one stack (the Rust builder's list stack). */
  val(t: Term, s: CScope, out: Stmt[]): Expr {
    // Variants: a term that does not read the fixed attribute, at the arm's top level, is
    // computed once for both (its value is visible to everything compiled after it).
    const top = this.cache !== null && out === this.root && s === this.armScope && t.t !== 'const' && t.t !== 'absent' && t.t !== 'var';
    if (top && !this.readsFixed(t)) {
      const hit = this.cache!.get(t);
      if (hit) return hit;
      const x = v(this.bindVal(this.val1(t, s, out), out));
      this.cache!.set(t, x);
      return x;
    }
    return this.val1(t, s, out);
  }
  private val1(t: Term, s: CScope, out: Stmt[]): Expr {
    switch (t.t) {
      case 'name': case 'union': case 'repeated': case 'within': case 'without': case 'count': case 'less': case 'trailing': throw new Error(`\`${t.t}\` is an operator of a checks spec`);   // the loader refuses it in a shape
      case 'const': return { k: 'vConst', v: t.value };
      case 'absent': return { k: 'vAbsent' };
      case 'inh': {
        if (this.fixed && this.fixed[0] === t.attr) return { k: 'vConst', v: this.fixed[1] };
        if (this.cx.nodesAttrs.has(t.attr)) return no(`the nodes attribute ${t.attr}`);
        const k = this.cx.inhK.get(t.attr);
        if (k === undefined) throw new Error(`planShape: no inherited attribute ${t.attr}`);
        if (this.cx.variants(this.info.rule).includes(t.attr)) throw new Error(`planShape: ${this.info.where}: inh(${t.attr}) outside its variants`);
        return call('inhVar', int(k));
      }
      case 'syn': {
        const k = this.cx.synK.get(t.attr);
        if (k === undefined) throw new Error(`planShape: no synthesized attribute ${t.attr}`);
        // The node's own: computed only by an arm with an equation; any other has the default.
        if (t.name === undefined) return this.ownSyn.has(k) ? call('selfSyn', int(k)) : { k: 'vConst', v: (this.cx.synDflt[k] ?? null) as Scalar };
        const o = this.one(s, t.name, out);
        this.cx.synSlotRead.add(k);
        return this.ifThere(o, () => call('slotSyn', int(k), v(o.idx)), () => ({ k: 'vAbsent' }), out);
      }
      case 'get': {
        const o = this.one(s, t.name, out);
        const item = this.childVal(v(o.idx), o.slot, out);
        return this.ifThere(o, () => call('recGet', this.need(item, o.slot), { k: 'str', v: t.field }), () => ({ k: 'vAbsent' }), out);
      }
      case 'dropLastIf': {
        const l = this.bindVal(this.val(t.list, s, out), out);
        return call('vDropLast', v(l), this.bool(t.cond, s, out));
      }
      case 'child': {
        const r = this.resolve(s, t.name);
        if (r.slot.kind !== 'node') throw new Error(`planShape: ${this.info.where}: child ${t.name} is a ${r.slot.kind}`);
        if (cardOf(r.rest) === 'many') {
          if (this.tpl !== null && r.rest[0] === this.tpl.iter) {
            const l = this.tmp();
            out.push({ k: 'let', name: l, ty: VALS as never, init: { k: 'vNewList' } });
            this.iterations(s, t.name, out, (it, body) => { const e = this.val(t, it, body); body.push({ k: 'vPush', list: l, e }); });
            return { k: 'vList', e: v(l) };
          }
          // A list: every item, in order. An optional inside the repetition would leave holes the
          // tags cannot show (S1: no array holes).
          // An optional inside the repetition: one element per iteration, null where it is absent.
          const lastList = r.rest.map(isListQ).lastIndexOf(true);
          if (r.rest.slice(lastList + 1).some((q) => q.type === 'quantifier' && q.kind === '?')) return this.holes(s, t.name, out);
          const [t0] = this.range(r.slot);
          this.reads.list++;
          const l = this.tmp(), i = this.tmp();
          out.push({ k: 'let', name: l, ty: VALS as never, init: { k: 'vNewList' } });
          const lw = this.bounds(r.scope, r.slot.node);
          const lh = lw.hi.k === 'var' ? lw.hi : v(this.bindInt(lw.hi, out, 'idx'));
          const stride = this.stride(r);
          if (stride === null) this.want(r.slot, 'first');
          out.push({ k: 'let', name: i, ty: 'idx', init: stride?.start ?? lw.lo });
          const item = this.childVal(v(i), r.slot, out);
          out.push({ k: 'while', c: bin('lt', v(i), lh), body: [
            ...(stride === null
              ? [{ k: 'if', c: bin('eq', call('slotTag', v(i)), int(t0)), then: [{ k: 'vPush', list: l, e: this.need(item, r.slot) }] } as Stmt]
              : [{ k: 'vPush', list: l, e: this.need(item, r.slot) } as Stmt]),
            { k: 'set', name: i, e: bin('add', v(i), int(stride?.step ?? 1)) },
          ] });
          return this.claim({ k: 'vList', e: v(l) }, this.numbers(r.slot), 'all', r.scope);
        }
        const o = this.one(s, t.name, out);
        const item = this.childVal(v(o.idx), o.slot, out);
        return this.ifThere(o, () => (this.need(item, o.slot)), () => ({ k: 'vAbsent' }), out);
      }
      case 'text': {
        if (t.name === undefined) return call('textSpan', v('off'), v('end'));
        if (t.to !== undefined) return call('textSpan', this.spanEdge(s, t.name, 'start', out), this.spanEdge(s, t.to, 'end', out));
        const { name } = t, o = this.one(s, name, out), textOf = (b: Stmt[]): Expr => call('textSpan', ...this.text(o.idx, o.slot, o.scope, b).args);
        // (of an alternation that is there and took a branch with no slot: the empty text)
        return this.ifThere(o, textOf, (b) => {
          const is = this.mayBeNone(o.slot) ? this.isThere(this.resolve(s, name), b) : null, none = (): Expr => call('textSpan', v('off'), v('off'));
          return is === null ? { k: 'vAbsent' } : is === true ? none() : this.choose(is, none, () => ({ k: 'vAbsent' }), b);
        }, out);
      }
      case 'cook': {
        this.cooks.add(t.fn as CookFn);   // the loader refuses a shape the checks' own (CHECK_COOK_FNS)
        const o = this.one(s, t.name, out);
        // An IdentifierName of one name token: its span, unless it has an escape (cookIdentSpan).
        const tok = o.slot.kind === 'leaf' && o.slot.node.type === 'ref' && this.shape.grammar.tokens.has(o.slot.node.name) ? o.slot.node.name : null;
        if (t.fn === 'identifierName' && tok !== null && this.cx.identLike.includes(tok)) {
          this.cx.identSpans = true;
          return this.ifThere(o, (b) => call('cookIdentSpan', ...this.text(o.idx, o.slot, o.scope, b).args), () => ({ k: 'vAbsent' }), out);
        }
        return this.ifThere(o, (b) => call(`cook_${t.fn}`, this.text(o.idx, o.slot, o.scope, b)), () => ({ k: 'vAbsent' }), out);
      }
      case 'present': case 'and': case 'or': case 'not': return this.boolVal(this.bool(t, s, out), out);
      case 'armOf': {
        // (the branch is told by its own slots; the alternation's place is not asked: a branch that left nothing has none)
        const r = this.resolve(s, t.name);
        if (r.slot.kind === 'branch' && !r.rest.some(isListQ)) return this.branchCase(r.slot, r.scope, out, (_bn, name) => ({ k: 'vConst', v: name }), () => ({ k: 'vAbsent' }));
        const o = this.one(s, t.name, out);
        return this.ifThere(o, () => call('slotArmName', v(o.idx)), () => ({ k: 'vAbsent' }), out);
      }
      case 'node': {
        const kind = t.type.t === 'const' ? this.val(t.type, s, out) : v(this.bindVal(this.val(t.type, s, out), out));
        const fields = Object.entries(t.fields).map(([name, x]) => ({ name, e: v(this.bindVal(this.val(x, s, out), out)) }));
        let start: Expr = v('off'), end: Expr = v('end');
        const sp = t.span;
        if (sp && 'inside' in sp) {
          const [open, close] = this.resolve(s, sp.inside).slot.delims!;
          start = v(this.bindInt(bin('add', this.spanEdge(s, sp.inside, 'start', out), int(open.length)), out));
          end = v(this.bindInt(bin('sub', this.spanEdge(s, sp.inside, 'end', out), int(close.length)), out));
        }
        else if (sp && 'after' in sp) { start = end = v(this.bindInt(this.spanEdge(s, sp.after, 'end', out), out)); }
        else if (sp) { start = v(this.bindInt(this.spanEdge(s, sp.from, 'start', out), out)); end = v(this.bindInt(this.spanEdge(s, sp.to, 'end', out), out)); }
        return { k: 'mkNode', kind, kinds: kindsOf(t.type) ?? [], fields, start, end };
      }
      case 'onKind': {
        const o = this.one(s, t.name, out);
        const x = this.tmp();
        out.push({ k: 'let', name: x, ty: VAL as never, init: { k: 'vAbsent' } });
        const there: Stmt[] = o.sure ? out : [];
        const n = v(this.bindVal(this.need(this.childVal(v(o.idx), o.slot, there), o.slot), there));
        // (one test after the other: a parent asks for one or two kinds)
        let level = there;
        const was = this.kinds.get(t.name) ?? [...this.cx.kindFields.keys()], under = (ks: string[], c: Term, b: Stmt[]): void => {
          const before = this.kinds.get(t.name);
          this.kinds.set(t.name, ks);
          b.push({ k: 'set', name: x, e: this.val(c, s, b) });
          if (before) this.kinds.set(t.name, before); else this.kinds.delete(t.name);
        };
        for (const [kind, c] of Object.entries(t.cases)) {
          const then: Stmt[] = [], els: Stmt[] = [];
          under([kind], c, then);
          level.push({ k: 'if', c: { k: 'vIsKind', e: n, kind }, then, else: els });
          level = els;
        }
        if (t.else !== undefined) under(was.filter((k) => !(k in t.cases)), t.else, level);
        else level.push({ k: 'set', name: x, e: { k: 'vNeed', e: { k: 'vMissing', where: `${this.info.where}: onKind(${t.name}) has no case`, why: 'unsupported' } } });
        if (!o.sure) out.push({ k: 'if', c: bin('ge', v(o.idx), int(0)), then: there });
        return v(x);
      }
      case 'field': {
        const o = this.one(s, t.name, out);
        return this.ifThere(o, (b) => ({ k: 'vField', e: v(this.bindVal(this.need(this.childVal(v(o.idx), o.slot, b), o.slot), b)), f: t.field, kinds: this.kindsWith(t.name, [t.field]), where: `${this.info.where}: field(${t.name}, ${t.field})` }), () => ({ k: 'vAbsent' }), out);
      }
      case 'with': {
        const o = this.one(s, t.name, out);
        return this.ifThere(o, (b) => {
          const e = v(this.bindVal(this.need(this.childVal(v(o.idx), o.slot, b), o.slot), b));
          const fields = Object.entries(t.fields).map(([name, x]) => ({ name, e: v(this.bindVal(this.val(x, s, b), b)) }));
          const sp = t.span as { from: string; to: string } | undefined;
          const start = sp ? v(this.bindInt(this.spanEdge(s, sp.from, 'start', b), b)) : v('off'), end = sp ? v(this.bindInt(this.spanEdge(s, sp.to, 'end', b), b)) : v('end');
          return { k: 'vWith', e, fields, start, end, kinds: this.kindsWith(t.name, Object.keys(t.fields)), where: `${this.info.where}: with(${t.name})` };
        }, () => ({ k: 'vAbsent' }), out);
      }
      case 'record': return { k: 'mkRecord', fields: Object.entries(t.fields).map(([name, x]) => ({ name, e: v(this.bindVal(this.val(x, s, out), out)) })) };
      case 'list': {
        const l = this.tmp();
        out.push({ k: 'let', name: l, ty: VALS as never, init: { k: 'vNewList' } });
        // A list that begins with all of another one that is made already: the other is extended (a union's members; what a
        // `fold` has gathered).
        const lead = t.items[0], on = lead !== undefined && 'spread' in lead && t.items.length > 1 ? lead.spread : undefined;
        const held = on?.t === 'var' ? this.lookupVar(s, on.name)?.own : on?.t === 'field' ? this.leftOnce && on.name === 'left' : undefined;
        const base = held === undefined ? undefined : this.bindVal(this.val(on!, s, out), out);
        for (const x of base === undefined ? t.items : t.items.slice(1)) {
          if ('spread' in x) {
            const sv = this.bindVal(this.val(x.spread, s, out), out), e = this.tmp();
            out.push({ k: 'forEach', v: e, list: { k: 'vItems', e: v(sv) }, body: [{ k: 'vPush', list: l, e: v(e) }] });
          } else {
            const e = this.bindVal(this.val(x, s, out), out);
            out.push({ k: 'if', c: { k: 'not', e: { k: 'vPresent', e: v(e) } }, then: [{ k: 'set', name: e, e: { k: 'vConst', v: null } }] });
            out.push({ k: 'vPush', list: l, e: v(e) });
          }
        }
        if (base !== undefined) return { k: 'vListOn', base: v(base), e: v(l), own: held! };
        return { k: 'vList', e: v(l) };
      }
      case 'match': {
        const on = this.bindVal(this.val(t.on, s, out), out);
        const x = this.tmp();
        out.push({ k: 'let', name: x, ty: VAL as never, init: { k: 'vAbsent' } });
        const arm = (c: Term): Stmt[] => { const b: Stmt[] = []; b.push({ k: 'set', name: x, e: this.val(c, s, b) }); return b; };
        const dflt: Stmt[] = t.else !== undefined ? arm(t.else) : [{ k: 'set', name: x, e: { k: 'vNeed', e: { k: 'vMissing', where: `${this.info.where}: match has no case${t.on.t === 'const' ? ` ${JSON.stringify(t.on.value)}` : ''}`, why: 'unsupported' } } }];
        out.push({ k: 'switch', on: v(on), cases: Object.entries(t.cases).map(([key, c]) => ({ v: key, body: arm(c) })), else: dflt });
        return v(x);
      }
      case 'if': {
        const st = this.staticBool(t.cond);
        if (st !== undefined) return this.val(st ? t.then : t.else, s, out);
        return this.choose(this.bool(t.cond, s, out), (b) => this.val(t.then, s, b), (b) => this.val(t.else, s, b), out);
      }
      case 'orElse': {
        const x = this.bindVal(this.val(t.of, s, out), out);
        const b: Stmt[] = []; b.push({ k: 'set', name: x, e: this.val(t.else, s, b) });
        out.push({ k: 'if', c: { k: 'not', e: { k: 'vPresent', e: v(x) } }, then: b });
        return v(x);
      }
      case 'branch': {
        const o = this.resolve(s, t.name);
        if (o.rest.some(isListQ)) no(`a branch of a repeated alternation (${t.name})`);
        const tpl = this.shape.grammar.templateViews.get(o.slot.node);
        if (tpl) {
          // One slot: the token of a template with no hole, or the node the template with holes was built as (templateArm).
          const at = this.one(s, t.name, out);
          this.known.set(tpl.quasi, v(at.idx));
          const id = t.cases.substitution === undefined ? undefined : this.cx.templateArm(tpl, t.cases.substitution, t.name, this.info.where);
          if (id !== undefined) this.templates.set(o.slot.node, id);
          const quasi = t.cases.noSubstitution, unmapped = (b: string): Expr => ({ k: 'vNeed', e: { k: 'vMissing', where: `${s.info.where}: ${t.name}.${b}`, why: 'unmapped' } });
          return this.ifThere(at, (b) => this.choose(call('slotIsNode', v(at.idx)),
            () => (id === undefined ? unmapped('substitution') : { k: 'vNeed', e: call('slotVal', v(at.idx)) }),
            (c) => (quasi === undefined ? unmapped('noSubstitution') : this.val(quasi, { info: tpl.noSub, base: [], lo: o.scope.lo, hi: o.scope.hi, outer: s, vars: new Map(), arm: false, origin: o.scope.origin, hiOk: false, taken: new Set() }, c)), b), () => ({ k: 'vAbsent' }), out);
        }
        return this.branchCase(o.slot, o.scope, out, (_bn, name, b) => {
          const c = t.cases[name];
          if (c === undefined) return { k: 'vNeed', e: { k: 'vMissing', where: `${s.info.where}: ${t.name}.${name}`, why: 'unmapped' } };
          const items = this.shape.grammar.branchScopes.get(o.slot.node), bi = items?.indexOf(o.slot.branches!.get(name)!) ?? -1;
          const taken = new Set([...o.scope.taken, ...(bi < 0 ? [] : [(o.slot.node as { items: RuleExpr[] }).items[bi]!])]);
          return this.val(c, { info: o.slot.branches!.get(name)!, base: [], lo: o.scope.lo, hi: o.scope.hi, outer: s, vars: new Map(), arm: false, origin: o.scope.origin, hiOk: o.scope.hiOk, taken }, b);
        }, () => ({ k: 'vAbsent' }));
      }
      case 'map': case 'fold': {
        if (t.t === 'map') {
          const l = this.tmp();
          out.push({ k: 'let', name: l, ty: VALS as never, init: { k: 'vNewList' } });
          this.iterations(s, t.over, out, (it, body) => {
            const e = this.bindVal(this.val(t.body, it, body), body);
            body.push({ k: 'if', c: { k: 'not', e: { k: 'vPresent', e: v(e) } }, then: [{ k: 'set', name: e, e: { k: 'vConst', v: null } }] });
            body.push({ k: 'vPush', list: l, e: v(e) });
          });
          return { k: 'vList', e: v(l) };
        }
        const init = this.bindVal(this.val(t.init, s, out), out);
        const acc: Bound = { val: init, start: this.tmp(), end: this.tmp(), own: t.init.t === 'list' && readsOf(t.body, t.acc, true) <= 1 };
        if (t.init.t === 'child') {
          out.push({ k: 'let', name: acc.start, ty: 'int', init: this.spanEdge(s, t.init.name, 'start', out) });
          out.push({ k: 'let', name: acc.end, ty: 'int', init: this.spanEdge(s, t.init.name, 'end', out) });
        } else {
          out.push({ k: 'let', name: acc.start, ty: 'int', init: call('valStart', v(init), v('off')) });
          out.push({ k: 'let', name: acc.end, ty: 'int', init: call('valEnd', v(init), v('end')) });
        }
        this.iterations(s, t.over, out, (it, body, item) => {
          it.vars.set(t.acc, acc);
          const nv = this.val(t.body, it, body);
          if (t.right) {
            body.push({ k: 'set', name: init, e: nv }, { k: 'set', name: acc.start, e: call('valStart', v(init), v(acc.start)) }, { k: 'set', name: acc.end, e: call('valEnd', v(init), v(acc.end)) });
            return;
          }
          this.reads.list++;
          const fe = this.bindInt(this.namedEndOf(it, item), body);
          body.push({ k: 'set', name: init, e: nv });
          body.push({ k: 'if', c: bin('gt', v(fe), v(acc.end)), then: [{ k: 'set', name: acc.end, e: v(fe) }] });
        }, t.right);
        return v(init);
      }
      case 'let': {
        const x = this.bindVal(this.val(t.value, s, out), out);
        // Its span only where the body reads it (a span endpoint naming it).
        let spanRead = false;
        eachTerm(t.body, (y) => { const sp = y.t === 'node' ? y.span as Record<string, unknown> | undefined : undefined; if (sp && Object.values(sp).includes(t.name)) spanRead = true; });
        const st = spanRead ? this.bindInt(call('valStart', v(x), v('off')), out) : 'off', en = spanRead ? this.bindInt(call('valEnd', v(x), v('end')), out) : 'end';
        return this.val(t.body, { ...s, vars: new Map([...s.vars, [t.name, { val: x, start: st, end: en }]]) }, out);
      }
      case 'var': {
        const b = this.lookupVar(s, t.name);
        if (!b) throw new Error(`planShape: var ${t.name} unbound`);
        return v(b.val);
      }
    }
  }

  /** A repeated child whose element is optional in its iteration: per iteration (its markers) the
   * element's value, or null. */
  private holes(s: CScope, name: string, out: Stmt[]): Expr {
    const l = this.tmp();
    out.push({ k: 'let', name: l, ty: VALS as never, init: { k: 'vNewList' } });
    this.iterations(s, name, out, (it, body) => {
      const r = this.resolve(it, name);
      if (r.rest.some(isListQ)) no(`a repeated child with holes inside a nested repetition (${name})`);
      const o = this.find(r, body);
      const item = this.childVal(v(o.idx), r.slot, body);
      const e = this.ifThere(o, () => (this.need(item, r.slot)), () => ({ k: 'vConst', v: null }), body);
      body.push({ k: 'vPush', list: l, e });
    });
    return { k: 'vList', e: v(l) };
  }

  /** Which branch of an inline alternation its items fall in: `taken` for that branch, `none`
   * when the alternation matched nothing here (an optional one). A branch with no grammar node at
   * all (`not('?.')`) has no item to show it: it is the branch taken when no other branch's item
   * is there, if the alternation is always entered in this scope (no quantifier between them) and
   * it is the only such branch; else unsupported. */
  private branchCase(slot: Slot, scope: CScope, out: Stmt[], taken: (b: number, name: string, body: Stmt[]) => Expr, none: () => Expr): Expr {
    const part = this.known.get(slot.node);
    // A template part: the last slot of the template is its tail, any other a middle.
    if (part) {
      const [middle, tail] = [...slot.branches!.values()].map((b) => [...b.slots.values()][0]!.node);
      this.known.set(middle!, part); this.known.set(tail!, part);
      return this.choose(bin('ge', bin('add', part, int(1)), v(this.armScope.hi)), (b) => taken(1, 'tail', b), (b) => taken(0, 'middle', b), out);
    }
    const rs = this.num.branchRange.get(slot.node)!;
    const names = [...slot.branches!.keys()];
    // The branch no slot of the others tells: the one that can leave none (`yield` alone, a field that is only its name).
    const empty = (slot.node as Extract<RuleExpr, { type: 'alt' }>).items.map((e, b) => (canBeEmpty(e) ? b : -1)).filter((b) => b >= 0);
    if (empty.length && (empty.length > 1 || slot.quants.length > scope.base.length)) no(`an alternation with an empty branch (${slot.name})`);
    const x = this.tmp();
    out.push({ k: 'let', name: x, ty: VAL as never, init: none() });
    let level = out;
    // At a fixed position, the alternation's first slot's tag says the branch (a check of that one
    // slot per branch); else each branch's items are searched for.
    // A branch that can begin with an iteration's marker is searched for (startsMarked; tsc's heritage `elements`).
    const start = this.fixedAt({ slot, rest: slot.quants.slice(scope.base.length), scope });
    const f = startsMarked(slot.node) ? null : start;
    // No fixed first slot: the search starts where the alternation does, when that is known; and
    // with several branches it is ONE search, for the first slot of any of them (in this scope the
    // alternation is entered once, so every slot in its tag range is the taken branch's): that
    // slot's tag says the branch.
    const bw = this.bounds(scope, slot.node);
    const from = start ? start.idx : bw.lo;
    let first: string | null = null;
    if (!f && rs.filter(([t0, t1]) => t0 <= t1).length > 1) {
      const [u0, u1] = this.range(slot);
      this.reads.scan++;
      first = this.bindInt(call('slotFind', from, bw.hi, int(u0), int(u1)), out);
    }
    const items = (slot.node as Extract<RuleExpr, { type: 'alt' }>).items;
    // The branch is told by its first slot: only the tags a branch can begin with are read.
    rs.forEach((_, b) => { if (b !== empty[0]) for (const t of edgeTags(this.num, items[b]!, false).tags) this.wants.tags.add(t); });
    rs.forEach(([t0, t1], b) => {
      if (b === empty[0]) return;
      if (f || first !== null) this.reads.checked++; else this.reads.scan++;
      const c = bin('ge', v(this.bindInt(this.claim(f ? call('slotAt', f.idx, v(scope.lo), v(scope.hi), int(t0), int(t1)) : first !== null ? call('slotAt', v(first), v(scope.lo), v(scope.hi), int(t0), int(t1)) : call('slotFind', from, bw.hi, int(t0), int(t1)), t0 <= t1 ? [t0, t1] : null, 'first', scope), level)), int(0));
      const then: Stmt[] = []; then.push({ k: 'set', name: x, e: taken(b, names[b]!, then) });
      const els: Stmt[] = [];
      level.push({ k: 'if', c, then, else: els });
      level = els;
    });
    if (empty.length) level.push({ k: 'set', name: x, e: taken(empty[0]!, names[empty[0]!]!, level) });
    return v(x);
  }
}
