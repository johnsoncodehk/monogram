/* Cursor family (algo-TS: the subset is described in src/algo-ts.ts): the parser cursor's run-time
   helpers, authored once and printed as engine methods of every target over the cursor's fields.
   Compiled by `npm run gen` into cursor.algo.gen.ts; cursor-family.ts instantiates it. */
import { type bool, type idx, type int, type lid, type toks } from './algo-ts-prelude.ts';

/* The engine's fields (each target keeps them under these names): the position, the token list,
   and the look extent: peekEnd one past the latest peek, maxLook the furthest token peeked before
   the last move back. */
declare let pos: idx;
declare let toks: toks;
declare let peekEnd: idx;
declare let maxLook: idx;

// Move the position back to sp (sp <= pos), first folding the abandoned stretch's furthest peek into maxLook.
// @inline @method
export function back(sp: idx): void {
  if (peekEnd > maxLook) maxLook = peekEnd;
  pos = sp;
}

// One past the furthest token the current entry examined.
// @inline @method @reads
export function lookEnd(): idx {
  if (peekEnd > maxLook) return peekEnd;
  return maxLook;
}

// Start recording an entry's extent.
// @inline @method
export function lookReset(): void {
  maxLook = 0;
  peekEnd = 0;
}

/* The recognize forms' token tests (ParserIR.forms): the next token's literal id / kind against
   the argument, a peek, and past it on a match; nothing built. */
// @inline @method
export function matchLitR(lid: lid): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if (i >= toks.length || toks[i].lid !== lid) return false;
  pos = i + 1;
  return true;
}

// @inline @method
export function matchTokR(kid: lid): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if (i >= toks.length || toks[i].kid !== kid) return false;
  pos = i + 1;
  return true;
}

/* The `adjacent` step (RuleExpr 'adjacent'): whether the next token begins exactly where the token
   before it ended, nothing (no white space, no comment) between them; a peek. With no token before
   (the first) or none after (the end of the input) nothing is adjacent. */
// @inline @method
export function adjacent(): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if (i === 0 || i >= toks.length) return false;
  return toks[i].off === toks[i - 1].end;
}

/* The bracket check of a longest-match candidate (parser-ir.ts BRACKET CHECK). The token stream is
   the lexer's, read by the parser as it is: every token with the open bracket's literal id is one
   an `open` step consumes, every one with the close's a `close` step consumes, so a stretch of
   tokens a closed step list consumes holds as many of each, never more closes than opens before. */

/* Each target's: whether token i is in ParserIR.tokenSets[set]. */
// @method
export declare function followIn(set: int, i: idx): bool;

/* The matches found, kept over one token stream (each target keeps the cells; where it keeps them from
   one parse to the next, its parse entries clear the ones the last parse wrote: bmOpen). A recovering
   parse runs one candidate at one bracket many times over (each attempt, each native-first call), and
   a scan over a bracket's span finds every pair inside it, so no span is scanned twice. A cell per
   token: 0 not known, m + 1 the open bracket there closes at token m, -1 no token of the stream closes
   it, and while a scan runs -(j + 3) an open still unclosed inside the unclosed open j (-2: inside
   none). A match is a fact of the tokens up to it, so it holds for every read of the stream and of a
   prefix of it (the mixfix re-bind's capped stream), which reads a match at or past its end as none.
   A -1 is a fact of the stream's length: it holds while toks is no longer than every stream a -1 was
   written over (bmNoneOk; bmNoneSet before writing one). An answer from a cell is the answer the scan
   gives, so what a caller records from it (follow's look extent) is what it records from the scan. */
// @method @reads
export declare function bmAt(i: idx): int;
// @method
export declare function bmPut(i: idx, v: int): void;
// @method @reads
export declare function bmNoneOk(): bool;
// @method
export declare function bmNoneSet(): void;

// The scan from the open bracket at pos (literal id `open`, no answer in its cell) over the tokens
// below lim: the token that closes it, or lim when none below lim does. Every pair it passes is kept,
// a pair already kept is stepped over whole, and the opens left unclosed where the scan reaches the
// end of the stream are kept as closed by none (an open inside one that nothing closes: the same).
// The opens not closed yet are a chain through their cells, each holding -(the one below + 3); the
// chain ends at pos, whose cell is not written until its answer (read as a link, 0 or -1 gives a
// negative `up`, below every index). It returns at the close it finds, so the loop's bound is tested only
// where the scan stops without one, reading no token there: at lim, or at the end of the stream (a
// caller whose answer depends on that records it: follow's extent).
// @method
export function bmScan(open: lid, close: lid, lim: idx): idx {
  let top: int = pos;
  let i: idx = pos + 1;
  while (i < lim) {
    let l: lid = toks[i].lid;
    let next: idx = i + 1;
    if (l === open) {
      let v: int = bmAt(i);
      if (v > 0) {
        next = lim;
        if (v - 1 < lim) next = v;
      } else {
        if (v === 0 - 1 && bmNoneOk()) {
          next = lim;
        } else {
          bmPut(i, 0 - top - 3);
          top = i;
        }
      }
    } else {
      if (l === close) {
        let up: int = 0 - bmAt(top) - 3;
        bmPut(top, i + 1);
        if (top === pos) return i;
        top = up;
      }
    }
    i = next;
  }
  let none: int = 0;
  if (lim === toks.length) {
    none = 0 - 1;
    bmNoneSet();
  }
  while (top >= 0) {
    let up2: int = 0 - bmAt(top) - 3;
    bmPut(top, none);
    top = up2;
  }
  return lim;
}

// The index of the token that closes the bracket at pos (its literal id `open` there): the first
// later token where the count of `open` and `close` ids returns to zero; the token count when none does.
// @method
export function closeAt(open: lid, close: lid): idx {
  let v: int = bmAt(pos);
  if (v > 0) {
    if (v - 1 < toks.length) return v - 1;
    return toks.length;
  }
  if (v === 0 - 1 && bmNoneOk()) return toks.length;
  return bmScan(open, close, toks.length);
}

// The follow step `follow(open, close, set)` before an `open` step whose closed contents and `close`
// step are followed by steps that must begin with a token of tokenSets[set]: false when the token
// after the closing bracket is not one, so the candidate, which cannot match there, is not run.
// It reads the tokens up to the one after the close (to the end when none closes), and they go
// into the look extent as a peek's do, whatever it answers. Not at an `open` token: true (the
// `open` step decides). Where none closes the extent is two past the last token, which no peek
// records (a peek at the end records one past it): the recovery tells such a scan's reads from a
// frame's own (recovery-family.ts riKept); for reuse both are reads past the last token.
// @method
export function follow(open: lid, close: lid, set: int): bool {
  let i: idx = pos;
  if (i >= toks.length) return true;
  if (toks[i].lid !== open) return true;
  i = closeAt(open, close);
  let e: idx = i + 2;
  if (i < toks.length) {
    i = i + 1;
    e = i + 1;
  }
  if (e > maxLook) maxLook = e;
  if (i < toks.length) return followIn(set, i);
  return false;
}

// The open bracket (`open`) that the `close` token at c closes: the last token before c where the
// count of `close` and `open` ids from c back to it returns to zero, at or above lo; c + 1 when the
// token at c is no `close` or no such token lies at or above lo. Read by the recovery only.
// @method
export function openOf(open: lid, close: lid, c: idx, lo: idx): idx {
  if (c >= toks.length) return c + 1;
  if (toks[c].lid !== close) return c + 1;
  let d: int = 1;
  let i: idx = c;
  while (i > lo) {
    i = i - 1;
    let l: lid = toks[i].lid;
    if (l === close) d = d + 1;
    if (l === open) {
      d = d - 1;
      if (d === 0) return i;
    }
  }
  return c + 1;
}

// RULE (2)'s test: whether the bracket at pos (`open` there) closes at a token m with m + 1 < end.
// A scan reads only tokens below end: where the best so far ends at `end`, all of them examined. So a
// bracket that closes at end - 1 (the best is the bracketed candidate itself, the usual case) is found
// and kept, and the next bounded arm at the same bracket asks its cell. Its answer, false where the
// scan reaches the end of the stream, does not depend on what follows (false runs the arm, which the
// skip never changes the result of): nothing to record.
// @method
export function closesBefore(open: lid, close: lid, end: idx): bool {
  let v: int = bmAt(pos);
  if (v > 0) return v < end;
  if (v === 0 - 1 && bmNoneOk()) return false;
  return bmScan(open, close, end) + 1 < end;
}
