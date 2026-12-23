/* Check family (algo-TS: the subset is described in src/algo-ts.ts): a grammar's static semantics (the emit option
   `checks`) over a finished tree: the one evaluator of the table src/shape/checks-plan.ts makes (its head comment is
   the table's format), printed for every target. Compiled by `npm run gen` into check.algo.gen.ts; src/shape/check-family.ts
   instantiates it. The reference it must equal is src/shape/checks.ts `checkTree`.

   Two walks. UP: from the leaves, each node's arm (an automaton over the kinds of its children) and its synthesized
   values, kept as one int per node: its row in ckSv ([arm, values]), or -arm when it stores none (or nothing but the attributes' defaults), or 0 when the spec
   says nothing about it. DOWN: from the root, in the order of the text, each node's context (what its parent hands
   it) and its checks. Neither recurses on the tree: a stack of ints holds the way to the node, so a tree may be as
   deep as its text makes it. ckEv recurses, over a term, whose depth is the spec's.

   Memory: the int per node, the stored values, the names; contexts and the names made on the way down are given back
   when the subtree they are for is left, so they grow with the depth. */
import { type bool, type int, type ints, type str, type table } from './algo-ts-prelude.ts';

/* Generation-time inputs: the table's offsets and constants (ChecksPlan.at), the target's text units, and whether a
   tree can hold repairs (the emit option `recovery`). */
declare const $: {
  rules: int; states: int; facts: int; accepts: int; comb: int; defs: int; conds: int; nConds: int; bagBits: int; keep: int; always: int; firsts: int; buckets: int; words: int; copy: int; init: int; other: int; empty: int; bags: int; copyBags: int;
  hashLen: int; hashFirst: int; hashMask: int; maxWord: int; utf8: bool; recovery: bool;
};
declare const ckT: table;

/* The tree and the names, each target's: a node is an int, a child is a node (>= 0) or a leaf (below 0), found by its place.
   ckOpen: the first visit of a node: its number of children. ckSym: a child's kind (its rule; a leaf's token kind; a literal). */
// @method
export declare function ckOpen(h: int): int;
// @method @reads
export declare function ckKids(h: int): int;
// @method @reads
export declare function ckKid(h: int, i: int): int;
/* The place of a node's first child, and the child at a place. */
// @method @reads
export declare function ckFirst(h: int): int;
// @method @reads
export declare function ckKidAt(p: int): int;
/* Where the text has its next backslash from i on, or its end. */
// @method @reads
export declare function ckNextEsc(i: int): int;
// @method @reads
export declare function ckRule(h: int): int;
// @method @reads
export declare function ckSym(x: int): int;
// @method @reads
export declare function ckOff(x: int): int;
// @method @reads
export declare function ckEnd(x: int): int;
// @method @reads
export declare function ckRow(h: int): int;
// @method
export declare function ckRowSet(h: int, r: int): void;
/* The conditions on its context (bits, ckMake) under which a check of the node or of one below it can hold. */
// @method @reads
export declare function ckNeed(h: int): int;
// @method
export declare function ckNeedSet(h: int, n: int): void;
// @method @reads
export declare function ckBroken(h: int): bool;
/* A name's number, from 1: of the text [a, b), and of the code points in ckBf. */
// @method
export declare function ckNameAt(a: int, b: int): int;
// @method
export declare function ckNameOf(): int;

declare let ckSrc: str;
/* A stretch of the text without a backslash. */
declare let ckE0: int;
declare let ckE1: int;
/* The stored values; the node terms read (ckBh), its arm (ckBa); where its children's facts are read (ckBind: of node ckKh), what each child is in
   the arm, their number and the part of them a term looks at [ckLo, ckHi); the value of the key ckFind found last; a fold's value. */
declare let ckSv: ints;
declare let ckKs: ints;
declare let ckBh: int;
declare let ckBa: int;
declare let ckKh: int;
declare let ckVm: int;
declare let ckNk: int;
declare let ckLo: int;
declare let ckHi: int;
declare let ckFv: int;
declare let ckAcc: int;
/* The current node's row, its context, and what its children get (ckPc: a context, or -1 - the place in ckSt of one for each); the contexts ([word, the context its children get when nothing is said, the conditions that hold in it (bits), a bag per
   names attribute]); the nodes to visit; the diagnostics ([message, start, end, the related place's start (-1: none) and end, name]). */
declare let ckCr: int;
declare let ckCc: int;
declare let ckPc: int;
declare let ckCx: ints;
declare let ckSt: ints;
declare let ckDg: ints;
/* The bags of names, four ints each, 0 the empty one: a leaf [-name, start, end, the leaf that makes it an error or 0] or
   a pair [left, right]. Lists to walk one (ckBs what is left to walk, ckBl its leaves). The names of one bag marked
   (ckMo: the bag; ckMs: the mark; per name its mark and its first leaf there). */
declare let ckBg: ints;
declare let ckBs: ints;
declare let ckBl: ints;
declare let ckMk: ints;
declare let ckMo: int;
declare let ckMs: int;
/* The code points of a decoded text, and where a read of one ended. */
declare let ckBf: ints;
declare let ckAt: int;
/* The last name read as a word: where it is, its number. */
declare let ckCa: int;
declare let ckCv: int;

/* ── Names ── */

// The bag of the names of a and of b, in that order.
// @method
export function ckUnion(a: int, b: int): int {
  if (a <= 0) {
    if (b <= 0) return 0;
    return b;
  }
  if (b <= 0) return a;
  let p: int = ckBg.length;
  ckBg.push(a, b, 0, 0);
  return p;
}

// The leaves of a bag pushed onto ckBl, in order.
// @method
export function ckFlat(bag: int): void {
  if (bag <= 0) return;
  let base: int = ckBs.length;
  let b: int = bag;
  let more: bool = true;
  while (more) {
    let l: int = ckBg[b];
    if (l > 0) {
      let r: int = ckBg[b + 1];
      ckBs.push(r);
      b = l;
    } else {
      ckBl.push(b);
      let n: int = ckBs.length;
      if (n === base) {
        more = false;
      } else {
        b = ckBs[n - 1];
        ckBs.length = n - 1;
      }
    }
  }
}

// The names of a bag marked, each with its first leaf.
// @method
export function ckMark(bag: int): void {
  if (ckMo === bag) return;
  ckMo = bag;
  ckMs = ckMs + 1;
  let base: int = ckBl.length;
  ckFlat(bag);
  let i: int = base;
  let n: int = ckBl.length;
  while (i < n) {
    let o: int = ckBl[i];
    let id: int = (0 - ckBg[o]) << 1;
    while (ckMk.length <= id + 1) {
      ckMk.push(0);
    }
    if (ckMk[id] !== ckMs) {
      ckMk[id] = ckMs;
      ckMk[id + 1] = o;
    }
    i = i + 1;
  }
  ckBl.length = base;
}

// The leaves of `of` (op 0) that repeat a name of it, (1) whose name is marked, (2) whose name is not.
// @method
export function ckPick(of: int, op: int): int {
  let base: int = ckBl.length;
  ckFlat(of);
  let out: int = 0;
  let i: int = base;
  let n: int = ckBl.length;
  while (i < n) {
    let o: int = ckBl[i];
    let id: int = (0 - ckBg[o]) << 1;
    let first: int = 0;
    if (id < ckMk.length && ckMk[id] === ckMs) first = ckMk[id + 1];
    if (op === 2) {
      if (first === 0) out = ckUnion(out, o);
    } else {
      if (first > 0 && (op === 1 || first !== o)) {
        let p: int = ckBg.length;
        let nm: int = ckBg[o];
        let a: int = ckBg[o + 1];
        let b: int = ckBg[o + 2];
        ckBg.push(nm, a, b, first);
        out = ckUnion(out, p);
      }
    }
    i = i + 1;
  }
  ckBl.length = base;
  return out;
}

/* ── Texts ── */

// Whether [a, b), not empty, is seen at once to be no string the spec compares with and to hold no backslash: it lies in the stretch
// last seen to hold none, and no string has its first character and its length. (False says nothing.)
// @method @inline @reads
export function ckPlain(a: int, b: int): bool {
  return a >= ckE0 && b <= ckE1 && b - a < 31 && ((ckT[$.firsts + (ckSrc.charCodeAt(a) & 127)] >> (b - a)) & 1) === 0;
}

// The number of the string [a, b), when the spec compares with it.
// @method @reads
export function ckWord(a: int, b: int): int {
  let n: int = b - a;
  if (n === 0) return $.empty;
  if (n > $.maxWord) return $.other;
  let h: int = ((n << $.hashLen) + (ckSrc.charCodeAt(a) << $.hashFirst) + ckSrc.charCodeAt(b - 1)) & $.hashMask;
  let p: int = ckT[$.buckets + h];
  if (p === 0) return $.other;
  while (ckT[p] !== 0) {
    let m: int = ckT[p];
    if (m === n) {
      let i: int = 0;
      while (i < n && ckT[p + 2 + i] === ckSrc.charCodeAt(a + i)) {
        i = i + 1;
      }
      if (i === n) return ckT[p + 1];
    }
    p = p + m + 2;
  }
  return $.other;
}

// The number of the string in ckBf.
// @method @reads @cold
export function ckWordOf(): int {
  let n: int = ckBf.length;
  if (n === 0) return $.empty;
  let p: int = $.words;
  while (ckT[p] !== 0) {
    let m: int = ckT[p];
    if (m === n) {
      let i: int = 0;
      while (i < n && ckT[p + 2 + i] === ckBf[i]) {
        i = i + 1;
      }
      if (i === n) return ckT[p + 1];
    }
    p = p + m + 2;
  }
  return $.other;
}

// Whether [a, b) holds a backslash. (Texts are asked about nearly in order: the stretch last seen to hold none answers most.)
// @method
export function ckEsc(a: int, b: int): bool {
  if (a >= ckE0) {
    if (a > ckE1 || b > ckE1) {
      let e: int = ckNextEsc(a);
      ckE0 = a;
      ckE1 = e;
    }
    return b > ckE1;
  }
  while (a < b) {
    if (ckSrc.charCodeAt(a) === 92) return true;
    a = a + 1;
  }
  return false;
}

// The value of a hexadecimal digit, -1 of another character.
// @method @reads @cold
export function ckHex(c: int): int {
  if (c >= 97) {
    if (c > 102) return 0 - 1;
    return c - 87;
  }
  if (c >= 65) {
    if (c > 70) return 0 - 1;
    return c - 55;
  }
  if (c < 48 || c > 57) return 0 - 1;
  return c - 48;
}

// A code point, or half of one, put at the end of ckBf: a half after its other half completes it.
// @method @cold
export function ckPut(c: int): void {
  let n: int = ckBf.length;
  if (n > 0 && c >= 56320 && c < 57344) {
    let h: int = ckBf[n - 1];
    if (h >= 55296 && h < 56320) {
      ckBf[n - 1] = 65536 + ((h - 55296) << 10) + (c - 56320);
      return;
    }
  }
  ckBf.push(c);
}

// The character at i (of a text in UTF-16: its unit), ckAt after it.
// @method @cold
export function ckChar(i: int): int {
  let c: int = ckSrc.charCodeAt(i);
  ckAt = i + 1;
  if ($.utf8) {
    if (c >= 240) {
      ckAt = i + 4;
      return ((c & 7) << 18) + ((ckSrc.charCodeAt(i + 1) & 63) << 12) + ((ckSrc.charCodeAt(i + 2) & 63) << 6) + (ckSrc.charCodeAt(i + 3) & 63);
    }
    if (c >= 224) {
      ckAt = i + 3;
      return ((c & 15) << 12) + ((ckSrc.charCodeAt(i + 1) & 63) << 6) + (ckSrc.charCodeAt(i + 2) & 63);
    }
    if (c >= 192) {
      ckAt = i + 2;
      return ((c & 31) << 6) + (ckSrc.charCodeAt(i + 1) & 63);
    }
  }
  return c;
}

// The text [a, b) of a name or a string literal's inside, its escapes decoded (src/shape/shape-cook.ts identifierName, stringValue), in ckBf.
// @method @cold
export function ckDecode(a: int, b: int): void {
  ckBf.length = 0;
  let i: int = a;
  while (i < b) {
    let c: int = ckChar(i);
    i = ckAt;
    if (c !== 92) {
      ckPut(c);
    } else {
      if (i >= b) return;
      c = ckChar(i);
      i = ckAt;
      if (c === 117 || c === 120) {
        // (\u{...}, four digits, or two. A tree of total parsing has names whose escapes are wrong: the digits there are, U+FFFD past the last character)
        let e: int = i + 4;
        if (c === 120) e = i + 2;
        let brace: bool = c === 117 && i < b && ckSrc.charCodeAt(i) === 123;
        if (brace) {
          i = i + 1;
          e = b;
        }
        let v: int = 0;
        let d: int = 0;
        while (d >= 0 && i < e && i < b) {
          d = ckHex(ckSrc.charCodeAt(i));
          if (d >= 0) {
            v = (v << 4) + d;
            if (v > 1114111) v = 1114112;
            i = i + 1;
          }
        }
        if (brace && i < b && ckSrc.charCodeAt(i) === 125) i = i + 1;
        if (v > 1114111) v = 65533;
        ckPut(v);
      } else {
        if (c >= 48 && c <= 55) {
          // (\0 and the legacy octal escapes: up to three digits, the first below 4, else two)
          let e: int = i + 1;
          if (c <= 51) e = i + 2;
          let v: int = c - 48;
          while (i < e && i < b && ckSrc.charCodeAt(i) >= 48 && ckSrc.charCodeAt(i) <= 55) {
            v = (v << 3) + ckSrc.charCodeAt(i) - 48;
            i = i + 1;
          }
          ckPut(v);
        } else {
          if (c === 13) {
            if (i < b && ckSrc.charCodeAt(i) === 10) i = i + 1;
          } else {
            if (c === 110) c = 10;
            else if (c === 116) c = 9;
            else if (c === 114) c = 13;
            else if (c === 98) c = 8;
            else if (c === 102) c = 12;
            else if (c === 118) c = 11;
            else if (c === 10 || c === 8232 || c === 8233) c = 0 - 1;
            if (c >= 0) ckPut(c);
          }
        }
      }
    }
  }
}

// A leaf function's value of the text [a, b): 0 identifierName, 1 stringValue, 2 legacyEscape, 3 loneSurrogate (src/shape/shape-cook.ts).
// @method
export function ckCook(fn: int, a: int, b: int): int {
  if (fn === 0) {
    // (one name is often compared with several words)
    if (a === ckCa) return ckCv;
    if (ckPlain(a, b)) return $.other;
    let w: int = ckWord(a, b);
    // (no escape is shorter than six characters)
    if (w === $.other && b - a > 5 && ckEsc(a, b)) {
      ckDecode(a, b);
      w = ckWordOf();
    }
    ckCa = a;
    ckCv = w;
    return w;
  }
  if (fn === 1) {
    if (!ckEsc(a, b)) return ckWord(a + 1, b - 1);
    ckDecode(a + 1, b - 1);
    return ckWordOf();
  }
  let i: int = a;
  if (fn === 2) {
    if (!ckEsc(a, b)) return 0;
    while (i < b) {
      if (ckSrc.charCodeAt(i) === 92 && i + 2 < b) {
        let c: int = ckSrc.charCodeAt(i + 1);
        if (c >= 49 && c <= 57) return 1;
        if (c === 48 && ckSrc.charCodeAt(i + 2) >= 48 && ckSrc.charCodeAt(i + 2) <= 57) return 1;
        i = i + 1;
      }
      i = i + 1;
    }
    return 0;
  }
  ckDecode(a + 1, b - 1);
  i = 0;
  while (i < ckBf.length) {
    if (ckBf[i] >= 55296 && ckBf[i] < 57344) return 1;
    i = i + 1;
  }
  return 0;
}

// The bag of one name: the text [a, b) as leaf function fn (0, 1) reads it.
// @method
export function ckNamed(fn: int, a: int, b: int): int {
  let id: int = 0;
  if (ckEsc(a, b)) {
    ckDecode(a + fn, b - fn);
    id = ckNameOf();
  } else {
    id = ckNameAt(a + fn, b - fn);
  }
  let p: int = ckBg.length;
  ckBg.push(0 - id, a, b, 0);
  return p;
}

/* ── A node's children ── */

// The conditions under which a check of node h can hold, of those asked on the way up. vals: the attributes of which a child has another value than the default.
// @method
export function ckAsk(h: int, arm: int, vals: int): int {
  let need: int = 0;
  let c: int = ckT[arm + 1];
  if (c > 0) {
    let n: int = ckT[c + 4];
    let z: int = 0;
    if (ckRow(h) <= 0) z = 2;
    if ((vals & ckT[c + 6]) === 0) z = z + 4;
    if (n > 0 && (ckT[c + 5] & z) === 0) {
      ckBh = h;
      ckBa = arm;
      ckCr = ckRow(h);
      let k: int = ckT[c + 3];
      if (ckT[arm + 6] > 0) {
        // (ckNode has looked)
        if ((vals & (1 << 29)) === 0) z = z + 1;
      } else {
        if (ckT[c + 2] >= 0) {
          let i: int = ckFind(k);
          if (i >= 0) {
            let x: int = ckKid(h, i);
            let v: int = ckCook(ckT[c + 2], ckOff(x), ckEnd(x));
            if (v === $.other) z = z + 1;
          }
        }
      }
      let p: int = c + 7;
      while (n > 0) {
        if ((need & ckT[p]) === 0 && (ckT[p + 2] & z) === 0) {
          let v: int = ckEv(ckT[p + 1]);
          if (v > 0) {
            if (ckT[p] !== 0) v = ckT[p];
            need = need | v;
          }
        }
        p = p + 3;
        n = n - 1;
      }
    }
  }
  return need;
}

// The conditions of the children of node h under which a check below it can hold, as they are asked of its own context.
// @method @cold
export function ckPass(h: int, arm: int): int {
  let need: int = 0;
  let fl: int = ckT[arm + 2];
  // (a child is asked what the context it is handed leaves of its conditions)
  let q: int = 0;
  let n: int = ckKids(h);
  let e: int = n;
  let placed: bool = (fl & 32) !== 0;
  if (placed) {
    // (only the places a node can have: the table lists them all)
    q = arm + 8 + (ckT[arm + 3] << 1);
    q = q + 2 + (ckT[q] << 1);
    e = q + (ckT[q - 1] << 1);
  } else {
    ckBh = h;
    ckBa = arm;
    if (ckKh !== ckBh) ckBind();
  }
  let j: int = ckFirst(h);
  while (q < e) {
    let i: int = q;
    let f: int = 0;
    q = q + 1;
    if (placed) {
      i = ckT[i];
      f = ckT[q];
      q = q + 1;
    } else {
      let k: int = ckKs[i];
      if (ckT[k] > 0 && ckT[k + 1] === 1) f = ckT[k + 2];
    }
    let b: int = 0;
    if (i < n) {
      i = ckKidAt(j + i);
      if (i >= 0) b = ckNeed(i);
    }
    if (b !== 0) {
      if (f > 0) {
        need = need | (b & ckT[f]);
        b = b & ckT[f + 1];
        if (b !== 0 && ckT[f + 2] > 0) {
          ckBh = h;
          ckBa = arm;
          let v: int = ckEv(ckT[f + 2]);
          b = b & v;
        }
        if (b !== 0) need = need | 1;
      } else {
        need = need | (b & $.keep);
        if ((b & $.always) !== 0) need = need | 1;
      }
    }
  }
  return need;
}

// Whether the text of child x, read by leaf function fn (0, 1), is no string the spec compares with.
// @method
export function ckTold(x: int, fn: int): bool {
  let a: int = ckOff(x);
  let b: int = ckEnd(x);
  if (fn === 0 && ckPlain(a, b)) return true;
  let v: int = ckCook(fn, a, b);
  return v === $.other;
}

// Node h, its children done: its row, its attributes other than the defaults (ckVm), and its conditions, which are given back.
// @method @inline
export function ckNode(h: int, arm: int, vals: int, below: int): int {
  let need: int = 0;
  let own: int = 0;
  ckVm = 0;
  if (arm > 0) {
    ckVm = ckT[arm + 5];
    need = ckT[arm + 7];
    let wake: int = vals & ckT[arm + 4];
    if (wake !== 0) {
      let g: int = ckT[arm + 6] - 1;
      if (g >= 0) {
        let told: bool = ckTold(ckKid(h, g >> 1), g & 1);
        if (told) {
          // (bit 29: the text of that child may be a word of the spec's)
          vals = vals - (1 << 29);
          wake = vals & ckT[arm + 4];
        }
      }
    }
    if (wake !== 0) {
      let v: int = ckRowOf(h, arm, vals);
      need = need | v;
      // (bit 30: a check of the node itself can hold)
      if (v !== 0) own = 1 << 30;
    } else {
      ckRowSet(h, 0 - arm);
    }
  }
  if (below !== 0) {
    if (arm > 0 && (ckT[arm + 2] & 33) !== 0) {
      let v: int = ckPass(h, arm);
      need = need | v;
    } else {
      need = need | (below & $.keep);
      if ((below & $.always) !== 0) need = need | 1;
    }
  }
  if (need !== 0) ckNeedSet(h, need | own);
  return need;
}

// The state after s at a child of kind y; 0: no arm has it.
// @method @inline @reads
export function ckStep(s: int, y: int): int {
  let x: int = ckT[$.comb + (ckT[$.states + s] >> 4) + y];
  if (x >> 16 !== s) return 0;
  return x & 65535;
}

// The same on the way up: 0 - the arm where no child left changes it.
// @method @inline @reads
export function ckGo(s: int, y: int): int {
  let t: int = ckStep(s, y);
  if ((ckT[$.states + t] & 8) !== 0) return 0 - ckT[$.accepts + t];
  return t;
}

// What the children of node ckBh are in its arm: the facts of each, in ckKs. Read only when a term asks for them, and once.
// @method @cold
export function ckBind(): void {
  let h: int = ckBh;
  let s: int = ckT[$.rules + ckRule(h)];
  let a: int = ckT[ckBa + 2] >> 6;
  let n: int = ckKids(h);
  ckNk = n;
  ckLo = 0;
  ckHi = n;
  ckKh = h;
  ckKs.length = 0;
  let i: int = 0;
  while (i < n) {
    s = ckStep(s, ckSym(ckKid(h, i)));
    let f: int = ckT[$.states + s];
    let w: int = ckT[$.facts + s];
    if ((f & 4) !== 0) {
      let q: int = w + 1;
      while (ckT[q] !== a) {
        q = q + 2;
      }
      w = ckT[q + 1];
    }
    ckKs.push(w);
    i = i + 1;
  }
}

// The first child that key k (checks-plan.ts: 4 times its number, and how to look) is said of: its place, its value in ckFv; -1: none.
// @method
export function ckFind(k: int): int {
  let key: int = k >> 2;
  if ((k & 2) !== 0) {
    if ((k & 1) !== 0) return ckKids(ckBh) - 1 - key;
    return key;
  }
  if (ckKh !== ckBh) ckBind();
  let i: int = ckLo;
  let e: int = ckHi;
  if ((k & 1) === 1) {
    i = 0;
    e = ckNk;
  }
  while (i < e) {
    let p: int = ckKs[i];
    let q: int = p + (ckT[p] << 1);
    while (p < q) {
      if (ckT[p + 1] === key) {
        ckFv = ckT[p + 2];
        return i;
      }
      p = p + 2;
    }
    i = i + 1;
  }
  return 0 - 1;
}

// The arm of a node visited on the way up.
// @method @reads
export function ckArm(h: int): int {
  let r: int = ckRow(h);
  if (r > 0) return ckSv[r];
  return 0 - r;
}

// Synthesized attribute a of the node with row r.
// @method @reads
export function ckSyn(r: int, a: int): int {
  if (r === 0) return ckT[$.defs + a];
  let m: int = 0 - r;
  if (r > 0) m = ckSv[r];
  let p: int = m + 8 + (ckT[m + 3] << 1);
  let e: int = p + (ckT[p] << 1);
  while (p < e) {
    if (ckT[p + 1] === a) {
      let v: int = ckT[p + 2];
      if ((v & 1) === 0) return v >> 1;
      if (r < 0) return ckT[$.defs + a];
      return ckSv[r + 1 + (v >> 1)];
    }
    p = p + 2;
  }
  return ckT[$.defs + a];
}

/* ── Terms ── */

// The value of term t on the current node: an int (0 false, 1 true, a string's number, a bag), -1 when it has none.
// @method
export function ckEv(code: int): int {
  if ((code & 1) !== 0) return (code >> 1) - 1;
  let t: int = code >> 1;
  let op: int = ckT[t];
  let a: int = ckT[t + 1];
  if (op < 7) {
    if (op === 1) return (ckCx[ckCc] >> a) & ckT[t + 2];
    if (op === 2) return ckCx[ckCc + 3 + a];
    if (op === 4) return ckSyn(ckCr, a);
    if (op === 6) {
      if (ckFind(a) >= 0) return 1;
      return 0;
    }
    let k: int = ckT[t + 2];
    if (op === 3) {
      let i: int = ckFind(k);
      if (i < 0) return i;
      return ckSyn(ckRow(ckKid(ckBh, i)), a);
    }
    // (5: the union over every child of the name)
    let bag: int = 0;
    if (k === 2) {
      let j: int = ckFirst(ckBh);
      let e: int = j + ckKids(ckBh);
      while (j < e) {
        let x: int = ckKidAt(j);
        if (x >= 0) {
          let r: int = ckRow(x);
          if (r > 0 || (r < 0 && (ckT[5 - r] & ckBitOf(a)) !== 0)) {
            let v: int = ckSyn(r, a);
            if (v !== 0) bag = ckUnion(bag, v);
          }
        }
        j = j + 1;
      }
      return bag;
    }
    if (ckKh !== ckBh) ckBind();
    let i: int = ckLo;
    let e: int = ckHi;
    if ((k & 1) === 1) {
      i = 0;
      e = ckNk;
    }
    let lo: int = ckLo;
    let hi: int = ckHi;
    while (i < e) {
      let x: int = ckKid(ckBh, i);
      let r: int = 0;
      if (x >= 0) r = ckRow(x);
      // (a child all of whose values are the defaults has no name)
      if (r > 0 || (r < 0 && (ckT[5 - r] & ckBitOf(a)) !== 0)) {
        ckLo = i;
        ckHi = i + 1;
        if (ckFind((k >> 2) << 2) >= 0) bag = ckUnion(bag, ckSyn(r, a));
      }
      i = i + 1;
    }
    ckLo = lo;
    ckHi = hi;
    return bag;
  }
  if (op < 15) {
    if (op === 13) {
      let i: int = 0;
      while (i < a) {
        let v: int = ckEv(ckT[t + 2 + i]);
        if (v !== 1) return 0;
        i = i + 1;
      }
      return 1;
    }
    if (op === 14) {
      let i: int = 0;
      while (i < a) {
        let v: int = ckEv(ckT[t + 2 + i]);
        if (v === 1) return 1;
        i = i + 1;
      }
      return 0;
    }
    if (op === 12) {
      let v: int = ckEv(a);
      if (v === 1) return ckEv(ckT[t + 2]);
      return ckEv(ckT[t + 3]);
    }
    if (op === 11) {
      let v: int = ckEv(a);
      let p: int = t + 4;
      let e: int = p + (ckT[t + 3] << 1) + ckT[t + 3];
      while (p < e) {
        if (v >= ckT[p] && v <= ckT[p + 1]) return ckEv(ckT[p + 2]);
        p = p + 3;
      }
      return ckEv(ckT[t + 2]);
    }
    if (op === 10) {
      let i: int = ckFind(ckT[t + 2]);
      if (i < 0) return i;
      return ckCook(a, ckOff(ckKid(ckBh, i)), ckEnd(ckKid(ckBh, i)));
    }
    let i: int = ckFind(a);
    if (op === 7) {
      let b: int = ckT[t + 2];
      if (i >= 0) b = ckFv;
      if (b < 0) return b;
      return ckEv(ckT[t + 4 + b]);
    }
    if (i < 0) return i;
    if (op === 9) {
      let x: int = ckKid(ckBh, i);
      let a: int = ckOff(x);
      let b: int = ckEnd(x);
      if (ckPlain(a, b)) return $.other;
      return ckWord(a, b);
    }
    let m: int = ckArm(ckKid(ckBh, i));
    if (m === 0) return $.other;
    return ckT[m];
  }
  if (op < 19) {
    if (op === 18) return ckAcc;
    if (op === 15) {
      let v: int = ckEv(a);
      if (v === 1) return 0;
      return 1;
    }
    if (op === 16) {
      let v: int = ckEv(a);
      if (v >= 0) return v;
      return ckEv(ckT[t + 2]);
    }
    // (17: a fold: from its first value on, the body at each iteration)
    if (ckKh !== ckBh) ckBind();
    let lo: int = ckLo;
    let hi: int = ckHi;
    let end: int = hi;
    let i: int = lo;
    if ((a & 1) === 1) {
      i = 0;
      end = ckNk;
    }
    let k: int = (a >> 2) << 2;
    let acc: int = ckEv(ckT[t + 2]);
    let go: int = ckT[t + 4];
    while (i < end && (go === 1 << 30 || acc === go)) {
      ckLo = i;
      ckHi = i + 1;
      i = i + 1;
      if (ckFind(k) >= 0) {
        let j: int = ckLo;
        let in_: bool = true;
        while (in_ && i < end) {
          ckLo = i;
          ckHi = i + 1;
          in_ = ckFind(k) >= 0 && ckFv === 0;
          if (in_) i = i + 1;
        }
        ckLo = j;
        ckHi = i;
        ckAcc = acc;
        acc = ckEv(ckT[t + 3]);
      }
    }
    ckLo = lo;
    ckHi = hi;
    return acc;
  }
  if (op === 24) {
    // (in a fold: whether its element is followed by a child of kind a)
    if (ckHi < ckNk && ckSym(ckKid(ckBh, ckHi)) === a) return 1;
    return 0;
  }
  if (op === 19) {
    let i: int = ckFind(ckT[t + 2]);
    if (i < 0) return 0;
    return ckNamed(a, ckOff(ckKid(ckBh, i)), ckEnd(ckKid(ckBh, i)));
  }
  if (op === 20) {
    let bag: int = 0;
    let i: int = 0;
    while (i < a) {
      let v: int = ckEv(ckT[t + 2 + i]);
      bag = ckUnion(bag, v);
      i = i + 1;
    }
    return bag;
  }
  let of: int = ckEv(a);
  if (of <= 0) return 0;
  if (op === 21) {
    if (ckBg[of] <= 0) return 0;
    ckMark(of);
    return ckPick(of, 0);
  }
  let names: int = ckEv(ckT[t + 2]);
  if (names <= 0) {
    if (op === 22) return 0;
    return of;
  }
  ckMark(names);
  return ckPick(of, op - 21);
}

/* ── The walks ── */

// The bit of attribute a (past the 29th there is none left, and it stands for the rest).
// @method @reads
export function ckBitOf(a: int): int {
  if (a > 28) return 1 << 28;
  return 1 << a;
}

// Node h's row made, its children's being there. vals: the attributes (bits) of which one of them has
// another value than the default. The same of the node: ckVm.
// @method @cold
export function ckRowOf(h: int, arm: int, vals: int): int {
  let k: int = ckT[arm + 3];
  if (k === 0) {
    ckRowSet(h, 0 - arm);
  } else {
    ckCr = ckSv.length;
    ckSv.push(arm);
    ckBh = h;
    ckBa = arm;
    let i: int = 0;
    let p: int = arm + 9 + k + k;
    let any: bool = false;
    while (i < k) {
      let d: int = ckT[$.defs + ckT[p]];
      let v: int = d;
      if ((vals & ckT[arm + 8 + k + i]) !== 0) v = ckEv(ckT[arm + 8 + i]);
      ckSv.push(v);
      if (v !== d) {
        any = true;
        ckVm = ckVm | ckBitOf(ckT[p]);
      }
      p = p + 2;
      i = i + 1;
    }
    if (any) {
      ckRowSet(h, ckCr);
    } else {
      // (nothing but defaults is kept as no values)
      ckSv.length = ckCr;
      ckRowSet(h, 0 - arm);
    }
  }
  if ((ckT[arm + 2] & 8) === 0) return 0;
  let v: int = ckAsk(h, arm, vals);
  return v;
}

// From the leaves of the tree under root: every node's arm, by an automaton over the kinds of its children, and its row.
// The first node that is a repair of a text the grammar does not derive, or -1.
// @method
export function ckUp(root: int): int {
  let h: int = root;
  let e: int = ckOpen(h);
  let i: int = ckFirst(h);
  e = e + i;
  // (s: the automaton's state, 0: none; 0 - the arm, when no child left changes it)
  let s: int = ckT[$.rules + ckRule(h)];
  let vals: int = 3 << 29;
  let below: int = 0;
  if ($.recovery) {
    if (ckBroken(h)) return h;
  }
  while (true) {
    if (i < e) {
      let x: int = ckKidAt(i);
      i = i + 1;
      if (x < 0) {
        if (s > 0) s = ckGo(s, ckSym(x));
      } else {
        if ($.recovery) {
          if (ckBroken(x)) {
            ckSt.length = 0;
            return x;
          }
        }
        let y: int = ckRule(x);
        if (s > 0) s = ckGo(s, y);
        y = ckT[$.rules + y];
        let m: int = ckOpen(x);
        let j: int = ckFirst(x);
        let z: int = 0;
        if (m === 1) z = ckKidAt(j);
        if (z < 0) {
          // (a node of one leaf)
          if (y > 0) {
            y = ckT[$.accepts + ckStep(y, ckSym(z))];
            if (y > 0) {
              let v: int = ckNode(x, y, 3 << 29, 0);
              below = below | v;
              vals = vals | ckVm;
            }
          }
        } else {
          ckSt.push(h, i, s, vals, below);
          h = x;
          i = j;
          e = j + m;
          s = y;
          vals = 3 << 29;
          below = 0;
        }
      }
    } else {
      if (s > 0) {
        s = ckT[$.accepts + s];
      } else {
        s = 0 - s;
      }
      let v: int = ckNode(h, s, vals, below);
      let t: int = ckSt.length;
      t = t - 5;
      if (t < 0) return 0 - 1;
      h = ckSt[t];
      i = ckSt[t + 1];
      s = ckSt[t + 2];
      vals = ckSt[t + 3] | ckVm;
      below = ckSt[t + 4] | v;
      ckSt.length = t;
      e = ckFirst(h) + ckKids(h);
    }
  }
}

// A context with scalars w and the autocopied bags of context c, and the one its children get when nothing is said.
// @method
export function ckMake(w: int, c: int): int {
  let p: int = ckCx.length;
  ckCx.push(w, p, 0);
  let i: int = 0;
  while (i < $.bags) {
    let b: int = 0;
    if (c >= 0 && (($.copyBags >> i) & 1) === 1) b = ckCx[c + 3 + i];
    ckCx.push(b);
    i = i + 1;
  }
  ckSat(p);
  return p;
}

// The conditions that hold in context p.
// @method
export function ckSat(p: int): void {
  let w: int = ckCx[p];
  let sat: int = 1;
  let j: int = 1;
  while (j < $.nConds) {
    let q: int = $.conds + (j << 1);
    if ((w & ckT[q]) === ckT[q + 1]) sat = sat | (1 << j);
    j = j + 1;
  }
  let i: int = 0;
  while (i < $.bags) {
    if (ckCx[p + 3 + i] !== 0) sat = sat | ckT[$.bagBits + i];
    i = i + 1;
  }
  ckCx[p + 2] = sat;
}

// Context p's children's, when nothing is said: p, or one made beside it.
// @method
export function ckHand(p: int): void {
  let w: int = (ckCx[p] & $.copy) + $.init;
  let same: bool = w === ckCx[p];
  let i: int = 0;
  while (i < $.bags) {
    if ((($.copyBags >> i) & 1) === 0 && ckCx[p + 3 + i] !== 0) same = false;
    i = i + 1;
  }
  if (!same) {
    let q: int = ckMake(w, p);
    ckCx[p + 1] = q;
  }
}

// The context feed f hands a child of the current node.
// @method
export function ckFeed(f: int): int {
  let w: int = (ckCx[ckCc] & ckT[f + 3]) + ckT[f + 4];
  let n: int = ckT[f + 5];
  let p: int = f + 6;
  while (n > 0) {
    let v: int = ckEv(ckT[p + 2]);
    let m: int = ckT[p + 1];
    if (v < 0 || (m === 1 && v !== 1)) v = 0;
    w = w + ((v & m) << ckT[p]);
    p = p + 3;
    n = n - 1;
  }
  n = ckT[p];
  let own: bool = n > 0;
  let h: int = ckCx[ckCc + 1];
  if (n === 0 && w === ckCx[h]) return h;
  let c: int = ckMake(w, ckCc);
  p = p + 1;
  while (n > 0) {
    let v: int = ckEv(ckT[p + 1]);
    if (v < 0) v = 0;
    let at: int = c + 3 + ckT[p];
    ckCx[at] = v;
    p = p + 2;
    n = n - 1;
  }
  if (own) ckSat(c);
  ckHand(c);
  return c;
}

// The checks of node h, of arm `arm`: a diagnostic for each that holds.
// @method @cold
export function ckTest(h: int, arm: int): void {
  let c: int = ckT[arm + 1];
  let sat: int = ckCx[ckCc + 2];
  let g: int = ckT[c + 2];
  let skip: bool = false;
  if (g >= 0) {
    let k: int = ckT[c + 3];
    let i: int = ckFind(k);
    if (i >= 0) {
      let x: int = ckKid(h, i);
      let v: int = ckCook(g, ckOff(x), ckEnd(x));
      skip = v === $.other;
      if (skip && ckT[c + 1] === 0) return;
    }
  }
  let z: int = 0;
  if (ckCr <= 0) z = 2;
  if (skip) z = z + 1;
  let p: int = c + 7 + ckT[c + 4] + (ckT[c + 4] << 1);
  let e: int = p + (ckT[c] << 2);
  while (p < e) {
    if (((sat >> ckT[p]) & 1) !== 0 && (ckT[p + 3] & z) === 0) {
      let v: int = ckEv(ckT[p + 1]);
      if (v > 0) ckSay(h, v, ckT[p + 2], ckT[p + 3] >> 2);
    }
    p = p + 4;
  }
}

// The diagnostics of message m on node h: at each occurrence of the bag v (at 0), at the node (1), or at the child key at is said of.
// @method
export function ckSay(h: int, v: int, at: int, m: int): void {
  if (at === 0) {
    let base: int = ckBl.length;
    ckFlat(v);
    let i: int = base;
    while (i < ckBl.length) {
      let o: int = ckBl[i];
      let f: int = ckBg[o + 3];
      let nm: int = 0 - ckBg[o];
      if (f > 0 && ckBg[f + 1] > ckBg[o + 1]) {
        // (of two places the later is the error)
        let x: int = o;
        o = f;
        f = x;
      }
      let r: int = 0 - 1;
      let re: int = 0 - 1;
      if (f > 0) {
        r = ckBg[f + 1];
        re = ckBg[f + 2];
      }
      let s: int = ckBg[o + 1];
      let se: int = ckBg[o + 2];
      ckDg.push(m, s, se, r, re, nm);
      i = i + 1;
    }
    ckBl.length = base;
    return;
  }
  let x: int = h;
  if (at > 1) {
    let i: int = ckFind(at);
    if (i >= 0) x = ckKid(h, i);
  }
  ckDg.push(m, ckOff(x), ckEnd(x), 0 - 1, 0 - 1, 0);
}

// The bags made since ckBg had n ints given back.
// @method
export function ckDrop(n: int): void {
  if (ckBg.length > n) {
    if (ckMo >= n) ckMo = 0;
    ckBg.length = n;
  }
}

// Whether child x, handed a context by feed f of a node in context c, can need it.
// @method @inline @reads
export function ckAsks(x: int, f: int, c: int): bool {
  if (x < 0) return false;
  return (ckNeed(x) & ((ckT[f] & ckCx[c + 2]) | ckT[f + 1])) !== 0;
}

// Node h in context c: its checks, and what its children get, in ckPc.
// @method
export function ckVisit(h: int, c: int): void {
  ckCc = c;
  ckPc = ckCx[c + 1];
  let arm: int = ckArm(h);
  if (arm === 0) return;
  ckBh = h;
  ckBa = arm;
  ckCr = ckRow(h);
  let bl: int = ckBg.length;
  if ((ckNeed(h) & (1 << 30)) !== 0 || (ckT[arm + 7] & ckCx[c + 2]) !== 0) {
    ckTest(h, arm);
    ckDrop(bl);
  }
  let fl: int = ckT[arm + 2];
  if ((fl & 33) === 0) return;
  let hand: int = ckPc;
  let b: int = ckSt.length;
  ckPc = 0 - 1 - b;
  let cl: int = ckCx.length;
  ckSt.push(cl, bl);
  let i: int = 0;
  if ((fl & 32) !== 0) {
    let n: int = ckKids(h);
    while (i < n) {
      ckSt.push(hand);
      i = i + 1;
    }
    let p: int = arm + 8 + (ckT[arm + 3] << 1);
    p = p + 1 + (ckT[p] << 1);
    let e: int = p + (ckT[p] << 1);
    while (p < e) {
      let q: int = ckT[p + 1];
      if (q < n) {
        let c1: int = 0;
        if (ckT[p + 2] === 0) {
          c1 = hand;
        } else if (ckAsks(ckKid(h, q), ckT[p + 2], c)) {
          c1 = ckFeed(ckT[p + 2]);
        }
        ckSt[b + 2 + q] = c1;
      }
      p = p + 2;
    }
    return;
  }
  if (ckKh !== ckBh) ckBind();
  let last: int = 0;
  let made: int = 0;
  while (i < ckNk) {
    let f: int = ckKs[i];
    let x: int = hand;
    // (key 1, the context a child is handed, is the first of its facts)
    if (ckT[f] > 0 && ckT[f + 1] === 1) {
      x = 0;
      if (ckAsks(ckKid(h, i), ckT[f + 2], c)) {
        if (ckT[f + 2] !== last) {
          last = ckT[f + 2];
          made = ckFeed(last);
        }
        x = made;
      }
    }
    ckSt.push(x);
    i = i + 1;
  }
}

// From the root, in the order of the text: every node's context and checks. word: the root's scalars.
// @method
export function ckDown(root: int, word: int): void {
  // (the text is gone through again)
  ckE0 = 0;
  ckE1 = 0;
  // (context 0: one in which nothing can hold)
  ckCx.push(0, 0, 0);
  let c0: int = ckMake(word, 0 - 1);
  ckHand(c0);
  if ((ckNeed(root) & ckCx[c0 + 2]) === 0) return;
  ckVisit(root, c0);
  let h: int = root;
  let pc: int = ckPc;
  let n: int = ckKids(h);
  let i: int = 0;
  let more: bool = true;
  while (more) {
    if (i < n) {
      let x: int = ckKid(h, i);
      if (x >= 0) {
        let c: int = pc;
        if (pc < 0) c = ckSt[1 - pc + i];
        let m: int = ckKids(x);
        if ((ckNeed(x) & ckCx[c + 2]) === 0) {
          // (nothing in it can hold here)
        } else if (m === 1 && ckKid(x, 0) < 0) {
          ckVisit(x, c);
        } else {
          ckSt.push(h, i, pc);
          ckVisit(x, c);
          h = x;
          pc = ckPc;
          n = m;
          i = 0 - 1;
        }
      }
      i = i + 1;
    } else {
      if (pc < 0) {
        // (the contexts this node made for its children, and their bags, are given back)
        let b: int = 0 - 1 - pc;
        ckCx.length = ckSt[b];
        ckDrop(ckSt[b + 1]);
        ckSt.length = b;
      }
      let t: int = ckSt.length;
      t = t - 3;
      if (t < 0) {
        more = false;
      } else {
        h = ckSt[t];
        i = ckSt[t + 1] + 1;
        pc = ckSt[t + 2];
        n = ckKids(h);
        ckSt.length = t;
      }
    }
  }
}
