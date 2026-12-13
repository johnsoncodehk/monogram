// Candidate memo family: the failure memo of the candidates parser-ir.ts candMemoSites names,
// authored once in candmemo.algo.ts (algo-TS) and printed as engine methods of every target (the
// native building forms and the strict recovery interpreter share one store). This module
// instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { hasNudCuts, hasRebind, type ParserIR } from './parser-ir.ts';
import * as CM from './candmemo.algo.gen.ts';

// The storage accessors and the context word: each target prints them (its arrays, its field).
export const CFM_EXTERNS: Fn[] = [CM.cfmBGet(), CM.cfmBPut(), CM.cfmBLen(), CM.cfmBGrow(), CM.cfmRGet(), CM.cfmRPut(), CM.cfmClear(), CM.cfmCtx(), CM.cfmBud()];
export function candMemoFns(ir: Pick<ParserIR, 'rules'>): Fn[] {
  const rebind = hasRebind(ir);
  // (the re-bind's cap: only where the grammar has a re-bind)
  // (a commit point's candidate: only where the grammar has one)
  return [CM.cfmOpen({ rebind }), CM.cfmIn(), CM.cfmHit(), CM.cfmEnd(), ...(hasNudCuts(ir) ? [CM.cfmEndCut()] : []), CM.cfmNo({ rebind }), ...(rebind ? [CM.cfmCapOpen(), CM.cfmCapClose()] : []), ...CFM_EXTERNS];
}
export const CFM_ENGINE_FIELDS = CM.ENGINE_FIELDS;
// The family's methods for one engine (each target prints the storage itself). `own`: methods the
// target prints in its own spelling of the same body (a fact of its compiler, said where it does).
export function emitCandMemoFamily(L: Lowering, ir: Pick<ParserIR, 'rules'>, own: readonly string[] = []): string {
  return printFns(L, candMemoFns(ir), [], [], [], (f) => f.method === true && !own.includes(f.name), false, CM.ENGINE_FIELDS);
}
