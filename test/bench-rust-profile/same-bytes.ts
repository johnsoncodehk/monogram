// node same-bytes.ts <work dir> <summary.md>   (repo root, after emit.sh)
// Is everything the measurements of A and M depend on the same bytes? Then every count of M is A's by
// construction and run.sh has nothing to find. Prints `same` or `differs` and why; <summary.md> is
// written when it is the same: what was compared, with hashes. Three comparisons, cheapest first:
//   - the harness: M's checkout against A's tree, over the harness directories and every file they
//     reach (test/gate-deps.ts), the installed packages (package-lock.json), the workflow (its pins
//     and tool versions) and the size record the summary reads. A file of the generator or a grammar
//     is not compared here: the harness uses those only to emit the parsers and make the inputs;
//   - emitted/A against emitted/M (emit.sh);
//   - the inputs: A's own, made here by A's harness from A's tree, against the measured ones.
// Decided by bytes alone, never by which paths a branch touched. What could not be emitted or made
// (a FAILED.* file) is never the same: run.sh then runs and reports it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { ROOT, edges, repoFiles } from '../gate-deps.ts';

const [work, summary] = process.argv.slice(2);
if (!work || !summary) throw new Error('usage: same-bytes.ts <work dir> <summary.md>');
const W = resolve(work);
const HARNESS = ['test/bench-rust-profile/', 'test/bench-rust-oxc/', 'test/bench-targets/', 'test/oxc-parse-bench/'];
const ALSO = ['test/emit-sizes.ts', 'package-lock.json', '.github/workflows/measure-profile.yml', 'docs/emit-sizes.json'];
const isProduct = (f: string) => f.startsWith('src/') || /^[^/]+\.ts$/.test(f);

const sha = (file: string) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'absent');
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name))).sort();

type Row = { file: string; a: string; m: string };
const compare = (what: string, a: string, m: string, files: Iterable<string>): Row[] => {
  const rows = [...new Set(files)].sort().map((file) => ({ file, a: sha(join(a, file)), m: sha(join(m, file)) }));
  const missing = rows.filter((r) => r.a === 'absent' && r.m === 'absent');
  if (rows.length === 0 || missing.length) throw new Error(`${what}: nothing to compare: ${missing.map((r) => r.file).join(', ')}`);
  const bad = rows.filter((r) => r.a !== r.m || /(^|\/)FAILED\./.test(r.file));
  if (bad.length) {
    console.log(`differs: ${what}, ${bad.length} of ${rows.length} files`);
    for (const r of bad) console.log(`  ${r.file}: A ${r.a.slice(0, 16)} M ${r.m.slice(0, 16)}`);
    process.exit(0);
  }
  return rows;
};
const both = (a: string, m: string) => [...filesUnder(a), ...filesUnder(m)];

// The harness: the directories (A's files too: one M deleted is a difference) and what they reach.
const reached = new Set<string>();
const todo = [...repoFiles().filter((f) => HARNESS.some((d) => f.startsWith(d))), ...ALSO];
while (todo.length) {
  const f = todo.pop()!;
  if (reached.has(f) || isProduct(f)) continue;
  reached.add(f); todo.push(...edges(f));
}
const srcA = join(W, 'src-A');
for (const d of HARNESS) if (existsSync(join(srcA, d))) for (const f of filesUnder(join(srcA, d))) reached.add(d + f);
const harness = compare('the harness', srcA, ROOT, reached);
const emitted = compare('the emitted parsers', join(W, 'emitted/A'), join(W, 'emitted/M'), both(join(W, 'emitted/A'), join(W, 'emitted/M')));
execFileSync(join(srcA, 'test/bench-rust-profile/inputs.sh'), [srcA, srcA, join(W, 'inputs-A')], { stdio: ['ignore', 'ignore', 'inherit'] });
const inputs = compare('the inputs', join(W, 'inputs-A'), join(W, 'inputs'), both(join(W, 'inputs-A'), join(W, 'inputs')));

const table = (rows: Row[]) => ['| file | sha256, A and M |', '| --- | --- |', ...rows.map((r) => `| ${r.file} | \`${r.m.slice(0, 16)}\` |`), ''];
const fold = (title: string, rows: Row[]) => [`<details><summary>${title}: ${rows.length} files</summary>`, '', ...table(rows), '</details>', ''];
writeFileSync(summary, [
  '## Profile: identical bytes, not run', '',
  `A = ${process.env.PROFILE_A_LABEL ?? 'A'}  `, `M = ${process.env.PROFILE_M_LABEL ?? 'M'}`, '',
  'Every parser the profile measures, every input it parses and every file of the harness is the same bytes in A and in M, so every number of M is A\'s by construction: nothing was built or measured. (`measure-profile` by hand, or at scope `full`, always measures.)', '',
  '### Emitted parsers', '', ...table(emitted), ...fold('Measured inputs', inputs), ...fold('Harness', harness),
].join('\n'));
console.log(`same: ${emitted.length} emitted files, ${inputs.length} inputs, ${harness.length} harness files`);
