// WHAT A CALL LEAVES BEHIND: beside its node, a call leaves registers the frame around it may read when it returns: whether the operand was a capped
// one, the operand's form, the commit flag. A reuse site that adopts an old row runs no call and leaves none of them, so a frame would read what
// an earlier call left. kept.ts asks what a kept thing's parse READS; this asks what is read AFTER it. Worked out from the plan: at every place that
// reads a register, no site may stand whose callee can write it with no sure write in between; planSites gives such a rule no rows, and says why.
import type { NudState, PrattRule, RdRule, RuleIR, Step } from './parser-ir.ts';

/** Each register a call can leave: `asked` here, or why a site need not leave it. */
const LEFT = {
  capped: 'asked', form: 'asked', cut: 'asked',
  tail: 'read after a NUD alone, which sets it on every way out',
  far: 'a row holds it: how far its parse looked (ext) is put to the farthest token when it is adopted',
  scratch: 'the node itself: an adoption pushes what the row holds',
} as const;
export type Left = { [R in keyof typeof LEFT]: (typeof LEFT)[R] extends 'asked' ? R : never }[keyof typeof LEFT];

type Taint = ReadonlySet<string>;
const NONE: Taint = new Set();
const both = (a: Taint, b: Taint): Taint => (b.size === 0 ? a : a.size === 0 ? b : new Set([...a, ...b]));
/** What an operator rule's arm takes from the registers after its steps (parser-ir.ts NudState: a field more is a question more). */
const ARM_READS: { [F in keyof NudState]: ((r: PrattRule, i: number) => Left | null) | null } = {
  form: (r, i) => (r.nudForm?.[i]?.k === 'unit' ? 'form' : null),
  capped: (r, i) => { const a = r.nudOrder[i]!; return (a.kind === 'bracket' && r.nudBracketCapsFromTail[a.index]) || (a.kind === 'seq' && r.nudSeqCapsFromTail[a.index]) ? 'capped' : null; },
  capKept: null, tail: null,   // (which of the two `capped` is; a constant of the arm)
};

/** The rules whose adoption would leave a register unwritten that is read behind it, each with the place that reads it. */
export function leftBySites(rules: readonly RuleIR[], lookaheads: readonly (readonly Step[])[], bodyOf: (r: PrattRule, i: number) => Step[] | null): Map<string, string> {
  const byName = new Map(rules.map((r) => [r.name, r])), bad = new Map<string, string>();
  const armsOf = (r: RuleIR): { steps: Step[]; cuts: boolean; reads: Left[]; at: string }[] => {
    if (r.kind === 'rd') return r.alts.map((steps, i) => ({ steps, cuts: false, reads: r.altForm?.[i]?.k === 'unit' ? ['form'] : [], at: `${r.name}.${r.altNames[i]}` }));
    const cut = new Set((r.nudCut ?? []).map((c) => c.arm));
    return [...r.nudOrder.flatMap((_, i) => { const steps = bodyOf(r, i); return steps === null ? [] : [{ steps, cuts: cut.has(i), at: `${r.name}.${r.nudNames[i]}`,
      reads: [...Object.values(ARM_READS).flatMap((f) => f?.(r, i) ?? []), ...(cut.has(i) ? ['cut' as const] : [])] }]; }),
    ...r.leds.map((b, i) => ({ steps: b.steps, cuts: false, reads: r.ledCapsFromTail[i] ? ['capped' as const] : [], at: `${r.name}.${r.ledNames[i]}` }))];
  };
  const arms = new Map(rules.map((r) => [r.name, armsOf(r)]));
  // Whether a rule writes the register itself, and on every way out.
  const sure = (r: RuleIR, reg: Left): boolean => (reg === 'capped' ? r.kind === 'pratt' : reg === 'form' ? r.kind === 'pratt' || (r as RdRule).altForm !== undefined : false);
  for (const reg of Object.keys(LEFT).filter((x): x is Left => LEFT[x as keyof typeof LEFT] === 'asked')) {
    // The rules a run of which can write it: those that do, a `cut` outside a commit point's arm (which puts the flag back), and their callers.
    const writes = new Set<string>(), exit = new Map<string, Taint>();
    const inSteps = (steps: readonly Step[]): boolean => steps.some((s) => (reg === 'cut' && s.t === 'cut') || ((s.t === 'rule' || s.t === 'ruleBp') && writes.has(s.name)) || (s.t === 'tok' && s.hole !== undefined && writes.has(s.hole)) || (s.t === 'look' && inSteps(lookaheads[s.id]!)) || inSteps(kids(s)));
    for (let more = true; more;) { more = false; for (const r of rules) if (!writes.has(r.name) && (sure(r, reg) || arms.get(r.name)!.some((a) => !a.cuts && inSteps(a.steps)))) { writes.add(r.name); more = true; } }
    let at = '';
    const read = (t: Taint): void => { for (const n of t) if (!bad.has(n)) bad.set(n, `leaves ${reg === 'cut' ? 'the commit flag' : `its operand's ${reg}`} to ${at}, which an adopted row would not`); };
    // The sites whose write may be the last one behind `steps`, from those before it.
    const flow = (steps: readonly Step[], t0: Taint): Taint => {
      let t = t0;
      for (const s of steps) switch (s.t) {
        case 'rule': case 'ruleBp': {
          const r = byName.get(s.name);
          if (s.t === 'rule' && s.site !== undefined) { if (writes.has(s.name)) t = both(t, new Set([s.name])); }
          else if (r !== undefined) t = sure(r, reg) ? NONE : both(t, exit.get(s.name) ?? NONE);
          if (s.acc !== undefined && reg === 'form') read(t);
          break;
        }
        case 'assignTarget': if (reg === 'form') read(t); break;
        case 'cut': if (reg === 'cut') t = NONE; break;
        case 'star': case 'sep': case 'opt': t = both(t, flow(kids(s), t)); t = both(t, flow(kids(s), t)); break;
        case 'alt': { let u = NONE; for (const b of s.branches) u = both(u, flow(b, t)); t = u; break; }
        case 'seq': case 'ctx': case 'mk': t = flow(s.steps, t); break;
        case 'lit': case 'tok': case 'altlit': case 'look': case 'ahead': case 'aheadCtx': case 'adjacent': case 'sameLine': case 'when': case 'mkTest': case 'follow': case 'recode': case 'retag': case 'passed': break;
        default: return s satisfies never;
      }
      return t;
    };
    for (let more = true; more;) {
      more = false;
      for (const r of rules) {
        if (sure(r, reg)) continue;
        let u = exit.get(r.name) ?? NONE; const k = u.size;
        for (const a of arms.get(r.name)!) { at = a.at; const t = flow(a.steps, NONE); if (!a.cuts) u = both(u, t); }
        if (u.size > k) { exit.set(r.name, u); more = true; }
      }
    }
    for (const r of rules) for (const a of arms.get(r.name)!) { at = a.at; const t = flow(a.steps, NONE); if (a.reads.includes(reg)) read(t); }
  }
  return bad;
}
const kids = (s: Step): readonly Step[] => (s.t === 'star' ? [s.step] : s.t === 'sep' ? [s.elem] : s.t === 'alt' ? s.branches.flat() : 'steps' in s ? s.steps : []);
