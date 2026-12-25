/* Pick family (algo-TS: the subset is described in src/algo-ts.ts): the kept ends of recognize, then
   build (parser-ir.ts markPicks), authored once and printed as engine methods of every target.
   Compiled by `npm run gen` into pick.algo.gen.ts; pick-family.ts instantiates it.

   Per (position, kept rule) a cell of four or five ints: 0 the epoch and the levels, 1 the end (-1: no
   match), 2 the run's folded look extent, 3 its last peek, 4 the context word where the parse has one.
   An epoch is one outermost live frame (each target's pickIn): no end outlives the call it was found in,
   and none is read over another token list (a capped one: the run then keeps nothing).

   The levels: a run's outcome is a fact only where the nesting limit (parser-ir.ts DepthPlan) leaves the
   levels it used, and a reuse site's row must say how many its call used, those a kept end stands for
   included. So the run gets the levels left in steps, as a site's call does, the cell keeps how many it was
   handed (at least what it used, at most what was left), and a hit asks for them and hands them out. (Kept as
   "what was left at its end" the second way to a rule, a level deeper, would never hit: in a plain parse
   the budget is all the levels there are.) The steps are small: a second way
   may use a level more at every nesting, and what the innermost run was handed beyond its use is carried up
   the whole nest, so with steps of 32 a nest half as deep as the limit was refused its entries. A run that met the limit keeps nothing. */
import { type bool, type idx, type int } from './algo-ts-prelude.ts';

/* Generation-time inputs. `ctx`: the parse has a context word. `bits`: the levels' bits in cell 0
   (they hold the limit), the epoch's above them. `quant`: a step of levels (pick-family.ts). */
declare const $: { ctx: bool; bits: int; quant: int; reach: bool; cell: int; calls: bool };

/* The engine's fields: the cursor's (cursor.algo.ts), the nesting limit's (the budget, the levels past
   it), the epoch. */
declare let pos: idx;
declare let maxLook: idx;
declare let far: idx;
declare let cfmReach: int;
declare let looking: int;
declare let peekEnd: idx;
declare let bud: int;
declare let room: int;
declare let pkEpoch: int;

/* The levels while calls are kept ($.calls; candmemo.algo.ts KEPT CALLS): the budget is spent on purpose, and a run lent levels would give it back:
   it is lent nothing. Its cell holds what the kept call around it has used so far, the run with it: at least what the run did, and where the end is
   taken, inside that call, no more than is counted already. Where that is not known (cfmBud below 0) nothing is kept.
   (No text is known that shows the cell's count or its use on a hit to be needed, test/kept-calls.ts: without them a call around a hit would say it
   used fewer levels than it did, and answer where it no longer fits.) */
declare let cfmOn: int;
// @method
export declare function cfmBud(): int;
// @method
export declare function cfmUse(b: int): void;

/* Each target's: a cell's int, and the context word. */
// @method @reads
export declare function mmGet(at: int): int;
// @method
export declare function mmPut(at: int, v: int): void;
// @method @reads
export declare function mmCtx(): int;

/* How far a kept run came (candmemo.algo.ts HOW FAR). */
// @method
export declare function reachIn(): void;
// @method
export declare function reachOut(): int;

/* The kept end at the cell, taken: 1 a match (the position moved), 0 no match, -1 nothing that holds here. */
// @method
export function pickHit(at: int): int {
  let b: int = mmGet(at) - (pkEpoch << $.bits);
  if (b < 0 || b > bud + room) return -1;
  if ($.ctx) {
    if (mmGet(at + 4) !== mmCtx()) return -1;
  }
  if ($.calls) {
    cfmUse(b);
  } else {
    if (b > bud) {
      room = room - (b - bud);
      bud = b;
    }
  }
  let l: idx = mmGet(at + 2);
  if (l > maxLook) maxLook = l;
  peekEnd = mmGet(at + 3);
  if ($.reach) {
    let f: int = mmGet(at + $.cell);
    if (f > far) far = f;
  }
  let e: int = mmGet(at + 1);
  if (e < 0) return 0;
  pos = e;
  return 1;
}

/* Before a run that will be kept: its levels in steps. Returns the budget to put back. (Past the limit the budget is
   far below 0, and stays so: DEPTH_STICKY.) */
// @method
export function pickLend(): int {
  if ($.reach) {
    if (looking > 0) reachIn();
  }
  if ($.calls) {
    if (cfmOn === 1) return 0;
  }
  let b0: int = bud;
  let r: int = b0 + room;
  let n: int = r;
  if (n > $.quant) n = $.quant;
  bud = n;
  room = r - n;
  return b0;
}

/* After it: the run kept at the cell (ml: the extent folded before it; b0: pickLend's). The frame around
   goes on with the larger budget of its own and the run's: a site's bound covers both. */
// @method
export function pickKeep(at: int, ok: bool, ml: idx, b0: int): void {
  if ($.reach) {
    if (looking > 0) cfmReach = reachOut();
  }
  let b: int = bud;
  if ($.calls) b = cfmBud();
  if (b >= 0) {
    mmPut(at, (pkEpoch << $.bits) + b);
    let e: int = -1;
    if (ok) e = pos;
    mmPut(at + 1, e);
    mmPut(at + 2, maxLook);
    mmPut(at + 3, peekEnd);
    if ($.ctx) mmPut(at + 4, mmCtx());
    if ($.reach) {
      let f: int = 0;
      if (looking > 0) f = cfmReach;
      mmPut(at + $.cell, f);
    }
    if (b0 > b) {
      room = room - (b0 - b);
      bud = b0;
    }
  }
  if (ml > maxLook) maxLook = ml;
}
