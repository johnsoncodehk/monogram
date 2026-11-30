// Authored algo-TS sources vs today's object-literal definitions: deep-equal, and emit-time cost.
import { readFileSync } from 'node:fs';
import { fromSource, parserSetupMs } from './algo-src.ts';
const wt = new URL('..', import.meta.url).pathname;
const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, v[k]])) : v));
const read = (f: string) => readFileSync(new URL(`src/${f}`, import.meta.url), 'utf8');
const { CURSOR_FNS, CURSOR_FIELDS } = await import('./probe-cursor-family.ts');
const t0 = performance.now();
const cur = await fromSource(read(process.env.CUR ?? 'cursor.algo.ts'), wt, {}, 'cursor.algo.ts');
const t1 = performance.now();
console.log('cursor fns deep-equal:', canon(cur.fns) === canon(CURSOR_FNS), ' fields:', canon(cur.fields) === canon(CURSOR_FIELDS), ` (parser setup ${Math.round(parserSetupMs)} ms, read ${Math.round(t1 - t0 - parserSetupMs)} ms)`);
if (canon(cur.fns) !== canon(CURSOR_FNS)) cur.fns.forEach((f, i) => { if (canon(f) !== canon(CURSOR_FNS[i])) console.log(' differs:', f.name, canon(f).slice(0, 400), '\n want   ', canon(CURSOR_FNS[i]).slice(0, 400)); });
const { repairDiagOf, RECOVERY_KINDS } = await import(`${wt}/src/ir/recovery-family.ts`);
for (const cooked of [false, true]) {
  const r = await fromSource(read('repair-diag.algo.ts'), wt, { consts: { ...RECOVERY_KINDS, cooked } }, 'repair-diag.algo.ts');
  const want = repairDiagOf(cooked), got = r.fns.find((f) => f.name === 'repairDiag');
  console.log(`repairDiag(cooked=${cooked}) deep-equal:`, canon(got) === canon(want));
  if (canon(got) !== canon(want)) console.log(canon(got), '\n', canon(want));
}
// error report sample
try { await fromSource('function f(a: idx): int { return a.off; }', wt, {}, 'bad.algo.ts'); } catch (e) { console.log('error sample:', (e as Error).message); }
try { await fromSource('function f(a: idx): int { return g(a); }', wt, {}, 'bad.algo.ts'); } catch (e) { console.log('error sample:', (e as Error).message); }
try { await fromSource('function f(a: idx): int { return a +; }', wt, {}, 'bad.algo.ts'); } catch (e) { console.log('error sample:', (e as Error).message); }
