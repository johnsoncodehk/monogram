// Cursor family: the parser cursor's run-time helpers (the position moved back, the look extent,
// the recognize forms' token tests, the bracket check's scan), authored once in cursor.algo.ts (algo-TS) and printed as
// engine methods over the cursor's fields (algo-ir EngineField). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as CU from './cursor.algo.gen.ts';

// `slash`: the grammar has slash forms (ParserIR.slash): the bracket checks ask slashIn before a skip.
const cursorFns = (slash: boolean): Fn[] => [CU.back(), CU.lookEnd(), CU.lookReset(), CU.matchLitR(), CU.matchTokR(), CU.adjacent(), CU.followIn(), CU.bmAt(), CU.bmPut(), CU.bmNoneOk(), CU.bmNoneSet(), CU.bmScan(), CU.closeAt(), { ...CU.follow({ slash }), inline: slash }, CU.closesBefore({ slash }), ...(slash ? [CU.slAt(), CU.slLen(), CU.slashIn(), CU.slashSeek()] : []), CU.mkText(), CU.mkNames(), CU.cutAt()];

// The family's methods `only` admits (a target prints the helpers its plan calls).
export function emitCursorFamily(L: Lowering, only: (name: string) => boolean, slash = false): string {
  return printFns(L, cursorFns(slash), [], [], [], (f) => only(f.name), false, CU.ENGINE_FIELDS);
}
