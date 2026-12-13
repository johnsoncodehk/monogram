/* Candidate memo family (algo-TS: the subset is described in src/algo-ts.ts): the failure memo of
   the candidates parser-ir.ts candMemoSites names, authored once and printed as engine methods of
   every target (the native building forms and the strict recovery interpreter alike). Compiled by
   `npm run gen` into candmemo.algo.gen.ts; candmemo-family.ts instantiates it.

   A site's candidate that failed from token s under context word c is kept for the parse run (one
   run over one token list): its furthest peek R and its last peek. A later try of the
   same site at s under c fails at once, R folded into the look extent and the last peek set, as the
   failed run would have left them: what the candidate's run depends on is its steps (the site), the
   position, the context word and the token list (the run's), so its outcome is the same. Without
   it a candidate that fails after a sub-parse, followed by a sibling over the same tokens, parses
   the rest again at each nesting level (2^n or 3^n); with it, n^2.

   Why a cache of failures is sound here (dev-principles keeps caches to produced results): a record
   is a fact about ONE run over ONE token list, deterministic in its key there, and is dropped when
   the next run opens (cfmOpen, at every entry that parses a token list: a strict parse, an
   interpreted one); it is never read across token lists or texts, as the recovery's failure memo is
   not. A caller that parses two token lists in one public call (parseTotal: the strict lex's tokens,
   then the total lex's) opens the memo for each: a failure at the end of the shorter list is no fact
   about the longer one.

   The nesting limit: a candidate's run also depends on the levels it may still enter (the budget,
   parser-ir.ts DepthPlan): where they run out it fails (past the limit, every entry after it fails)
   or, in a document's reuse site, takes budget from the room (the row's reach, target-ts.ts _site).
   So a failure is kept only within the limit (budget >= 0 at its end) with the budget b it ended
   with, and is a fact only where the budget is at least b: the run never went deeper than b below its
   start (each level entered with budget left, a slow path ending with budget >= 0), so from a
   budget >= b it enters no slow path, overflows nowhere and moves no room: the same failure, the same
   budget and room after it. (Levels left alone, budget plus room, would decide the outcome but not
   the room taken, i.e. the reach a reuse row records.) In a plain parse the room is 0 and the budget
   is the levels left: a later try at the same depth or shallower hits.

   The extent: maxLook is zeroed at the candidate's start and the value it had folded back at its end
   (as the recognize memo does), so at a failure max(maxLook, peekEnd) is the candidate's own furthest
   peek. (Keeping maxLook and recording only an extent past it loses the hits that matter: a sibling
   tried before has usually read past the whole nest; measured, JS `({ [ … ]: x } = o)` stays 2^n.)

   Storage (each target's: the accessors and the clear): a record list of seven cells (the
   start token, the site, the context word, R, the last peek, the next record in the same bucket (-1
   none), the budget)
   refilled from 0 by each run, and a hash of the start token to its bucket's newest record (a power
   of two of buckets, the token's low bits; doubled, and the records rehashed, when the records reach
   half of it). Both grow with the records, not with the text: records are rare (a failure that
   stopped eight tokens or more past its start), so a parse that keeps none allocates nothing, and the buckets are cleared
   only after a run that kept one. */
import { type int, type idx, type bool } from './algo-ts-prelude.ts';

/* Generation-time inputs. `rebind`: the grammar has a re-bind, whose capped operand runs on a
   prefix of the token list (rebind.algo.ts rbScanFrom): no record is read or written under one. */
declare const $: { rebind: bool };

/* The storage: the newest record in token s's bucket (-1 none) and its replacement, the bucket count
   (0 before the first record), the buckets doubled (at least 64, all -1), cell f of record r (written
   past the end: grown), every bucket back to -1. The context word in force (0 where the grammar has
   none). */
// @method @reads
export declare function cfmBGet(s: int): int;
// @method
export declare function cfmBPut(s: int, r: int): void;
// @method @reads
export declare function cfmBLen(): int;
// @method
export declare function cfmBGrow(): void;
// @method @reads
export declare function cfmRGet(r: int, f: int): int;
// @method
export declare function cfmRPut(r: int, f: int, v: int): void;
// @method
export declare function cfmClear(): void;
// @method @reads
export declare function cfmCtx(): int;
/* The nesting limit's budget (parser-ir.ts DepthPlan; target-ts.ts depthRuntimeTs): the levels a
   call may still enter before the slow path; below 0 past the limit (sticky). */
// @method @reads
export declare function cfmBud(): int;

/* The engine's fields: the position and the look extent (cursor.algo.ts), and the memo's: one past
   the furthest start kept this run (no lookup at or past it), the records this run, and the re-bind
   caps open. cfmN lives with the store, not the engine, in a target that moves the store from engine
   to engine (Go, Rust): it is what tells the next run's cfmOpen that the buckets hold records (a store
   carried with a zero count kept stale buckets whose chains looped). */
declare let pos: idx;
declare let maxLook: idx;
declare let peekEnd: idx;
declare let cfmHi: int;
declare let cfmN: int;
declare let cfmOff: int;
declare let cutHit: bool;

/* A parse run over a token list begins (before its first candidate; every target opens it where it
   sets the token list, beside the bracket cells' bmOpen): what the last run kept is dropped. */
// @method
export function cfmOpen(): void {
  if (cfmN > 0) cfmClear();
  cfmHi = 0;
  cfmN = 0;
  if ($.rebind) cfmOff = 0;
}

/* Site k's candidate starts at the position: -1 when its failure here is kept (the extent folded:
   the candidate fails at once), else maxLook, which it zeroes so that the candidate's run gathers its
   own extent (the `ml` cfmEnd puts back). The lookup only before cfmHi: a parse moving forward past
   what it kept pays one compare. */
// @inline @method
export function cfmIn(k: int): int {
  if (pos < cfmHi) {
    if (cfmHit(k)) return -1;
  }
  let ml: int = maxLook;
  maxLook = 0;
  return ml;
}

/* Whether site k's failure at the position is kept; if so its extent folded. */
// @method
export function cfmHit(k: int): bool {
  let s: int = pos;
  let c: int = cfmCtx();
  let r: int = cfmBGet(s);
  while (r >= 0) {
    if (cfmRGet(r, 0) === s && cfmRGet(r, 1) === k && cfmRGet(r, 2) === c && cfmRGet(r, 6) <= cfmBud()) {
      let e: int = cfmRGet(r, 3);
      if (e > maxLook) maxLook = e;
      peekEnd = cfmRGet(r, 4);
      return true;
    }
    r = cfmRGet(r, 5);
  }
  return false;
}

/* Site k's candidate, started at token s with maxLook ml (cfmIn), ended: `ok`, its outcome. A failure
   is kept only when it stopped eight tokens or more past s (pos, where its failing step left it: what
   it had parsed and must parse again): one that stops sooner is cheaper to run again than to keep.
   Measured (scratch/candmemo NOTES, session 5): in real code no failed candidate stops more than four
   tokens past its start (TypeScript's own sources, tsc's _tsc.js), so a parse of real code keeps
   nothing and pays one compare per failure; the nesting families stay polynomial (one, `a < (a < …)`
   in a for-of head, goes from linear to quadratic: its failures stop one token in). Kept, with its
   extent: its furthest peek (maxLook, zeroed at its start, and its last peek) and its last peek.
   Either way ml is folded back. */
// @inline @method
export function cfmEnd(k: int, s: int, ml: int, ok: bool): bool {
  if (!ok) {
    if (pos - s >= 8) cfmNo(k, s);
  }
  if (ml > maxLook) maxLook = ml;
  return ok;
}

/* cfmEnd at a cut candidate (parser-ir.ts PrattRule.nudCut): a failure of an arm that reached its
   commit point (cutHit) is the choice's failure, not a candidate's: it is not kept, since a run that
   met it kept would skip the arm and try the others. */
// @inline @method
export function cfmEndCut(k: int, s: int, ml: int, ok: bool): bool {
  if (!ok) {
    if (!cutHit) {
      if (pos - s >= 8) cfmNo(k, s);
    }
  }
  if (ml > maxLook) maxLook = ml;
  return ok;
}

// @method
export function cfmNo(k: int, s: int): void {
  let e: int = maxLook;
  if (peekEnd > e) e = peekEnd;
  if ($.rebind) {
    if (cfmOff > 0) return;
  }
  let b: int = cfmBud();
  if (b < 0) return;
  let r: int = cfmN;
  cfmN = r + 1;
  if (cfmN + cfmN > cfmBLen()) {
    cfmBGrow();
    let q: int = 0;
    while (q < r) {
      let t: int = cfmRGet(q, 0);
      cfmRPut(q, 5, cfmBGet(t));
      cfmBPut(t, q);
      q = q + 1;
    }
  }
  cfmRPut(r, 0, s);
  cfmRPut(r, 1, k);
  cfmRPut(r, 2, cfmCtx());
  cfmRPut(r, 3, e);
  cfmRPut(r, 4, peekEnd);
  cfmRPut(r, 5, cfmBGet(s));
  cfmRPut(r, 6, b);
  cfmBPut(s, r);
  if (s >= cfmHi) cfmHi = s + 1;
}

/* A re-bind's capped operand opens (cfmCapOpen, which returns what cfmCapClose puts back) and closes:
   no lookup and no record under it (its token list is a prefix of the run's). */
// @method
export function cfmCapOpen(): int {
  let h: int = cfmHi;
  cfmHi = 0;
  cfmOff = cfmOff + 1;
  return h;
}

// @method
export function cfmCapClose(h: int): void {
  cfmHi = h;
  cfmOff = cfmOff - 1;
}
