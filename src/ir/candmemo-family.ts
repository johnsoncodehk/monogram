// Failure memo family: the memo of the attempts parser-ir.ts planFailMemo names,
// authored once in candmemo.algo.ts (algo-TS) and printed as engine methods of every target (the
// native building forms and the strict recovery interpreter share one store). This module
// instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { hasNudCuts, hasRebind, hasSharedStart, looksFlat, type ParserIR } from './parser-ir.ts';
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
/** Whether a kept failure (here) or end (pick-family.ts) says how far its attempt came (candmemo.algo.ts HOW FAR): the errors name their exact
 *  place, and a lookahead of more than plain tokens may have kept it. */
export const keepsReach = (ir: ParserIR): boolean => ir.guards !== undefined && (hasFailMemo(ir) || (ir.memo?.length ?? 0) > 0) && ir.lookaheads.some((b) => !looksFlat(b));
/** Whether the engine holds the memo: the grammar has a site, or a re-bind (which closes the memo under a cap). */
export const hasFailMemo = (ir: ParserIR): boolean => ir.failMemo.n > 0 || hasRebind(ir);
// Whether an arm with a commit point is a site of the memo (the recovering parse asks for every such arm).
const cutsKept = (ir: ParserIR): boolean => ir.rules.some((r) => r.kind === 'pratt' && (r.nudCut ?? []).some((c) => ir.failMemo.of.get(r.name)!.nud[c.arm] !== null));
// `recovery`: the parser that recovers (with a log, its extents put aside are held: trail.algo.ts HELD EXTENTS).
export function candMemoFns(ir: ParserIR, recovery = false): Fn[] {
  const log = inKey(ir, 'failmemo', 'demands');
  const G = { rebind: hasRebind(ir), log, mk: inKey(ir, 'failmemo', 'name'), hold: log && recovery, start: hasSharedStart(ir), reach: keepsReach(ir), cell: keyCells(ir) };
  // (the re-bind's cap: only where the grammar has a re-bind; a commit point's candidate, the log's states likewise)
  return [CM.cfmOpen(G), CM.cfmDrop(G), CM.cfmIn(G), CM.cfmHit(G), CM.cfmEnd(G), ...((recovery ? hasNudCuts(ir) : cutsKept(ir)) ? [CM.cfmEndCut(G)] : []), ...(G.start ? [CM.cfmPassed(), CM.cfmRetry(G)] : []), CM.cfmFail(), CM.cfmNo(G), CM.cfmFull(), CM.cfmNew(),
    ...(log ? [CM.cfmLog(), CM.cfmCut(), CM.cfmRedo()] : []), ...(G.rebind ? [CM.cfmCapOpen(), CM.cfmCapClose()] : []), ...(G.hold ? [CM.lgNow(), CM.lookMap()] : []), ...cfmExterns(ir)];
}
export const CFM_ENGINE_FIELDS = CM.ENGINE_FIELDS;
// The family's methods for one engine (each target prints the storage itself). `own`: methods the
// target prints in its own spelling of the same body (a fact of its compiler, said where it does).
export function emitCandMemoFamily(L: Lowering, ir: ParserIR, own: readonly string[] = [], recovery = false): string {
  return printFns(L, candMemoFns(ir, recovery), [], [], [], (f) => f.method === true && !own.includes(f.name), false, CM.ENGINE_FIELDS);
}
