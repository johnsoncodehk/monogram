/* Failure memo family (algo-TS: the subset is described in src/algo-ts.ts): the failure memo of the
   attempts parser-ir.ts planFailMemo names, authored once and printed as engine methods of
   every target (the native building forms and the strict recovery interpreter alike). Compiled by
   `npm run gen` into candmemo.algo.gen.ts; candmemo-family.ts instantiates it.

   A site's attempt that failed from token s is kept for the parse run (one run over one text): its
   furthest peek R and its last peek. A later try of the same site from the same STATE (the start, the
   context word, the demand log, the element-name register) fails at once, R folded into the look
   extent and the last peek set, as the failed run would have left them: what the attempt's run
   depends on is its steps (the site) and that state, so its outcome is the same. Without it an
   attempt that fails after a sub-parse, in a construct tried again from the same token, parses the
   rest again at each nesting level (2^n to 4^n: `await(await(await(`, a text being typed); with it,
   n^2 at most.

   Why a cache of failures is sound here (dev-principles keeps caches to produced results): a record
   is a fact about ONE run over ONE text, deterministic in its key there, and is dropped when
   the next run opens (cfmOpen, at every entry that parses a token list: a strict parse, an
   interpreted one); it is never read across texts, as the recovery's failure memo is
   not. A caller that parses two token lists in one public call (parseTotal: the strict lex's tokens,
   then the total lex's) opens the memo for each: a failure at the end of the shorter list is no fact
   about the longer one.

   The demand log (trail.algo.ts, slash forms): the token stream is a pure function of the text and the
   log, so a record made under one log says nothing under another, and stands again when the log is
   that one again (a candidate undone to its mark). The log's state is one number: a record of this
   store per state (the state it extends, the demand it adds), found by its content, so equal logs are
   one state whatever they went through (cfmLog). The key holds the state at the attempt's START; the record also
   holds the state its run LEFT: an attempt with no mark of its own (a led, an optional) leaves the
   demands it made, and a hit makes them again (cfmRedo). Whatever a demand says is the log's: an
   entry is compared whole.

   The nesting limit: an attempt's run also depends on the levels it may still enter (the budget,
   parser-ir.ts DepthPlan): where they run out it fails (past the limit, every entry after it fails)
   or, in a document's reuse site, takes budget from the room (the row's reach, target-ts.ts _site).
   So a failure is kept only within the limit (budget >= 0 at its end; past it the budget stays below 0
   to the parse's end, so a failure for lack of levels is never kept), with the budget b it ended with. The
   levels the run reached below its start are at most b: each level is entered with budget left, and a slow
   path, a reuse site and an adopted row leave a budget that covers the levels they reached. So it is a fact
   wherever b levels are left, the room's with the budget's (cfmLeft): the run passes the limit nowhere
   there and fails the same. With fewer it is not used: the run may pass the limit, which is another
   outcome. Where the budget alone is less than b, the difference is taken from the room (cfmTake), as an
   adopted row takes its reach (target-ts.ts _adopt): the reach a row around it records stays a bound.
   (Tested against the budget alone, a failure around a reuse site was kept and never used: the site leaves
   more budget than the attempt began with, so its own second try had less than b. 16 arrow blocks one in
   the other, a `(` typed in the inmost, a total parse: 44,435 leaves offered, 5,102 with the room.)
   In a plain parse the room is 0 and the budget is the levels left: a later try at the same depth or
   shallower hits.

   The extent: maxLook is zeroed at the attempt's start and the value it had folded back at its end
   (as the recognize memo does), so at a failure max(maxLook, peekEnd) is the attempt's own furthest
   peek: a document's row records exactly what its parse examined (test/look-extent.ts). (Put aside it is an index
   into a token list the attempt may leave: trail.algo.ts HELD EXTENTS.) Nothing the
   memo DECIDES reads it: a plain parse in Rust keeps no look extent, and keeps the same records.

   Which failures are kept: those of a run in which failed work reached eight tokens or more past the
   attempt's start (cfmFar, the furthest place a failed site stopped so far). Not where the attempt
   itself stopped: in `await(await(…` each call stops two tokens in, at the argument it lacks, after the
   operand inside read the whole nest and ended short.

   Storage (each target's: the accessors and the clear): a record list of CELLS cells (the
   start token, the site, the context word, R, the last peek, the next record in the same bucket (-1
   none), the budget, the log state at the start and the one left, the element-name register; a log
   state: its last demand, -1 minus the state before it, and the bucket's next)
   refilled from 0 by each run, and a hash of the first cell to its bucket's newest record (a power
   of two of buckets, the low bits; doubled, and the records rehashed, when the records reach
   half of it). Records are rare (most real files keep none: cfmFail), a parse that keeps none
   allocates nothing, and the buckets are cleared only after a run that kept one.
   The store has a FIXED MAXIMUM (cfmFull): full, it starts again from nothing. Dropping a record costs
   time, never a result: the attempt runs again. It does not bring the doubling back: an attempt is
   kept as it ends, so the level inside is the newest record when the construct around it is tried
   again. */
import { type int, type idx, type bool, type toks } from './algo-ts-prelude.ts';

/* Generation-time inputs. `rebind`: the grammar has a re-bind, whose capped operand runs on a
   prefix of the token list (rebind.algo.ts rbScanFrom): no record is read or written under one.
   `log`: it has slash forms (a demand log). `mk`: it has a markup container (an element-name register).
   `hold`: a demand may leave another token list under an extent put aside (trail.algo.ts HELD EXTENTS).
   `start`: two leds share a start (parser-ir.ts ledStarts).
   `calls`: what calls came to is kept too (KEPT CALLS below); `sites`: the count of sites, before the calls' keys; `ends`, `flags`: the two cells a call's record has more; `mixed`: calls are kept, and a site or a pick asks for levels while they are not; `look`: a record holds the extent (not where calls alone are kept: no document keeps them); `tell`: a hit asks more than the key's first cells; `word`: the parse has a context word (asked where there is no site); `bias`, `many`: candmemo-family.ts CALL_BIAS, CALL_MANY. */
declare const $: { rebind: bool; log: bool; mk: bool; hold: bool; start: bool; reach: bool; cell: int; calls: bool; mixed: bool; look: bool; tell: bool; word: bool; empty: bool; sites: int; ends: int; flags: int; bias: int; many: int };

/* The storage: the newest record in the bucket of first cell s (-1 none) and its replacement, the bucket count
   (0 before the first record), the buckets doubled (at least 4, all -1: a file that keeps one or two pays for no more), cell f of record r (written
   past the end: grown). The context word in force (0 where the grammar has
   none); the element-name register. */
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
// @method @reads
export declare function cfmCtx(): int;
// @method @reads
export declare function cfmMk(): int;
/* The nesting limit's budget (parser-ir.ts DepthPlan; target-ts.ts depthRuntimeTs): the levels a
   call may still enter before the slow path; below 0 past the limit (sticky). */
// @method @reads
export declare function cfmBud(): int;
/* The levels left, the room past the budget with them; and the budget made b at least, from the room. */
// @method @reads
export declare function cfmLeft(): int;
// @method
export declare function cfmTake(b: int): void;
/* The demand log (trail.algo.ts). */
// @method @reads
export declare function lgLen(): int;
// @method @reads
export declare function lgAt(k: int): int;
// @method
export declare function lgSet(k: int, v: int): void;
// @method
export declare function lgPush(v: int): void;
// @rare @method
export declare function relexOff(o: int): void;
/* The log's length again, for what only the parser that recovers has (TypeScript reads it in place). */
// @method @reads
export declare function lgNow(): int;
// @method
export declare function lookMap(m: int, e: int): int;

/* The engine's fields: the position and the look extent (cursor.algo.ts), and the memo's: one past
   the furthest start kept this run (no lookup at or past it), the furthest place a failed site stopped
   this run, one past the furthest start of one worth keeping (cfmFail), the furthest place a shared start ended this run (cfmPassed), the records this run, and the re-bind
   caps open; the log's state as last asked (cfmLog): the entries it counts and their state. cfmN lives with the store, not the engine, in a target that moves the store from engine
   to engine (Go, Rust): it is what tells the next run's cfmOpen that the buckets hold records (a store
   carried with a zero count kept stale buckets whose chains looped). */
declare let pos: idx;
declare let maxLook: idx;
declare let far: idx;
declare let peekEnd: idx;
declare let cfmHi: int;
declare let cfmFar: int;
declare let cfmSeen: int;
declare let cfmStart: int;
declare let cfmN: int;
declare let cfmOff: int;
declare let cfmLn: int;
declare let cfmLs: int;
declare let cfmReach: int;
declare let looking: int;
declare let cutHit: bool;

/* HOW FAR A KEPT ATTEMPT CAME ($.reach, place-family.ts keepsReach): the error names the furthest position held (far), and a lookahead
   puts far back. What it kept may answer the parse, which must then say how far that attempt came. So an attempt gathers a far of its
   own: reachIn puts the one before it aside, reachOut gives it back, the further of the two, and returns how far this one came (each
   target's: a stack). Only inside such a lookahead (looking: how many are open): what an attempt outside one keeps has raised far for the
   rest of the parse, and says 0. */
// @method
export declare function reachIn(): void;
// @method
export declare function reachOut(): int;

/* KEPT CALLS ($.calls, kept-calls.ts planKeptCalls). A failure kept ends a second reading only where it FAILED. Where two readings of one token
   both match what they hold (`[a : b, c]` with `alt([V, ':', V], V)`), or fail behind it, the text inside is read twice at every nesting level. So what
   a COUNTED call (DepthPlan) came to is kept, a match with its node or a failure: every cycle of rule calls passes one.

   OFF at first, as almost every text goes back over little of itself (real files at most over 0.92 times their characters): cfmGone counts down by
   the tokens the parse goes back over at the end of an attempt that may have read a counted call (wentBack), from 2^`many` times the text's (8).
   Below 0 it is ON to the run's end (cfmBegin): so a text is read 8 times more before, whatever its depth, and in proportion after.
   ON costs the straight path nothing, since the nesting limit's budget stands for it: `bias` is moved from the budget to the room, so every
   counted call finds the budget spent and takes its slow path (cfmCall), where the lookup is. The levels left are the two together, as ever.

   A call's record is a site's (its key: `sites` + the rule, the form and the binding power) with two cells more: where it ended, and what the target
   notes of it (callKeep: whether it matched, and what an operator rule leaves for its caller: the capped flag and the target form), the node beside them. What the
   outcome is a function of is what a failure's is (above), and what it leaves is put back: the position, the node, those two, the demands, how far it
   came. Not the closed tail (its reader stands behind an operand's start, which sets it) nor the commit flag (each arm that sets it puts it back). The
   extent, a document's matter, is gathered over the call and not told apart: no document keeps calls.

   The levels exactly: ON, cfmLow is the least levels left since the innermost kept call began, so a call used what was left less that, and what
   a site used is at most as much. Below 0: not known, for an attempt begun before (as all it holds count from there), so
   its outcome is not kept. (0 is a call that used them all: kept, or a nest as deep as the limit would double.) A failure kept before counts as many levels as the budget had left at its end: at least what it used, so it answers less often, never wrongly.

   A match of no token is not kept either ($.empty: only the entry has one, where a rule names it): the calls inside it are, so none doubles.

   A match that read no counted call is not kept: it is cheaper to read again. (Not one of few tokens: `- - - - a` can be read to its end and come out as `-`.) The store drops all it holds when it is full, as it does with failures alone.

   test/kept-calls.ts forgets each part once and shows a text for it, but for the element name ($.mk): the name in force at a token follows from the
   text before it, so two calls at one token meet the same one. It is in the key because a failure's record has it, whose cells these are. */
declare let toks: toks;
declare let bud: int;
declare let room: int;
/* 0: may begin; 1: on; 2: never (a parse that records rows, or recovers). */
declare let cfmOn: int;
declare let cfmGone: int;
declare let cfmLow: int;
/* The record cfmHit found, or cfmNo made (-1: none). */
declare let cfmR: int;
/* Each target's: the slow path of the nesting limit; call k run; its node kept as record r's, and what else it left as an int, bit 0: `ok`;
   both put back, returning `ok`; every node dropped. */
// @method
export declare function deep(w: int): bool;
// @method
export declare function callRun(k: int): bool;
// @method
export declare function callKeep(r: int, ok: bool): int;
// @method
export declare function callTake(r: int, f: int): bool;
// @method
export declare function callDrop(): void;

/* A parse whose calls may be kept begins (after cfmOpen). Not one that records rows: it keeps no calls, and whoever changes that must say what a kept match with rows inside adopts. */
// @method
export function cfmMay(): void {
  cfmOn = 0;
  cfmGone = (toks.length << $.many) + 64;
}

/* An attempt that may have read a counted call ends, and the parse goes back to sp. */
// @inline @method
export function wentBack(sp: idx): void {
  cfmGone = cfmGone - (pos - sp);
  if (cfmGone < 0) cfmBegin();
}

// @rare @method
export function cfmBegin(): void {
  cfmGone = 1073741824;
  if (cfmOn !== 0) return;
  cfmOn = 1;
  cfmLow = -1;
  bud = bud - $.bias;
  room = room + $.bias;
}

/* The slow path's first question: whether it is only that calls are kept. (What the call then takes is counted in cfmKept.) */
// @method
export function cfmDeep(): bool {
  return cfmOn === 1 && cfmLeft() >= 0;
}

/* The levels the attempt that ends used, -1: not known, or past the limit; and b levels used. */
// @method
export function cfmUsed(): int {
  if (cfmOn !== 1) return bud;
  if (cfmLow < 0) return -1;
  return cfmLeft() - cfmLow;
}
// @method
export function cfmUse(b: int): void {
  if ($.mixed) {
    if (cfmOn !== 1) {
      cfmTake(b);
      return;
    }
  }
  let l: int = cfmLeft() - b;
  if (l < cfmLow) cfmLow = l;
}

/* A counted call that finds the budget spent: whether it matched. */
// @rare @method
export function cfmCall(k: int): bool {
  if (!deep(1)) return false;
  let ok: bool = cfmKept(k);
  bud = bud + 1;
  return ok;
}

// @method
export function cfmKept(k: int): bool {
  if (cfmOn !== 1) return callRun(k);
  let s: int = pos;
  if ($.tell) {
    if (s < cfmHi && cfmHit($.sites + k)) {
      pos = cfmRGet(cfmR, $.ends);
      return callTake(cfmR, cfmRGet(cfmR, $.flags));
    }
  } else {
    if (s < cfmHi && cfmHitCall($.sites + k)) {
      pos = cfmRGet(cfmR, $.ends);
      return callTake(cfmR, cfmRGet(cfmR, $.flags));
    }
  }
  let m: int = 0;
  if ($.log) m = lgLen();
  let low: int = cfmLow;
  cfmLow = cfmLeft();
  if ($.reach) {
    if (looking > 0) reachIn();
  }
  let ok: bool = callRun(k);
  if ($.reach) {
    if (looking > 0) cfmReach = reachOut();
  }
  cfmR = -1;
  if ($.empty) {
    // (made anew: two can stand side by side, and one node would be in the tree twice)
    if (ok && pos === s) {
      if (low < cfmLow) cfmLow = low;
      return ok;
    }
  }
  if (!ok || cfmLow < cfmLeft()) {
    if ($.look) {
      cfmNo($.sites + k, s, m);
    } else {
      cfmNoCall($.sites + k, s, m);
    }
  }
  if (cfmR >= 0) {
    cfmRPut(cfmR, $.ends, pos);
    let f: int = callKeep(cfmR, ok);
    cfmRPut(cfmR, $.flags, f);
  }
  if (low < cfmLow) cfmLow = low;
  return ok;
}

/* A parse run over a text begins (before its first site; every target opens it where a parse sets the
   token list): what the last run kept is dropped. A re-lex under a demand is the same run: the log is in the key. */
// @method
export function cfmOpen(): void {
  cfmDrop();
  if ($.look) {
    cfmFar = 0;
    cfmSeen = 0;
  }
  if ($.start) cfmStart = 0;
  if ($.rebind) cfmOff = 0;
  if ($.calls) cfmOn = 2;
}

/* Every record dropped. */
// @method
export function cfmDrop(): void {
  let r: int = 0;
  while (r < cfmN) {
    cfmBPut(cfmRGet(r, 0), -1);
    r = r + 1;
  }
  cfmHi = 0;
  cfmN = 0;
  if ($.calls) callDrop();
  if ($.log) {
    cfmLn = 0;
    cfmLs = 0;
  }
}

/* Site k's attempt starts at the position: -1 when its failure here is kept (the extent folded:
   the attempt fails at once), else maxLook, which it zeroes so that the attempt's run gathers its
   own extent (the `ml` cfmEnd puts back). The lookup only before cfmHi: a parse moving forward past
   what it kept pays one compare. */
// @inline @method
export function cfmIn(k: int): int {
  if (pos < cfmHi) {
    if (cfmHit(k)) return -1;
  }
  if ($.reach) {
    if (looking > 0) reachIn();
  }
  let ml: int = maxLook;
  maxLook = 0;
  return ml;
}

/* Whether site k's failure at the position is kept; if so the demands it left made again and its extent folded. */
// @rare @method
export function cfmHit(k: int): bool {
  let s: int = pos;
  let c: int = cfmCtx();
  let r: int = cfmBGet(s);
  while (r >= 0) {
    if (cfmRGet(r, 0) === s && cfmRGet(r, 1) === k && cfmRGet(r, 2) === c && cfmRGet(r, 6) <= cfmLeft()) {
      /* (made in the state in force: the element-name register, the log) */
      let same: bool = true;
      if ($.mk) same = cfmRGet(r, 9) === cfmMk();
      if ($.log) {
        if (same) same = cfmRGet(r, 7) === cfmLog(lgLen(), false);
        if (same && cfmRGet(r, 8) !== cfmRGet(r, 7)) {
          if ($.hold) {
            let ml: int = maxLook;
            let m: int = lgNow();
            cfmRedo(cfmRGet(r, 7), cfmRGet(r, 8));
            if (lgNow() > m) ml = lookMap(m, ml);
            maxLook = ml;
          } else {
            cfmRedo(cfmRGet(r, 7), cfmRGet(r, 8));
          }
        }
      }
      if (same) {
        if ($.calls) {
          cfmUse(cfmRGet(r, 6));
          cfmR = r;
        } else {
          cfmTake(cfmRGet(r, 6));
        }
        if ($.look) {
          let e: int = cfmRGet(r, 3);
          if (e > maxLook) maxLook = e;
          peekEnd = cfmRGet(r, 4);
        }
        if ($.reach) {
          let f: int = cfmRGet(r, $.cell);
          if (f > far) far = f;
        }
        return true;
      }
    }
    r = cfmRGet(r, 5);
  }
  return false;
}

/* The same for a call where the grammar has no site (`tell`: and no word, log or register either, so that the start, the call and the levels say all). */
// @method
export function cfmHitCall(k: int): bool {
  let s: int = pos;
  let r: int = cfmBGet(s);
  while (r >= 0) {
    if (cfmRGet(r, 0) === s && cfmRGet(r, 1) === k && cfmRGet(r, 6) <= cfmLeft()) {
      cfmUse(cfmRGet(r, 6));
      cfmR = r;
      if ($.reach) {
        let f: int = cfmRGet(r, $.cell);
        if (f > far) far = f;
      }
      return true;
    }
    r = cfmRGet(r, 5);
  }
  return false;
}

/* Site k's attempt, started at token s with the log m entries long and maxLook ml (cfmIn), ended: `ok`,
   its outcome. A failure is offered to the store (cfmFail). Either way ml is folded back. */
// @inline @method
export function cfmEnd(k: int, s: int, m: int, ml: int, ok: bool): bool {
  if ($.reach) {
    if (looking > 0) cfmReach = reachOut();
  }
  if (!ok) cfmFail(k, s, m);
  if ($.hold) {
    if (lgNow() > m) {
      let e: int = lookMap(m, ml);
      if (e > maxLook) maxLook = e;
      return ok;
    }
  }
  if (ml > maxLook) maxLook = ml;
  return ok;
}

/* A SHARED START (parser-ir.ts ledStarts: the condition): two leds begin with the same steps. cfmPassed stands
   where those end in the first: true, and the place noted, the furthest this run. cfmRetry: whether the second is
   tried, at the token both begin at. Not where the first was tried, stopped inside the shared steps and left the
   log as it was: the second would do the same again, peek for peek, so the extent and the last peek are the first's.
   m: the log's length before the first (0 without a log), -1 where a guard kept it from being tried.
   A start that began at this token ended past it, and the note never goes back in a run, so it tells of every such
   pass, of a kept failure's run too (cfmHit); a note from further on says "try", which costs time alone. */
// @method
export function cfmPassed(): bool {
  if (pos > cfmStart) cfmStart = pos;
  return true;
}

// @method
export function cfmRetry(m: int): bool {
  if (m < 0) return true;
  if ($.log) {
    if (lgLen() > m) return true;
  }
  return cfmStart > pos;
}

/* cfmEnd at a cut candidate (parser-ir.ts PrattRule.nudCut): a failure of an arm that reached its
   commit point (cutHit) is the choice's failure, not a candidate's: it is not kept, since a run that
   met it kept would skip the arm and try the others. */
// @inline @method
export function cfmEndCut(k: int, s: int, m: int, ml: int, ok: bool): bool {
  if ($.reach) {
    if (looking > 0) cfmReach = reachOut();
  }
  if (!ok) {
    if (cutHit) {
      if (pos > cfmFar) cfmFar = pos;
    } else {
      cfmFail(k, s, m);
    }
  }
  if ($.hold) {
    if (lgNow() > m) {
      let e: int = lookMap(m, ml);
      if (e > maxLook) maxLook = e;
      return ok;
    }
  }
  if (ml > maxLook) maxLook = ml;
  return ok;
}

/* A failed attempt of site k from token s, stopped at the position: the far mark, and the record where
   failed work reached eight tokens or more past s (one that read less is cheaper to run again than to keep) and
   the parse has been past s before: an attempt further on failed already, inside this one or in a reading it went
   back from. The first failure at the parse's furthest place is not kept, only its place (cfmSeen, which never goes
   back in a run): a file read straight on keeps nothing (`new Map<string, () => void>()`: the type arguments of a
   template's tag fail, and nobody asks again), and one read again is kept at its second failure, so an attempt runs
   twice at most where it ran once, on a nest of any depth. (The far mark may be an
   earlier branch's: in `for (let i = 0; i < n; i++)` the arms after the one that matched fail at `let` and are kept.
   The attempt's own extent would tell, but only a document's parse has one in Rust.) The mark is not lowered when a site succeeds (that would be work on every success; measured, checker.ts
   keeps 121 records in its 349,000 tokens), nor mapped by a re-lex: it decides cost alone. */
// @rare @method
export function cfmFail(k: int, s: int, m: int): void {
  if (pos > cfmFar) cfmFar = pos;
  if (cfmFar - s >= 8) {
    if (s >= cfmSeen) cfmSeen = s + 1;
    else cfmNo(k, s, m);
  }
}

// @method
export function cfmNo(k: int, s: int, m: int): void {
  let e: int = maxLook;
  if (peekEnd > e) e = peekEnd;
  if ($.rebind) {
    if (cfmOff > 0) return;
  }
  let b: int = cfmBud();
  if (b < 0) return;
  /* Room for the record and the log's states; none in an empty store (a log longer than the store): not kept.
     (m, 0 without a log, is counted on top: room to spare.) */
  let n: int = 1 + m;
  if ($.log) n = n + lgLen();
  if (cfmFull(n)) {
    cfmDrop();
    if (cfmFull(n)) return;
  }
  let r: int = cfmNew(s);
  if ($.calls) cfmR = r;
  cfmRPut(r, 1, k);
  cfmRPut(r, 2, cfmCtx());
  cfmRPut(r, 3, e);
  cfmRPut(r, 4, peekEnd);
  cfmRPut(r, 6, b);
  if ($.log) {
    let a: int = cfmLog(m, true);
    let z: int = cfmLog(lgLen(), true);
    cfmRPut(r, 7, a);
    cfmRPut(r, 8, z);
  }
  if ($.mk) cfmRPut(r, 9, cfmMk());
  if ($.reach) {
    let f: int = 0;
    if (looking > 0) f = cfmReach;
    cfmRPut(r, $.cell, f);
  }
  if (s >= cfmHi) cfmHi = s + 1;
}

/* The same of a call where the grammar has no site: no extent, and the word and the log only where the parse has them. */
// @method
export function cfmNoCall(k: int, s: int, m: int): void {
  if (cfmLow < 0) return;
  if ($.rebind) {
    if (cfmOff > 0) return;
  }
  if ($.log) {
    let n: int = 1 + m + lgLen();
    if (cfmFull(n)) {
      cfmDrop();
      if (cfmFull(n)) return;
    }
  } else {
    /* (cfmFull(1); m is 0) */
    if (cfmN + m === 4096) cfmDrop();
  }
  let r: int = cfmNew(s);
  cfmR = r;
  cfmRPut(r, 1, k);
  if ($.word) cfmRPut(r, 2, cfmCtx());
  cfmRPut(r, 6, cfmLeft() - cfmLow);
  if ($.log) {
    let a: int = cfmLog(m, true);
    let z: int = cfmLog(lgLen(), true);
    cfmRPut(r, 7, a);
    cfmRPut(r, 8, z);
  }
  if ($.mk) cfmRPut(r, 9, cfmMk());
  if ($.reach) {
    let f: int = 0;
    if (looking > 0) f = cfmReach;
    cfmRPut(r, $.cell, f);
  }
  if (s >= cfmHi) cfmHi = s + 1;
}

/* Whether n more records pass the store's maximum. A nest needs a few records a level, or a few a level for each
   state of the log at that level (`{ [{} / (1) + {} / ((`, 3,084 at 24 levels), and the levels are limited
   (DepthPlan). */
// @method @reads
export function cfmFull(n: int): bool {
  return cfmN + n > 4096;
}

/* A new record of first cell s, in its bucket. */
// @method
export function cfmNew(s: int): int {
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
  cfmRPut(r, 5, cfmBGet(s));
  cfmBPut(s, r);
  return r;
}

/* The state of the log's first n entries: 0 for none, else one more than its record; -1 where it is not in the
   store (add: it is put there). From the state last asked: cut back to n entries (cfmCut), then entry by entry. */
// @rare @method
export function cfmLog(n: int, add: bool): int {
  cfmCut(n);
  while (cfmLn < n) {
    let v: int = lgAt(cfmLn);
    let up: int = -1 - cfmLs;
    let r: int = -1;
    if (cfmBLen() > 0) r = cfmBGet(v);
    while (r >= 0 && (cfmRGet(r, 0) !== v || cfmRGet(r, 1) !== up)) r = cfmRGet(r, 5);
    if (r < 0) {
      if (!add) return -1;
      r = cfmNew(v);
      cfmRPut(r, 1, up);
    }
    cfmLs = r + 1;
    cfmLn = cfmLn + 1;
  }
  return cfmLs;
}

/* The log's entries from n on are no longer what they were (cut, or replaced): the state last asked is of those before. */
// @rare @method
export function cfmCut(n: int): void {
  while (cfmLn > n) {
    cfmLs = -1 - cfmRGet(cfmLs - 1, 1);
    cfmLn = cfmLn - 1;
  }
}

/* The demands that lead from log state a (in force) to state z, made again: put in the log, then the stream re-lexed
   around each (it is a function of the text and the log, whatever the order). */
// @rare @method
export function cfmRedo(a: int, z: int): void {
  let m: int = lgLen();
  let q: int = z;
  while (q !== a) {
    lgPush(0);
    q = -1 - cfmRGet(q - 1, 1);
  }
  let k: int = lgLen();
  q = z;
  while (k > m) {
    k = k - 1;
    lgSet(k, cfmRGet(q - 1, 0));
    q = -1 - cfmRGet(q - 1, 1);
  }
  while (k < lgLen()) {
    relexOff(lgAt(k) >> 1);
    k = k + 1;
  }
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
