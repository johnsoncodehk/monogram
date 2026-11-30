/* Rebind family in algo-TS: one template, instantiated as rbScan (native forms) and riRbScan (the
   recovery interpreter: $.held, its repair memory, held by the marks; names renamed by the generator). */
// @method
declare function rbMark(): [int, int, int, int];
// @method
declare function rbReset(p: int, s: int, c: int, e: int): void;
// @method
declare function rbPos(): int;
// @method
declare function rbTokLid(i: int): int;
// @method
declare function rbStep(led: int, k: int, d: int): bool;
// @method
declare function rbCapped(led: int, i: int, d: int): bool;
// @method
declare function enRmLen(): int;
// @method
declare function enRmCut(h: int): void;

// @method
function rbScan(led: int, sep: int, d: int): bool {
  let [m0, m1, m2, m3] = rbMark();
  if ($.held) { let mh: int = enRmLen(); }
  if (rbStep(led, 0, d)) {
    let [a0, a1, a2, a3] = rbMark();
    if ($.held) { let ah: int = enRmLen(); }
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

/* The bracket a literal id is: 1 an opener, -1 a closer, 0 neither (rebindBrackets). */
function rbBracket(l: int): int {
  if ($anyEq(l, $.opens)) return 1;
  if ($anyEq(l, $.closes)) return -1;
  return 0;
}
