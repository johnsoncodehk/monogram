/* Memo family (algo-TS: the subset is described in src/algo-ts.ts): recognize, then build
   (parser-ir.ts markPicks). The kept ends of the rules in ParserIR.memo, per (position, rule): the
   epoch they belong to, the end (-1: no match), the run's folded look extent and its last peek, and
   the context word (where the parse has one). An epoch is one outermost live frame (pickIn; the
   pick frame leaves it: pkDepth): no end outlives the call it was found in, and none is read over
   another token list (a capped one: the run then keeps nothing). Authored once and printed as
   engine methods of every target; memo-family.ts instantiates it.

   Boundary: a kept rule's recognizer is each target's (its rule shell calls memoAt, memoHas,
   memoHit, memoPut around the rule's run); the token list's identity and the cells' growth are
   each target's externs. The cells are 32-bit in every target (the memory is per token). */
import { type bool, type int, type idx, type cell, type cells, type flags, type toks } from './algo-ts-prelude.ts';

/* Generation-time inputs. `n`: the kept rules; `w`: the ints per cell (4, or 5 with the context
   word); `ctx`: the parse has a context word (w = 5). */
declare const $: { n: int; w: int; ctx: bool };

declare let pos: idx, toks: toks, peekEnd: idx, maxLook: idx;
declare let mm: cells, pkEpoch: cell, pkDepth: cell, ctx: flags;

/* Each target's: whether the cells were found over the current token list, the current list
   taken as theirs, and the cells grown to n (zeros added, the kept ones kept). */
// @method @reads
export declare function mmSame(): bool;
// @method
export declare function mmTake(): void;
// @method
export declare function mmGrow(n: idx): void;

// A live frame begins; the outermost one (or one over another token list) begins an epoch.
// @method
export function pickIn(): void {
  if (pkDepth === 0 || !mmSame()) {
    mmTake();
    pkEpoch = pkEpoch + 1;
    if (pkEpoch === 2147483647) {
      let i: idx = 0;
      while (i < mm.length) { mm[i] = 0; i = i + 1; }
      pkEpoch = 1;
    }
  }
  pkDepth = pkDepth + 1;
}

// The cell of kept rule k at the position, or -1 where nothing is kept (no live frame, another token list).
// @method
export function memoAt(k: idx): int {
  if (pkDepth === 0 || !mmSame()) return -1;
  let at: idx = (pos * $.n + k) * $.w;
  if (at >= mm.length) mmGrow((toks.length + 1) * $.n * $.w);
  return at;
}

// Whether cell at holds a run of this epoch (and of the context in force).
// @method @reads
export function memoHas(at: int): bool {
  if ($.ctx) return mm[at] === pkEpoch && mm[at + 4] === ctx;
  else return mm[at] === pkEpoch;
}

// The kept end at cell at, as its run left the position and the look extent.
// @method
export function memoHit(at: int): bool {
  let l: idx = mm[at + 2];
  if (l > maxLook) maxLook = l;
  peekEnd = mm[at + 3];
  if (mm[at + 1] < 0) return false;
  pos = mm[at + 1];
  return true;
}

// Keep the run just made at cell at (ml: the extent folded before it).
// @method
export function memoPut(at: int, ok: bool, ml: idx): void {
  mm[at] = pkEpoch;
  if (ok) mm[at + 1] = pos;
  else mm[at + 1] = -1;
  mm[at + 2] = maxLook;
  mm[at + 3] = peekEnd;
  if ($.ctx) mm[at + 4] = ctx;
  if (ml > maxLook) maxLook = ml;
}
