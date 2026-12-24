// Writes the declarations (.d.ts) of the entries a program that parses with Monogram imports: api, interpreter, emit.
//   node node_modules/monogram/src/declarations.mjs types/monogram
// Our sources are compiled with the settings of the program that imports them, and a program with settings stricter than ours gets
// errors from inside them; declarations are all it reads then. JavaScript, because Node runs no TypeScript below node_modules; the
// sources are copied out first, because tsc writes no declarations of a file below node_modules. Uses the TypeScript of the folder
// it is run in.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const out = process.argv[2];
if (!out || process.argv.length > 3 || out.startsWith('-')) { console.error('usage: node declarations.mjs <folder to write the .d.ts files into>'); process.exit(1); }
let tsc;
try { tsc = createRequire(join(process.cwd(), 'package.json')).resolve('typescript/package.json'); } catch { console.error(`declarations: no TypeScript in ${process.cwd()}: npm install --save-dev typescript`); process.exit(1); }
const dir = mkdtempSync(join(tmpdir(), 'monogram-types-')), src = join(dir, 'src'), to = resolve(out);
let status;
try {
  cpSync(import.meta.dirname, src, { recursive: true, dereference: true });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ files: ['api', 'interpreter', 'emit'].map((e) => `src/${e}.ts`), compilerOptions: {
    target: 'es2023', module: 'nodenext', strict: true, declaration: true, emitDeclarationOnly: true, allowImportingTsExtensions: true, rootDir: 'src', outDir: to, types: [],
    noCheck: true,   // (our gates check them; here they are only written)
  } }));
  const r = spawnSync(process.execPath, [join(dirname(tsc), 'bin', 'tsc'), '-p', dir], { encoding: 'utf8' });
  status = r.status ?? 1;
  if (status) console.error(r.stdout + r.stderr); else console.log(`${out}: ${readdirSync(to, { recursive: true }).filter((f) => f.endsWith('.d.ts')).length} files`);
} finally { rmSync(dir, { recursive: true, force: true }); }
process.exit(status);
