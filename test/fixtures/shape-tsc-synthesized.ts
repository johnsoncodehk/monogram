// The tsc expression shape's SYNTHESIZED SUBSET: test/fixtures/shape-v2-tsc-expr.ts with every
// inherited attribute at its ROOT DEFAULT (what a node gets from a parent without an equation): a
// scalar attribute's read is its default constant (`chainTop` true, `heritageElement` false), the
// nodes attribute `modifiers` is the empty list (a receiver keeps only its own modifiers), and the
// conditions that become constant are folded. So `led_bang`'s flags are absent, a heritage
// clause's element is its expression, an exported declaration carries only its own words. What a
// parser that builds no inherited context yet builds (the typed Rust target, src/targets/rust-shape.ts):
// test/shape-typed-rust.ts checks it ≡ the evaluator, and the profile's `shape` row measures it.
import typescript from '../../typescript.ts';
import { defineShape } from '../../src/shape/shape2-eval.ts';
import type { ShapeSpec, Term } from '../../src/shape/shape2-schema.ts';
import { tscExprShape } from './shape-v2-tsc-expr.ts';

const spec = tscExprShape.spec as ShapeSpec;
const inh = spec.inherited ?? {};
const K = (value: string | number | boolean | null): Term => ({ t: 'const', value });
/** `t` with every inherited attribute at its default; `empty`: variables bound to the empty nodes list. */
function atDefaults(t: Term, empty: Set<string>): Term {
  const r = (x: Term): Term => atDefaults(x, empty);
  switch (t.t) {
    case 'inh': { const d = inh[t.attr]!; return d.type === 'nodes' ? { t: 'list', items: [] } : K(d.default); }
    case 'let': {
      if (t.value.t === 'inh' && inh[t.value.attr]?.type === 'nodes') return atDefaults(t.body, new Set([...empty, t.name]));
      const inner = new Set([...empty].filter((n) => n !== t.name));
      return { ...t, value: r(t.value), body: atDefaults(t.body, inner) };
    }
    case 'present': return empty.has(t.name) ? K(false) : t;
    case 'var': return empty.has(t.name) ? { t: 'list', items: [] } : t;
    case 'list': return { t: 'list', items: t.items.flatMap<Term | { spread: Term }>((x) => (x !== null && typeof x === 'object' && 'spread' in x ? (x.spread.t === 'var' && empty.has(x.spread.name) ? [] : [{ spread: r(x.spread) }]) : [r(x as Term)])) };
    case 'not': { const a = r(t.arg); return a.t === 'const' ? K(!a.value) : { t: 'not', arg: a }; }
    case 'and': case 'or': {
      const args = t.args.map(r);
      const stop = t.t === 'and' ? false : true;
      if (args.some((a) => a.t === 'const' && a.value === stop)) return K(stop);
      const rest = args.filter((a) => a.t !== 'const');
      return rest.length === 0 ? K(!stop) : rest.length === 1 ? rest[0]! : { t: t.t, args: rest };
    }
    case 'if': { const c = r(t.cond); return c.t === 'const' ? r(c.value ? t.then : t.else) : { t: 'if', cond: c, then: r(t.then), else: r(t.else) }; }
    default: {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(t)) out[k] = mapTerms(v, r);
      return out as Term;
    }
  }
}
function mapTerms(v: unknown, f: (t: Term) => Term): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => mapTerms(x, f));
  if (typeof (v as { t?: unknown }).t === 'string') return f(v as Term);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapTerms(x, f)]));
}
/** Arms left unmapped here (a unit that reaches one is missing on both sides, as for every unmapped arm) because the typed
 * Rust target cannot build them as the evaluator does. None of them was built by typed Rust on master: Type, TypeMember and
 * Expr.led_lt are new in the full tsc shape, and Expr.led_template was mapped but refused by the typed target
 * ("unsupported arm Expr.led_template (a template literal's parts)"); measured on master 216b6705 against this branch: whole
 * conformance/expressions files built 13 -> 97, none lost; profile `shape` row on checker.ts 4648 -> 4885 covered statements, none lost.
 * Each entry has its exit condition:
 * - Type.led_pipe / pipe / led_amp / amp: a union / intersection hands its members up as a LIST under its inherited flag
 *   (`unionRest`), so one site holds a list or a node (src/shape/shape-types.ts: "with list; no typed form").
 *   Remove when shape-types.ts has a form for a site that is a list or a node.
 * - Type.seq / abstract, TypeMember.new_ / seq / seq3: a Param in a TYPE position is built as an empty list
 *   (`var f: (x: string) => number;`; DEFECTS.md 2). Remove when rust-shape.ts builds it.
 * - Expr.led_lt, Expr.led_template: they hold a template literal's parts (`f<T>\`x\``), unsupported by the typed target.
 *   Remove when rust-shape.ts supports template parts. */
const NO_TYPED_FORM: Record<string, string[]> = {
  Type: ['led_pipe', 'pipe', 'led_amp', 'amp', 'seq', 'abstract'],
  TypeMember: ['new_', 'seq', 'seq3'],
  Expr: ['led_lt', 'led_template'],
};
const rules: ShapeSpec['rules'] = Object.fromEntries(Object.entries(spec.rules).map(([rule, arms]) => [rule, Object.fromEntries(Object.entries(arms!)
  .filter(([arm]) => !NO_TYPED_FORM[rule]?.includes(arm))
  .map(([arm, term]) => [arm, atDefaults(term, new Set())]))]));
const synthesized = Object.fromEntries(Object.entries(spec.synthesized ?? {}).map(([a, d]) => [a, { ...d, rules: Object.fromEntries(Object.entries(d.rules).map(([rule, arms]) => [rule, Object.fromEntries(Object.entries(arms!).map(([arm, term]) => [arm, atDefaults(term, new Set())]))])) }]));
export default defineShape(typescript, { ...spec, name: 'tsc-expr-synthesized', inherited: undefined, synthesized, rules });
