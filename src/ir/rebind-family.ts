// Rebind family: the mixfix operand re-bind (parser-ir.ts PrattRule.ledRebind), authored once in
// rebind.algo.ts (algo-TS) and printed for every engine form of every target (the native rule
// functions and the recovery interpreter alike). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { rebindBrackets, type LexIdPlan } from './parser-ir.ts';
import * as RB from './rebind.algo.gen.ts';

// The recovery interpreter's instance: its marks hold the repair memory, its steps are its own.
const INTERP = { rbScan: 'riRbScan', rbStep: 'riRbStep', rbCapped: 'riRbCapped' };
export const REBIND_EXTERNS: Fn[] = [RB.rbMark(), RB.rbReset(), RB.rbPos(), RB.rbTokLid()];
export const RB_SCAN: Fn = RB.rbScan({ held: false });
export const RI_RB_SCAN: Fn = RB.rbScan({ held: true }, INTERP);
export const RB_EXTERNS_NATIVE: Fn[] = [...REBIND_EXTERNS, RB.rbStep(), RB.rbCapped()];
export const RB_EXTERNS_INTERP: Fn[] = [RB.rbCapped(INTERP)];
export const rbBracketFn = (ids: LexIdPlan): Fn => RB.rbBracket(rebindBrackets(ids));
export function rebindFamilyFns(ids: LexIdPlan): Fn[] {
  return [rbBracketFn(ids), RB_SCAN, ...RB_EXTERNS_NATIVE];
}
// The family for one engine form: `rbBracket` (a free function, printed once per module: `free`)
// and the method `rbScan`.
export function emitRebindFamily(L: Lowering, ids: LexIdPlan, part: 'free' | 'methods'): string {
  return printFns(L, rebindFamilyFns(ids), [], [], [], (f) => (f.method === true) === (part === 'methods'), part === 'free');
}
