// KEPT CALLS (candmemo.algo.ts): in which grammars the engine keeps what its calls came to, and where it asks how much it read again.
//
// WHAT IS KEPT: the outcome, a match with its node or a failure, of every COUNTED call (parser-ir.ts DepthPlan). Every cycle of rule calls
// passes a counted one, so what lies between two of them is bounded by the grammar, and with their outcomes kept no nesting doubles the work.
//
// WHERE NOT AT ALL (planKeptCalls null, nothing printed): where no counted call can come twice at one token. It comes twice where a reading that
// holds one is given up and another that holds one begins at the same token: two candidates of a longest match, two branches of a choice, a body
// that is repeated or optional and what follows it, two arms of an operator rule, a led and another reader of its token, a lookahead. And the reading given
// up must lead back to that place: where the place cannot stand inside itself, a text is read twice there and no more. Asked by first tokens alone: a grammar whose guards tell two readings apart by a later token counts as one that reads twice, which costs its parser some bytes.
import { callOf, KEPT, unheld, type Keep, type Kept } from './kept.ts';
import { followOf, nudBody, OP_ROW, prattTakesBp, ruleBodies, stepKids, stepsAfter, type FirstFacts, type FirstSig, type ParserIR, type PrattRule, type RuleIR, type Step } from './parser-ir.ts';
import type { Reads } from './reads.ts';

type Plan = Pick<ParserIR, 'rules' | 'lookaheads' | 'tokenSets' | 'assignTargets'>;
/** What holds a counted call, its own or one of a rule it calls. */
export type Counted = { rules: ReadonlySet<string>; list(steps: readonly Step[]): boolean; back(rule: string, steps: readonly Step[]): boolean };
export function countedIn(ir: Plan): Counted {
  const rules = new Set<string>(), looks = new Set<number>();
  const holds = (s: Step): boolean => ('lv' in s && s.lv === true) || ((s.t === 'rule' || s.t === 'ruleBp') && rules.has(s.name)) || (s.t === 'tok' && s.hole !== undefined && rules.has(s.hole))
    || (s.t === 'look' && looks.has(s.id)) || stepKids(s).some(holds);
  const own = (r: RuleIR): boolean => (r.kind === 'pratt' && (Object.values(r.lv ?? {}).some(Boolean) || [r.nudTplHole, r.postfixTplHole].some((h) => h !== undefined && rules.has(h)))) || ruleBodies(r).some((b) => b.some(holds));
  for (let more = true; more;) {
    more = false;
    for (const r of ir.rules) if (!rules.has(r.name) && own(r)) { rules.add(r.name); more = true; }
    ir.lookaheads.forEach((b, id) => { if (!looks.has(id) && b.some(holds)) { looks.add(id); more = true; } });
  }
  // The rules a rule or a step calls, itself or through others.
  const calls = (s: Step, into: Set<string>): Set<string> => { if (s.t === 'rule' || s.t === 'ruleBp') into.add(s.name); if (s.t === 'tok' && s.hole !== undefined) into.add(s.hole); if (s.t === 'look') ir.lookaheads[s.id]!.forEach((x) => calls(x, into)); stepKids(s).forEach((x) => calls(x, into)); return into; };
  const from = new Map(ir.rules.map((r) => { const e = new Set<string>(r.kind === 'pratt' ? [r.name, r.nudTplHole ?? r.name, r.postfixTplHole ?? r.name] : []); for (const b of ruleBodies(r)) b.forEach((s) => calls(s, e)); return [r.name, e]; }));
  for (let more = true; more;) { more = false; for (const e of from.values()) for (const n of [...e]) for (const m of from.get(n) ?? []) if (!e.has(m)) { e.add(m); more = true; } }
  const list = (steps: readonly Step[]): boolean => steps.some(holds);
  return { rules, list, back: (rule, steps) => list(steps) && steps.some((s) => [...calls(s, new Set())].some((n) => n === rule || from.get(n)?.has(rule))) };
}

const arms = (r: PrattRule, F: FirstFacts): { steps: readonly Step[]; first: FirstSig }[] => r.nudOrder.map((a) => {
  if (a.kind === 'prefix') return { steps: [{ t: 'ruleBp', name: r.name, bp: 0, ...(r.lv?.prefix ? { lv: true } : {}) }], first: { lits: r.prefix.map((p) => p.op), toks: [] } };
  if (a.kind === 'tok') return { steps: [{ t: 'tok', name: r.nudToks[a.index]!, ...(r.nudTplHole === undefined ? {} : { hole: r.nudTplHole }) }], first: { lits: [], toks: [r.nudToks[a.index]!] } };
  const steps = nudBody(r, a);
  return { steps, first: F.first(steps) };
});

/** Why a counted call can come twice at one token (the first place found), or null. */
export function readsTwice(ir: Plan, F: FirstFacts): string | null {
  const C = countedIn(ir), follow = followOf(ir.rules, F, stepsAfter);
  const alike = (x: FirstSig, y: FirstSig): boolean => !F.apart(x, y);
  // Whether a counted call can come behind `steps` in rule `owner`, from the first token of `body` on: in the steps, or past them where they can be empty.
  const goesOn = (owner: string, body: readonly Step[], rest: readonly Step[]): boolean => (C.list(rest) && alike(F.first([...body]), F.first([...rest]))) || (F.nullable([...rest]) && alike(F.first([...body]), follow.get(owner) ?? null));
  // The rules behind whose end a counted call can come.
  const behind = new Set<string>(), ends: [string, string][] = [];
  const tails = (owner: string, steps: readonly Step[], tail: readonly Step[]): void => steps.forEach((s, i) => {
    const rest = [...steps.slice(i + 1), ...tail];
    if (s.t === 'rule' || s.t === 'ruleBp') { if (C.list(rest)) behind.add(s.name); if (F.nullable(rest)) ends.push([s.name, owner]); }
    if (s.t === 'alt') s.branches.forEach((b) => tails(owner, b, rest)); else tails(owner, stepKids(s), stepsAfter(s, rest));
  });
  for (const r of ir.rules) for (const b of ruleBodies(r)) tails(r.name, b, []);
  for (let more = true; more;) { more = false; for (const [a, b] of ends) if (behind.has(b) && !behind.has(a)) { behind.add(a); more = true; } }
  // What is left to read, step by step (null in the place of a step: inside a rule, whatever it holds).
  type Left = { s: Step | null; then: Left; key: string } | null;
  const ids = new Map<Step, number>(), id = (s: Step): number => { let n = ids.get(s); if (n === undefined) ids.set(s, n = ids.size); return n; };
  const left = (steps: readonly Step[], then: Left): Left => steps.reduceRight<Left>((t, s) => ({ s, then: t, key: `${id(s)} ${t?.key ?? ''}` }), then);
  const steps = (l: Left): Step[] => (l === null || l.s === null ? [] : [l.s, ...steps(l.then)]);
  // The ways on: a token, a rule (`to`: behind it, `in`: inside it), or the end (null). `not`: the literals a test before it refuses (reserved words).
  type Way = { sig: FirstSig; to: Left; rule?: string; in?: Left; not?: readonly string[] } | null;
  const refused = (a: NonNullable<Way>, b: NonNullable<Way>): boolean => b.not !== undefined && a.sig !== null && a.sig.toks.length === 0 && a.sig.lits.every((l) => b.not!.includes(l));
  const ways = (l: Left, on: readonly string[] = []): Way[] => {
    if (l === null) return [null];
    if (on.includes(l.key)) return [];   // (a repetition's body that read nothing)
    const { s, then } = l, go = (to: Left): Way[] => ways(to, [...on, l.key]);
    if (s === null) return [{ sig: null, to: l }, ...go(then)];
    switch (s.t) {
      case 'lit': case 'altlit': return [{ sig: F.first([s]), to: then }];
      case 'tok': return s.hole === undefined ? [{ sig: F.first([s]), to: then }] : [{ sig: F.first([s]), to: then, in: { s: null, then, key: `? ${then?.key ?? ''}` } }];
      case 'rule': case 'ruleBp': return [{ sig: F.first([s]), to: then, rule: s.name, in: { s: null, then, key: `? ${then?.key ?? ''}` } }, ...(F.nullable([s]) ? ways(then) : [])];
      case 'opt': return [...go(left(s.steps, then)), ...go(then)];
      case 'star': return [...go(left([s.step], l)), ...go(then)];
      case 'sep': return [...go(left([s.elem], { s: null, then, key: `? ${then?.key ?? ''}` })), ...go(then)];
      case 'alt': return s.branches.flatMap((b) => go(left(b, then)));
      case 'seq': case 'ctx': case 'mk': return go(left(s.steps, then));
      case 'ahead': return s.is ? go(then) : go(then).map((w) => w && { ...w, not: [...(w.not ?? []), ...ir.tokenSets[s.set]!.lits] });
      default: return go(then);
    }
  };
  // Whether some text is all of `y`, the end of the rule, where `x` has a counted call before it still, and what follows the rule can begin as the rest of `x`:
  // `x` goes back over the call, and the caller reads it again. The two are read in step; one rule at one place reads the same in both.
  const endsAt = (owner: string, x: readonly Step[], y: readonly Step[]): boolean => {
    if (!behind.has(owner)) return false;
    const next = follow.get(owner) ?? null, seen = new Set<string>(), todo: [Left, Left][] = [[left(x, null), left(y, null)]];
    for (let at = todo.pop(); at !== undefined; at = todo.pop()) {
      const [p, q] = at, key = `${p?.key}|${q?.key}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const b of ways(q)) {
        if (b === null) { const rest = steps(p); if (rest.length > 0 && C.back(owner, rest) && alike(F.first(rest), next)) return true; continue; }
        for (const a of ways(p)) {
          if (a === null || !alike(a.sig, b.sig) || refused(a, b) || refused(b, a)) continue;
          if (a.rule !== undefined && a.rule === b.rule) todo.push([a.to, b.to]);
          else for (const m of a.in === undefined ? [a.to] : [a.to, a.in]) for (const n of b.in === undefined ? [b.to] : [b.to, b.in]) todo.push([m, n]);
        }
      }
    }
    return false;
  };
  const walk = (owner: string, steps: readonly Step[], tail: readonly Step[]): string | null => {
    for (const [i, s] of steps.entries()) {
      const rest = [...steps.slice(i + 1), ...tail];
      if (s.t === 'look' && C.back(owner, [s])) return `${owner}: a lookahead`;
      const body = s.t === 'opt' ? s.steps : s.t === 'star' ? [s.step] : s.t === 'sep' ? [s.elem] : null;
      if (body !== null && C.back(owner, body) && goesOn(owner, body, rest)) return `${owner}: what follows a body that is optional or repeated`;
      if (s.t === 'alt') {
        if (!s.predictive) for (const [j, b] of s.branches.entries()) if (C.back(owner, b) && s.branches.some((c, k) => (k > j && goesOn(owner, b, [...c, ...rest])) || (k !== j && F.nullable(rest) && alike(F.first(b), F.first(c)) && endsAt(owner, [...b, ...rest], c)))) return `${owner}: a choice`;
        for (const b of s.branches) { const w = walk(owner, b, rest); if (w !== null) return w; }
      } else { const w = walk(owner, stepKids(s), stepsAfter(s, rest)); if (w !== null) return w; }
    }
    return null;
  };
  const pair = (owner: string, as: { steps: readonly Step[]; first: FirstSig }[]): boolean => as.some((x, i) => as.some((y, j) => j !== i && C.back(owner, x.steps) && alike(x.first, y.first) && (C.list(y.steps) || endsAt(owner, x.steps, y.steps))));
  // (an assignment target is read again as a pattern, and each target inside it once more)
  const twin = ir.assignTargets?.demand?.twins[0];
  if (twin !== undefined) return `${twin.rule}: a target read again as a pattern`;
  for (const r of ir.rules) {
    if (r.kind === 'rd' ? !r.predictive && pair(r.name, r.alts.map((steps) => ({ steps, first: F.first(steps) }))) : pair(r.name, arms(r, F))) return `${r.name}: two arms`;
    if (r.kind === 'pratt') for (const [i, l] of r.leds.entries()) if (C.back(r.name, l.steps)) {
      if (r.ledRebind[i] != null) return `${r.name}: a re-bind`;
      const at = (g: PrattRule, but = -1): boolean => g.leds.some((x, j) => j !== but && x.first === l.first) || g.binary.some((b) => b.op === l.first) || g.postfix.some((p) => p.op === l.first);
      // (the loop around an operand of the rule meets the token again, but where the operand's node closed the tail)
      if (at(r, i) || (!r.ledAccessTail[i] && (r.binary.length > 0 || r.prefix.length > 0)) || ir.rules.some((g) => g.kind === 'pratt' && g !== r && at(g))) return `${r.name}: a led and another reader of its token`;
    }
    for (const b of ruleBodies(r)) { const w = walk(r.name, b, []); if (w !== null) return w; }
  }
  return null;
}

/** The calls that are kept: every rule's, or null, nothing. (One that reads what no record holds, kept.ts, would run on beside them with the levels it takes not counted.) */
export function planKeptCalls(ir: Plan, F: FirstFacts, reads: ReadonlyMap<string, Reads>, keep: Keep): Kept<string>[] | null {
  if (readsTwice(ir, F) === null || ir.rules.some((r) => unheld(KEPT.calls, reads.get(r.name)!) !== null)) return null;
  return ir.rules.map((r) => keep('calls', r.name, callOf(r.name)));
}

/** The plan as the parser asked for keeps it: one that builds a shape's nodes keeps no calls yet. */
export const keepsCallsAs = (ir: ParserIR, opts: { shape?: unknown }): ParserIR => { if (!opts.shape) return ir; const { calls: _, ...rest } = ir; return rest; };

/** What a counted call runs: a rule by its name, an operator rule at a binding power, a template with its holes' rule (`cooked`: one whose pieces must each have a value). */
export type CallKind = 'rule' | 'power' | 'template' | 'cooked';
/** A counted call as its caller makes it. recognized: it leaves no node; bp: the power, a target's expression (0 where none is asked for); site: a template's failure-memo site. */
export type CallTo = { kind: CallKind; rule: string; recognized: boolean; bp: number | string; site?: number };
/** What a target prints the kept calls from; ids: which call each id is, an even id one that leaves a node, an odd one that leaves none. */
export type KeptCalls = { counted: Counted; rules: ReadonlySet<string>; powers: ReadonlySet<string>; ids: string[] };
export const keptCalls = (ir: ParserIR): KeptCalls | null => (ir.calls === undefined ? null
  : { counted: countedIn(ir), rules: new Set(ir.calls), powers: new Set(ir.rules.filter((r) => r.kind === 'pratt' && prattTakesBp(r, ir)).map((r) => r.name)), ids: [] });
/** A counted call's id, the first of its keys (the id above the bits of a binding power) and the call to run for it, or null: not kept.
 *  The id is of what the caller says it calls, never of how a target spells it. */
export function keptCall(K: KeptCalls | null, to: CallTo): { id: number; key: number; run: CallTo } | null {
  if (K === null || !K.rules.has(to.rule)) return null;
  // (built, an operator rule called by its name is the one asked for the power 0)
  const run: CallTo = to.kind === 'rule' && !to.recognized && K.powers.has(to.rule) ? { ...to, kind: 'power' } : to, name = `${run.kind} ${run.rule} ${run.recognized}`;
  let id = K.ids.indexOf(name);
  if (id < 0) { id = to.recognized ? 1 : 0; while (K.ids[id] !== undefined) id += 2; K.ids[id] = name; }
  return { id, key: id * (OP_ROW.bpMask + 1), run };
}
