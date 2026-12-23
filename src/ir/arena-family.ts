// Arena family: the compaction of a document's arena when its reclaim rule fires, and the walks over a finished
// tree (the reclaim rule's counts, the move of an adopted subtree, the JSON dump), for Go and Rust (the TypeScript
// target has no arena: its tree is objects), authored once in arena.algo.ts (algo-TS) and printed as methods of
// each target's receiver over its arena, its forwarding list, the document's old rows, the walk stack, the marks
// and the dump's text (the externs: each target's own, as its arena and its Node are). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as AR from './arena.algo.gen.ts';

// The arena as every printing reads it.
const ARENA = [AR.arKidStart(), AR.arKidCount(), AR.arKid(), AR.arKidSet()];
export const ARENA_EXTERNS: Fn[] = [
  ...ARENA, AR.arKidsDown(), AR.arMove(), AR.arCut(),
  AR.fwdOpen(), AR.fwdAt(), AR.fwdSet(), AR.rowCount(), AR.rowKind(), AR.rowNode(), AR.rowNodeSet(), AR.arCheck(), AR.arVoidsSet(),
];
const WALK = [AR.wkLen(), AR.wkPut(), AR.wkPut2(), AR.wkAt(), AR.wkCut()];
export const WALK_EXTERNS: Fn[] = [...ARENA, ...WALK, AR.lvMark(), AR.lvMarked(), AR.arShiftNode(), AR.arShiftPlace(), AR.arShiftLeaf(), AR.arPlaces()];
const SPAN = [AR.arTokStart(), AR.arTokEnd(), AR.arVoid(), AR.arTokOff(), AR.arTokStop()];
export const JSON_EXTERNS: Fn[] = [...ARENA, ...WALK, AR.jsOpen(), AR.jsLeaf(), AR.jsComma(), AR.jsClose()];

const methods = (L: Lowering, fns: Fn[], externs: Fn[]): string => printFns(L, [...fns, ...externs], [], [], [], (f) => f.method === true, false);
// The compaction.
export const emitArenaFamily = (L: Lowering, voids: boolean): string => methods(L, [AR.arCompact({ voids })], ARENA_EXTERNS);
// The reclaim rule's counts (arLive, arLiveOld: printed only where a document reclaims its arena).
export const emitLiveFamily = (L: Lowering): string => methods(L, [AR.arLive(), AR.arLiveOld()], WALK_EXTERNS);
// The move of an adopted subtree (arShift, its walk). voids: a node without a token can be a child.
export const emitShiftFamily = (L: Lowering, voids: boolean): string => methods(L, [AR.arShift({ voids }), AR.arShiftWalk({ voids })], WALK_EXTERNS);
// The whole count alone (arLive), for a receiver that only reads the arena (Rust's reclaim probe).
export const emitCountFamily = (L: Lowering): string => methods(L, [AR.arLive()], WALK_EXTERNS);
// A node's span (arSpan).
export const emitSpanFamily = (L: Lowering, voids: boolean): string => methods(L, [AR.arSpan({ voids })], [...ARENA, ...SPAN]);
// The JSON dump (arJson).
export const emitJsonFamily = (L: Lowering): string => methods(L, [AR.arJson()], JSON_EXTERNS);
