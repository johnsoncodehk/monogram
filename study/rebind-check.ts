import { readFileSync } from 'node:fs';
import { fromSource } from './algo-src.ts';
const wt = new URL('..', import.meta.url).pathname;
const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, v[k]])) : v));
const src = readFileSync(new URL('src/rebind.algo.ts', import.meta.url), 'utf8');
const RB = await import(`${wt}/src/ir/rebind-family.ts`);
const { rebindBrackets } = await import(`${wt}/src/ir/parser-ir.ts`);
const ids = { lids: ['', 'x', 'y', '(', ')', '[', ']', '{', '}'] };
let br: any; try { br = rebindBrackets(ids as any); } catch { br = { opens: [3, 5, 7], closes: [4, 6, 8] }; }
const nat = await fromSource(src, wt, { consts: { held: false }, lists: br });
const itp = await fromSource(src, wt, { consts: { held: true }, lists: br, rename: { rbScan: 'riRbScan', rbStep: 'riRbStep', rbCapped: 'riRbCapped' } });
const pick = (r: any, n: string) => r.fns.find((f: any) => f.name === n);
console.log('RB_SCAN', canon(pick(nat, 'rbScan')) === canon(RB.RB_SCAN));
console.log('RI_RB_SCAN', canon(pick(itp, 'riRbScan')) === canon(RB.RI_RB_SCAN));
console.log('rbBracket', canon(pick(nat, 'rbBracket')) === canon(RB.rbBracketFn(ids)), JSON.stringify(br));
console.log('REBIND_EXTERNS', canon(RB.REBIND_EXTERNS) === canon(['rbMark', 'rbReset', 'rbPos', 'rbTokLid'].map((n) => pick(nat, n))));
if (canon(pick(itp, 'riRbScan')) !== canon(RB.RI_RB_SCAN)) { const a = canon(pick(itp, 'riRbScan')), b = canon(RB.RI_RB_SCAN); let i = 0; while (a[i] === b[i]) i++; console.log(a.slice(i - 100, i + 100), '\n', b.slice(i - 100, i + 100)); }
for (const [a, b] of [[pick(nat, 'rbBracket'), RB.rbBracketFn(ids)], [pick(nat, 'rbMark'), RB.REBIND_EXTERNS[0]]]) { const x = canon(a), y = canon(b); let i = 0; while (x[i] === y[i]) i++; console.log(x.slice(Math.max(0, i - 80), i + 80), '\n', y.slice(Math.max(0, i - 80), i + 80)); }
