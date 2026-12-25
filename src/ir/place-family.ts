// The place of an error (place.algo.ts), instantiated for a grammar, and what the targets print around it.
import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import { hasFollowSteps, lidOf, type LexIdPlan, type ParserIR, type Step } from './parser-ir.ts';
import * as PL from './place.algo.gen.ts';

/** How many openings in a row of brackets it opened before end a run for the place (place.algo.ts THE LIMIT). */
export const PLACE_AGAIN = 4;
/** The pairs of literals the bracket checks ask about, by literal id. */
export function placePairs(ir: ParserIR, ids: LexIdPlan): [number, number][] {
  const got = new Map<number, number>(), done = new Set<object>();
  const walk = (x: unknown): void => {
    if (typeof x !== 'object' || x === null || done.has(x)) return;
    done.add(x);
    const s = x as Step;
    if (s.t === 'follow') {
      const o = lidOf(ids, s.open), c = lidOf(ids, s.close);
      if ((got.get(o) ?? c) !== c) throw new Error(`portable: the bracket ${JSON.stringify(s.open)} is closed by two literals`);
      got.set(o, c);
    }
    for (const v of x instanceof Map ? x.values() : Object.values(x)) walk(v);
  };
  walk(ir.rules); walk(ir.lookaheads); walk(ir.shared);
  return [...got];
}
/** The methods on the cells (`cells`: on what holds the cursor) and the runs (on what holds the entry rule). `look`: the target keeps the look extent in every parse. */
export function emitPlaceFamily(L: Lowering, ir: ParserIR, look: boolean, part?: 'cells' | 'runs'): string {
  const brackets = hasFollowSteps(ir), G = { brackets, look, again: PLACE_AGAIN, paths: (ir.guardReach ?? 1) > 1, reach: ir.guardReach ?? 1 };
  const cells: Fn[] = brackets ? [PL.opened(G), PL.hide(), PL.spans()] : [], runs: Fn[] = [PL.placeRun(G), PL.place(G)];
  const named: Fn[] = [PL.bmAt(), PL.bmPut(), PL.bmNoneSet(), PL.bmScan(), PL.placeClear(), PL.placeHide(), PL.placeStop(), PL.lookEnd(), PL.placeMark(), PL.placeParse()];
  return printFns(L, [...(part === 'runs' ? cells.map((f) => ({ ...f, extern: true })) : cells), ...(part === 'cells' ? [] : runs), ...named], [], [], [], () => true, false, PL.ENGINE_FIELDS);
}
