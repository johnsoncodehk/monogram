// emit.ts <out> <grammar path>...: the TypeScript parser with recovery
const W = process.env.WT ?? new URL('..', import.meta.url).pathname.replace(/\/$/, ''); const [out, ...gs] = process.argv.slice(2);
const { writeFileSync } = await import('node:fs'); const { basename } = await import('node:path');
const { emitParser } = await import(W + '/src/targets/target.ts') as any; const { tsTarget } = await import(W + '/src/targets/target-ts.ts') as any;
for (const g of gs) writeFileSync(`${out}/${basename(g, '.ts')}.ts`, emitParser((await import(`${W}/${g}`)).default, tsTarget, { recovery: true }));
