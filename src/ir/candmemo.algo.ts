/* Candidate memo family (algo-TS: the subset is described in src/algo-ts.ts): the failure memo of
   the candidates parser-ir.ts candMemoSites names, authored once and printed as engine methods of
   every target (the native building forms and the strict recovery interpreter alike). Compiled by
   `npm run gen` into candmemo.algo.gen.ts; candmemo-family.ts instantiates it.

   A site's candidate that failed from token s under context word c is kept for the parse run (an
   epoch: one run over one token list): its furthest peek R and its last peek. A later try of the
   same site at s under c fails at once, R folded into the look extent and the last peek set, as the
   failed run would have left them: what the candidate's run depends on is its steps (the site), the
   position, the context word and the token list (the epoch's), so its outcome is the same. Without
   it a candidate that fails after a sub-parse, followed by a sibling over the same tokens, parses
   the rest again at each nesting level (2^n or 3^n); with it, n^2.

   The extent: maxLook is zeroed at the candidate's start and the value it had folded back at its end
   (as the recognize memo does), so at a failure max(maxLook, peekEnd) is the candidate's own furthest
   peek. (Keeping maxLook and recording only an extent past it loses the hits that matter: a sibling
   tried before has usually read past the whole nest; measured, JS `({ [ … ]: x } = o)` stays 2^n.)

   Storage (each target's, the four accessors and the clear): per token two cells (the epoch that
   wrote them, the newest record starting there, -1 none), and a record list of five cells (site,
   context word, R, last peek, the next record at the same token) that each epoch refills from 0. */
import { type int, type idx, type bool } from './algo-ts-prelude.ts';

/* Generation-time inputs. `rebind`: the grammar has a re-bind, whose capped operand runs on a
   prefix of the token list (rebind.algo.ts rbScanFrom): no record is read or written under one. */
declare const $: { rebind: bool };

/* The storage: cell f of token i's head, cell f of record r (written past the end: grown, zeros
   where nothing is kept), and every cell back to zero (an epoch counter's wrap). The context word in
   force (0 where the grammar has none). */
// @method @reads
export declare function cfmHGet(i: int, f: int): int;
// @method
export declare function cfmHPut(i: int, f: int, v: int): void;
// @method @reads
export declare function cfmRGet(r: int, f: int): int;
// @method
export declare function cfmRPut(r: int, f: int, v: int): void;
// @method
export declare function cfmClear(): void;
// @method @reads
export declare function cfmCtx(): int;

/* The engine's fields: the position and the look extent (cursor.algo.ts), and the memo's: the
   epoch, one past the furthest start kept this epoch (no lookup at or past it), the records this
   epoch, and the re-bind caps open. */
declare let pos: idx;
declare let maxLook: idx;
declare let peekEnd: idx;
declare let cfmEpoch: int;
declare let cfmHi: int;
declare let cfmN: int;
declare let cfmOff: int;

/* A parse run begins (each public entry, before its first candidate): a new epoch. */
// @method
export function cfmOpen(): void {
  cfmEpoch = cfmEpoch + 1;
  if (cfmEpoch === 2147483647) {
    cfmClear();
    cfmEpoch = 1;
  }
  cfmHi = 0;
  cfmN = 0;
  cfmOff = 0;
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
  if (cfmHGet(s, 0) !== cfmEpoch) return false;
  let c: int = cfmCtx();
  let r: int = cfmHGet(s, 1);
  while (r >= 0) {
    if (cfmRGet(r, 0) === k && cfmRGet(r, 1) === c) {
      let e: int = cfmRGet(r, 2);
      if (e > maxLook) maxLook = e;
      peekEnd = cfmRGet(r, 3);
      return true;
    }
    r = cfmRGet(r, 4);
  }
  return false;
}

/* Site k's candidate, started at token s with maxLook ml (cfmIn), ended: `ok`, its outcome. A failure
   that read at least four tokens is kept (a shorter one is cheaper to run again than to keep: records
   are frequent, hits rare), with its extent: its furthest peek (maxLook, zeroed at its start, and its
   last peek) and its last peek. Either way ml is folded back. */
// @inline @method
export function cfmEnd(k: int, s: int, ml: int, ok: bool): bool {
  if (!ok) cfmNo(k, s);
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
  if (e - s < 4) return;
  let r: int = cfmN;
  cfmN = r + 1;
  let next: int = -1;
  if (cfmHGet(s, 0) === cfmEpoch) next = cfmHGet(s, 1);
  cfmRPut(r, 0, k);
  cfmRPut(r, 1, cfmCtx());
  cfmRPut(r, 2, e);
  cfmRPut(r, 3, peekEnd);
  cfmRPut(r, 4, next);
  cfmHPut(s, 0, cfmEpoch);
  cfmHPut(s, 1, r);
  if (s >= cfmHi) cfmHi = s + 1;
}

/* A re-bind's capped operand opens (cfmCapOpen, which returns what cfmCapClose puts back) and closes:
   no lookup and no record under it (its token list is a prefix of the epoch's). */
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
