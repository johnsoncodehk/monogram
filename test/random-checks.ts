// Random checks specs over one small grammar, and texts for them: what test/checks-emit.ts compares the emitted `check` with
// the reference on, beside JavaScript's own spec. JavaScript's is one use of the calculus; an arm, a list or a term it
// has no example of is lowered wrong for every target at once (src/shape/checks-plan.ts) and nobody sees it. The grammar
// has the shapes an arm can have: optional last parts, lists with a trailing delimiter, lists of elements that may be
// empty, alternations with branches of their own names, a template, operators, a rule left-recursive in several arms.
import { alt, defineGrammar, left, many, noneOf, none, op, opt, plus, postfix, prefix, range, right, rule, sep, seq, star, token } from '../src/api.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { type ChecksSpec, defineChecks } from '../src/checks.ts';
import { rng } from './random-grammar.ts';

const Id = token(plus(range('a', 'z')), { identifier: true }), Num = token(plus(range('0', '9'))), Str = token(seq('"', star(noneOf('"')), '"'));
const Tpl = token(seq('`', star(noneOf('`', '$')), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
const Expr: any = rule(($: any) => [Id, Num, Str, Tpl, ['(', $, ')'], ['[', sep(opt($), ','), ']'], [prefix, $], [$, op, $], [$, postfix], [$, '(', sep($, ','), ')'], [$, '.', Id]]);
const Bind = rule(() => [[Id, opt('=', Expr)], ['{', sep(Bind, ','), '}']]); const Block: any = rule(() => [['{', many(Stmt), '}']]);
const Stmt: any = rule(() => [[alt('let', 'var', 'const'), sep(Bind, ','), ';'], ['if', '(', Expr, ')', Stmt, opt('else', Stmt)], Block, [Expr, ';'], ['label', Id, Stmt], ['fn', opt('star'), Id, '(', opt(sep(Id, ',')), ')', alt(Block, ['=', Expr, ';'])], ['go', opt(alt([Id, ':', Num], [Num], [Str, opt(Id)])), ';'], ['seqs', many(Id, opt('=', Num)), many(alt(['on', Expr], ['off', Id])), ';']]);
const File = rule(() => [many(Stmt)]);
export const grammar: Grammar = defineGrammar({ name: 'randomchecks', scopeName: 'source.randomchecks', tokens: { Id, Num, Str, Tpl }, rules: { File, Stmt, Block, Bind, Expr }, entry: File, expression: Expr, prec: [right('='), left('+', '-'), right(prefix('!')), none(postfix('++'))] });

const view: any = defineChecks(grammar, { name: 'view', checks: {} }).shape.grammar;
const out = (t: string, x: object) => ({ t, ...x });
/** The spec of a seed. */
export function spec(seed: number): ChecksSpec {
  const r = rng(seed), p = (x: number) => r() < x, pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
  const STR = ['', 'x', 'yy', 'a', 'b'], WORDS = ['a', 'b', 'ab', 'x', '"a"', '"b"', '1', '22', '+', '-', '=', 'let', 'var', 'const', '!'];
  const S = { b: ['sb1', 'sb2'], s: ['ss1'], n: ['sn1', 'sn2'] }, I = { b: ['ib1', 'ib2', 'ib3'], s: ['is1'], n: ['in1', 'in2'] };
  type Cx = { sc: any; inh: boolean; self: boolean; d: number; lvl: Record<string, number>; acc?: [string, string]; self0?: number };
  const slots = (cx: Cx, f: (s: any) => boolean) => { const o = new Map<string, any>(); for (let x = cx.sc; x; x = x.up) for (const s of x.slots.values()) if (!o.has(s.name)) o.set(s.name, s); return [...o.values()].filter((s) => !(s.kind === 'branch' && s.node.type !== 'alt') && f(s)); };
  const lists = (s: any) => s.quants.filter((q: any) => q.type === 'sep' || (q.type === 'quantifier' && q.kind !== '?')).length;
  const single = (s: any) => lists(s) === 0, many1 = (s: any) => lists(s) === 1;
  const sub = (cx: Cx, x: Partial<Cx> = {}): Cx => ({ ...cx, d: cx.d - 1, ...x });
  const iter = (cx: Cx, over: any): any => { const q = over.quants.find((z: any) => z.type === 'sep' || z.kind !== '?'); return { up: cx.sc, slots: new Map([...cx.sc.slots].filter(([, s]: any) => s.quants.includes(q)).map(([k, s]: any) => [k, { ...s, quants: s.quants.slice(s.quants.indexOf(q) + 1) }])) }; };
  const str = (cx: Cx): any => { const L = slots(cx, (s) => s.kind === 'leaf' && single(s)); const k = r();
    if (cx.inh && k < .15) return out('inh', { attr: pick(I.s) });
    if (k < .3) { const ns = slots(cx, (s) => s.kind === 'node' && single(s)); if (ns.length) return out('syn', { attr: pick(S.s), name: pick(ns).name }); }
    if (k < .4 && cx.self) return out('syn', { attr: pick(S.s) });
    if (L.length && k < .9) { const s = pick(L); return p(.6) ? out('text', { name: s.name }) : out('cook', { fn: 'identifierName', name: s.name }); }
    return out('const', { value: pick(STR) }); };
  const cases = (body: (() => any)): any => Object.fromEntries(Array.from({ length: 1 + Math.floor(r() * 3) }, () => [pick([...WORDS, ...STR]), body()]));
  const common = (cx: Cx, go: (c: Cx) => any): any => { const k = r();
    if (k < .3) return out('if', { cond: bool(sub(cx)), then: go(sub(cx)), else: go(sub(cx)) });
    if (k < .6) return out('match', { on: str(sub(cx)), cases: cases(() => go(sub(cx))), else: go(sub(cx)) });
    const bs = slots(cx, (s) => s.kind === 'branch' && single(s)); if (bs.length) { const s = pick(bs); return out('orElse', { of: out('branch', { name: s.name, cases: Object.fromEntries([...s.branches].map(([n, i]: any) => [n, go(sub(cx, { sc: { ...i, up: cx.sc } }))])) }), else: go(sub(cx)) }); }
    return go(sub(cx)); };
  const over = (cx: Cx) => (cx.acc ? [] : [...cx.sc.slots.values()].filter((s: any) => many1(s) && s.quants.length === 1));
  const bool = (cx: Cx): any => { const k = r();
    if (cx.acc?.[1] === 'b' && k < .35) return out('var', { name: cx.acc[0] });
    if (cx.d <= 0 || k < .3) { const c: any[] = [out('const', { value: p(.5) })]; const os = slots(cx, (s) => s.quants.length > 0); if (os.length) c.push(out('present', { name: pick(os).name }), out('present', { name: pick(os).name }));
      const ns = slots(cx, (s) => s.kind === 'node' && single(s)); if (ns.length) for (let i = 0; i < 3; i++) c.push(out('syn', { attr: pick(S.b), name: pick(ns).name })); if (cx.self) c.push(out('syn', { attr: pick(S.b) })); if (cx.inh) c.push(out('inh', { attr: pick(I.b) }), out('inh', { attr: pick(I.b) }));
      const ts = [...cx.sc.slots.values()].filter((s: any) => s.quants.length === 1 && s.quants[0].type === 'sep'); if (ts.length) c.push(out('trailing', { name: (pick(ts) as any).name }));
      const x: any = pick(c.slice(p(.8) && c.length > 1 ? 1 : 0)); return x.t === 'syn' && x.name ? out('orElse', { of: x, else: out('const', { value: p(.5) }) }) : x; }
    if (k < .5) return out(p(.5) ? 'and' : 'or', { args: Array.from({ length: 2 + Math.floor(r() * 2) }, () => bool(sub(cx))) });
    if (k < .6) return out('not', { arg: bool(sub(cx)) });
    if (k < .7) { const ns = slots(cx, (s) => s.kind === 'node' && single(s)); if (ns.length) { const s = pick(ns), arms = view.arms.get(s.rule).map((a: any) => a.arm); return out('match', { on: out('orElse', { of: out('armOf', { name: s.name }), else: out('const', { value: '' }) }), cases: Object.fromEntries([pick(arms), pick(arms)].map((a) => [a, bool(sub(cx))])), else: bool(sub(cx)) }); } }
    if (k < .8) { const os = over(cx); if (os.length) { const s: any = pick(os), sc = iter(cx, s); return out('fold', { over: s.name, init: out('const', { value: p(.5) }), acc: 'acc', body: bool(sub(cx, { sc, acc: ['acc', 'b'] })) }); } }
    return common(cx, bool); };
  const names = (cx: Cx): any => { const k = r();
    if (cx.acc?.[1] === 'n' && k < .4) return out('var', { name: cx.acc[0] });
    if (cx.d <= 0 || k < .45) { const c: any[] = [out('union', { args: [] })]; const L = slots(cx, (s) => s.kind === 'leaf' && single(s) && s.node.type === 'ref' && ['Id', 'Str'].includes(s.node.name)); for (const s of L) c.push(out('name', { name: s.name, fn: s.node.name === 'Id' ? 'identifierName' : 'stringValue' }));
      const ns = slots(cx, (s) => s.kind === 'node'); for (const s of ns) c.push(out('syn', { attr: pick(S.n), name: s.name }), out('syn', { attr: pick(S.n), name: s.name })); if (cx.self) c.push(out('syn', { attr: pick(S.n) })); if (cx.inh) c.push(out('inh', { attr: pick(I.n) }));
      return pick(c.slice(p(.9) && c.length > 1 ? 1 : 0)); }
    if (k < .65) return out('union', { args: [names(sub(cx)), names(sub(cx))] });
    if (k < .72) return out('repeated', { of: names(sub(cx)) });
    if (k < .82) return out(p(.5) ? 'within' : 'without', { of: names(sub(cx)), in: names(sub(cx)) });
    if (k < .9) { const os = over(cx); if (os.length) { const s: any = pick(os), sc = iter(cx, s); return out('fold', { over: s.name, init: out('union', { args: [] }), acc: 'acc', body: names(sub(cx, { sc, acc: ['acc', 'n'] })) }); } }
    return common(cx, names); };
  const fin = (cx: Cx): any => { const k = r(); if (cx.d <= 0 || k < .4) return out('const', { value: pick(STR) }); if (k < .6 && !cx.inh) { const ns = slots(cx, (s) => s.kind === 'node' && single(s)); if (ns.length) return out('orElse', { of: out('syn', { attr: pick(S.s), name: pick(ns).name }), else: out('const', { value: pick(STR) }) }); } if (cx.inh && k < .7) return out('inh', { attr: pick(I.s) }); return common(cx, fin); };
  const arms = [...view.arms.values()].flat() as any[];
  const attr = (type: string, make: (cx: Cx) => any, dens: number) => { const rules: any = {}; for (const a of arms) if (p(dens)) (rules[a.rule] ??= {})[a.arm] = make({ sc: a, inh: false, self: false, d: 1 + Math.floor(r() * 3), lvl: {} }); return { type, ...(type === 'names' ? {} : { default: type === 'bool' ? p(.25) : pick(STR) }), rules }; };
  const deep = (sc: any): any[] => [...sc.slots.values()].flatMap((s: any) => (s.kind === 'node' ? [s] : s.branches && s.node.type === 'alt' ? [...s.branches.values()].flatMap(deep) : []));
  const inhA = (type: string, make: (cx: Cx) => any, dens: number) => { const rules: any = {}; for (const a of arms) for (const n of new Set(deep(a).map((s) => s.name))) if (p(dens)) ((rules[a.rule] ??= {})[a.arm] ??= {})[n] = make({ sc: a, inh: true, self: p(.3), d: 1 + Math.floor(r() * 2), lvl: {} }); return { type, ...(type === 'names' ? {} : { default: type === 'bool' ? p(.25) : pick(STR) }), ...(type === 'string' ? { values: STR } : {}), ...(p(.6) ? { copy: true } : {}), rules }; };
  const D = pick([.1, .25, .5]), checks: any = {}; let id = 0;
  for (const a of arms) while (p(D + .15)) { const cx: Cx = { sc: a, inh: true, self: true, d: 1 + Math.floor(r() * 3), lvl: {} }; const one = [...a.slots.values()].filter((s: any) => s.quants.length === 0 && s.kind !== 'branch'); ((checks[a.rule] ??= {})[a.arm] ??= []).push(p(.4) ? { id: `c${id++}`, each: names(cx), message: 'dup {name}' } : { id: `c${id++}`, when: bool(cx), message: 'no', ...(one.length && p(.4) ? { at: (pick(one) as any).name } : {}) }); }
  return { name: 'rnd', synthesized: Object.fromEntries([...S.b.map((k) => [k, attr('bool', bool, D)]), ...S.s.map((k) => [k, attr('string', fin, D)]), ...S.n.map((k) => [k, attr('names', names, D)])]), inherited: Object.fromEntries([...I.b.map((k) => [k, inhA('bool', bool, D / 2)]), ...I.s.map((k) => [k, inhA('string', fin, D / 2)]), ...I.n.map((k) => [k, inhA('names', names, D / 2)])]), checks };
}
/** Texts of the grammar, most of which parse. */
export function texts(seed: number, n: number): string[] {
  const r = rng(seed * 31 + 7), p = (x: number) => r() < x, pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!, id = () => pick(['a', 'a', 'b', 'ab', 'x', 'c']);
  const list = (f: () => string, lo: number, hi: number, d = ', ') => Array.from({ length: lo + Math.floor(r() * (hi - lo + 1)) }, f).join(d);
  const E = (d: number): string => { const k = r(); if (d <= 0 || k < .4) return pick([id, id, () => pick(['1', '22']), () => pick(['"a"', '"b"', '"x"']), () => '`t`'])(); if (k < .5) return `(${E(d - 1)})`; if (k < .58) return `[${list(() => (p(.3) ? '' : E(d - 1)), 0, 3, ',')}]`; if (k < .64) return `!${E(d - 1)}`; if (k < .8) return `${E(d - 1)} ${pick(['+', '-', '='])} ${E(d - 1)}`; if (k < .85) return `${id()}++`; if (k < .92) return `${id()}(${list(() => E(d - 1), 0, 3)}${p(.1) ? ',' : ''})`; if (k < .96) return `${id()}.${id()}`; return '`t${' + E(d - 1) + '}u${' + E(d - 1) + '}`'; };
  const Bd = (d: number): string => (d > 0 && p(.2) ? `{${list(() => Bd(d - 1), 0, 3)}${p(.2) ? ',' : ''}}` : id() + (p(.4) ? ` = ${E(d - 1)}` : ''));
  const Bl = (d: number): string => `{ ${list(() => St(d - 1), 0, 4, ' ')} }`;
  const St = (d: number): string => { const k = d <= 0 ? r() * .5 : r(); if (k < .2) return `${pick(['let', 'var', 'const'])} ${list(() => Bd(d), 1, 3)};`; if (k < .3) return `${E(d)};`; if (k < .42) return `go ${pick(['', `${id()} : 1`, '2', '"a"', `"b" ${id()}`])};`; if (k < .5) return `seqs ${list(() => id() + (p(.5) ? ' = 1' : ''), 0, 3, ' ')} ${list(() => (p(.5) ? `on ${E(d - 1)}` : `off ${id()}`), 0, 3, ' ')};`; if (k < .62) return `if (${E(d - 1)}) ${St(d - 1)}${p(.5) ? ` else ${St(d - 1)}` : ''}`; if (k < .74) return Bl(d); if (k < .84) return `label ${id()} ${St(d - 1)}`; return `fn ${p(.4) ? 'star ' : ''}${id()}(${p(.7) ? list(id, 1, 3) : ''}) ${p(.7) ? Bl(d) : `= ${E(d - 1)};`}`; };
  return Array.from({ length: n }, () => list(() => St(1 + Math.floor(r() * 4)), 1, 4, ' '));
}
/** A context for the root: of the attributes a child gets from its parent (the emitted `check` takes no other). */
export const given = (s: ChecksSpec): Record<string, string | boolean> => Object.fromEntries(Object.entries({ ib1: true, ib2: false, is1: 'x' }).filter(([k]) => (s.inherited as any)[k].copy));
