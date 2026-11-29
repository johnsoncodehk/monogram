// The recovered-tree contract (recovery-1/DESIGN.md section 1), checked on one parseTotal outcome of
// a rejected input, and its measurements. Used by the recovery class (test/portable-recovery.ts).
//   P1 a root; P4 lossless: leaves in order, non-overlapping, each a token (or the tokens of a composed
//   operator), every non-punctuation
//   token a leaf (the CST keeps no punctuation leaf outside an `$error`); a `$missing` is zero-width
//   with no children; a node's span is its children's; P5 one diagnostic per repair node, in tree
//   order, at its span (`expected …` for a `$missing`, `unexpected …` for an `$error`);
//   P10 repair validity: each `$missing` replaced by its literal (or a sample token of its kind)
//   at its offset (the start of the token after it), each `$error` span blanked (its white space kept, so no
//   token's line-break flag moves), the strict parser accepts the text.
export type Tok = { off: number; end: number; kind: string; text: string };
/** The P10 substitute of a missing operand (`expected <Rule>`, a Pratt rule's NUD repair), added to
 *  `samples` (a sample token per kind) by rule name: a minimal operand of the rule, the grammar's
 *  identifier token (ParserIR.identToken: every operand rule of the ECMAScript grammars admits a
 *  name: a reference, a type reference) when the lists hold a sample of it, else the rule's first
 *  NUD token arm (`nudToks`) that has one. */
export function withOperandSamples(ir: { identToken: string | null; rules: { kind: string; name: string; nudToks?: string[] }[] }, samples: Map<string, string>): Map<string, string> {
  const out = new Map(samples);
  for (const r of ir.rules) {
    if (r.kind !== 'pratt' || out.has(r.name)) continue;
    const k = [ir.identToken, ...(r.nudToks ?? [])].find((x) => x !== null && samples.has(x));
    if (k) out.set(r.name, samples.get(k)!);
  }
  return out;
}
type Node = { rule?: string; tokenType?: string; children?: Node[]; offset: number; end: number };
export type ContractRow = {
  missing: number; errors: number; fallbacks: number; errSpans: number[]; errShare: number[]; attempts: number; steps: number; strictSteps: number;
  p10: 'missing-only' | 'with-error' | 'unchecked'; p10ok: boolean;
  // A mutant's (`damage`; absent: its original is unknown).
  errTokens?: number; stable?: boolean;
};
const at = (src: string) => JSON.stringify(src.length > 90 ? src.slice(0, 90) + '…' : src);

export function checkContract(src: string, toks: Tok[], root: Node | null, errors: [number, number, string][], steps: number, attempts: number, strictSteps: number,
  samples: Map<string, string>, accepts: (s: string) => boolean, bad: string[], p10Gate: (k: ContractRow['p10']) => boolean = () => true): ContractRow | null {
  if (root === null) { bad.push(`P1: no root — ${at(src)}`); return null; }
  const leaves: Node[] = [], reps: Node[] = [];
  const walk = (x: Node): void => {
    if (x.tokenType !== undefined) { leaves.push(x); return; }
    const ks = x.children ?? [];
    if (x.rule === '$missing' || x.rule === '$error') reps.push(x);
    if (x.rule === '$missing' && (ks.length !== 0 || x.offset !== x.end)) bad.push(`P4: a $missing with children or a width — ${at(src)}`);
    if (ks.length && (x.offset !== ks[0]!.offset || x.end !== ks[ks.length - 1]!.end)) bad.push(`P4: ${x.rule}'s span [${x.offset}, ${x.end}) is not its children's — ${at(src)}`);
    ks.forEach(walk);
  };
  walk(root);
  // A leaf is a token, or the adjacent tokens a composed operator spans (`>>>` read from three '>').
  const starts = new Set(toks.map((t) => t.off)), ends = new Set(toks.map((t) => t.end));
  let last = -1;
  for (const l of leaves) {
    if (!starts.has(l.offset) || !ends.has(l.end)) { bad.push(`P4: a leaf [${l.offset}, ${l.end}) is no token — ${at(src)}`); break; }
    if (l.offset < last) { bad.push(`P4: leaves out of order at ${l.offset} — ${at(src)}`); break; }
    last = l.end;
  }
  const covered = (t: Tok) => leaves.some((l) => l.offset <= t.off && t.end <= l.end);
  const lost = toks.filter((t) => t.kind !== '' && !covered(t));
  if (lost.length) bad.push(`P4: token ${JSON.stringify(lost[0]!.text)} at ${lost[0]!.off} is no leaf — ${at(src)}`);
  // P5
  if (reps.length !== errors.length) bad.push(`P5: ${reps.length} repair nodes, ${errors.length} diagnostics — ${at(src)}`);
  else reps.forEach((r, i) => {
    const [o, e, msg] = errors[i]!;
    const want = r.rule === '$missing' ? 'expected ' : 'unexpected ';
    if (o !== r.offset || e !== r.end || !msg.startsWith(want)) bad.push(`P5: ${r.rule} [${r.offset}, ${r.end}) has the diagnostic ${JSON.stringify(errors[i])} — ${at(src)}`);
  });
  // P10
  let text = src, checkable = true;
  const nMiss = reps.filter((r) => r.rule === '$missing').length;
  for (let i = reps.length - 1; i >= 0; i--) {
    const r = reps[i]!;
    if (r.rule === '$error') { text = text.slice(0, r.offset) + text.slice(r.offset, r.end).replace(/\S/g, ' ') + text.slice(r.end); continue; }
    const msg = errors[i]?.[2] ?? '';
    const lit = /^expected '([\s\S]*)'$/.exec(msg);
    const kind = lit ? undefined : /^expected (\S+)$/.exec(msg)?.[1];
    const ins = lit ? lit[1]! : kind !== undefined ? samples.get(kind) : undefined;
    if (ins === undefined) { checkable = false; break; }
    // At the node's offset, the start of the token it precedes. The parse never reads a supplied
    // token's line-break flag, only the real tokens': a line break between the token before and
    // the one after is kept on both sides of the supplied token (`( { *g()⏎h() {} })`: the body-less
    // `*g()` ends at the break, then the supplied ','; `{ x⏎++⏎break }`: the supplied operand of `++`,
    // then `break` on its own line).
    const prev = toks.filter((t) => t.end <= r.offset).pop();
    const nl = /[\n\r\u2028\u2029]/.test(src.slice(prev ? prev.end : 0, r.offset)) ? '\n' : ' ';
    text = `${text.slice(0, r.offset)} ${ins}${nl}${text.slice(r.offset)}`;
  }
  const p10: ContractRow['p10'] = !checkable ? 'unchecked' : nMiss === reps.length ? 'missing-only' : 'with-error';
  const p10ok = checkable && accepts(text);
  if (checkable && !p10ok && p10Gate(p10)) bad.push(`P10: the repaired text is rejected: ${at(text)} — ${at(src)}`);
  // The totality fallback's `$error` nodes are top-level entries (children of the root); a skip
  // inside an entry is a local repair. The measurements are the fallback's.
  const errs = (root.children ?? []).filter((r) => r.rule === '$error');
  const span = (r: Node) => toks.filter((t) => t.off >= r.offset && t.end <= r.end).length;
  return {
    missing: nMiss, errors: reps.length - nMiss, fallbacks: errs.length, errSpans: errs.map(span), errShare: errs.map((r) => span(r) / Math.max(1, toks.length)),
    attempts, steps, strictSteps, p10, p10ok,
  };
}

/** A mutant's DAMAGE and STABILITY (test/mutation-corpus.ts Mutant: the edit at [at, at + ins) of
 *  the mutant, whose original text parsed to `orig`): `errTokens`, the tokens inside `$error`
 *  nodes (every one, not only the root's); `stable`, whether the tree outside the damaged region
 *  is the original's. The damaged region is the edit's span widened to cover every `$missing` and
 *  `$error` node; in each tree (the original's region: the same, its end shifted by the edit) what
 *  lies inside it is cut out (a leaf or node within it; a zero-width one at its edge too), and the
 *  top-level entries (the root's children) left wholly before it, and those wholly after it
 *  (offsets shifted by the edit), are the original's, in order, node kinds and leaves alike.
 *  Both trees must hold EVERY token as a leaf, punctuation included (FULL_BUILDER in
 *  test/portable-harness.ts): an entry's extent is then its own tokens, as the parse attributed
 *  them; the default CST keeps no punctuation leaf, so a statement's ';' or a leading '(' would
 *  belong to no entry and an entry's extent would be a guess. */
export function damage(root: Node, orig: Node, toks: Tok[], at: number, del: number, delta: number): { errTokens: number; stable: boolean } {
  // The edit: the original's [at, at + del) is the mutant's [at, at + del + delta) (an insertion's
  // trailing space included), widened over a mutant token it touches (a deletion that joins two
  // tokens, a literal glued to its neighbour: `b;` -> `bdebugger`).
  let lo = at, hi = at + del + delta;
  const end = hi;
  for (const t of toks) if (t.off < end && t.end > at) lo = Math.min(lo, t.off), hi = Math.max(hi, t.end);
  const errs: Node[] = [];
  const walk = (x: Node): void => {
    if (x.rule === '$missing' || x.rule === '$error') { lo = Math.min(lo, x.offset); hi = Math.max(hi, x.end); if (x.rule === '$error') errs.push(x); }
    (x.children ?? []).forEach(walk);
  };
  walk(root);
  const errTokens = toks.filter((t) => errs.some((e) => e.offset <= t.off && t.end <= e.end)).length;
  // A tree with what lies inside [l, h] cut out (null: nothing is left of it), each run of cut
  // children marked `·` where `mark`: so a node that held region content (a tag's `a?.`, a
  // `try … finally` head) is not taken for one that did not. A node's span is its children's (P4),
  // so it is recomputed from what is left; a childless one keeps its own.
  type Cut = { s: string; off: number; end: number };
  const inside = (x: Node, l: number, h: number) => l <= x.offset && x.end <= h;
  const cut = (x: Node, l: number, h: number, d: number, mark: boolean): Cut | null => {
    if (inside(x, l, h)) return null;
    if (!x.children?.length) return { s: `${x.rule ?? x.tokenType}@${x.offset - d}-${x.end - d}`, off: x.offset, end: x.end };
    const ss: string[] = [], ks: Cut[] = [];
    for (const y of x.children) {
      const c = cut(y, l, h, d, mark);
      if (c) ks.push(c), ss.push(c.s);
      else if (mark && ss[ss.length - 1] !== '·') ss.push('·');
    }
    return ks.length ? { s: `${x.rule}(${ss.join(',')})`, off: ks[0]!.off, end: ks[ks.length - 1]!.end } : null;
  };
  // The marks are compared where the original's region holds something (a token or a zero-width
  // node): the repair's content must stand where the original's did. Where it holds nothing (an
  // insertion), the original has no position to compare the repair's content with.
  const holds = (x: Node, l: number, h: number): boolean => inside(x, l, h) || (x.children ?? []).some((y) => holds(y, l, h));
  const mark = (orig.children ?? []).some((x) => holds(x, lo, hi - delta));
  const side = (n: Node, l: number, h: number, d: number, keep: (y: Cut) => boolean): string =>
    (n.children ?? []).map((x) => cut(x, l, h, d, mark)).filter((y): y is Cut => y !== null && keep(y)).map((y) => y.s).join(';');
  const stable = side(root, lo, hi, 0, (y) => y.end <= lo) === side(orig, lo, hi - delta, 0, (y) => y.end <= lo)
    && side(root, lo, hi, delta, (y) => y.off >= hi) === side(orig, lo, hi - delta, 0, (y) => y.off >= hi - delta);
  return { errTokens, stable };
}
/** damage's precondition: the every-token tree is the default CST's (the same nodes, the same
 *  leaves) with the punctuation leaves added. The default keeps a `$punct` leaf only inside an
 *  `$error`, and a node's span there is its first and last leaf's, so node spans are not compared. */
export function sameTreeWithPunct(def: Node, full: Node): boolean {
  const bare = (x: Node, inErr: boolean): string => {
    if (x.children === undefined) return `${x.tokenType}@${x.offset}-${x.end}`;
    const err = inErr || x.rule === '$error';
    return `${x.rule}(${x.children.filter((y) => err || y.tokenType !== '$punct').map((y) => bare(y, err)).join(',')})`;
  };
  return bare(def, false) === bare(full, false);
}

const q = (xs: number[], p: number): number => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };
const mpm = (xs: number[], f = (x: number) => String(x)) => `median ${f(q(xs, 0.5))}, p90 ${f(q(xs, 0.9))}, max ${f(q(xs, 1))}`;
/** The measurements over the rejected inputs (the coordinator's (a)-(c)). */
export function summarize(label: string, rows: (ContractRow | null)[]): string {
  const rs = rows.filter((r): r is ContractRow => r !== null);
  const fb = rs.filter((r) => r.fallbacks > 0).length;
  const spans = rs.flatMap((r) => r.errSpans), shares = rs.flatMap((r) => r.errShare);
  const pct = (a: number, b: number) => `${(100 * a / Math.max(1, b)).toFixed(1)}%`;
  const dm = rs.filter((r) => r.stable !== undefined);
  const mo = rs.filter((r) => r.p10 === 'missing-only'), we = rs.filter((r) => r.p10 === 'with-error'), un = rs.filter((r) => r.p10 === 'unchecked');
  return [
    `${label}: ${rs.length} rejected inputs recovered; repairs: $missing ${rs.reduce((s, r) => s + r.missing, 0)}, $error ${rs.reduce((s, r) => s + r.errors, 0)} (of them the fallback's ${spans.length})`,
    `  the fallback on ${fb} (${pct(fb, rs.length)}); its $error spans in tokens ${mpm(spans)}; as a share of the input's tokens ${mpm(shares, (x) => pct(x, 1))}`,
    `  attempts per input ${mpm(rs.map((r) => r.attempts))}; recovered / strict interpreted steps ${mpm(rs.map((r) => r.steps / Math.max(1, r.strictSteps)), (x) => x.toFixed(2))}`,
    `  damage: more than N tokens inside \$error nodes on ${[1, 3, 5].map((k) => `${pct(dm.filter((r) => r.errTokens! > k).length, dm.length)} (N = ${k})`).join(', ')}; stable outside the damaged region on ${pct(dm.filter((r) => r.stable).length, dm.length)} (of ${dm.length} with their original)`,
    `  P10 checkable on ${mo.length + we.length} (${pct(mo.length + we.length, rs.length)}): $missing only ${mo.length} (holds ${mo.filter((r) => r.p10ok).length}), with $error ${we.length} (holds ${we.filter((r) => r.p10ok).length}); unchecked ${un.length}`,
  ].join('\n');
}
