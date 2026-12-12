// Rebind family: the mixfix operand re-bind (parser-ir.ts PrattRule.ledRebind), authored once in
// rebind.algo.ts (algo-TS) and printed for every engine form of every target (the native rule
// functions and the recovery interpreter alike). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { rebindBrackets, type LexIdPlan } from './parser-ir.ts';
import * as RB from './rebind.algo.gen.ts';

// The recovery interpreter's instance: its marks hold the repair memory, its steps are its own; it
// tries its led's own match first and the re-bind (rbScan) after it.
const INTERP = { rbScan: 'riRbScan', rbScanFrom: 'riRbScanFrom', rbStep: 'riRbStep', rbCapped: 'riRbCapped' };
export const REBIND_EXTERNS: Fn[] = [RB.rbMark(), RB.rbReset(), RB.rbPos(), RB.rbTokLid()];
export const RI_RB_SCAN: Fn[] = [RB.rbScan({ held: true }, INTERP), RB.rbScanFrom({ held: true }, INTERP)];
// A native form's: the led and its re-bind as one walk (rbLed), with its memo's externs.
const RB_LED: Fn[] = [RB.rbLed(), RB.rbLedIn(), RB.rbScanFrom({ held: false })];
export const RB_EXTERNS_NATIVE: Fn[] = [...REBIND_EXTERNS, RB.rbStep(), RB.rbCapped(), RB.rbmGet(), RB.rbmPut(), RB.rbmClear(), RB.rbTokN(), RB.rbCtx()];
export const RB_EXTERNS_INTERP: Fn[] = [RB.rbCapped(INTERP)];
export const rbBracketFn = (ids: LexIdPlan): Fn => RB.rbBracket(rebindBrackets(ids));
export function rebindFamilyFns(ids: LexIdPlan): Fn[] {
  return [rbBracketFn(ids), ...RB_LED, ...RB_EXTERNS_NATIVE];
}
// The family for one engine form: `rbBracket` (a free function, printed once per module: `free`)
// and the methods `rbLed`, `rbLedIn`, `rbScanFrom` over the engine's fields (RB.ENGINE_FIELDS).
export function emitRebindFamily(L: Lowering, ids: LexIdPlan, part: 'free' | 'methods'): string {
  return printFns(L, rebindFamilyFns(ids), [], [], [], (f) => (f.method === true) === (part === 'methods'), part === 'free', RB.ENGINE_FIELDS);
}
