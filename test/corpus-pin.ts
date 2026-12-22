// The commit test/emit-corpus.ts reads the repository's own sources from (its "PINNED" section says
// why they are pinned), and getting it into a clone that lacks it (CI's shallow checkout).
// The fetch happens ONCE, serially, before any gate runs: in CI's workflow (a step before the
// gates) and in test/check.ts before it starts its pool. A gate never fetches: several gates run at
// once, and two `git fetch`es into one shallow clone race ("fatal: shallow file has changed since we
// read it", CI 45247019068). A gate that finds the commit missing fails with FETCH_HINT.
//   node test/corpus-pin.ts --fetch     fetch the commits if this clone lacks them
// The same step brings the files the typed AST is measured on (typedInputs: what test/bench-rust-profile/inputs.sh
// measures): two of TypeScript's own sources, at the commit /tmp/ts-repo is checked out at, and two of this
// repository's, at the benchmark's commit.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_CORPUS_AT = '7b713ea0555571aa01950592125182c0d5012231';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (args: string[]) => execFileSync('git', ['-C', ROOT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
export const FETCH_HINT = `the pinned corpus commit ${REPO_CORPUS_AT} is not in this clone: run \`node test/corpus-pin.ts --fetch\` (test/check.ts does it before the gates start)`;

export function haveCorpusCommit(): boolean {
  try { git(['cat-file', '-e', `${REPO_CORPUS_AT}^{tree}`]); return true; } catch { return false; }
}
/** Fetches the pinned commit when the clone lacks it; throws when it cannot. Call it only while no gate runs. */
export function fetchCorpusCommit(): void {
  if (haveCorpusCommit()) return;
  git(['fetch', '-q', '--depth', '1', 'origin', REPO_CORPUS_AT]);
  if (!haveCorpusCommit()) throw new Error(`git fetch did not bring ${REPO_CORPUS_AT}`);
}

/** The commit test/bench-rust-profile/inputs.sh takes gen-tm.ts and typescript.ts from. */
const BENCH_AT = '2632c2c4ae5be419f6e465f0931d0ae99c9b387b';
const TS_REPO = '/tmp/ts-repo', TS_FILES = ['src/compiler/checker.ts', 'src/compiler/parser.ts'];
const has = (at: string): boolean => { try { git(['cat-file', '-e', `${at}^{tree}`]); return true; } catch { return false; } };
/** The files the typed AST is measured on, by the name the profile gives them; null when one is not here (run --fetch). */
export function typedInputs(): { name: string; src: string }[] | null {
  if (!has(BENCH_AT) || TS_FILES.some((f) => !existsSync(join(TS_REPO, f)))) return null;
  const mine = (f: string): string => execFileSync('git', ['-C', ROOT, 'show', `${BENCH_AT}:${f}`], { encoding: 'utf8', maxBuffer: 1 << 26 });
  return [
    ...TS_FILES.map((f) => ({ name: f.split('/').pop()!, src: readFileSync(join(TS_REPO, f), 'utf8') })),
    { name: 'gen-tm.ts', src: mine('src/gen-tm.ts') }, { name: 'typescript.ts', src: mine('typescript.ts') },
  ];
}
/** Brings what typedInputs reads: the sources of the pinned TypeScript checkout come through its own (partial) clone. */
function fetchTypedInputs(): void {
  if (!has(BENCH_AT)) git(['fetch', '-q', '--depth', '1', 'origin', BENCH_AT]);
  for (const f of existsSync(join(TS_REPO, '.git')) ? TS_FILES.filter((f) => !existsSync(join(TS_REPO, f))) : []) {
    const text = execFileSync('git', ['-C', TS_REPO, 'show', `HEAD:${f}`], { maxBuffer: 1 << 26 });
    mkdirSync(dirname(join(TS_REPO, f)), { recursive: true });
    writeFileSync(join(TS_REPO, f), text);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--fetch')) {
  fetchCorpusCommit();
  fetchTypedInputs();
  console.log(`corpus pin ${REPO_CORPUS_AT.slice(0, 10)}: present`);
}
