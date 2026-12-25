// Failure memo family: the memo of the attempts parser-ir.ts planFailMemo names,
// authored once in candmemo.algo.ts (algo-TS) and printed as engine methods of every target (the
// native building forms and the strict recovery interpreter share one store). This module
// instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { hasNudCuts, hasRebind, hasSharedStart, hasTplSite, looksFlat, type ParserIR, tplSite } from './parser-ir.ts';
import { inKey } from './kept.ts';
import * as CM from './candmemo.algo.gen.ts';

// The cells of a record (candmemo.algo.ts "Storage"): the last ones only where the grammar has a demand log or a register.
const keyCells = (ir: ParserIR): number => (inKey(ir, 'failmemo', 'name') ? 10 : inKey(ir, 'failmemo', 'demands') ? 9 : 7);
// (and how far the attempt came, keepsReach, behind them)
export const cfmCells = (ir: ParserIR): number => keyCells(ir) + (keepsReach(ir) ? 1 : 0);
// The storage accessors, the context word and the register: each target prints them (its arrays, its fields). The log's
// are the trail's (trail-family.ts).
const cfmExterns = (ir: ParserIR): Fn[] => [CM.cfmBGet(), CM.cfmBPut(), CM.cfmBLen(), CM.cfmBGrow(), CM.cfmRGet(), CM.cfmRPut(), CM.cfmCtx(), CM.cfmBud(), CM.cfmLeft(), CM.cfmTake(), ...(inKey(ir, 'failmemo', 'name') ? [CM.cfmMk()] : []),
  ...(keepsReach(ir) ? [CM.reachIn(), CM.reachOut()] : []), ...(ir.slash ? [CM.lgLen(), CM.lgAt(), CM.lgSet(), CM.lgPush(), CM.relexOff()] : [])];
/** Everything kept that running `body` (steps) can meet: the failure memo's sites (their numbers: a rule's candidates, a
 *  template's, those written on steps) and the rules whose ends are kept (ParserIR.memo). A rule the plan does not hold: '?', something kept for all we know. */
export function keptIn(ir: ParserIR, body: unknown): Set<number | string> {
  const got = new Set<number | string>(), done = new Set<object>(), rules = new Map(ir.rules.map((r) => [r.name, r]));
  const sites = (x: unknown): void => { if (typeof x === 'number') got.add(x); else if (Array.isArray(x)) x.forEach(sites); };
  const rule = (name: string): void => {
    const r = rules.get(name);
    if (r === undefined) { got.add('?'); return; }
    if (ir.memo?.some((m) => m === name)) got.add(name);
    Object.values(ir.failMemo.of.get(name) ?? {}).forEach(sites);
    walk(r);
  };
  const hole = (name: string): void => { for (const cooked of [false, true]) if (hasTplSite(ir, name, cooked)) got.add(tplSite(ir, name, cooked)); rule(name); };
  const walk = (x: unknown): void => {
    if (typeof x !== 'object' || x === null || done.has(x)) return;
    done.add(x);
    const s = x as { t?: string; name?: string; id?: number; hole?: string; nudTplHole?: string; postfixTplHole?: string; fmemo?: number; fmemos?: (number | null)[] };
    if (s.t === 'rule' || s.t === 'ruleBp') rule(s.name!);
    if (s.t === 'look') walk(ir.lookaheads[s.id!]);
    for (const h of [s.hole, s.nudTplHole, s.postfixTplHole]) if (h !== undefined) hole(h);
    sites(s.fmemo); sites(s.fmemos);
    for (const [k, v] of x instanceof Map ? x : Object.entries(x)) if (k !== 'src') walk(v);   // (src: the grammar's own node)
  };
  walk(body);
  return got;
}
/** Whether a kept failure (here) or end (pick-family.ts) says how far its attempt came (candmemo.algo.ts HOW FAR): the errors name their exact
 *  place, and an attempt inside a lookahead of more than plain tokens may be kept. (True as well where the walk over the whole plan misses
 *  something kept: then it cannot tell what a lookahead meets.) */
const reaches = new WeakMap<object, boolean>();
export const keepsReach = (ir: ParserIR): boolean => {
  if (ir.guards === undefined) return false;
  let r = reaches.get(ir.rules);
  if (r === undefined) {
    const looks = ir.lookaheads.filter((b) => !looksFlat(b));
    reaches.set(ir.rules, r = looks.length > 0 && (keptIn(ir, looks).size > 0 || keptIn(ir, ir.rules.map((r) => ({ t: 'rule', name: r.name }))).size < ir.failMemo.n + (ir.memo?.length ?? 0)));
  }
  return r;
};
/** Whether the engine holds the memo: the grammar has a site, or a re-bind (which closes the memo under a cap). */
export const hasFailMemo = (ir: ParserIR): boolean => ir.failMemo.n > 0 || hasRebind(ir);
// `recovery`: the parser that recovers (with a log, its extents put aside are held: trail.algo.ts HELD EXTENTS).
export function candMemoFns(ir: ParserIR, recovery = false): Fn[] {
  const log = inKey(ir, 'failmemo', 'demands');
  const G = { rebind: hasRebind(ir), log, mk: inKey(ir, 'failmemo', 'name'), hold: log && recovery, start: hasSharedStart(ir), reach: keepsReach(ir), cell: keyCells(ir) };
  // (the re-bind's cap: only where the grammar has a re-bind; a commit point's candidate, the log's states likewise)
  return [CM.cfmOpen(G), CM.cfmDrop(G), CM.cfmIn(G), CM.cfmHit(G), CM.cfmEnd(G), ...(hasNudCuts(ir) ? [CM.cfmEndCut(G)] : []), ...(G.start ? [CM.cfmPassed(), CM.cfmRetry(G)] : []), CM.cfmFail(), CM.cfmNo(G), CM.cfmFull(), CM.cfmNew(),
    ...(log ? [CM.cfmLog(), CM.cfmCut(), CM.cfmRedo()] : []), ...(G.rebind ? [CM.cfmCapOpen(), CM.cfmCapClose()] : []), ...(G.hold ? [CM.lgNow(), CM.lookMap()] : []), ...cfmExterns(ir)];
}
export const CFM_ENGINE_FIELDS = CM.ENGINE_FIELDS;
// The family's methods for one engine (each target prints the storage itself). `own`: methods the
// target prints in its own spelling of the same body (a fact of its compiler, said where it does).
export function emitCandMemoFamily(L: Lowering, ir: ParserIR, own: readonly string[] = [], recovery = false): string {
  return printFns(L, candMemoFns(ir, recovery), [], [], [], (f) => f.method === true && !own.includes(f.name), false, CM.ENGINE_FIELDS);
}
