/* Trail family (algo-TS: the subset is described in src/algo-ts.ts): the parser's reading of a slash
   in the form it demands (grammar-analysis.ts slashFormsOf; tsc's reScanSlashToken), authored once
   and printed as engine methods of every target. Compiled by `npm run gen` into trail.algo.gen.ts;
   trail-family.ts instantiates it. The interpreter runs the same steps (interpreter.ts reslash,
   settle, drop).

   The stream is a pure function of the text and the LOG: a list of demands, each `offset * 2 + rx`
   (rx 1: the regex token, 0: division). The lexer's regex attempt at an offset takes the last demand
   there, else its context rule (rxAt). A demand re-lexes a window around the slash (the document's
   window relex, relexWin) and maps every index the parse keeps outside its frames (mapIdx); the
   caches whose entries are positions in the old stream are dropped.

   The stream before a slash does not depend on a demand at it: the parse holds tokens it has read as
   indices (leaves, nodes, frames), which no relex maps. A lexer decides a token from the text before
   it and from what it looks at after it, and looks at no token after it.

   A tagOpen is the other token a parser may read in a form the lexer did not give it: a type-parameter
   list (form 0) or an element's (form 1), where the lexer guesses from the text after `<Name>`
   (lex-family.ts EL_GUESS_FN). The list's reader demands the one (recode), the element's the other
   (retag), each after the list's or the tag's end: its tokens are the same in both readings, so the
   indices the parse holds stay. No slash begins at a tagOpen's offset.

   A longest-match candidate's MARK is the log's length at its start (the loop's baseline: what it
   opened with, or what its live best kept). A candidate that is not taken is undone to its mark
   (undo); one that succeeds keeps the demands below its end (the slashes it consumed) and undoes the
   rest, and where it reads a slash the best consumed in another form, the text is a CONFLICT: a
   syntax error at that slash (settle). */
import { type bool, type idx, type int, type lid, type toks, $when } from './algo-ts-prelude.ts';

/* Generation-time input. `empty`: a candidate's end asks whether the log is empty instead of whether it grew
   past the mark (`won`, `ended`): the slow side, whose steps do nothing at the mark, decides the rest.
   `verify` (the gates' emission, EmitOptions.recovery 'verify'): every re-lex is checked to have left
   the tokens before its slash as they were (relexAt).
   `memo`: the failure memo (candmemo.algo.ts) numbers the log's states: told where entries go.
   (HELD EXTENTS, below, are printed for the parser that recovers.) */
declare const $: { empty: bool; verify: bool; memo: bool; steps: bool; total: bool };

declare let pos: idx;
declare let toks: toks;
declare let peekEnd: idx;
declare let maxLook: idx;

/* The log (each target keeps an int list): its length, entry k, entry k set, a demand appended, and
   the list cut to n entries. */
// @method @reads
export declare function lgLen(): int;
// @method @reads
export declare function lgAt(k: int): int;
// @method
export declare function lgSet(k: int, v: int): void;
// @method
export declare function lgPush(v: int): void;
// @method
export declare function lgCut(n: int): void;
/* The stream re-lexed over a window around offset o, in the log's forms (the document's window relex
   with the text unchanged over [o, o + 1)): the token list (and the lexer's per-token states, made
   on the first demand of a parse) replaced, the slash tokens' list remade; the count of tokens kept
   before the window and after it (the alignment's prefix and suffix). The caches whose entries are
   positions in the stream (the memos, the bracket cells, the slash stretch) are dropped. */
// @method
export declare function relexWin(o: int): [idx, idx];
/* THE KEPT LISTS of a total parse (relexKept): token lists the parse left, oldest first, each with the
   log it was lexed in and only its tokens from an offset on; entry -1 is the live list, whole. How many
   there are, how many tokens they hold together, entry e's offset, its log's length and its log's entry k. */
// @method @reads
export declare function kpCount(): int;
// @method @reads
export declare function kpSum(): int;
// @method @reads
export declare function kpOff(e: int): int;
// @method @reads
export declare function kpLen(e: int): int;
// @method @reads
export declare function kpAt(e: int, k: int): int;
/* The live list's tokens from index i, which begin at or past offset o, kept as the newest entry with
   the live list's log. */
// @method
export declare function kpKeep(o: int, i: idx): void;
/* The live list is its first c tokens and then entry e's, which goes from the kept ones. */
// @method
export declare function kpTake(e: int, c: idx): void;
/* The live list lexed whole in the log's forms; the count of leading tokens it shares with the one before. */
// @method
export declare function kpLex(): idx;
/* The live list's tokens from index i that are the newest entry's, counted: i more. */
// @method @reads
export declare function kpSame(i: idx): idx;
/* The log is the live list's. */
// @method
export declare function kpNow(): void;
/* The oldest entry dropped. */
// @method
export declare function kpCut(): void;
/* `verify`: the live list is what the text lexes to in the log's forms, or the run stops there. */
// @method
export declare function kpCheck(): void;
/* HELD EXTENTS. A frame that measures what it reads itself (a failure-memo site, a rule of the
   recovery interpreter, a re-bind's operand) puts the extent read before it aside, and folds it back when it
   ends. That extent is a token index, and a demand the frame leaves in the log leaves another token list:
   lookMap takes it back as an index of that one, by the text offset the token had in the list of the log's
   first m demands (m the log's length where the frame began: a kept list, mostly the one the parse left last). The log as long as it was (the
   frame's own test): the list is the one it was measured in, and the index stands. So an attempt whose demands were all
   undone changes no extent, as one the memo skips does not.
   Only the parser that recovers reads an extent after a demand (a bar, a window, the strict error's
   related token); a document keeps no row of a parse that demanded.
   lgGen: the id of the log's first m demands (0: none; an entry's id is new at each write: the same id, the same demands);
   kpGen: that of entry e's log. kpOld: the text's tokens in the log's first m demands lexed again, whole, and kept, as entry
   kpCount() - 1 (offset 0); the demands since stand at offsets lo to hi.
   kpToks, kpTok: how many tokens entry e holds, and where its i-th begins. */
// @method @reads
export declare function lgGen(m: int): int;
// @method @reads
export declare function kpGen(e: int): int;
// @method
export declare function kpOld(m: int, lo: int, hi: int): void;
// @method @reads
export declare function kpToks(e: int): int;
// @method @reads
export declare function kpTok(e: int, i: int): int;
/* Where token i of the whole live list begins (past it, 2147483647); the first token of the live list at or past offset o. */
// @method @reads
export declare function enOff(i: int): int;
// @method @reads
export declare function enAt(o: int): int;
/* The position moved back (cursor.algo.ts). */
// @method
declare function back(sp: idx): void;
/* The text is a conflict at offset o: the parse fails there. */
// @method
export declare function lgConflict(o: int): void;

/* `verify`: a re-lex around offset o changed a token before it: the run stops there, loudly. */
// @method
export declare function lgMoved(o: int): void;

/* The failure memo's count of the log's entries whose state it knows, cut back to n (candmemo.algo.ts). */
// @rare @method
export declare function cfmCut(n: int): void;

/* THE SORTED LOG, the lexer's: the log's demands by offset, those at one offset in the order they were made. A demand
   may come after one at a later offset (retag: a tag's `<`, after a slash inside the tag), and undo cuts the log
   where it grew, so the log itself keeps its order. The copy is made at a lex's first question (soMake) and empty
   until then: a target empties it where a lex begins or where the log changes.
   soK: how many of its entries stand at or before the offset asked last. A lex asks from left to right; the one
   question behind it is for the tagOpen of a `<Name>` that just ended, and no slash token lies between the two, so
   no entry. Only the next lex over the same log goes back, once, over its entries. So a lex takes at most as many
   steps here as it asks questions and twice the log has entries, not the product of the two. */
// @method @reads
export declare function soLen(): int;
// @method @reads
export declare function soAt(k: int): int;
// @method
export declare function soSet(k: int, v: int): void;
// @method
export declare function soPush(v: int): void;
declare let soK: int;

/* An insertion sort: the demands out of order are few (at most 16 entries moved in one lex over 180,000 random texts
   and nestings built to reverse the log: they come from nested tags, and the parser's nesting is bounded). */
// @rare @method
export function soMake(): void {
  let n: int = 0;
  while (n < lgLen()) {
    let v: int = lgAt(n);
    let k: int = n;
    soPush(v);
    while (k > 0 && soAt(k - 1) >> 1 > v >> 1) {
      soSet(k, soAt(k - 1));
      k = k - 1;
    }
    soSet(k, v);
    n = n + 1;
  }
  soK = 0;
}

/* The form the lexer gives the slash at offset o: the last demand there, else d (the context rule's). */
// @rare @method
export function rxAt(o: int, d: bool): bool {
  if (lgLen() === 0) return d;
  if (soLen() === 0) soMake();
  while (soK < soLen() && soAt(soK) >> 1 <= o) soK = soK + 1;
  while (soK > 0 && soAt(soK - 1) >> 1 > o) soK = soK - 1;
  if (soK === 0 || soAt(soK - 1) >> 1 !== o) return d;
  return soAt(soK - 1) - (o << 1) === 1;
}

/* A total parse runs, and no regex token can be read at offset o: asked for one there, the lexer reads what it reads
   for a division. */
// @method @reads
export declare function rxNone(o: int): bool;

/* Demand form rx (1: the regex token, 0: division) of the slash at pos: false where it lexes the same
   (the demand is dropped).
   `total`: where no regex can be read the text is not lexed again. The attempts of a repair ask for one at every `/` of
   the tags behind the error (`<` typed before a statement of a file of icons: 1,420 times), and each took a whole lex.
   The demand is logged all the same, so a document drops the rows of a parse that made one, as after any other: whether a
   regex can be read rests on text behind the slash. (A precaution: a row is a piece that parsed without an error, and no
   text is known where such a piece rests on this answer.) `verify` lexes, and stops where a token changed. */
// @rare @method
export function demand(rx: int): bool {
  let o: int = toks[pos].off;
  lgPush((o << 1) + rx);
  if ($.total) {
    if (rx === 1 && rxNone(o)) {
      if ($.verify) {
        if (relexAt(o)) lgMoved(o);
      }
      lgCut(lgLen() - 1);
      return false;
    }
  }
  if (relexAt(o)) return true;
  lgCut(lgLen() - 1);
  return false;
}

/* What the text at offset o, after a tag `<Name>`, is taken for (lex-family.ts EL_GUESS_FN): 0 no parameter
   list can begin there; 3 a signature, and no close tag stands in the rest of the text. The tokens that begin
   before the end of that read are examined (maxLook): the entries that rest on the answer end with them. */
// @method @reads
export declare function lgSig(o: int): int;

/* After a type-parameter list's tagClose (Step 'recode'): true. Where the element region's text token (kind
   `text`) follows, the lexer read an element at the list's tagOpen: only a tag's end is followed by text.
   Where a signature can begin in that text (`<T>(x: T) => T` in a type), code is demanded at the tagOpen. */
// @inline @method
export function recode(text: int, open: lid, close: lid): bool {
  if (pos < toks.length && toks[pos].kid === text) recodeAt(open, close);
  return true;
}
// @rare @method
export function recodeAt(open: lid, close: lid): void {
  if (lgSig(toks[pos].off) === 0) return;
  let k: idx = pos - 1;
  let n: int = 1;
  // (a list that recovery repaired may hold a tagClose too many: then no tagOpen may be left to find)
  while (n > 0 && k > 0) {
    k = k - 1;
    if (toks[k].lid === close) n = n + 1;
    if (toks[k].lid === open) n = n - 1;
  }
  if (n === 0) demandAt(toks[k].off, 0);
}
// @rare @method
export function demandAt(o: int, form: int): void {
  lgPush((o << 1) + form);
  if (!relexAt(o)) lgCut(lgLen() - 1);
}

/* After an element's start tag (Step 'retag'): true. Where the signature's bracket (literal `sig`) follows
   the tag `<Name>`, the lexer read a type-parameter list there (an element's text would be a text token):
   an element is demanded at the tagOpen, except where no close tag follows to the end of the text: no element can stand there, and in broken text such demands are many. */
// @inline @method
export function retag(sig: lid, open: lid): bool {
  if (pos < toks.length && toks[pos].lid === sig) retagAt(open);
  return true;
}
/* The tag's tokens are the same in both readings, so the position stays the one after it: the text token
   there may begin before the bracket did, at a comment that is text in an element. */
// @rare @method
export function retagAt(open: lid): void {
  if (pos < 3 || toks[pos - 3].lid !== open) return;
  if (lgSig(toks[pos - 1].end) === 3) return;
  let at: idx = pos;
  demandAt(toks[pos - 3].off, 1);
  pos = at;
}

/* The stream re-lexed around offset o in the log's forms, every index the parse keeps mapped:
   false where no token changed. */
// @rare @method
export function relexAt(o: int): bool {
  let n0: idx = toks.length;
  let a: int = tkOff(pos);
  let b: int = tkOff(maxLook);
  let c: int = tkOff(peekEnd);
  let i: idx = $when($.verify, lgBefore(o));
  let [p, s] = relexWin(o);
  if ($.verify) {
    if (p < i || p < lgBefore(o)) lgMoved(o);
  }
  if (p + s >= n0 && p + s >= toks.length) return false;
  pos = mapIdx(pos, a, p, s, n0);
  maxLook = mapIdx(maxLook, b, p, s, n0);
  peekEnd = mapIdx(peekEnd, c, p, s, n0);
  return true;
}

/* The extent e put aside where the log held m demands, as an index of the live list. The tokens before
   the first slash demanded since (at d) are the same in both lists: e is one of them, or it is past the ones a kept
   entry leaves out, which are the live list's. A token no other than which begins at its offset is found by it; the
   end, and what lies past it (the end of input looked at), by its distance from the end. `steps`: a target whose
   strict re-lex replaces a window of its list (TypeScript) keeps what each one replaced, and maps e through them. */
// @rare @method
export function lookMap(m: int, e: int): int {
  let d: int = lgEdge(m, true);
  if (enOff(e) <= d) return e;
  if ($.steps) {
    let j: int = kpStep(m, e);
    if (j >= 0) return j;
  }
  let g: int = lgGen(m);
  let x: int = kpCount() - 1;
  while (x >= 0 && (kpGen(x) !== g || kpOff(x) > d)) x = x - 1;
  if (x < 0) {
    kpTrim();
    kpOld(m, d, lgEdge(m, false));
    x = kpCount() - 1;
  }
  let i: int = e - enAt(kpOff(x));
  let o: int = 2147483647;
  if (i < kpToks(x) && (i === 0 || kpTok(x, i - 1) !== kpTok(x, i))) o = kpTok(x, i);
  let k: int = enAt(o);
  while (enOff(k) < o) k = k + 1;
  if (o === 2147483647) return k + i - kpToks(x);
  return k;
}

/* e through the re-lexes since the log held m demands, by the tokens each replaced; -1 where those are not all kept. */
// @method
export declare function kpStep(m: int, e: int): int;

/* The total parse's re-lex: the live list replaced by the log's; the count of leading tokens that stay.
   A text with an error fails in many attempts, and each undoes its demands and the next makes them
   again: the parse goes back and forth between few lists (`({} / ` 16 deep: 40,539 re-lexes, 46 lists).
   So the lists it leaves are kept and taken again.
   NO RESULT DEPENDS ON WHAT IS KEPT: a list is a function of the text and the log, and before an
   offset below which two logs are the same it is the same list (the property relexAt checks), so the
   tokens kept from there on and the live ones before it are the list the lexer would make (`verify`
   lexes it and compares). What is dropped costs a lex. Kept: at most 64 lists, together at most twice
   the live list's tokens and 65,536. */
// @rare @method
export function relexKept(): idx {
  let d: int = kpDiff(-1);
  if (d === 2147483647) return toks.length;
  let i: idx = lgBefore(d);
  let e: int = kpCount() - 1;
  while (e >= 0 && (kpOff(e) > d || kpDiff(e) !== 2147483647)) e = e - 1;
  kpKeep(d, i);
  let q: idx = i;
  if (e < 0) {
    q = kpLex();
  } else {
    kpTake(e, lgBefore(kpOff(e)));
    q = kpSame(i);
    if ($.verify) kpCheck();
  }
  kpNow();
  kpTrim();
  return q;
}

// @rare @method
export function kpTrim(): void {
  while (kpCount() > 64 || kpSum() > toks.length + toks.length + 65536) kpCut();
}

/* An offset below which the log and entry e's demand the same: the least one demanded in either from
   the first entry on that differs; past any offset where the two logs are equal. */
// @rare @method @reads
export function kpDiff(e: int): int {
  let n: int = lgLen();
  let m: int = kpLen(e);
  let k: int = 0;
  while (k < n && k < m && lgAt(k) === kpAt(e, k)) k = k + 1;
  let r: int = 2147483647;
  while (k < n || k < m) {
    if (k < n && lgAt(k) >> 1 < r) r = lgAt(k) >> 1;
    if (k < m && kpAt(e, k) >> 1 < r) r = kpAt(e, k) >> 1;
    k = k + 1;
  }
  return r;
}

/* The count of tokens that begin before offset o. */
// @rare @method @reads
export function lgBefore(o: int): idx {
  let k: idx = 0;
  while (k < toks.length && toks[k].off < o) k = k + 1;
  return k;
}

// @rare @method
export function relexOff(o: int): void {
  if (relexAt(o)) return;
}

/* Where token j begins; past the last token, past any offset. */
// @rare @method @reads
export function tkOff(j: idx): int {
  if (j < toks.length) return toks[j].off;
  return 2147483647;
}

/* Index j of the old stream (of n0 tokens; o where it began) in the new one: the same below the
   prefix p, moved with the suffix s, else the first new token at or past o. */
// @rare @method @reads
export function mapIdx(j: idx, o: int, p: idx, s: idx, n0: idx): idx {
  if (j < p) return j;
  if (j >= n0 - s) return j + toks.length - n0;
  let k: idx = p;
  while (k < toks.length && toks[k].off < o) k = k + 1;
  return k;
}

/* The least (lo) or greatest offset demanded in the log from entry t on; -1 for none. */
// @rare @method @reads
export function lgEdge(t: int, lo: bool): int {
  let r: int = -1;
  let k: int = t;
  while (k < lgLen()) {
    let o: int = lgAt(k) >> 1;
    if (r < 0 || (lo && o < r) || (!lo && o > r)) r = o;
    k = k + 1;
  }
  return r;
}

/* The demands at offset o removed from the log from entry t on. */
// @rare @method
export function lgDrop(t: int, o: int): void {
  if ($.memo) cfmCut(t);
  let w: int = t;
  let k: int = t;
  let n: int = lgLen();
  while (k < n) {
    let v: int = lgAt(k);
    if (v >> 1 !== o) {
      lgSet(w, v);
      w = w + 1;
    }
    k = k + 1;
  }
  lgCut(w);
}

/* A candidate of mark t that succeeded, ending at pos, against the live best ending at token `best` (of
   the baseline's stream; no best: the candidate's start, below every slash it demands). Its demands
   at or past its end are undone. The first slash it reads in another form than the baseline is a
   conflict if the best consumed it; below it the streams agree, and with no conflict they agree below
   both ends, so the two ends compare exactly. That slash is found from the least offset o it still
   demands: where undoing its demands at o changes no token, they read the baseline's form there (a
   sub-attempt that failed read it in the other form, with no frame to undo it), so they go and the
   next offset is o. Whether they conflict: the stream is then the baseline's, not the candidate's. */
// @rare @method
export function settle(best: idx, t: int): bool {
  let end: int = tkOff(pos);
  let o: int = lgEdge(t, false);
  while (o >= end) {
    lgDrop(t, o);
    relexOff(o);
    o = lgEdge(t, false);
  }
  o = lgEdge(t, true);
  while (o >= 0 && best > 0 && tkOff(best - 1) >= o) {
    lgDrop(t, o);
    if (relexAt(o)) {
      lgConflict(o);
      return true;
    }
    o = lgEdge(t, true);
  }
  return false;
}

/* The log put back to mark t: each later demand undone, last first. */
// @rare @method
export function undo(t: int): void {
  if ($.memo) cfmCut(t);
  let k: int = lgLen();
  while (k > t) {
    k = k - 1;
    let v: int = lgAt(k);
    lgCut(k);
    relexOff(v >> 1);
  }
}

/* A candidate of mark t that succeeded (b: it beats the best ending at `best`): whether it is taken: b
   holds and it is in no conflict (its tree is of a stream that is no more). Its demands are settled,
   and undone unless it is taken. The log is asked once a candidate, here or in `ended`: almost none
   demands a slash, and a flag kept between the two was half of what the trail cost a parse. */
// @inline @method
export function won(b: bool, best: idx, t: int): bool {
  if ($.empty) {
    if (lgLen() > 0) return wonOf(b, best, t);
  } else {
    if (lgLen() > t) return wonOf(b, best, t);
  }
  return b;
}
// @rare @method
export function wonOf(b: bool, best: idx, t: int): bool {
  if (!settle(best, t) && b) return true;
  undo(t);
  return false;
}

/* An alternative that failed, begun at mark t, with no candidate frame around it: its demands undone; false. */
// @rare @method
export function lgBack(t: int): bool {
  if (lgLen() > t) undo(t);
  return false;
}

/* The end of a candidate of mark t that was not taken: its demands undone. The caller puts the position back after. */
// @inline @method
export function ended(t: int): void {
  if ($.empty) {
    if (lgLen() > 0) undo(t);
  } else {
    if (lgLen() > t) undo(t);
  }
}
