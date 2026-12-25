/* Place family (algo-TS: the subset is described in src/algo-ts.ts): THE PLACE OF AN ERROR, the first token that no
   attempt of the parse could take, authored once and printed as engine methods of every target (ParserIR.guards says for
   which grammars). Compiled by `npm run gen` into place.algo.gen.ts; place-family.ts instantiates it.

   A parse holds a position; the furthest it ever held (cursor.algo.ts far, back) is the place, but for the attempts it
   spares: a candidate is not run where a check on a LATER token refuses it, and that token may stand past the place. There
   are two such checks. The BRACKET CHECK (cursor.algo.ts follow) reads the token behind the closing bracket. A guard's
   SECOND SET reads the token behind the next one. So a refused text is parsed again, with these checks open:

   (1) placeRun(at, false), only where a bracket that a check asked about closes at the place or behind it, or nowhere: every
       such bracket counts as closed by nothing (hide), and there follow asks opened(), which runs the candidate.
   (2) placeRun(at, true): the token BEHIND the place is marked (placeMark). A marked token is in every guard's second set
       (parser-ir.ts tokenSetBits) and else what it was. An attempt so let in takes the token at the place, where a guard refused it;
       it cannot take the marked one, for its guard names every token it can go on with. So one such run is enough. But a guard may
       read `reach` tokens (parser-ir.ts Guard.paths) and refuse at a later one: the attempt then takes the marked token too, and a
       guard inside it reads on. So there the run is made again while it comes further, as far as such a guard can see. What a lookahead
       in the attempt reads past that does not count (interpreter.ts narrowed): no reading of the text takes it.

   What costs a parse that succeeds nothing: both are data (cells, token ids) or stand on a branch such a parse seldom takes.

   THE LIMIT. An attempt let in at a bracket fails, and the parse may try the same bracket again from other attempts: 2^n times in n
   nested ones, where a first parse keeps such failures or never makes them. A run goes straight down first, so it opens each bracket for
   the first time before any again, and to open one again reaches what it reached. So opened() counts the openings IN A ROW of brackets
   this run opened before, and past PLACE_AGAIN of them the run ends as one past the nesting limit does; what it reached stands.
   4 is a margin, not a proof: past it the place could come out nearer the start than the interpreter's. In 61,800 refused texts of the
   test grammars the place moved after 1 opening again (3 texts), in none after more. The count is a function of the text alone, the
   same in every target. */
import { type bool, type idx, type int, type lid, type toks } from './algo-ts-prelude.ts';

/* Generation-time inputs. `brackets`: the grammar has bracket checks. `look`: the target keeps the look extent in every parse
   (Rust's plain one does not): where nothing past the place was read, no check refused past it. `paths`: a guard reads tokens after
   the second, up to the one `reach` after its first (token-paths.ts). */
declare const $: { brackets: bool; look: bool; again: int; paths: bool; reach: int };

declare let pos: idx;
declare let toks: toks;
declare let far: idx;
/* 0 outside a run; in one, 1 + the openings in a row of brackets it opened before. */
declare let placing: int;

/* cursor.algo.ts's. */
// @method @reads
export declare function bmAt(i: idx): int;
// @method
export declare function bmPut(i: idx, v: int): void;
// @method
export declare function bmNoneSet(): void;
// @method
export declare function bmScan(open: lid, close: lid, lim: idx): idx;
// @method @reads
export declare function lookEnd(): idx;

/* Each target's: every cell unknown again (bmOpen). */
// @method
export declare function placeClear(): void;
/* Each target's: token i marked (on) or as it was: one without a literal gets the literal id behind the last, one with a literal its
   kind + the count of kinds. Past the end: a token with that literal id is put at the end, or taken off. */
// @method
export declare function placeMark(i: idx, on: bool): void;
/* Each target's: hide(open, close, at) for each pair of literals a bracket check asks about. */
// @method
export declare function placeHide(at: idx): void;
/* Each target's: the entry rule from the first token on, from a fresh state; what it builds nobody reads. */
// @method
export declare function placeParse(): void;
/* Each target's: ends the parse as the nesting limit does (every later call of a rule fails). */
// @method
export declare function placeStop(): void;

// Whether to run the candidate of a bracket that counts as closed by nothing (cell -1; -2: opened before).
// @method @rare
export function opened(): bool {
  placing = placing + 1;
  if (bmAt(pos) === 0 - 1) {
    bmPut(pos, 0 - 2);
    placing = 1;
  }
  if (placing <= $.again + 1) return true;
  placeStop();
  return false;
}

// Brackets that close at token at or later count as closed by nothing.
// @method @rare
export function hide(open: lid, close: lid, at: idx): void {
  pos = 0;
  while (pos < toks.length) {
    if (toks[pos].lid === open) {
      let v: int = bmAt(pos);
      if (v === 0) {
        if (bmScan(open, close, toks.length) >= at) v = at + 1;
      }
      if (v > at) bmPut(pos, 0 - 1);
    }
    pos = pos + 1;
  }
}

// Whether a bracket the parse asked about is around token at.
// @method @reads @rare
export function spans(at: idx): bool {
  let i: idx = 0;
  while (i <= at) {
    let v: int = bmAt(i);
    if (v < 0 || v > at) return true;
    i = i + 1;
  }
  return false;
}

// The entry rule again with the brackets around token at open (mark: the second sets too): how far it got.
// @method @rare
export function placeRun(at: idx, mark: bool): idx {
  if (mark) placeMark(at + 1, true);
  if ($.brackets) {
    placeClear();
    placeHide(at);
    bmNoneSet();
  }
  if ($.brackets) placing = 1;
  far = at;
  placeParse();
  if ($.brackets) placing = 0;
  if (mark) placeMark(at + 1, false);
  if (pos > far) return pos;
  return far;
}

// The first token no attempt of the refused parse could take.
// @method @rare
export function place(): idx {
  let at: idx = pos;
  if (far > at) at = far;
  if ($.look) {
    if (lookEnd() <= at + 1) return at;
  }
  if (at >= toks.length) return at;
  if ($.brackets) {
    if (spans(at)) at = placeRun(at, false);
    if (at >= toks.length) return at;
  }
  let last: idx = at + $.reach;
  if ($.paths) {
    let more: bool = true;
    while (more && at < last && at < toks.length) {
      let got: idx = placeRun(at, true);
      more = got > at;
      at = got;
    }
  } else {
    at = placeRun(at, true);
  }
  if (at > last) return last;
  return at;
}
