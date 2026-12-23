// Rebind family: the mixfix operand re-bind (parser-ir.ts PrattRule.ledRebind), authored once in
// rebind.algo.ts (algo-TS) and printed for every engine form of every target (the native rule
// functions and the recovery interpreter alike). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { rebindBrackets, type LexIdPlan } from './parser-ir.ts';
import * as RB from './rebind.algo.gen.ts';

// The recovery interpreter's instance: its marks hold the repair memory and the reuse table, its
// steps are its own, it keeps no greedy operand (memo off).
const INTERP = { rbLed: 'riRbLed', rbLedIn: 'riRbLedIn', rbScanFrom: 'riRbScanFrom', rbStep: 'riRbStep', rbCapped: 'riRbCapped' };
// `relex`: the grammar has slash forms (ParserIR.slash), whose demands re-lex the list under a scan.
export const REBIND_EXTERNS = (relex: boolean): Fn[] => [RB.rbMark(), RB.rbReset(), RB.rbPos(), RB.rbTokLid(), ...(relex ? [RB.rbOff(), RB.rbAt()] : []), RB.cfmCapOpen(), RB.cfmCapClose()];
export const RI_RB_LED = (relex: boolean): Fn[] => [RB.rbLed({ held: true, memo: false, relex }, INTERP), RB.rbLedIn({ held: true, memo: false, hold: false }, INTERP), RB.rbScanFrom({ held: true, memo: false, relex }, INTERP)];
// A native form's, with its memo's externs. `hold`: the parser that recovers in a grammar with slash forms (trail.algo.ts HELD EXTENTS).
const RB_LED = (relex: boolean, hold: boolean): Fn[] => [RB.rbLed({ held: false, memo: true, relex }), ...(relex ? [RB.rbmNew()] : []), RB.rbLedIn({ held: false, memo: true, hold }), RB.rbScanFrom({ held: false, memo: true, relex })];
export const RB_EXTERNS_NATIVE = (relex: boolean): Fn[] => [...REBIND_EXTERNS(relex), RB.rbStep(), RB.rbCapped(), RB.rbmGet(), RB.rbmPut(), RB.rbmClear(), RB.rbCtx()];
const HOLD_EXTERNS = (hold: boolean): Fn[] => (hold ? [RB.lgNow(), RB.lookMap()] : []);
export const RB_EXTERNS_INTERP: Fn[] = [RB.rbCapped(INTERP)];
export const rbBracketFn = (ids: LexIdPlan): Fn => RB.rbBracket(rebindBrackets(ids));
export function rebindFamilyFns(ids: LexIdPlan, relex: boolean, hold: boolean): Fn[] {
  return [rbBracketFn(ids), ...RB_LED(relex, hold), ...RB_EXTERNS_NATIVE(relex), ...HOLD_EXTERNS(hold)];
}
// The family for one engine form: `rbBracket` (a free function, printed once per module: `free`)
// and the methods `rbLed`, `rbLedIn`, `rbScanFrom` over the engine's fields (RB.ENGINE_FIELDS).
export function emitRebindFamily(L: Lowering, ids: LexIdPlan, part: 'free' | 'methods', relex: boolean, hold = false): string {
  return printFns(L, rebindFamilyFns(ids, relex, hold), [], [], [], (f) => (f.method === true) === (part === 'methods'), part === 'free', RB.ENGINE_FIELDS);
}
