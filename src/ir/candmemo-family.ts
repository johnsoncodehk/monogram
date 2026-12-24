// Failure memo family: the memo of the attempts parser-ir.ts planFailMemo names,
// authored once in candmemo.algo.ts (algo-TS) and printed as engine methods of every target (the
// native building forms and the strict recovery interpreter share one store). This module
// instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { hasNudCuts, hasRebind, hasSharedStart, type ParserIR } from './parser-ir.ts';
import * as CM from './candmemo.algo.gen.ts';

// The cells of a record (candmemo.algo.ts "Storage"): the last ones only where the grammar has a demand log or a register.
export const cfmCells = (ir: Pick<ParserIR, 'slash' | 'container'>): number => (ir.container ? 10 : ir.slash ? 9 : 7);
// The storage accessors, the context word and the register: each target prints them (its arrays, its fields). The log's
// are the trail's (trail-family.ts).
type MemoIR = Pick<ParserIR, 'rules' | 'slash' | 'container' | 'failMemo'>;
const cfmExterns = (ir: MemoIR): Fn[] => [CM.cfmBGet(), CM.cfmBPut(), CM.cfmBLen(), CM.cfmBGrow(), CM.cfmRGet(), CM.cfmRPut(), CM.cfmCtx(), CM.cfmBud(), CM.cfmLeft(), CM.cfmTake(), ...(ir.container ? [CM.cfmMk()] : []),
  ...(ir.slash ? [CM.lgLen(), CM.lgAt(), CM.lgSet(), CM.lgPush(), CM.relexOff()] : [])];
/** Whether the engine holds the memo: the grammar has a site, or a re-bind (which closes the memo under a cap). */
export const hasFailMemo = (ir: MemoIR): boolean => ir.failMemo.n > 0 || hasRebind(ir);
// `recovery`: the parser that recovers (with a log, its extents put aside are held: trail.algo.ts HELD EXTENTS).
export function candMemoFns(ir: MemoIR, recovery = false): Fn[] {
  const log = ir.slash !== undefined;
  const G = { rebind: hasRebind(ir), log, mk: ir.container !== null, hold: log && recovery, start: hasSharedStart(ir) };
  // (the re-bind's cap: only where the grammar has a re-bind; a commit point's candidate, the log's states likewise)
  return [CM.cfmOpen(G), CM.cfmDrop(G), CM.cfmIn(), CM.cfmHit(G), CM.cfmEnd(G), ...(hasNudCuts(ir) ? [CM.cfmEndCut(G)] : []), ...(G.start ? [CM.cfmPassed(), CM.cfmRetry(G)] : []), CM.cfmFail(), CM.cfmNo(G), CM.cfmFull(), CM.cfmNew(),
    ...(log ? [CM.cfmLog(), CM.cfmCut(), CM.cfmRedo()] : []), ...(G.rebind ? [CM.cfmCapOpen(), CM.cfmCapClose()] : []), ...(G.hold ? [CM.lgNow(), CM.lookMap()] : []), ...cfmExterns(ir)];
}
export const CFM_ENGINE_FIELDS = CM.ENGINE_FIELDS;
// The family's methods for one engine (each target prints the storage itself). `own`: methods the
// target prints in its own spelling of the same body (a fact of its compiler, said where it does).
export function emitCandMemoFamily(L: Lowering, ir: MemoIR, own: readonly string[] = [], recovery = false): string {
  return printFns(L, candMemoFns(ir, recovery), [], [], [], (f) => f.method === true && !own.includes(f.name), false, CM.ENGINE_FIELDS);
}
