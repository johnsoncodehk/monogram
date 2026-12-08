// Arena family: the compaction of a document's arena when its reclaim rule fires (Go and Rust: the
// TypeScript target has no arena), authored once in arena.algo.ts (algo-TS) and printed as methods of
// each target's receiver over its arena, its forwarding list and the document's old rows (the externs:
// each target's own, as its arena and its Node are). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as AR from './arena.algo.gen.ts';

export const ARENA_EXTERNS: Fn[] = [
  AR.arKidStart(), AR.arKidCount(), AR.arKid(), AR.arKidSet(), AR.arKidsDown(), AR.arMove(), AR.arCut(),
  AR.fwdOpen(), AR.fwdAt(), AR.fwdSet(), AR.rowCount(), AR.rowKind(), AR.rowNode(), AR.rowNodeSet(), AR.arCheck(),
];

export function emitArenaFamily(L: Lowering): string {
  return printFns(L, [AR.arCompact(), ...ARENA_EXTERNS], [], [], [], (f) => f.method === true, false);
}
