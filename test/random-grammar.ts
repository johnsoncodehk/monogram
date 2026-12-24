// Small random grammars, drawn as plain data (printable, so that a failing one can be read and cut down), and texts for
// them. They put the grammar language's constructs beside each other as no grammar of this repository does: elements that
// may be empty, lookaheads, `sameLine` / `adjacent`, context parameters, words that are also tokens' names, composed `>`
// and `<`, templates with holes, a regex, levels and capped arms, left recursion.
import * as api from '../src/api.ts';
import type { Grammar } from '../src/grammar/types.ts';
export type El = any[]; // ['l',text] ['t',Tok] ['r',Rule] ['opt',..] ['many',..] ['many1',..] ['alt',seq,..] ['sep',el,delim] ['not',..] ['nn',..] ['sl'] ['adj'] ['when',c,..] ['ctx',eqs,..] ['cap',op,..] ['at',op,R] ['above',op,R] ['op'] ['pre'] ['post'] ['nll',..words] ['tpl'] ['self']
export type Spec = { opts: string[]; prec: [string, ...any[]][]; ledPrec: any[]; rules: Record<string, El[][]>; ladder?: Record<string, [string, ...string[]][]> };
export const rng = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
export function make(seed: number): Spec {
  const r = rng(seed), p = (x: number) => r() < x, pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
  const opts: string[] = [];
  for (const [o, x] of [['gt', .3], ['lt', .15], ['tpl', .2], ['rx', .15], ['params', .3], ['newline', .1], ['caps', .35], ['comment', .2]] as const) if (p(x)) opts.push(o);
  const has = (o: string) => opts.includes(o);
  if (has('newline')) { const i = opts.indexOf('rx'); if (i >= 0) opts.splice(i, 1); }
  const kws = ['x', 'y', 'if', ...(has('caps') ? ['Num', 'Id', 'Tpl'] : [])], pun = ['(', ')', '[', ']', ',', ';', ':', '.', '<', '>', '?', '!', '-', '=', ...(has('rx') ? ['/'] : [])];
  const lit = (): El => ['l', p(.45) ? pick(kws) : pick(pun)];
  const toks = ['Id', 'Num', ...(has('rx') ? ['Rx'] : []), ...(has('newline') ? ['Nl'] : [])];
  const tok = (): El => (has('tpl') && p(.25) ? ['tpl'] : ['t', pick(toks)]);
  const names = ['A', 'B', 'C'], pratt = p(.7), left = p(.35), ladder = p(.2);
  if (pratt) names.push('E'); if (left) names.push('T'); if (ladder) names.push('K');
  const ops = ['+', '-', '*', '=', ...(has('gt') ? ['>>', '>='] : []), ...(has('lt') ? ['<<', '<='] : []), ...(p(.4) ? ['<', '>'] : []), 'in', 'or'];
  const prec: [string, ...any[]][] = [];
  if (pratt) {
    const pool = [...ops].sort(() => r() - .5), n = 1 + Math.floor(r() * 4);
    for (let i = 0; i < n && pool.length; i++) prec.push([pick(['left', 'right', 'none']), pool.pop()!, ...(pool.length && p(.4) ? [pool.pop()!] : [])]);
    if (p(.5)) prec.splice(Math.floor(r() * (prec.length + 1)), 0, ['right', [pick(['prefix', 'prefix', 'cappedPrefix']), pick(['!', '-', 'not', 'x'])]]);
    if (p(.3)) prec.push(['none', ['postfix', pick(['!', '?', '++'])]]);
  }
  const infix = prec.flatMap(([, ...o]) => o.filter((x) => typeof x === 'string'));
  const test = (d: number): El => { const was = own; try { return test0(d); } finally { own = was; } };
  const test0 = (d: number): El => {
    const k = r();
    if (k < .3) return ['not', lit()]; if (k < .4) return ['not', tok()]; if (k < .5) return ['not', ['alt', [lit()], [lit()]]];
    if (k < .56) return ['not', lit(), lit()]; if (k < .66) return ['nn', p(.5) ? lit() : tok()]; if (k < .78) return ['sl']; if (k < .9) return ['adj'];
    return ['not', el(d - 1)];
  };
  // `own`: at the left corner of rule number own, only a later rule may stand (no hidden left recursion)
  let own = -1;
  const consumes = (e: El): boolean => ['l', 't', 'tpl', 'r', 'at', 'above', 'self'].includes(e[0]) || (e[0] === 'many1' && e.slice(1).some(consumes)) || (e[0] === 'alt' && e.slice(1).every((x: any) => x.some(consumes))) || (e[0] === 'ctx' && consumes(e[2])) || (['when', 'cap'].includes(e[0]) && e.slice(2).some(consumes));
  const later = () => names.slice(own + 1).filter((n) => n !== 'E' && n !== 'T' && n !== 'K' || own < 3);
  const el = (d: number): El => {
    const k = r();
    if (d <= 0 || k < .3) return p(.6) ? lit() : tok();
    if (k < .5) { const ns = own < 0 ? names : later(); return ns.length ? ['r', pick(ns)] : lit(); }
    if (k < .6) return ['opt', ...items(d - 1, 2)];
    if (k < .66) return ['many', ...items(d - 1, 2)];
    if (k < .7) return ['many1', ...items(d - 1, 2)];
    if (k < .78) return ['alt', items(d - 1, 2), items(d - 1, 2), ...(p(.3) ? [items(d - 1, 1)] : [])];
    if (k < .87) return ['sep', p(.35) ? ['opt', el(d - 1)] : el(d - 1), pick([',', ';', 'x', ':'])];
    if (k < .95) return test(d);
    if (has('params')) return p(.5) ? ['when', pick(['+p', '~p', '+q']), ...items(d - 1, 2)] : ['ctx', { [pick(['p', 'q'])]: p(.6) }, el(d - 1)];
    if (own < 0 && pratt && infix.length && p(.6)) return [pick(['at', 'above']), pick(infix), 'E'];
    return lit();
  };
  const items = (d: number, n: number): El[] => { const was = own; const a = Array.from({ length: 1 + Math.floor(r() * n) }, () => { const e = el(d); if (consumes(e)) own = -1; return e; }); own = was; return a; };
  const arm = (rule = -1): El[] => { own = rule; const a = items(2, 4); if (p(.2)) a.unshift(test(1)); own = -1; if (!a.some(consumes)) a.push(p(.6) ? lit() : tok()); return a; };
  const rules: Record<string, El[][]> = {};
  ['A', 'B', 'C'].forEach((n, i) => { rules[n] = Array.from({ length: 1 + Math.floor(r() * 4) }, () => arm(i)); });
  const ledPrec: any[] = [];
  if (pratt) {
    const E: El[][] = [[tok()], ['(', ')'].length ? [['l', '('], p(.2) ? ['sep', p(.4) ? ['opt', ['self']] : ['self'], ','] : ['self'], ['l', ')']] : []];
    if (p(.5)) E.push(arm(3)); if (p(.25) && infix.length) E.push([['cap', pick(infix), ...arm(3), ['self']]]);
    if (prec.some(([, ...o]) => o.some((x) => Array.isArray(x) && x[0] !== 'postfix'))) E.push([['pre'], ['self']]);
    if (infix.length) E.push([['self'], ['op'], ['self']]);
    if (prec.some(([, ...o]) => o.some((x) => Array.isArray(x) && x[0] === 'postfix'))) E.push(p(.4) ? [['self'], ['sl'], ['post']] : [['self'], ['post']]);
    const led = (): El[] => { const c = lit(), k = r(); const L: El[] = [...(p(.15) ? [['nll', 'y']] : []), ['self'], ...(p(.2) ? [['sl']] : []), c]; if (k < .4) L.push(['self'], ['l', pick([':', '?', ')', ']'])], ['self']); else if (k < .8) L.push(...items(1, 3)); if (p(.3) && infix.length && !ledPrec.some((x) => x.connector === c[1])) ledPrec.push({ connector: c[1], [pick(['below', 'sameAs'])]: pick(infix) }); return L; };
    for (let i = Math.floor(r() * 3); i > 0; i--) E.push(led());
    rules.E = E;
  }
  if (left) rules.T = [[tok()], arm(4), ...Array.from({ length: 1 + Math.floor(r() * 2) }, (): El[] => [['self'], ...(p(.2) ? [['sl']] : []), lit(), ...items(1, 2)])];
  const lad: Spec['ladder'] = {};
  if (ladder) { rules.K = [[tok()], [['l', 'x'], ['self']], [['self'], ['l', '|'], ['self']], [['self'], ...(p(.3) ? [['sl']] : []), ['l', '&'], ['self']], ...(p(.5) ? [[['self'], ['l', '['], ['l', ']']] as El[]] : [])]; lad.K = [['left', '|'], [pick(['left', 'right']), '&'], ['none', 'x']]; }
  rules.S = p(.6) ? [[['many', ['r', 'A'], ...(p(.5) ? [['l', ';']] : [])]]] : [arm(), [['r', 'B'], ['l', ';']]];
  return { opts, prec, ledPrec, rules, ...(ladder ? { ladder: lad } : {}) };
}
/** The grammar as the text of a grammar file: what a person reads of a failing one is what was run. */
export function source(spec: Spec): string {
  const has = (o: string) => spec.opts.includes(o), q = (x: unknown) => JSON.stringify(x);
  const TOKENS: [string, string, boolean][] = [
    ['Id', `token(plus(oneOf(range('a', 'z'), range('A', 'Z'))), { identifier: true })`, true],
    ['Num', `token(plus(range('0', '9')))`, true],
    ['Tpl', "token(seq('`', star(altPattern(noneOf('`', '$'), seq('$', notFollowedBy('{')))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } })", has('tpl')],
    ['Rx', `token(seq('/', plus(noneOf('/', '\\n')), '/'), { regex: true, regexContext: { divisionAfterTypes: ['Id', 'Num'], divisionAfterTexts: [')', ']'] } })`, has('rx')],
    ['Com', `token(seq('#', star(noneOf('\\n'))), { skip: true })`, has('comment')],
    ['Nl', 'token(never())', has('newline')],
  ];
  const seq = (xs: El[]): string => xs.map(el).join(', '), group = (xs: El[]): string => `[${seq(xs)}]`;
  const el = (e: El): string => {
    switch (e[0]) {
      case 'l': return q(e[1]); case 't': case 'r': return e[1]; case 'self': return '$';
      case 'opt': case 'many': case 'many1': return `${e[0]}(${seq(e.slice(1))})`;
      case 'alt': return `alt(${e.slice(1).map(group).join(', ')})`; case 'sep': return `sep(${el(e[1])}, ${q(e[2])})`;
      case 'not': return `not(${e.length === 2 ? el(e[1]) : group(e.slice(1))})`; case 'nn': return `not(not(${el(e[1])}))`;
      case 'sl': return 'sameLine'; case 'adj': return 'adjacent'; case 'when': case 'ctx': return `${e[0]}(${q(e[1])}, ${seq(e.slice(2))})`;
      case 'cap': return `capExpr(${q(e[1])}, ${seq(e.slice(2))})`; case 'at': case 'above': return `${e[0]}Level(${q(e[1])}, ${e[2]})`;
      case 'op': return 'op'; case 'pre': return 'prefix'; case 'post': return 'postfix'; case 'nll': return `notLeftLeaf(${e.slice(1).map(q).join(', ')})`;
      case 'tpl': return `withHoles(Tpl, ${spec.rules.E && has('params') ? 'E' : 'A'})`;
    }
    throw new Error(`el ${e[0]}`);
  };
  const level = ([a, ...ops]: any[]): string => `${a}(${ops.map((o) => (Array.isArray(o) ? `${o[0]}(${o.slice(1).map(q).join(', ')})` : q(o))).join(', ')})`;
  const levels = (xs: any[][]): string => `[${xs.map(level).join(', ')}]`, tokens = TOKENS.filter((t) => t[2]);
  const lines = tokens.map(([n, x]) => `const ${n} = ${x};`);
  for (const [n, alts] of Object.entries(spec.rules)) lines.push(`const ${n} = rule(($) => [\n${alts.map((a) => `  ${group(a)},\n`).join('')}]${spec.ladder?.[n] ? `, { prec: ${levels(spec.ladder[n]!)} }` : ''});`);
  lines.push(`export default defineGrammar({ name: 'rnd', scopeName: 'source.rnd', tokens: { ${tokens.map(([n]) => n).join(', ')} }, rules: { ${Object.keys(spec.rules).join(', ')} }, entry: S,`,
    `  prec: ${levels(spec.prec)}, ledPrec: ${q(spec.ledPrec)}${has('params') ? ', params: { p: false, q: true }' : ''}${has('gt') ? ', composeGt: true' : ''}${has('lt') ? ', composeLt: true' : ''}${has('newline') ? ", newline: { token: 'Nl', flowOpen: ['('], flowClose: [')'] }" : ''} });`);
  return importing(lines.join('\n'));
}
export const build = (spec: Spec): Grammar => run(source(spec));
/** What a grammar file printed as text exports, its one import (from src/api.ts) left to us. */
export const run = (text: string): Grammar => {
  const [head, ...rest] = text.split('\n');
  return new Function('api', `const ${head!.slice(head!.indexOf('{'), head!.indexOf('}') + 1)} = api;\n${rest.join('\n').replace('export default', 'return')}`)(api);
};
/** The import line for the names of src/api.ts that the text uses, and the text. */
export const importing = (text: string): string => `import { ${Object.keys(api).filter((n) => new RegExp(`(?<![\\w$'"])${n}\\b(?!['":])`).test(text)).join(', ')} } from './src/api.ts';\n${text}\n`;
/** Texts: derivations that ignore the tests, their damaged copies, and short strings over the alphabet. */
export function texts(spec: Spec, seed: number, n: number): string[] {
  const r = rng(seed * 7919 + 1), p = (x: number) => r() < x, pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
  const words = new Set<string>(['a', '1', ';']), out = new Set<string>();
  const all = (e: any): void => { if (!Array.isArray(e)) return; if (e[0] === 'l') words.add(e[1]); if (e[0] === 'sep') words.add(e[2]); e.forEach(all); };
  Object.values(spec.rules).forEach(all);
  const infix: string[] = [], pre: string[] = [], post: string[] = [];
  for (const [, ...o] of spec.prec) for (const x of o) if (Array.isArray(x)) (x[0] === 'postfix' ? post : pre).push(x[1]); else infix.push(x);
  [...infix, ...pre, ...post].forEach((w) => words.add(w));
  if (spec.opts.includes('tpl')) { words.add('`t`'); words.add('`t${a}u`'); } if (spec.opts.includes('rx')) words.add('/r/');
  const ws = [...words];
  let budget = 0;
  const go = (e: El, self: string, d: number, o: string[]): void => {
    if (--budget < 0) return;
    const seq = (xs: El[]) => xs.forEach((x) => go(x, self, d, o));
    const rule = (n: string) => { const alts = spec.rules[n]!; const a = d <= 0 ? alts.reduce((x, y) => (JSON.stringify(y).length < JSON.stringify(x).length ? y : x)) : pick(alts); a.forEach((x) => go(x, n, d - 1, o)); };
    switch (e[0]) {
      case 'l': o.push(e[1]); return; case 't': o.push(e[1] === 'Num' ? pick(['1', '22']) : e[1] === 'Rx' ? '/r/' : e[1] === 'Nl' ? '\n' : pick(['a', 'b', 'Num', 'x'])); return;
      case 'tpl': o.push(p(.6) ? '`t`' : '`t${a}u`'); return; case 'r': rule(e[1]); return; case 'self': rule(self); return; case 'at': case 'above': rule(e[2]); return;
      case 'opt': if (p(d > 0 ? .5 : .1)) seq(e.slice(1)); return; case 'many': for (let i = d > 0 ? Math.floor(r() * 3) : 0; i > 0; i--) seq(e.slice(1)); return; case 'many1': for (let i = d > 0 ? 1 + Math.floor(r() * 2) : 1; i > 0; i--) seq(e.slice(1)); return;
      case 'alt': seq(pick(e.slice(1))); return; case 'sep': { const k = d > 0 ? Math.floor(r() * 4) : 1; for (let i = 0; i < k; i++) { if (i) o.push(e[2]); go(e[1], self, d, o); } if (k && p(.2)) o.push(e[2]); return; }
      case 'when': case 'ctx': case 'cap': seq(e.slice(2)); return; case 'op': o.push(pick(infix)); return; case 'pre': o.push(pick(pre)); return; case 'post': o.push(pick(post)); return;
    }
  };
  const join = (o: string[]): string => o.map((w) => w + (p(.75) ? ' ' : p(.3) ? '\n' : '')).join('').trimEnd();
  for (let i = 0; i < n * 3 && out.size < n; i++) {
    let o: string[] = [];
    if (i % 4 === 3) o = Array.from({ length: 1 + Math.floor(r() * 5) }, () => pick(ws));
    else { budget = 60; go(['r', 'S'], 'S', 3 + Math.floor(r() * 4), o); if (i % 4 === 1 && o.length) { const at = Math.floor(r() * o.length); const k = r(); if (k < .35) o.splice(at, 1); else if (k < .7) o.splice(at, 0, pick(ws)); else o[at] = pick(ws); } }
    if (o.length <= 40) out.add(join(o));
  }
  return [...out];
}
