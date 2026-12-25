// Trail family: the parser's reading of a slash in the form it demands (the log of demands, the
// window re-lex and index map, a candidate's settle and undo), authored once in trail.algo.ts
// (algo-TS) and printed as engine methods of every target over the cursor's fields. This module
// instantiates it; each target prints the externs (the log's storage, the window re-lex over its
// document lists, the caches it drops, the conflict's failure).

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as TR from './trail.algo.gen.ts';

const trailFns = (empty: boolean, verify: boolean, total: boolean, memo: boolean, recode: boolean, steps: boolean): Fn[] => [
  ...(total ? [TR.lgGen(), TR.kpGen(), TR.kpOld(), TR.kpToks(), TR.kpTok(), TR.enOff(), TR.enAt(), ...(steps ? [TR.kpStep()] : []), TR.lookMap({ steps }), TR.kpTrim()] : []),
  TR.lgLen(), TR.lgAt(), TR.lgSet(), TR.lgPush(), TR.lgCut(), TR.relexWin(), TR.back(), TR.lgConflict(), ...(memo ? [TR.cfmCut()] : []),
  TR.soLen(), TR.soAt(), TR.soSet(), TR.soPush(), TR.soMake(), TR.rxAt(), ...(total ? [TR.rxNone()] : []), TR.demand({ total, verify }), ...(recode ? [TR.lgSig(), TR.recode(), TR.recodeAt(), TR.demandAt(), TR.retag(), TR.retagAt()] : []), ...(verify || total ? [TR.lgBefore()] : []), ...(verify ? [TR.lgMoved()] : []),
  ...(total ? [TR.kpCount(), TR.kpSum(), TR.kpOff(), TR.kpLen(), TR.kpAt(), TR.kpKeep(), TR.kpTake(), TR.kpLex(), TR.kpSame(), TR.kpNow(), TR.kpCut(), ...(verify ? [TR.kpCheck()] : []), TR.relexKept({ verify }), TR.kpDiff()] : []),
  TR.relexAt({ verify }), TR.relexOff(), TR.tkOff(), TR.mapIdx(), TR.lgEdge(), TR.lgDrop({ memo }), TR.settle(), TR.undo({ memo }), TR.wonOf(), TR.won({ empty }), TR.ended({ empty }), ...(total ? [TR.lgBack()] : []),
];
/** The methods the lexer asks: they read the log and the sorted log, nothing of the parser. */
export const LEXER_TRAIL = (name: string): boolean => name === 'rxAt' || name === 'soMake';
export const TRAIL_ENGINE_FIELDS = TR.ENGINE_FIELDS;

// (the @rare functions that only @rare ones call: Rust needs no attribute on them)
const INNER = new Set(['relexAt', 'relexOff', 'tkOff', 'mapIdx', 'lgEdge', 'lgDrop', 'settle', 'lgBefore', 'kpDiff', 'lookMap', 'kpTrim']);

// `only`: the methods it admits (the lexer's, LEXER_TRAIL, are printed over the lexer's state in Go and Rust, the rest over the parser's). `empty`:
// a candidate's fast test compares the log's length with 0, not with its mark (Rust: the compare then loads no
// second operand; TS and Go print the mark's). `verify`: the gates' emission (trail.algo.ts). `total`: the parser that recovers, whose re-lexes keep the lists they leave (relexKept) and whose extents put aside are HELD EXTENTS. `memo`: the grammar has
// failure-memo sites (parser-ir.ts planFailMemo), which number the log's states. `recode`: the grammar's
// elements have a type-parameter signature (ElementPlan.signature). `steps`: the target's strict re-lex keeps what it replaced (lookMap).
export function emitTrailFamily(L: Lowering, memo: boolean, only?: (name: string) => boolean, empty = false, verify = false, total = false, recode = false, steps = false): string {
  return printFns(L, trailFns(empty, verify, total, memo, recode, steps).map((f) => (empty && INNER.has(f.name) ? { ...f, rare: false } : f)), [], [], [], only && ((f) => only(f.name)), false, TR.ENGINE_FIELDS);
}
