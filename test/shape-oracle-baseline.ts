// REPORT-ONLY baselines of what monogram produces today, through the oracle harness
// (test/shape-oracle.ts). Not a gate: it measures, it does not judge.
//
//   node test/shape-oracle-baseline.ts tsc [conformance] [lib] [realjs] [<file>...] [--out r.json]
//     the hand-written lowering (test/ts-ast-lowering.ts) against the tsc oracle, in the
//     STRUCTURE view (the lowering names no fields): kind, start, end, child order.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { conformanceFiles, formatReport, readCorpus, runCorpus, type CorpusReport } from './shape-oracle.ts';

export const REALJS_LIST = '/home/linuxuser/.cache/monogram-agents/scratch/fix-grammar-queue-2/realjs-files.txt';
export const libFiles = (): string[] => {
  const dir = new URL('../node_modules/tsc-oracle/lib/', import.meta.url).pathname;
  return readdirSync(dir).filter((f) => /^lib\..*\.d\.ts$/.test(f)).sort().map((f) => dir + f);
};
export const realJsFiles = (): string[] => readFileSync(REALJS_LIST, 'utf-8').split('\n').filter(Boolean);
const corpusPaths = (c: string): string[] =>
  c === 'conformance' ? conformanceFiles() : c === 'lib' ? libFiles() : c === 'realjs' ? realJsFiles() : [c];

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outAt = args.indexOf('--out');
  const out = outAt >= 0 ? args.splice(outAt, 2)[1] : undefined;
  const mode = args.shift();
  const reports: CorpusReport[] = [];
  if (mode === 'tsc') {
    const { loweringCandidate, tscStructureOracle } = await import('./ts-ast-verify.ts');
    for (const c of args.length ? args : ['conformance', 'lib', 'realjs']) {
      const r = runCorpus(c, readCorpus(corpusPaths(c)), tscStructureOracle, loweringCandidate);
      console.log(formatReport(r));
      reports.push(r);
    }
  } else {
    console.error('usage: node test/shape-oracle-baseline.ts tsc [corpus|file...] [--out r.json]');
    process.exit(2);
  }
  if (out) writeFileSync(out, JSON.stringify(reports, null, 1));
}
