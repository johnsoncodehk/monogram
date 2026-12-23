// Check family: a grammar's static semantics over a finished tree (the emit option `checks`), authored once in
// src/ir/check.algo.ts (algo-TS) and printed as methods of every target over its own tree access, name map and lists (the
// externs). This module instantiates it over the plan of a spec (src/shape/checks-plan.ts).

import { type EngineField, type Fn, type IntTable, type Lowering, packInts, printFns } from '../ir/algo-ir.ts';
import { type ArenaIdPlan, buildArenaIdPlan, buildLexIdPlan, type LexIdPlan, type ParserIR } from '../ir/parser-ir.ts';
import type { Checks } from './checks.ts';
import { checksLeftOut, type ChecksPlan, planChecks, rootWord } from './checks-plan.ts';
import * as CK from '../ir/check.algo.gen.ts';

/** The spec's one int table, by the name the lowerings' `tab` reads. */
export const CHECK_TABLE = 'ckT';
export const CHECK_FIELDS: EngineField[] = CK.ENGINE_FIELDS;
export const CHECK_EXTERNS: Fn[] = [CK.ckOpen(), CK.ckKids(), CK.ckKid(), CK.ckFirst(), CK.ckKidAt(), CK.ckNextEsc(), CK.ckRule(), CK.ckSym(), CK.ckOff(), CK.ckEnd(), CK.ckRow(), CK.ckRowSet(), CK.ckNeed(), CK.ckNeedSet(), CK.ckBroken(), CK.ckNameAt(), CK.ckNameOf()];
/** What a target prints beside the family: `root`: the context word of a call that gives no context. */
export type CheckPlan = ChecksPlan & { ids: LexIdPlan; ar: ArenaIdPlan; root: number };

export function checkPlan(checks: Checks, ir: ParserIR): CheckPlan {
  const ids = buildLexIdPlan(ir), ar = buildArenaIdPlan(ir, ids), plan = planChecks(checks, ids, ar);
  return { ...plan, ids, ar, root: rootWord(checks, plan) };
}
/** What the head of a generated file says of the checks `check` does not have (none: nothing). */
export const leftOutNote = (checks?: Checks): string => {
  const ids = checks ? checksLeftOut(checks) : [];
  return ids.length ? `// CHECKS LEFT OUT of \`check\`: ${ids.map((i) => `\`${i}\``).join(', ')}. They read a token as a text of another grammar, whose parser is\n// not part of this file: an error only they find is not reported.\n` : '';
};
/** The evaluator's methods over the receiver L names, and the table's packed literal (`unpack`: with the function that
 * decodes it, for a module that has no other int table). */
export function emitCheckFamily(L: Lowering, plan: CheckPlan, recovery: boolean, unpack = false): { methods: string; table: string } {
  const G = { ...plan.at, utf8: L.units === 'utf8', recovery };
  const fns = [CK.ckUnion(), CK.ckFlat(), CK.ckMark(), CK.ckPick(), CK.ckPlain(G), CK.ckWord(G), CK.ckWordOf(G), CK.ckEsc(), CK.ckHex(), CK.ckPut(), CK.ckChar(G), CK.ckDecode(), CK.ckCook(G), CK.ckNamed(), CK.ckStep(G), CK.ckGo(G), CK.ckTold(G), CK.ckBind(G), CK.ckFind(), CK.ckArm(), CK.ckSyn(G), CK.ckEv(G), CK.ckBitOf(), CK.ckNode(G), CK.ckAsk(G), CK.ckPass(G), CK.ckRowOf(G), CK.ckUp(G), CK.ckSat(G), CK.ckMake(G), CK.ckHand(G), CK.ckFeed(), CK.ckTest(G), CK.ckSay(), CK.ckDrop(), CK.ckAsks(), CK.ckVisit(), CK.ckDown()];
  const tables: IntTable[] = [{ name: CHECK_TABLE, data: plan.table }];
  if (!L.intTable) throw new Error('checks: the lowering prints no int tables');
  return { methods: printFns(L, [...fns, ...CHECK_EXTERNS], [], [], tables, (f) => f.method === true || (unpack && f.name === 'unpackInts'), false, CHECK_FIELDS), table: L.intTable(CHECK_TABLE, packInts(plan.table)) };
}
