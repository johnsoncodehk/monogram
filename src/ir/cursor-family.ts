// Cursor family: the parser cursor's run-time helpers (the position moved back, the look extent,
// the recognize forms' token tests, the bracket check's scan), authored once in cursor.algo.ts (algo-TS) and printed as
// engine methods over the cursor's fields (algo-ir EngineField). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as CU from './cursor.algo.gen.ts';

const CURSOR_FNS: Fn[] = [CU.back(), CU.lookEnd(), CU.lookReset(), CU.matchLitR(), CU.matchTokR(), CU.adjacent(), CU.followIn(), CU.bmAt(), CU.bmPut(), CU.bmNoneOk(), CU.bmNoneSet(), CU.bmScan(), CU.closeAt(), CU.follow(), CU.closesBefore(), CU.openOf()];

// The family's methods `only` admits (a target prints the helpers its plan calls).
export function emitCursorFamily(L: Lowering, only: (name: string) => boolean): string {
  return printFns(L, CURSOR_FNS, [], [], [], (f) => only(f.name), false, CU.ENGINE_FIELDS);
}
