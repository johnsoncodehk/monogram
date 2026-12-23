/* Arena family (algo-TS: the subset is described in src/algo-ts.ts): the reclaim of a document's arena
   (Go and Rust: the nodes and their kid lists, which an edit that adopts only appends to), authored once
   and printed over each target's arena. Compiled by `npm run gen` into arena.algo.gen.ts;
   arena-family.ts instantiates it.

   When the reclaim rule fires (`shouldReclaim`, src/targets/target-go.ts), the live tree is slid down to
   the front of the arena in place, its ids kept in order, and the document's row table and root follow:
   the edit then adopts from the compacted tree as from any other, where it used to parse afresh.
   Two facts of the arena make one pass enough: a node's children are made before it (a kid's id is below
   its parent's), and a node's kid range is appended just before the node (kid ranges ascend with the node
   id). The live nodes are found by one pass down from the root, the slide is one pass up.

   Boundary: the arena (its lists, a node's kid range, the move of a node), the forwarding list (an int
   per node, made for the pass and dropped after it), the document's old rows, and a loud stop when a fact
   above does not hold, are each target's externs. */
import { type bool, type int } from './algo-ts-prelude.ts';

/* Generation-time input. `voids`: a node without a token can be a child (ParserIR.voids: a rule other than the entry
   matches nothing; or a recovering parse, which puts one where a piece is missing). */
declare const $: { voids: bool };

/* The arena: node i's kid range, kid slot s read and written, kids [from, from + n)
   copied down to `to` (to <= from), node `from` moved to id `to` with its kid range starting at ks, and
   the lists cut to n nodes and k kid slots (the reclaim rule's counts and baseline become theirs). */
// @method @reads
export declare function arKidStart(i: int): int;
// @method @reads
export declare function arKidCount(i: int): int;
// @method @reads
export declare function arKid(s: int): int;
// @method
export declare function arKidSet(s: int, x: int): void;
// @method
export declare function arKidsDown(from: int, to: int, n: int): void;
// @method
export declare function arMove(from: int, to: int, ks: int): void;
// @method
export declare function arCut(n: int, k: int): void;
/* The tokens node i covers, [first, end), whether its last leaf is a node without a token (Node's void), and the
   offsets token t begins and ends at. */
// @method @reads
export declare function arTokStart(i: int): int;
// @method @reads
export declare function arTokEnd(i: int): int;
// @method @reads
export declare function arVoid(i: int): bool;
/* Records whether the arena may hold such a node below its root. */
// @method
export declare function arVoidsSet(on: bool): void;
// @method @reads
export declare function arTokOff(t: int): int;
// @method @reads
export declare function arTokStop(t: int): int;
/* The forwarding list: n zeros made; entry i read and written (0: not in the tree; else the new id + 1,
   or 1 while the node is found and not yet moved). arCut drops it. */
// @method
export declare function fwdOpen(n: int): void;
// @method @reads
export declare function fwdAt(i: int): int;
// @method
export declare function fwdSet(i: int, x: int): void;
/* The document's rows before the edit: their count, row r's kind (1: one handle), its handle read and written. A
   one-handle row's handle is a node or a leaf (below 0, as in a kid list: an entry group's slot row, or a one-slot
   iteration, whose iteration left a token): a leaf names a token, which the compaction does not move. */
// @method @reads
export declare function rowCount(): int;
// @method @reads
export declare function rowKind(r: int): int;
// @method @reads
export declare function rowNode(r: int): int;
// @method
export declare function rowNodeSet(r: int, x: int): void;
/* A stop (a panic) when ok does not hold: an arena whose facts above are broken would lose a node. */
// @method
export declare function arCheck(ok: bool, what: int): void;

/* Where node i begins and ends. A node says which tokens it covers, not its offsets: they are its first token's and its
   last token's. A node without a child covers no token; its kid range is empty, so the range's start says its place in
   the text. A node whose last leaf is such a node ends at that place, and one that covers no token at all begins at its
   first leaf's. */
// @method @reads
export function arSpan(i: int): [int, int] {
  if (arKidCount(i) === 0) return [arKidStart(i), arKidStart(i)];
  if ($.voids) {
    if (arVoid(i)) {
      let z: int = i;
      while (arKidCount(z) > 0) z = arKid(arKidStart(z) + arKidCount(z) - 1);
      if (arTokStart(i) < arTokEnd(i)) return [arTokOff(arTokStart(i)), arKidStart(z)];
      let y: int = i;
      while (arKidCount(y) > 0) y = arKid(arKidStart(y));
      return [arKidStart(y), arKidStart(z)];
    }
  }
  return [arTokOff(arTokStart(i)), arTokStop(arTokEnd(i) - 1)];
}

// The tree at root slid to the front of the arena, the rows' nodes moved with it: the root's new id.
// @method @cold
export function arCompact(root: int): int {
  fwdOpen(root + 1);
  if ($.voids) arVoidsSet(false);
  fwdSet(root, 1);
  // (down from the root: a node is found before its kids are read; nothing above the root is in the tree)
  let i: int = root;
  while (i >= 0) {
    if (fwdAt(i) !== 0) {
      let s: int = arKidStart(i);
      let e: int = s + arKidCount(i);
      while (s < e) {
        let c: int = arKid(s);
        if (c >= 0) {
          arCheck(c < i, 1);
          fwdSet(c, 1);
        }
        s = s + 1;
      }
    }
    i = i - 1;
  }
  // (up: each node found moves to the next id, its kid range to the next slots, its kids to their new ids)
  let j: int = 0;
  let k: int = 0;
  i = 0;
  while (i <= root) {
    if (fwdAt(i) !== 0) {
      let s: int = arKidStart(i);
      let n: int = arKidCount(i);
      if (n === 0) {
        // (its range's start is its place in the text)
        arMove(i, j, s);
        if ($.voids) {
          if (i < root) arVoidsSet(true);
        }
      } else {
        arCheck(k <= s, 2);
        arKidsDown(s, k, n);
        let q: int = k;
        while (q < k + n) {
          let c: int = arKid(q);
          if (c >= 0) arKidSet(q, fwdAt(c) - 1);
          q = q + 1;
        }
        arMove(i, j, k);
      }
      j = j + 1;
      fwdSet(i, j);
      k = k + n;
    }
    i = i + 1;
  }
  let r: int = 0;
  let rows: int = rowCount();
  while (r < rows) {
    // (a leaf handle, below 0 as in a kid list, names a token: not moved)
    if (rowKind(r) === 1) {
      let h: int = rowNode(r);
      if (h >= 0) {
        arCheck(h <= root && fwdAt(h) !== 0, 3);
        rowNodeSet(r, fwdAt(h) - 1);
      }
    }
    r = r + 1;
  }
  let nr: int = fwdAt(root) - 1;
  arCut(j, k);
  return nr;
}

/* ── The tree walks (Go and Rust): the reclaim rule's counts, the move of an adopted subtree, the JSON dump.
   A tree is as deep as its text makes it (`1+1+…+1` is a left-nested chain built by a loop), so no walk recurses on
   the native stack: each is a loop that holds the kid range it is in (s, e) in locals and pushes it on an explicit
   stack only when it enters a kid with kids of its own while kids remain after it (the dump also pushes the node it
   will close, always), so the stack holds at most two (three) ints per level of the tree. The stack is the
   target's, its top a local of the walk (t): a walk starts at the stack's length (wkLen), writes and reads its
   slots at t (wkPut / wkPut2 / wkAt: the stack's length is not stored per push or pop) and gives the stack back at
   that length (wkCut), so it runs on top of a stack in use (a caller's parse scratch) and reuses its memory.
   Every walk is two loops: the inner one goes along a kid range and steps down into a kid with kids without leaving
   it; the outer one only takes a pushed range back. So a visited node costs one pass of the inner loop. */
// @method @reads
export declare function wkLen(): int;
// (x at slot t, the stack grown when it has no slot t)
// @method
export declare function wkPut(t: int, x: int): void;
// (x at slot t and y at t + 1: a kid range, one capacity test)
// @method
export declare function wkPut2(t: int, x: int, y: int): void;
// @method @reads
export declare function wkAt(t: int): int;
// (the stack's length back to base, as the walk found it)
// @method
export declare function wkCut(base: int): void;
/* The reclaim rule's marks: node i marked (an old node the new tree holds), and whether it is. */
// @method
export declare function lvMark(i: int): void;
// @method @reads
export declare function lvMarked(i: int): bool;
/* The move of an adopted subtree: node i's tokens moved by tokDelta (its first kid slot and their count: one read
   of the node for all of it), and a leaf handle's token moved (the handle it becomes). */
// @method
export declare function arShiftNode(i: int, tokDelta: int): [int, int];
// (node i without a child: its place in the text moved by the bytes the edit put before it)
// @method
export declare function arShiftPlace(i: int): void;
/* Whether a place can have to move: there are such bytes, and the arena may hold a node without a child (one was
   made since it was emptied or compacted) below its root. */
// @method @reads
export declare function arPlaces(): bool;
// @method @reads
export declare function arShiftLeaf(h: int, tokDelta: int): int;
/* The JSON dump's text: a node opened (its rule and the children's `[`), a leaf, the comma between two
   children, a node closed (`]` and its span). */
// @method
export declare function jsOpen(i: int): void;
// @method
export declare function jsLeaf(h: int): void;
// @method
export declare function jsComma(): void;
// @method
export declare function jsClose(i: int): void;

// The nodes and kid slots of the tree under root, its nodes below nb not entered but marked (nb 0: the whole tree).
// @method
export function arLive(root: int, nb: int): [int, int] {
  let n: int = 1;
  let k: int = arKidCount(root);
  let base: int = wkLen();
  let t: int = base;
  let s: int = arKidStart(root);
  let e: int = s + k;
  while (true) {
    while (s < e) {
      let c: int = arKid(s);
      s = s + 1;
      if (c >= 0) {
        if (c < nb) {
          lvMark(c);
        } else {
          let m: int = arKidCount(c);
          n = n + 1;
          k = k + m;
          if (m > 0) {
            if (s < e) {
              wkPut2(t, s, e);
              t = t + 2;
            }
            s = arKidStart(c);
            e = s + m;
          }
        }
      }
    }
    if (t === base) {
      wkCut(base);
      return [n, k];
    }
    t = t - 2;
    s = wkAt(t);
    e = wkAt(t + 1);
  }
}

// The nodes and kid slots of the tree under root outside its marked nodes.
// @method
export function arLiveOld(root: int): [int, int] {
  if (lvMarked(root)) return [0, 0];
  let n: int = 1;
  let k: int = arKidCount(root);
  let base: int = wkLen();
  let t: int = base;
  let s: int = arKidStart(root);
  let e: int = s + k;
  while (true) {
    while (s < e) {
      let c: int = arKid(s);
      s = s + 1;
      if (c >= 0 && !lvMarked(c)) {
        let m: int = arKidCount(c);
        n = n + 1;
        k = k + m;
        if (m > 0) {
          if (s < e) {
            wkPut2(t, s, e);
            t = t + 2;
          }
          s = arKidStart(c);
          e = s + m;
        }
      }
    }
    if (t === base) {
      wkCut(base);
      return [n, k];
    }
    t = t - 2;
    s = wkAt(t);
    e = wkAt(t + 1);
  }
}

/* (the walk is a function of its own: with it in the loop over the adopted rows, a key in a broken HTML text took
   3 % more instructions in Rust) */
// The subtree at h moved, in place: its handle (a leaf's is a new one).
// @inline @method
export function arShift(h: int, tokDelta: int): int {
  if (h < 0) return arShiftLeaf(h, tokDelta);
  /* (a tree says offsets only at its nodes that cover no token: without those, nothing moves with the bytes alone) */
  if ($.voids) {
    if (tokDelta === 0 && !arPlaces()) return h;
  } else {
    if (tokDelta === 0) return h;
  }
  arShiftWalk(h, tokDelta);
  return h;
}
// @cold @method
export function arShiftWalk(h: int, tokDelta: int): void {
  let [s, k] = arShiftNode(h, tokDelta);
  if ($.voids) {
    if (k === 0) arShiftPlace(h);
  }
  let base: int = wkLen();
  let t: int = base;
  let e: int = s + k;
  while (true) {
    while (s < e) {
      let c: int = arKid(s);
      s = s + 1;
      if (c < 0) {
        arKidSet(s - 1, arShiftLeaf(c, tokDelta));
      } else {
        let [cs, m] = arShiftNode(c, tokDelta);
        if ($.voids) {
          if (m === 0) arShiftPlace(c);
        }
        if (m > 0) {
          if (s < e) {
            wkPut2(t, s, e);
            t = t + 2;
          }
          s = cs;
          e = cs + m;
        }
      }
    }
    if (t === base) {
      wkCut(base);
      return;
    }
    t = t - 2;
    s = wkAt(t);
    e = wkAt(t + 1);
  }
}

// The tree under root as JSON, in pre-order. A builder that drops tokens may keep one leaf of a whole text: root is it.
// @method @cold
export function arJson(root: int): void {
  if (root < 0) {
    jsLeaf(root);
    return;
  }
  jsOpen(root);
  let base: int = wkLen();
  let t: int = base;
  let x: int = root;
  let s: int = arKidStart(root);
  let e: int = s + arKidCount(root);
  let open: bool = true;
  while (open) {
    if (s < e) {
      if (s > arKidStart(x)) jsComma();
      let c: int = arKid(s);
      s = s + 1;
      if (c < 0) {
        jsLeaf(c);
      } else {
        jsOpen(c);
        wkPut2(t, s, e);
        wkPut(t + 2, x);
        t = t + 3;
        x = c;
        s = arKidStart(c);
        e = s + arKidCount(c);
      }
    } else {
      jsClose(x);
      if (t === base) {
        open = false;
      } else {
        t = t - 3;
        s = wkAt(t);
        e = wkAt(t + 1);
        x = wkAt(t + 2);
      }
    }
  }
  wkCut(base);
}
