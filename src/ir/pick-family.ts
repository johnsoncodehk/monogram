// Pick family: the kept ends of recognize, then build (parser-ir.ts markPicks), authored once in
// pick.algo.ts (algo-TS) and printed as engine methods of every target. This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { keepsReach } from './candmemo-family.ts';
import { inKey } from './kept.ts';
import { DEPTH_QUANT, type ParserIR } from './parser-ir.ts';
import * as PK from './pick.algo.gen.ts';

/** The ints of a kept end (pick.algo.ts). */
const keyCells = (ir: ParserIR): number => (inKey(ir, 'picks', 'word') ? 5 : 4);
export const pickCells = (ir: ParserIR): number => keyCells(ir) + (keepsReach(ir) ? 1 : 0);
/** The levels' bits in cell 0: they are at most the nesting limit (145: 8 bits). The epoch has the rest of an int32's 31
 *  (23); past its last value (2^23 - 1) pickIn clears the cells and begins at 1 again. */
export const pickBits = (ir: ParserIR): number => Math.ceil(Math.log2(ir.depth.limit + 1));
export const pickEpochEnd = (ir: ParserIR): number => 2 ** (31 - pickBits(ir)) - 1;

/** The levels a parser with kept ends hands out at a time to a run it will keep. */
export const PICK_QUANT = 4;
/** The levels each target's `deep` hands out where the budget ran out within the limit. */
export const deepQuant = (ir: ParserIR): number => (ir.memo?.length ? PICK_QUANT : DEPTH_QUANT);

export function emitPickFamily(L: Lowering, ir: ParserIR): string {
  const G = { ctx: inKey(ir, 'picks', 'word'), bits: pickBits(ir), quant: PICK_QUANT, reach: keepsReach(ir), cell: keyCells(ir), calls: ir.calls !== undefined };
  const fns: Fn[] = [PK.mmGet(), PK.mmPut(), PK.mmCtx(), PK.pickHit(G), PK.pickLend(G), PK.pickKeep(G), ...(G.reach ? [PK.reachIn(), PK.reachOut()] : []), ...(G.calls ? [PK.cfmBud(), PK.cfmUse()] : [])];
  return printFns(L, fns, [], [], [], undefined, false, PK.ENGINE_FIELDS);
}
