interface rec_Diag { kind: int; off: int; end: int; relOff: int; relEnd: int; arg: int; }

// @macro
function diag(kind: int, off: int, end: int, relOff: int, relEnd: int, arg: int): rec_Diag {
  return $mkRec("Diag", { kind, off, end, relOff, relEnd, arg });
}

function repairDiag(toks: toks, kind: int, t: idx, arg: idx): rec_Diag {
  if (kind === DK_SKIP) {
    if (arg > 0) {
      /* Named by the first token with a width, the skip's or after it (a zero-width token has no
         text to show); with none, the tokens end there: the end-of-input wording (arg = off). */
      let i: idx = t;
      while (i < toks.length && toks[i].end <= toks[i].off) i = i + 1;
      let a: int = toks[t].off;
      if (i < toks.length) a = toks[i].end;
      return diag(kind, toks[t].off, toks[arg - 1].end, -1, -1, a);
    }
    return diag(kind, t, t, -1, -1, t);
  }
  /* A template piece's invalid escape (riTplPiece, riTpl): t is the backslash's offset. */
  if ($.cooked) {
    if (kind === DK_BADESC) return diag(kind, t, t + 1, -1, -1, arg);
  }
  return diag(kind, t, t, -1, -1, arg);
}
