/* Rebind family (algo-TS: the subset is described in src/algo-ts.ts): the mixfix operand re-bind
   (parser-ir.ts PrattRule.ledRebind), authored once and printed for every engine form of every
   target (the native rule functions and the recovery interpreter alike). Compiled by `npm run gen`
   into rebind.algo.gen.ts; rebind-family.ts instantiates it.

   A led `<L1> $ <L2> …` whose greedy operand took the L2 it needs fails; the re-bind then retries
   the operand CAPPED at each depth-0 L2 token inside what the greedy operand took (the brackets
   `( [ {` against `) ] }` counted), in order, and takes the first where the operand ends exactly at
   that token and L2 and the rest match (the interpreter's matchMixfixLed, interpreter.ts). The cap
   is the token stream ending there: a capped parse is a parse of a shorter input. A native form's
   led runs its match and its re-bind as one walk (rbLed); the recovery interpreter's tries its own
   match first and the re-bind (rbScan) after it, which undoes itself when it fails.

   Boundary: the led's steps are the engine's (`rbStep`: the native form's lowered step, or the
   interpreter's table walk); the marks, the cap and the token read are each engine form's externs. */
import { type int, type idx, type bool, $when, $anyEq } from './algo-ts-prelude.ts';

/* Generation-time inputs. `held`: one more engine length the marks hold, the recovery
   interpreter's repair memory (recovery-family.ts: a repair made in an undone try is undone with
   it), read by enRmLen and cut back by enRmCut. `opens` / `closes`: the literal ids of the
   brackets (parser-ir.ts rebindBrackets). */
declare const $: { held: bool; opens: readonly int[]; closes: readonly int[] };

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
/* rbLed's memo (each engine form's store, cleared to zeros): cell (led, i), field f (rbLedIn); the
   token list's length; the context word in force (0 where the grammar has none). */
// @method
export declare function rbmGet(led: int, i: int, f: int): int;
// @method
export declare function rbmPut(led: int, i: int, f: int, v: int): void;
// @method
export declare function rbmClear(): void;
// @method
export declare function rbTokN(): int;
// @method
export declare function rbCtx(): int;

/* The engine's fields: the cursor's look extent (cursor.algo.ts), and rbLed's: the depth of its
   calls (0: outside every one), the epoch of the outermost, and that call's token count. */
declare let maxLook: idx;
declare let peekEnd: idx;
declare let rbmDepth: int;
declare let rbmEpoch: int;
declare let rbmFull: int;
/* Each engine's: step k of led `led` (0 the connector, 1 the operand, 2 L2, 3 the rest; `d` is the
   interpreter's, a native form ignores it), and the operand step under a cap at token i (the
   token stream cut to its first i tokens for the call, then put back). */
// @method
export declare function rbStep(led: int, k: int, d: int): bool;
// @method
export declare function rbCapped(led: int, i: int, d: int): bool;
/* The recovery interpreter's repair memory (recovery-family.ts), when `held`. */
// @method
export declare function enRmLen(): int;
// @method
export declare function enRmCut(h: int): void;

/* The bracket a literal id is: 1 an opener, -1 a closer, 0 neither. */
export function rbBracket(l: int): int {
  if ($anyEq(l, $.opens)) return 1;
  if ($anyEq(l, $.closes)) return -1;
  return 0;
}

/* The scan of a led whose greedy operand ran from token i to g and did not leave L2 `sep` next:
   the operand retried capped at each depth-0 `sep` in [i, g), in order (mark a: the state after
   the connector, ah its repair memory); whether one matched with L2 and the rest after it (the
   led's steps then hold their match), else the state is somewhere after mark a. */
// @method
export function rbScanFrom(led: int, sep: int, d: int, a0: int, a1: int, a2: int, a3: int, _ah: int, i0: int, g: int): bool {
  let i: int = i0;
  let depth: int = 0;
  while (i < g) {
    let l: int = rbTokLid(i);
    let br: int = rbBracket(l);
    if (br !== 0) {
      depth = depth + br;
    } else {
      if (depth === 0 && l === sep) {
        rbReset(a0, a1, a2, a3);
        if ($.held) enRmCut(_ah);
        if (rbCapped(led, i, d) && rbPos() === i && (rbStep(led, 2, d) && rbStep(led, 3, d))) return true;
      }
    }
    i = i + 1;
  }
  return false;
}

/* The re-bind of led `led` whose L2 is literal `sep`, tried after the led's own match failed (the
   recovery interpreter's, whose led walk is its own): whether it matched (the led's steps then hold
   their match), else nothing changed. */
// @method
export function rbScan(led: int, sep: int, d: int): bool {
  let [m0, m1, m2, m3] = rbMark();
  let mh: int = $when($.held, enRmLen());
  if (rbStep(led, 0, d)) {
    let [a0, a1, a2, a3] = rbMark();
    let ah: int = 0;
    if ($.held) ah = enRmLen();
    let i: int = rbPos();
    if (rbStep(led, 1, d) && !rbStep(led, 2, d)) {
      let g: int = rbPos();
      if (rbScanFrom(led, sep, d, a0, a1, a2, a3, ah, i, g)) return true;
    }
  }
  rbReset(m0, m1, m2, m3);
  if ($.held) enRmCut(mh);
  return false;
}

/* The native forms' led with a re-bind: the led's match and its re-bind as one walk. The connector;
   then the greedy operand, from token i to g; L2 next: the rest decides (the re-bind would take the
   same operand and fail at the same place); else the scan of [i, g) (rbScanFrom). Whether it
   matched; else the state is somewhere after the led's start, for the led's block to undo.

   A greedy operand that did not leave L2 next is remembered by (led, i, context word): its end g,
   the look extent its run read (its furthest peek folded, and its last peek), as `_memo` keeps a
   recognized rule's; a later visit takes g without the parse (its tokens, position and context
   word are the same, so is its parse; its nodes are not needed: the scan undoes to mark a). Without
   it a chain whose operand absorbs the rest of the chain (`A extends infer X extends C ? D : …`,
   `c ? (a) : x => c ? …`) parses that rest again at each level's scan: 3^n operand parses, now n^2.
   The memo lives for one epoch, the outermost rbLed call (every re-parse of a chain happens inside
   it), and only over that call's token list: off inside a capped operand (a cap is a strict prefix,
   shorter). Kept on the failure path only (the operand matched and L2 did not follow). */
// @method
export function rbLed(led: int, sep: int, d: int): bool {
  if (!rbStep(led, 0, d)) return false;
  if (rbmDepth === 0) {
    rbmEpoch = rbmEpoch + 1;
    if (rbmEpoch === 2147483647) {
      rbmClear();
      rbmEpoch = 1;
    }
    rbmFull = rbTokN();
  }
  rbmDepth = rbmDepth + 1;
  let ok: bool = rbLedIn(led, sep, d);
  rbmDepth = rbmDepth - 1;
  return ok;
}

/* rbLed past its connector, inside its epoch. Memo cell fields: 0 the epoch, 1 the end g, 2 the
   run's folded extent, 3 its last peek, 4 the context word. */
// @method
export function rbLedIn(led: int, sep: int, d: int): bool {
  let [a0, a1, a2, a3] = rbMark();
  let i: int = rbPos();
  let memo: bool = rbTokN() === rbmFull;
  let c: int = rbCtx();
  let g: int = 0;
  if (memo && rbmGet(led, i, 0) === rbmEpoch && rbmGet(led, i, 4) === c) {
    let kl: idx = rbmGet(led, i, 2);
    if (kl > maxLook) maxLook = kl;
    peekEnd = rbmGet(led, i, 3);
    g = rbmGet(led, i, 1);
  } else {
    let ml: idx = maxLook;
    maxLook = 0;
    if (!rbStep(led, 1, d)) {
      if (ml > maxLook) maxLook = ml;
      return false;
    }
    if (rbStep(led, 2, d)) {
      if (ml > maxLook) maxLook = ml;
      return rbStep(led, 3, d);
    }
    g = rbPos();
    if (memo) {
      rbmPut(led, i, 0, rbmEpoch);
      rbmPut(led, i, 1, g);
      rbmPut(led, i, 2, maxLook);
      rbmPut(led, i, 3, peekEnd);
      rbmPut(led, i, 4, c);
    }
    if (ml > maxLook) maxLook = ml;
  }
  return rbScanFrom(led, sep, d, a0, a1, a2, a3, 0, i, g);
}
