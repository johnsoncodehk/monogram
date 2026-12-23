/* Rebind family (algo-TS: the subset is described in src/algo-ts.ts): the mixfix operand re-bind
   (parser-ir.ts PrattRule.ledRebind), authored once and printed for every engine form of every
   target (the native rule functions and the recovery interpreter alike). Compiled by `npm run gen`
   into rebind.algo.gen.ts; rebind-family.ts instantiates it.

   A led `<L1> $ <L2> …` whose greedy operand took the L2 it needs fails; the re-bind then retries
   the operand CAPPED at each depth-0 L2 token inside what the greedy operand took (the brackets
   `( [ {` against `) ] }` counted), in order, and takes the first where the operand ends exactly at
   that token and L2 and the rest match (the interpreter's matchMixfixLed, interpreter.ts). The cap
   is the token stream ending there: a capped parse is a parse of a shorter input. A led with a
   re-bind runs its match and its re-bind as one walk (rbLed), in the native forms and the recovery
   interpreter alike.

   Boundary: the led's steps are the engine's (`rbStep`: the native form's lowered step, or the
   interpreter's table walk); the marks, the cap and the token read are each engine form's externs. */
import { type int, type idx, type bool, $when, $anyEq } from './algo-ts-prelude.ts';

/* Generation-time inputs. `held`: the recovery interpreter's instance: two more engine lengths the
   marks hold, its repair memory (recovery-family.ts: a repair made in an undone try is undone with
   it; enRmLen / enRmCut) and a document's reuse table (the rows a recovering parse records; enTn /
   enTnCut), and a scan runs with a re-bind open (enRb: no recording form is called under one).
   `memo`: rbLed keeps a failed greedy operand (the native forms'). `opens` / `closes`: the literal
   ids of the brackets (parser-ir.ts rebindBrackets). `relex`: the grammar has slash forms, so a parse
   may re-lex the token list under a scan (a demand in a capped operand or in the rest): the scan keeps
   its candidate and its end as text offsets and maps them back to indices after each try. `hold`: with
   `memo`, the parser that recovers in such a grammar (trail.algo.ts HELD EXTENTS). */
declare const $: { held: bool; memo: bool; relex: bool; hold: bool; opens: readonly int[]; closes: readonly int[] };

/* Each engine form's part: a mark of the position, the children list and the builder, as four
   ints (what the form's mark holds), and the undo to one; the position; the literal id of token i. */
// @method
export declare function rbMark(): [int, int, int, int];
// @method
export declare function rbReset(p: int, s: int, c: int, e: int): void;
// @method
export declare function rbPos(): int;
// @method
export declare function rbTokLid(i: int): int;
/* With `relex`: the offset token i begins at (past the last: a value above every offset), and the
   index of the first token that begins at or after offset o (the token count: none). */
// @method
export declare function rbOff(i: int): int;
// @method
export declare function rbAt(o: int): int;
/* rbLed's memo (each engine form's store, cleared to zeros): cell (led, i), field f (rbLedIn); the
   context word in force (0 where the grammar has none). */
// @method
export declare function rbmGet(led: int, i: int, f: int): int;
// @method
export declare function rbmPut(led: int, i: int, f: int, v: int): void;
// @method
export declare function rbmClear(): void;
// @method
export declare function rbCtx(): int;

/* The failure memo's (candmemo.algo.ts): a capped operand opens (what the close puts back) and
   closes: the memo reads and keeps nothing under a cap. */
// @method
export declare function cfmCapOpen(): int;
// @method
export declare function cfmCapClose(h: int): void;
// @method @reads
export declare function lgNow(): int;
// @method
export declare function lookMap(m: int, e: int): int;

/* The engine's fields: the cursor's look extent (cursor.algo.ts), and rbLed's: the depth of its
   calls (0: outside every one), the epoch of the outermost, the capped operands open. */
declare let maxLook: idx;
declare let peekEnd: idx;
declare let rbmDepth: int;
declare let rbmEpoch: int;
declare let rbmCap: int;
/* Each engine's: step k of led `led` (0 the connector, 1 the operand, 2 L2, 3 the rest; `d` is the
   interpreter's, a native form ignores it), and the operand step under a cap at token i (the
   token stream cut to its first i tokens for the call, then put back). */
// @method
export declare function rbStep(led: int, k: int, d: int): bool;
// @method
export declare function rbCapped(led: int, i: int, d: int): bool;
/* The recovery interpreter's (recovery-family.ts), when `held`: its repair memory's length and the
   cut back to one, its reuse table's length and the cut back to one, a re-bind opened (1) or
   closed (-1). */
// @method
export declare function enRmLen(): int;
// @method
export declare function enRmCut(h: int): void;
// @method
export declare function enTn(): int;
// @method
export declare function enTnCut(t: int): void;
// @method
export declare function enRb(d: int): void;

/* The bracket a literal id is: 1 an opener, -1 a closer, 0 neither. */
export function rbBracket(l: int): int {
  if ($anyEq(l, $.opens)) return 1;
  if ($anyEq(l, $.closes)) return -1;
  return 0;
}

/* The scan of a led whose greedy operand ran from token i to g and did not leave L2 `sep` next:
   the operand retried capped at each depth-0 `sep` in [i, g), in order (mark a: the state after
   the connector, with the repair memory's length _ah and the reuse table's _at when `held`);
   whether one matched with L2 and the rest after it (the led's steps then hold their match), else
   the state is somewhere after mark a. `@rare`: only a greedy operand that took L2 comes here. */
// @method @rare
export function rbScanFrom(led: int, sep: int, d: int, a0: int, a1: int, a2: int, a3: int, _ah: int, _at: int, i0: int, g: int): bool {
  let i: int = i0;
  let depth: int = 0;
  let og: int = $when($.relex, rbOff(g));
  while (i < g) {
    let l: int = rbTokLid(i);
    let br: int = rbBracket(l);
    if (br !== 0) {
      depth = depth + br;
    } else {
      if (depth === 0 && l === sep) {
        let oi: int = $when($.relex, rbOff(i));
        rbReset(a0, a1, a2, a3);
        if ($.held) {
          enRmCut(_ah);
          enTnCut(_at);
        }
        if ($.memo) rbmCap = rbmCap + 1;
        let ch: int = cfmCapOpen();
        let capOk: bool = rbCapped(led, i, d);
        cfmCapClose(ch);
        if ($.memo) rbmCap = rbmCap - 1;
        if ($.relex) i = rbAt(oi);
        if (capOk && rbPos() === i && (rbStep(led, 2, d) && rbStep(led, 3, d))) return true;
        if ($.relex) {
          i = rbAt(oi + 1) - 1;
          g = rbAt(og);
        }
      }
    }
    i = i + 1;
  }
  return false;
}

/* A led with a re-bind: its match and its re-bind as one walk, after its connector (step 0, which
   the caller matched: the printed Pratt rule's arm, the interpreter's riBpIn). The greedy
   operand, from token i to g; L2 next: the rest decides (the re-bind would take the same operand
   and fail at the same place); else the scan of [i, g) (rbScanFrom). Whether it matched; else the
   state is somewhere after the led's start, for the caller to undo.

   `memo`: a greedy operand that did not leave L2 next is remembered by (led, i, context word): its
   end g, the look extent its run read (its furthest peek folded, and its last peek), as `_memo`
   keeps a recognized rule's; a later visit takes g without the parse (its tokens, position and
   context word are the same, so is its parse; its nodes are not needed: the scan undoes to mark a).
   Without it a chain whose operand absorbs the rest of the chain (`A extends infer X extends C ?
   D : …`, `c ? (a) : x => c ? …`) parses that rest again at each level's scan: 3^n operand parses,
   now n^2. The memo lives for one epoch, the outermost rbLed call (every re-parse of a chain
   happens inside it), and only over one token list (a re-lex starts the next epoch, rbmNew): off
   inside a capped operand (rbmCap).
   Kept on the failure path only (the operand matched and L2 did not follow).

   `@rare`: called from the Pratt loop on a branch it seldom takes. */
// @method @rare
export function rbLed(led: int, sep: int, d: int): bool {
  let ok: bool = false;
  if ($.memo) {
    /* (an epoch begins in two places only where a relex begins one: rbmNew) */
    if ($.relex) {
      if (rbmDepth === 0) rbmNew();
    } else {
      if (rbmDepth === 0) {
        rbmEpoch = rbmEpoch + 1;
        if (rbmEpoch === 2147483647) {
          rbmClear();
          rbmEpoch = 1;
        }
      }
    }
    rbmDepth = rbmDepth + 1;
    ok = rbLedIn(led, sep, d);
    rbmDepth = rbmDepth - 1;
  }
  if ($.held) ok = rbLedIn(led, sep, d);
  return ok;
}

/* The memo's next epoch: every cell kept before it is stale (rbLed's outermost call; a parse whose
   token list changed, by a re-lex: the cells hold indices into the old list). */
// @method @rare
export function rbmNew(): void {
  rbmEpoch = rbmEpoch + 1;
  if (rbmEpoch === 2147483647) {
    rbmClear();
    rbmEpoch = 1;
  }
}

/* rbLed past its connector (inside its epoch with `memo`; `held` and `memo` are the two instances). Memo cell fields: 0 the epoch, 1 the
   end g, 2 the run's folded extent, 3 its last peek, 4 the context word. */
// @method
export function rbLedIn(led: int, sep: int, d: int): bool {
  let [a0, a1, a2, a3] = rbMark();
  let ah: int = 0;
  let at: int = 0;
  if ($.held) {
    ah = enRmLen();
    at = enTn();
  }
  let i: int = rbPos();
  let memo: bool = $when($.memo, rbmCap === 0);
  let c: int = $when($.memo, rbCtx());
  let g: int = 0;
  let hit: bool = false;
  if ($.memo) {
    if (memo && rbmGet(led, i, 0) === rbmEpoch && rbmGet(led, i, 4) === c) {
      let kl: idx = rbmGet(led, i, 2);
      if (kl > maxLook) maxLook = kl;
      peekEnd = rbmGet(led, i, 3);
      g = rbmGet(led, i, 1);
      hit = true;
    }
  }
  if (!hit) {
    let ml: idx = $when($.memo, maxLook);
    let m0: int = $when($.hold, lgNow());
    if ($.memo) maxLook = 0;
    let ok: bool = rbStep(led, 1, d);
    g = rbPos();
    let sepOk: bool = ok && rbStep(led, 2, d);
    if ($.memo) {
      if (memo && ok && !sepOk) {
        rbmPut(led, i, 0, rbmEpoch);
        rbmPut(led, i, 1, g);
        rbmPut(led, i, 2, maxLook);
        rbmPut(led, i, 3, peekEnd);
        rbmPut(led, i, 4, c);
      }
      if ($.hold) {
        if (lgNow() > m0) {
          let e: idx = lookMap(m0, ml);
          if (e > maxLook) maxLook = e;
        } else {
          if (ml > maxLook) maxLook = ml;
        }
      } else {
        if (ml > maxLook) maxLook = ml;
      }
    }
    if (!ok) return false;
    if (sepOk) return rbStep(led, 3, d);
  }
  if ($.held) enRb(1);
  let won: bool = rbScanFrom(led, sep, d, a0, a1, a2, a3, ah, at, i, g);
  if ($.held) enRb(-1);
  return won;
}
