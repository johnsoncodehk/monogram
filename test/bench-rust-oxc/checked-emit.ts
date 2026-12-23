// node checked-emit.ts <monogram source tree> <out.rs>: javascript.ts as a Rust parser with its checks (checked.sh).
import { writeFileSync } from 'node:fs';
const [root, out] = process.argv.slice(2);
const load = async (f: string) => await import(`${root}/${f}`);
const { emitParser, rustTarget } = await load('src/emit.ts');
writeFileSync(out!, emitParser((await load('javascript.ts')).default, rustTarget, { checks: (await load('javascript.checks.ts')).default }));
