// The pinned test262 corpus as data: every test under test/language/ and test/annexB/language/ with what its front matter
// says of it (test/test262.ts says how it is read). A gate that reads it exits, NOT RUN, where the corpus is absent.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import type { TestInfo } from './test262-classes.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PIN = readFileSync(join(ROOT, 'test/test262.sha'), 'utf8').trim();
const CORPUS = '/tmp/test262';
export const DIRS = ['test/language', 'test/annexB/language'];

if (!DIRS.every((d) => existsSync(join(CORPUS, d)))) {
  console.error(`✗ NOT RUN: the pinned test262 corpus is absent at ${CORPUS} (${DIRS.join(', ')}).`);
  console.error('  Provision it as CI does (.github/workflows/ci.yml, "Clone the pinned test262 corpus").');
  process.exit(1);
}
const head = readFileSync(join(CORPUS, '.git/HEAD'), 'utf8').trim();
if (head !== PIN) {
  console.error(`✗ NOT RUN: ${CORPUS} is at ${head}, the pin (test/test262.sha) is ${PIN}. Re-clone it.`);
  process.exit(1);
}

// ── the corpus ──
export type Goal = 'script' | 'module';
export interface Run { goal: Goal; strict: boolean; text: string }
export interface Test extends TestInfo { expect: 'accept' | 'reject'; runs: Run[] }
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const f = join(d, e.name);
  return e.isDirectory() ? walk(f) : e.name.endsWith('.js') ? [f] : [];
});
const loadErrors: string[] = [];
export let fixtures = 0;
export const tests: Test[] = [];
for (const dir of DIRS) for (const f of walk(join(CORPUS, dir)).sort()) {
  const path = f.slice(CORPUS.length + 1);
  if (path.endsWith('_FIXTURE.js')) { fixtures++; continue; }   // a module another test imports, not a test
  const full = readFileSync(f, 'utf8');
  const m = /\/\*---([\s\S]*?)---\*\//.exec(full);
  if (!m) { loadErrors.push(`${path}: no front matter`); continue; }
  const meta = (parseYaml(m[1]) ?? {}) as { flags?: string[]; features?: string[]; description?: string; negative?: { phase?: string; type?: string } };
  const flags = meta.flags ?? [];
  const neg = meta.negative;
  if (neg && neg.phase === 'parse' && neg.type !== 'SyntaxError') { loadErrors.push(`${path}: a parse-phase negative of type ${neg.type}`); continue; }
  const runs: Run[] = flags.includes('module') ? [{ goal: 'module', strict: true, text: full }]
    : flags.includes('onlyStrict') ? [{ goal: 'script', strict: true, text: `"use strict";\n${full}` }]
    : flags.includes('noStrict') || flags.includes('raw') ? [{ goal: 'script', strict: false, text: full }]
    : [{ goal: 'script', strict: false, text: full }, { goal: 'script', strict: true, text: `"use strict";\n${full}` }];
  tests.push({ path, flags, features: meta.features ?? [], description: String(meta.description ?? ''), src: full.slice(m.index + m[0].length), expect: neg?.phase === 'parse' ? 'reject' : 'accept', runs });
}
if (loadErrors.length) { for (const e of loadErrors) console.error(`✗ ${e}`); process.exit(1); }
