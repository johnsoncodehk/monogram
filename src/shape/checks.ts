// CHECKS: a grammar's static semantics ("It is a Syntax Error if …", ECMA-262's early errors) as plain
// data over the grammar's names, evaluated over a finished CST. The parser accepts the productions;
// what the productions accept and the language still forbids is a CST consumer's job
// (docs/CORRECTNESS.md), and this is that consumer, declared once per grammar (`javascript.checks.ts`).
//
// A checks spec (src/shape/shape2-schema.ts `ChecksSpec`) is written in the attribute calculus of a
// shape (shape v2): synthesized attributes computed from a node's subtree, inherited attributes a
// parent hands its children (an autocopy one, `copy: true`, passes to every child without an
// equation), and per (rule, arm) a list of checks, each a bool term that raises a diagnostic when it
// holds. It is loaded once against its grammar (`defineChecks`: every name and type is checked
// there, as `defineShape` does) and evaluated by `checkTree`.
//
// `checkTree` is the REFERENCE evaluator: over the interpreter's CST, small and obviously correct,
// not fast. It reads each node through the arm the parser took (`parse(text, { arms: true })`
// records it on the node: decided once, by the parser); a tree without arms is refused.
import { createParser, isOverflow, tooDeep, type CstNode, type ParseError } from '../interpreter/interpreter.ts';
import type { Grammar } from '../grammar/types.ts';
import { evaluator, loadSpec, type Shape } from './shape2-eval.ts';
import type { Check, ChecksSpec, EmbeddedCheck, Scalar } from './shape2-schema.ts';

/** A checks spec checked against its grammar. */
export type Checks = { spec: ChecksSpec; shape: Shape };
/** One diagnostic: the check's id and message, and the span it names. `related`: the earlier place that
 * makes this one an error (the first declaration of a name declared twice). */
export type Diagnostic = { id: string; message: string; offset: number; end: number; related?: { offset: number; end: number } };

export function defineChecks<const R extends string>(grammar: Grammar & { rules: readonly { name: R }[] }, spec: ChecksSpec<NoInfer<R>>): Checks;
export function defineChecks(grammar: Grammar, spec: ChecksSpec): Checks {
  const shape = loadSpec(grammar, { name: spec.name, rules: {}, synthesized: withNone(spec.synthesized), inherited: withNone(spec.inherited) }, spec.checks as Record<string, Record<string, Check[]>>);
  return { spec, shape };
}

/** The attributes with a names attribute's default, the empty bag (null), written out. */
const withNone = <A extends { type: string }>(attrs: Record<string, A> = {}): Record<string, never> =>
  Object.fromEntries(Object.entries(attrs).map(([k, d]) => [k, d.type === 'names' ? { ...d, default: null } : d])) as Record<string, never>;

/** Every diagnostic of `checks` on the tree `root` of `src`, in document order (a node's own before
 * its descendants'). `root` must carry its arms (`parse(src, { arms: true })`). `context` is what
 * the text does not say: the values of inherited attributes at the root, by name, in place of
 * their defaults (JavaScript's `goal`: a text does not say whether it is a script or a module). A tree or a
 * regular expression nested deeper than the stack holds is no verdict: it throws a TooDeepError. */
export function checkTree(checks: Checks, root: CstNode, src: string, context: Record<string, Scalar> = {}): Diagnostic[] {
  try { return check(checks, root, src, context); } catch (e) { throw isOverflow(e) ? tooDeep(root.offset, e) : e; }
}
function check(checks: Checks, root: CstNode, src: string, context: Record<string, Scalar>): Diagnostic[] {
  const inhs: Record<string, { type: string; values?: readonly string[] }> = checks.spec.inherited ?? {};
  for (const [k, x] of Object.entries(context)) {
    const want = Object.hasOwn(inhs, k) ? inhs[k]!.type : undefined;
    if (want === undefined) throw new Error(`checks: ${checks.spec.name} has no inherited attribute ${k} (it has ${Object.keys(inhs).join(', ')})`);
    if (want === 'names') throw new Error(`checks: the names attribute ${k} has no root value to give`);
    if (typeof x !== (want === 'bool' ? 'boolean' : want)) throw new Error(`checks: the attribute ${k} is a ${want}, not ${JSON.stringify(x)}`);
    const values = inhs[k]!.values;
    if (values && !values.includes(x as string)) throw new Error(`checks: ${k} is one of ${values.join(', ')}, not ${JSON.stringify(x)}`);
  }
  const ev = evaluator(checks.shape, root, src, context);
  const table = checks.spec.checks as Record<string, Record<string, Check[]> | undefined>;
  const out: Diagnostic[] = [];
  const open: CstNode[] = [root];
  for (let n; (n = open.pop());) {
    if (n.rule !== '$template') {
      if (n.arm === undefined) throw new Error(`checks: the ${n.rule} node at ${n.offset}..${n.end} carries no arm: parse with { arms: true }`);
      ev.enter(n);
      for (const ch of table[n.rule]?.[n.arm] ?? []) {
        if ('each' in ch) {
          for (const o of ev.names(n, ch.each)) {
            const [at, other] = o.first && o.first.start > o.start ? [o.first, o] : [o, o.first];
            out.push({ id: ch.id, message: ch.message.replaceAll('{name}', () => o.name), offset: at.start, end: at.end, ...(other ? { related: { offset: other.start, end: other.end } } : {}) });
          }
          continue;
        }
        if ('leaf' in ch) {
          const at = ev.span(n, ch.leaf);
          if (at) for (const d of embedded(ch, src.slice(at.start, at.end), ev.at(n, ch.goal) as string, at.start)) out.push({ ...d, id: ch.id, offset: d.offset + at.start, end: d.end + at.start, ...(d.related ? { related: { offset: d.related.offset + at.start, end: d.related.end + at.start } } : {}) });
          continue;
        }
        if (ev.at(n, ch.when) !== true) continue;
        const sp = ch.at === undefined ? { start: n.offset, end: n.end } : ev.span(n, ch.at);
        if (!sp) throw new Error(`checks: ${ch.id} holds on ${n.rule}.${n.arm} at ${n.offset}..${n.end}, but its child ${ch.at} is absent there`);
        out.push({ id: ch.id, message: ch.message, offset: sp.start, end: sp.end });
      }
    }
    for (let i = n.children.length; i-- > 0;) { const k = n.children[i]!; if ('children' in k) open.push(k); }
  }
  return out;
}

/** The parser of an embedded check's grammar, made at the first text it reads. */
const parsers = new WeakMap<Grammar, ReturnType<typeof createParser>['parse']>();
/** What a leaf's text breaks of its own grammar (schema `EmbeddedCheck`), in the text's own offsets. */
function embedded(ch: EmbeddedCheck, text: string, goal: string, start: number): Diagnostic[] {
  const own = ch.as as Checks, grammar = own.shape.source;
  let parse = parsers.get(grammar);
  if (!parse) parsers.set(grammar, parse = createParser(grammar).parse);
  let tree: CstNode;
  try { tree = parse(text, { goal, arms: true }); }
  catch (e) {
    const at = (e as ParseError).at;
    if ('tooDeep' in (e as object)) throw tooDeep(start, e);
    if (at === undefined) throw e;   // no verdict on the text
    const met = String.fromCodePoint(text.codePointAt(at) ?? 0);
    return [{ id: ch.id, message: at < text.length ? `\`${met}\` cannot stand here` : 'the text ends too early', offset: at, end: Math.min(text.length, at + met.length) }];
  }
  return checkTree(own, tree, text, { goal });
}
