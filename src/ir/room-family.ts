// Room family: how large a parse's full list is made (tokens, nodes, kid lists), authored once in
// room.algo.ts (algo-TS) and printed for Go and Rust. This module instantiates it.

import { type Lowering, printFns } from './algo-ir.ts';
import * as RM from './room.algo.gen.ts';

// (edits: a parser with documents whose edits keep their arena)
export const emitRoomFamily = (L: Lowering, edits: boolean): string => printFns(L, [RM.roomFor(), ...(edits ? [RM.editRoomFor()] : [])]);
