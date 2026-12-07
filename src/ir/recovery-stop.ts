// The STOP and SYNC sets of every repetition of a parse plan (total parsing: recovery-family.ts
// riLoop / riSepEl; parser-ir.ts recoveryTables writes them beside each REC_S_STAR / REC_S_SEP).
// A repetition whose element fails is a recovery scope: the element is repaired by its own attempts
// or skipped, and the loop goes on. It must not go on where the token belongs to what encloses the
// repetition, so each repetition has
//   stop  every token that can come after the repetition's position in a frame that encloses it,
//         in a derivation from the entry rule: what continues the frame that holds the repetition
//         (`}` after a block's statements), what continues the frames around that one, each from
//         where it stands (`catch` after a try statement's block), and what begins an element of a
//         repetition around it (`case` after the statements of a block in a switch clause; `<`
//         after an attribute list: the next child of the element's parent). It is FOLLOW(repetition)
//         joined with, for the rule that holds it and every rule that can call that one in turn,
//         what can come after the call. A `sep`'s own delimiter is in its stop set (it continues
//         the list). The end of input is in every stop set (not stored);
//   sync  FIRST(element), null when the element can match nothing: the tokens at which a skip tries
//         the element again.
// Both are sets of terminals as a FIRST signature holds them: a literal by its text, a token by its
// kind. They are static (the grammar's, not the frames open in one parse), so a stop set holds
// tokens that no frame open in THIS parse can take (a `)` among a function body's statements: some
// block somewhere stands inside parentheses): the loop then ends where a position-exact set would
// let it skip, and the enclosing scope repairs instead, as it did before repetitions were scopes.
// A token that begins the repetition's own element is usually in its stop set too (a statement
// follows a block's statements, by way of the enclosing block): the
// interpreter tells the two apart by whether the element's failed try got past its first token.
// Sets are kept per STRUCTURE (the step without its names), the union over the sites that spell the same repetition:
// the table shares one record between equal steps (a shared step's body, a group's prefix).
import { type LexIdPlan, type ParserIR, type Step, prattOpTables } from './parser-ir.ts';

export type RepSets = { stop: Set<string>; sync: Set<string> | null };
const LIT = 'L:', KND = 'K:';
export const repTermIsLit = (t: string): boolean => t.startsWith(LIT);
export const repTermText = (t: string): string => t.slice(2);

export function repetitionSets(ir: ParserIR, ids: LexIdPlan): (s: Step) => RepSets {
  const lit = (text: string): string => LIT + (ids.gtComps.includes(text) ? text[0]! : text);
  const tplKinds = ir.tpl ? [KND + '$templateMiddle', KND + '$templateTail'] : [];
  const ruleFirst = new Map<string, Set<string>>(), ruleNull = new Map<string, boolean>(), ruleFollow = new Map<string, Set<string>>();
  for (const r of ir.rules) { ruleFirst.set(r.name, new Set()); ruleNull.set(r.name, false); ruleFollow.set(r.name, new Set()); }
  let changed = true;
  const addAll = (to: Set<string>, from: Iterable<string>): void => { for (const x of from) if (!to.has(x)) { to.add(x); changed = true; } };
  // FIRST and nullability of a step, over the rules' current sets.
  const first = (s: Step): { f: Set<string>; nul: boolean } => {
    switch (s.t) {
      case 'lit': return { f: new Set([lit(s.value)]), nul: false };
      case 'tok': return { f: new Set([KND + s.name, ...(s.hole !== undefined && ir.tpl ? [KND + '$templateHead'] : [])]), nul: false };
      case 'rule': case 'ruleBp': return { f: ruleFirst.get(s.name) ?? new Set(), nul: ruleNull.get(s.name) ?? false };
      case 'star': return { f: first(s.step).f, nul: true };
      case 'sep': return { f: first(s.elem).f, nul: true };
      case 'opt': return { f: firstList(s.steps).f, nul: true };
      case 'altlit': return { f: new Set(s.opts.map((o) => lit(o.value))), nul: false };
      case 'alt': { const bs = s.branches.map(firstList); return { f: new Set(bs.flatMap((b) => [...b.f])), nul: bs.some((b) => b.nul) }; }
      case 'seq': case 'ctx': case 'mk': return firstList(s.steps);
      default: return { f: new Set(), nul: true };   // the zero-width tests
    }
  };
  const firstList = (steps: readonly Step[]): { f: Set<string>; nul: boolean } => {
    const f = new Set<string>();
    for (const s of steps) { const x = first(s); for (const t of x.f) f.add(t); if (!x.nul) return { f, nul: false }; }
    return { f, nul: true };
  };
  const opsOf = new Map<string, { pre: string[]; after: string[] }>();
  for (const r of ir.rules) {
    if (r.kind !== 'pratt') continue;
    const ops = prattOpTables(r, ids);
    opsOf.set(r.name, {
      pre: ops.pre.map((p) => lit(ids.lids[p.lid]!)),
      after: [...ops.bin.map((b) => lit(ids.lids[b.lid]!)), ...ops.post.map((p) => lit(ids.lids[p.lid]!)), ...r.leds.map((b) => lit(b.first)),
        ...r.postfixToks.map((k) => KND + k), ...(r.postfixTplHole !== undefined && ir.tpl ? [KND + '$templateHead'] : [])],
    });
  }
  while (changed) {
    changed = false;
    for (const r of ir.rules) {
      const f = ruleFirst.get(r.name)!;
      if (r.kind === 'rd') {
        for (const a of r.alts) { const x = firstList(a); addAll(f, x.f); if (x.nul && !ruleNull.get(r.name)) { ruleNull.set(r.name, true); changed = true; } }
        if (r.emptyAlt !== undefined && !ruleNull.get(r.name)) { ruleNull.set(r.name, true); changed = true; }
      } else {
        addAll(f, r.nudToks.map((k) => KND + k));
        if (r.nudTplHole !== undefined && ir.tpl) addAll(f, [KND + '$templateHead']);
        addAll(f, r.nudBrackets.map((b) => lit(b.first)));
        for (const q of r.nudSeqs) addAll(f, firstList(q).f);
        for (const c of r.nudCapped) addAll(f, firstList(c.steps).f);
        addAll(f, opsOf.get(r.name)!.pre);
      }
    }
  }
  // FOLLOW: what can come after each rule, and after each repetition (by structure).
  const sets = new Map<string, RepSets>(), keys = new WeakMap<Step, string>();
  // (stepKey without the share index: the table holds a shared step's body without it)
  const keyOf = (s: Step): string => { let k = keys.get(s); if (k === undefined) { k = JSON.stringify(s, (n, x) => (n === 'field' || n === 'branchNames' || n === 'src' || n === 'share' ? undefined : x)); keys.set(s, k); } return k; };
  // enc: what can come after the position in the frames that enclose it (below).
  const ruleEnc = new Map<string, Set<string>>(ir.rules.map((r) => [r.name, new Set<string>()]));
  const rep = (s: Step, el: Step, after: Set<string>, enc: Set<string>): void => {
    let x = sets.get(keyOf(s));
    if (!x) { const e = first(el); x = { stop: new Set(), sync: e.nul ? null : e.f }; sets.set(keyOf(s), x); changed = true; }
    addAll(x.stop, after); addAll(x.stop, enc);
  };
  const join = (a: Set<string>, b: Iterable<string>): Set<string> => new Set([...a, ...b]);
  const flow = (steps: readonly Step[], after: Set<string>, enc: Set<string>): void => {
    let a = after;
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i]!;
      visit(s, a, enc);
      const x = first(s);
      a = x.nul ? join(x.f, a) : x.f;
    }
  };
  const visit = (s: Step, after: Set<string>, enc: Set<string>): void => {
    switch (s.t) {
      case 'rule': case 'ruleBp': { const fo = ruleFollow.get(s.name); if (fo) { addAll(fo, after); addAll(ruleEnc.get(s.name)!, after); addAll(ruleEnc.get(s.name)!, enc); } return; }
      case 'tok': { const h = s.hole !== undefined ? s.hole : undefined; if (h !== undefined && ruleFollow.has(h)) { addAll(ruleFollow.get(h)!, tplKinds); addAll(ruleEnc.get(h)!, tplKinds); addAll(ruleEnc.get(h)!, after); addAll(ruleEnc.get(h)!, enc); } return; }
      case 'star': { rep(s, s.step, after, enc); const f = first(s.step).f; visit(s.step, join(f, after), join(join(enc, after), f)); return; }
      case 'sep': { const a = join(after, [lit(s.delim)]); rep(s, s.elem, a, enc); visit(s.elem, a, join(enc, a)); return; }
      case 'opt': case 'seq': case 'ctx': case 'mk': flow(s.steps, after, join(enc, after)); return;
      case 'alt': for (const b of s.branches) flow(b, after, join(enc, after)); return;
      default: return;
    }
  };
  changed = true;
  while (changed) {
    changed = false;
    for (const r of ir.rules) {
      const fo = ruleFollow.get(r.name)!, en = ruleEnc.get(r.name)!;
      if (r.kind === 'rd') { for (const a of r.alts) flow(a, fo, en); continue; }
      // A Pratt rule's operand is followed by its operators and leds, and by what follows the rule.
      addAll(fo, opsOf.get(r.name)!.after); addAll(en, fo);
      for (const h of [r.nudTplHole, r.postfixTplHole]) if (h !== undefined && ruleFollow.has(h)) { addAll(ruleFollow.get(h)!, tplKinds); addAll(ruleEnc.get(h)!, tplKinds); addAll(ruleEnc.get(h)!, en); }
      for (const b of [...r.nudBrackets, ...r.leds]) flow(b.steps, fo, en);
      for (const q of r.nudSeqs) flow(q, fo, en);
      for (const c of r.nudCapped) flow(c.steps, fo, en);
    }
  }
  return (s) => {
    const x = sets.get(keyOf(s));
    if (!x) throw new Error(`repetitionSets: a repetition of ${ir.grammarName} that no rule's steps hold (${keyOf(s).slice(0, 120)})`);
    return x;
  };
}
