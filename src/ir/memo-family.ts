// Memo family: recognize, then build (parser-ir.ts markPicks): the kept ends of the rules in
// ParserIR.memo, authored once in memo.algo.ts (algo-TS) and printed as engine methods over the
// cursor's fields. This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as MM from './memo.algo.gen.ts';

// The family for `n` kept rules (`ctx`: the parse has a context word, kept with each end).
export function emitMemoFamily(L: Lowering, n: number, ctx: boolean): string {
  const $ = { n, w: ctx ? 5 : 4, ctx };
  const fns: Fn[] = [MM.mmSame(), MM.mmTake(), MM.mmGrow(), MM.pickIn(), MM.memoAt($), MM.memoHas($), MM.memoHit(), MM.memoPut($)];
  return printFns(L, fns, [], [], [], undefined, false, MM.ENGINE_FIELDS);
}
