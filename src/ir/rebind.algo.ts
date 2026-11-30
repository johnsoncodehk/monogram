/* Rebind family (algo-TS: the subset is described in src/ir/algo-ts/read.ts): the mixfix operand re-bind
   (parser-ir.ts PrattRule.ledRebind), authored once and printed for every engine form of every
   target (the native rule functions and the recovery interpreter alike). Compiled by `npm run gen`
   into rebind.algo.gen.ts; rebind-family.ts instantiates it.

   A led `<L1> $ <L2> …` whose greedy operand took the L2 it needs fails; the re-bind then retries
   the operand CAPPED at each depth-0 L2 token inside what the greedy operand took (the brackets
   `( [ {` against `) ] }` counted), in order, and takes the first where the operand ends exactly at
   that token and L2 and the rest match (the interpreter's matchMixfixLed, interpreter.ts). The cap
   is the token stream ending there: a capped parse is a parse of a shorter input. It runs only on
   the led's failure path, and undoes itself when it fails.

   Boundary: the led's steps are the engine's (`rbStep`: the native form's lowered step, or the
   interpreter's table walk); the marks, the cap and the token read are each engine form's externs. */
import { type int, type bool, $when, $anyEq } from './algo-ts/prelude.ts';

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

/* The re-bind of led `led` whose L2 is literal `sep`: whether it matched (the led's steps then
   hold their match), else nothing changed. */
// @method
export function rbScan(led: int, sep: int, d: int): bool {
  let [m0, m1, m2, m3] = rbMark();
  let mh: int = $when($.held, enRmLen());
  if (rbStep(led, 0, d)) {
    let [a0, a1, a2, a3] = rbMark();
    let ah: int = $when($.held, enRmLen());
    let i: int = rbPos();
    if (rbStep(led, 1, d) && !rbStep(led, 2, d)) {
      let g: int = rbPos();
      let depth: int = 0;
      while (i < g) {
        let l: int = rbTokLid(i);
        let br: int = rbBracket(l);
        if (br !== 0) {
          depth = depth + br;
        } else {
          if (depth === 0 && l === sep) {
            rbReset(a0, a1, a2, a3);
            if ($.held) enRmCut(ah);
            if (rbCapped(led, i, d) && rbPos() === i && (rbStep(led, 2, d) && rbStep(led, 3, d))) return true;
          }
        }
        i = i + 1;
      }
    }
  }
  rbReset(m0, m1, m2, m3);
  if ($.held) enRmCut(mh);
  return false;
}
