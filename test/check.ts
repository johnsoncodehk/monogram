// ─────────────────────────────────────────────────────────────────────────────
//  check.ts — the SINGLE gate runner. Runs every correctness GATE as a subprocess and
//  prints ONE ✓/✗ summary, exiting non-zero if any fails. `npm run check` answers
//  "is the repo healthy?" in one command + one output — instead of running a dozen
//  scripts with a dozen output formats. See docs/TESTING.md for the report taxonomy
//  (gate / metric / ledger / bench); this runs the GATE tier (the CI-blocking pass/fail
//  checks). Gates that need a pinned external corpus (the TypeScript corpus at /tmp/ts-repo, the
//  test262 checkout at /tmp/test262) say NOT RUN without it and fail, they never pass unrun.
//  Metrics live in docs/RESULTS.md's coverage table (`npm run coverage:table`), findings in the
//  gap ledger (`docs/KNOWN-GAPS.md`).
//
//  Assumes the generated grammars are current (`npm run gen`), as CI does before this.
//  Run:  node test/check.ts            # all gates
//        node test/check.ts yaml       # only gates whose group/name contains "yaml"
// ─────────────────────────────────────────────────────────────────────────────
import { execFile, execFileSync } from 'node:child_process';
import { cpus, tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Generated } from './gate-deps.ts';

// tier 'ci': the gate runs in CI (and with --all), not in the inner loop (`--changed`): a
// whole-corpus cross or a gate of more than about ten seconds whose inputs rarely change.
// reads: inputs the gate opens through a path test/gate-deps.ts cannot derive from its source.
// targets: the gate runs each emit target's checks apart, honouring CHECK_TARGETS=ts,go,rust
// (a target's checks use no other target's code, except the TypeScript target as a reference, which
// always runs): `--changed` narrows it to the targets whose code changed (test/gate-deps.ts).
// quick: the gate is in the QUICK tier (`--quick`): it runs whole (it costs about a second), or its
// declared sample when it is given CHECK_QUICK=1 (test/check-targets.ts).
interface Gate { group: string; name: string; args: string[]; tier?: 'ci'; reads?: string[]; targets?: true; quick?: true; env?: Record<string, string> }
// The portable-targets classes whose grammars run in SHARDS, a gate each, so that no gate holds more
// CPU than a CI job can finish in about two minutes (a gate is one single-threaded process). A class's
// shards name grammars; one more gate runs every grammar no shard names (`--grammars-except`): for
// edits that is edits-small (the small grammars' sessions, in the quick tier), for the others the
// class's last shard. Measured CPU seconds on CI (lane job 49048804982, a cold build cache, each
// grammar alone): edits typescriptreact 150, typescript 116, javascript 82, javascriptreact 41,
// elementdialect 22, textdialect 25, textdialect-tagstart 17, textdialect-text 17, textdialect-dir 9,
// tagtokdialect 8, the rest (edits-small) 70; corpus yaml 25, typescript 20, typescriptreact 11,
// javascriptreact 10, javascript 8, the rest 88 (mostly the small grammars' Go / Rust builds);
// recovery yaml 42, typescript 37, javascript 34, the rest 43; wide javascript 75, typescript 21
// (warm cache; its shard builds its grammars' parsers too where no other gate of its job does).
const PORTABLE_SHARDS = {
  edits: ['typescriptreact', 'typescript', 'javascript,javascriptreact', 'elementdialect,tagdialect,attrdialect,tagtokdialect,textdialect-tagstart,textdialect-text,textdialect,textdialect-dir'],
  corpus: ['typescript,typescriptreact,javascript,javascriptreact,yaml'],
  recovery: ['typescript,yaml', 'typescriptreact,javascriptreact,xml'],
  wide: ['javascript'],
};
const sharded = (cls: keyof typeof PORTABLE_SHARDS, rest: string | undefined): Gate[] => [
  ...PORTABLE_SHARDS[cls].map((gs, i): Gate => ({ group: 'emit-parity', name: `portable-targets/${cls}-${i + 1}`, args: [`test/portable-${cls}.ts`, `--grammars=${gs}`], tier: 'ci', targets: true })),
  ...(rest === undefined ? [] : [{ group: 'emit-parity', name: `portable-targets/${cls}-${rest}`, args: [`test/portable-${cls}.ts`, `--grammars-except=${PORTABLE_SHARDS[cls].join(',')}`], tier: 'ci', targets: true } as Gate]),
];
// What `npm run gen` writes and git ignores (.gitignore), for test/gate-deps.ts: a change to the
// generator or the grammar never shows as a change to the file a gate reads.
const GENERATED: Generated[] = [
  { file: /^([\w-]+)\.cst-match\.ts$/, from: (m) => ['src/shape/gen-cst-match.ts', `${m[1]}.ts`], by: 'src/cli.ts' },
];
const GATES: Gate[] = [
  { group: 'core', name: 'agnostic', args: ['test/agnostic.ts'] },
  { group: 'core', name: 'tag-open-entry', args: ['test/tag-open-entry.ts'] },
  { group: 'core', name: 'text-dialect', args: ['test/text-dialect.ts'] },
  { group: 'core', name: 'left-recursion', args: ['test/left-recursion.ts'] },
  { group: 'core', name: 'nullable-rules', args: ['test/nullable-rules.ts'] },
  { group: 'core', name: 'template-holes', args: ['test/template-holes.ts'] },
  { group: 'core', name: 'newline-mode', args: ['test/newline-mode.ts'] },
  { group: 'core', name: 'diagnostic-labels', args: ['test/diagnostic-labels.ts'] },
  { group: 'core', name: 'interpolation-metadata', args: ['test/interpolation-metadata.ts'] },
  { group: 'core', name: 'cst-text-invariant', args: ['test/cst-text-invariant.ts'] },
  { group: 'core', name: 'start-sets', args: ['test/start-sets.ts'] },
  { group: 'core', name: 'kept-starts', args: ['test/kept-starts.ts'], tier: 'ci' },
  { group: 'conformance', name: 'ts-ast-structure', args: ['test/ts-ast-verify.ts'] },
  { group: 'conformance', name: 'shape-oracle', args: ['test/shape-oracle.ts'] },
  { group: 'conformance', name: 'shape2-oracle', args: ['--stack-size=7000', 'test/shape2-oracle.ts', '--check'], tier: 'ci' },
  { group: 'core', name: 'cst-match-totality', args: ['test/cst-match-totality.ts'] },
  { group: 'core', name: 'grammar-names', args: ['test/grammar-names-transparent.ts'] },
  { group: 'core', name: 'shape2-eval', args: ['--stack-size=7000', 'test/shape2-eval.ts'] },
  { group: 'emit-parity', name: 'emit-reject-messages', args: ['test/emit-reject-messages.ts'] },
  { group: 'emit-parity', name: 'lexer-verify', args: ['--disallow-code-generation-from-strings', 'test/lexer-verify.ts'] },
  { group: 'emit-parity', name: 'emit-standalone', args: ['test/emit-standalone.ts'] },
  { group: 'emit-parity', name: 'undefined-names', args: ['test/undefined-names.ts'], tier: 'ci' },
  // `monogram/interpreter` where there is no Node, and options that are checked (docs/PARSER.md)
  { group: 'emit-parity', name: 'parser-entry', args: ['--stack-size=7000', 'test/parser-entry.ts'] },
  { group: 'emit-parity', name: 'parser-ir-library', args: ['test/parser-ir-library.ts'] },
  { group: 'emit-parity', name: 'parser-ir-split', args: ['test/parser-ir-split.ts'] },
  // The portable targets ≡ the interpreter, one gate per class (test/portable-harness.ts); the
  // edits, corpus and recovery classes are sharded by grammar (PORTABLE_SHARDS). The Go / Rust builds are shared through the
  // harness's build cache, so the shards build each grammar once between them.
  { group: 'emit-parity', name: 'portable-targets/lists', args: ['test/portable-lists.ts'], targets: true },
  { group: 'emit-parity', name: 'text-reads', args: ['test/text-reads.ts'] },
  ...sharded('edits', undefined),
  // the grammars of no shard: their edit sessions (calc, envspec, html, yaml, …)
  { group: 'emit-parity', name: 'portable-targets/edits-small', args: ['test/portable-edits.ts', `--grammars-except=${PORTABLE_SHARDS.edits.join(',')}`], targets: true },
  // the edit fuzzer (test/fuzz-edits.ts; its long runs are the nightly workflow fuzz-edits.yml): a fixed
  // seed, 60 edits of each generator on javascript, so a change that stops the fuzzer running fails here
  { group: 'emit-parity', name: 'fuzz-edits-smoke', args: ['test/fuzz-edits.ts', '--smoke'] },
  ...sharded('corpus', String(PORTABLE_SHARDS.corpus.length + 1)),
  ...sharded('recovery', String(PORTABLE_SHARDS.recovery.length + 1)),
  // every file of the tsc conformance corpus and test262 (the pinned corpora at /tmp): about a minute
  ...sharded('wide', String(PORTABLE_SHARDS.wide.length + 1)).map((g): Gate => ({ ...g, targets: undefined })),
  { group: 'emit-parity', name: 'portable-work', args: ['test/portable-work.ts'] },
  { group: 'emit-parity', name: 'nesting-memo', args: ['test/nesting-memo.ts'] },
  { group: 'emit-parity', name: 'kept-calls', args: ['test/kept-calls.ts'] },
  { group: 'emit-parity', name: 'predictive-first', args: ['test/predictive-first.ts'] },
  { group: 'emit-parity', name: 'guard-lead', args: ['test/guard-lead.ts'] },
  { group: 'emit-parity', name: 'guard-refutation', args: ['test/guard-refutation.ts'] },
  { group: 'emit-parity', name: 'guard-refused', args: ['--stack-size=7000', 'test/guard-refused.ts'], tier: 'ci' },
  { group: 'emit-parity', name: 'decision-report', args: ['--stack-size=7000', 'test/decision-report.ts'], tier: 'ci' },
  { group: 'emit-parity', name: 'look-extent', args: ['test/look-extent.ts'], tier: 'ci' },
  { group: 'emit-parity', name: 'lexer-work', args: ['test/lexer-work.ts'] },
  { group: 'emit-parity', name: 'lexer-reservation', args: ['test/lexer-reservation.ts'] },
  // every public function on text that does not parse, three targets and the typed Rust AST (needs go and rustc)
  { group: 'emit-parity', name: 'bad-input', args: ['test/bad-input.ts'], tier: 'ci' },
  { group: 'emit-parity', name: 'alloc-work', args: ['test/alloc-work.ts'], tier: 'ci' },
  { group: 'emit-parity', name: 'builder-reuse', args: ['test/builder-reuse.ts'] },
  { group: 'emit-parity', name: 'builder-throws', args: ['test/builder-throws.ts'] },
  { group: 'emit-parity', name: 'define-parser-target', args: ['test/define-parser-target.ts'], reads: ['src/emit.ts'] },
  { group: 'emit-parity', name: 'lex-family', args: ['test/lex-family.ts'], tier: 'ci' },
  // the typed Rust shape-building parser ≡ the evaluator (needs rustc: on the dev box through rustlink)
  { group: 'emit-parity', name: 'shape-typed-rust', args: ['test/shape-typed-rust.ts'], tier: 'ci' },
  // the typed AST of TypeScript ≡ tsc's tree, and the list of what has no typed AST (needs rustc too)
  { group: 'conformance', name: 'shape-typed-tsc', args: ['--stack-size=7000', 'test/shape-typed-tsc.ts'], tier: 'ci' },
  { group: 'emit-parity', name: 'toy-cst', args: ['test/toy-cst.ts'] },
  { group: 'core', name: 'multi-doc', args: ['test/multi-doc.ts'] },
  { group: 'core', name: 'recovery', args: ['test/recovery.ts'] },
  { group: 'core', name: 'incremental-grammars', args: ['test/incremental-grammars.ts'], tier: 'ci' },
  { group: 'core', name: 'exhaustive-edits', args: ['test/exhaustive-edits.ts'], tier: 'ci' },
  { group: 'core', name: 'issue-cases', args: ['test/test-issues.ts'] },
  { group: 'core', name: 'env-spec-regressions', args: ['test/env-spec-regressions.ts'] },
  { group: 'conformance', name: 'js', args: ['test/js-conformance.ts'] },
  { group: 'conformance', name: 'js-checks', args: ['test/js-checks.ts'] },
  { group: 'conformance', name: 'test262', args: ['test/test262.ts'], tier: 'ci' },
  // the emit option `checks`: the emitted `check` ≡ the reference evaluator, on js-checks' texts and on test262 (needs go and rustc)
  { group: 'conformance', name: 'checks-emit', args: ['test/checks-emit.ts'] },
  { group: 'conformance', name: 'random-shapes', args: ['--stack-size=7000', 'test/random-shapes.ts'] },
  { group: 'conformance', name: 'checks-emit/test262', args: ['test/checks-emit.ts', '--test262'], tier: 'ci' },
  // the interpreter's verdict against tsc / acorn on 30k inputs generated from the grammars' tables (~15 s)
  { group: 'conformance', name: 'verdict-scan', args: ['test/verdict-scan.ts'], tier: 'ci' },
  { group: 'conformance', name: 'tsx', args: ['test/tsx-conformance.ts'] },
  { group: 'conformance', name: 'jsx', args: ['test/jsx-conformance.ts'] },
  { group: 'conformance', name: 'html', args: ['test/html-conformance.ts'] },
  // expat's and the W3C suite's verdicts, expat's trees; then the TextMate grammar graded by those trees
  { group: 'conformance', name: 'xml', args: ['test/xml-conformance.ts'] },
  { group: 'highlighter', name: 'xml-scopes', args: ['test/xml-scopes.ts'] },
  { group: 'conformance', name: 'gitconfig', args: ['test/gitconfig-conformance.ts'] },
  { group: 'highlighter', name: 'gitconfig-scopes', args: ['test/gitconfig-scopes.ts'] },
  { group: 'highlighter', name: 'textmate-guards', args: ['test/textmate-highlight-guards.ts'] },
  { group: 'highlighter', name: 'textmate-completeness', args: ['test/textmate-completeness.ts'] },
  { group: 'highlighter', name: 'textmate-mutation', args: ['test/textmate-mutation.ts'], tier: 'ci' },
  { group: 'highlighter', name: 'textmate-diagnostics', args: ['test/redcmd-textmate-diagnostics.ts'] },
  { group: 'highlighter', name: 'textmate-lookahead-words', args: ['test/textmate-lookahead-words.ts'] },
  { group: 'highlighter', name: 'textmate-modifier-follow', args: ['test/textmate-modifier-follow.ts'] },
  // real files of every grammar: the tokens themes draw wrong, against test/style-record.json (~5 s)
  { group: 'highlighter', name: 'real-code-style', args: ['test/style-grade.ts', '--gate'] },
  // the judge of the second measure (one theme at a time): known faults score badly, right places and matters of taste do not (~2 s)
  { group: 'highlighter', name: 'kinds-judge', args: ['test/style-kinds.ts', '--cases'] },
  { group: 'highlighter', name: 'textmate-long-line', args: ['test/textmate-long-line.ts'] },
  { group: 'highlighter', name: 'textmate-dialect', args: ['test/textmate-dialect.ts'] },
  { group: 'highlighter', name: 'tree-sitter-assertions', args: ['test/tree-sitter-assertions.ts'] },
  { group: 'highlighter', name: 'angle-depth', args: ['test/angle-depth-probe.ts'] },
  { group: 'highlighter', name: 'monarch-dialect', args: ['test/monarch-dialect.ts'] },
  { group: 'highlighter', name: 'object-names', args: ['test/object-names.ts'] },
  { group: 'highlighter', name: 'monarch-dialect/agreement', args: ['test/monarch-dialect.ts', '--agreement'], tier: 'ci' },
  { group: 'highlighter', name: 'raw-text-case-sites', args: ['test/raw-text-case-sites.ts'] },
  { group: 'core', name: 'indent-extensions', args: ['test/indent-extensions.ts'] },
  { group: 'core', name: 'inert-elements', args: ['test/inert-elements.ts'] },
  // the value of every text both parsers accept: a wrong tree is not seen by accepting and rejecting the same texts
  { group: 'yaml', name: 'values', args: ['test/yaml-values.ts'] },
  { group: 'yaml', name: 'issue12-regressions', args: ['test/yaml-issue12-regressions.ts'] },
  // the YAML TextMate site checks, one section each (formerly depth-witnesses, depth-sites, flow-sites,
  // compact-nest-sites, deepest-sibling, blockscalar-depth)
  { group: 'yaml', name: 'textmate-sites', args: ['test/yaml-sites.ts'] },
  { group: 'generative', name: 'scope≡role', args: ['test/generative.ts'] },
];
// The QUICK tier (`--quick`, the loop of seconds): the affected gates of this list run (sampled where
// a gate has a sample: CHECK_QUICK=1); every other affected gate is printed as left to `--changed` /
// CI. Chosen from the real failures of land/** branches (2026-11-22/23: which gates caught them) and
// the CI times (each about 3 s or less there, or sampled to that).
const QUICK_GATES = new Set([
  'emit-parity/portable-targets/lists', 'emit-parity/portable-targets/edits-small', 'emit-parity/define-parser-target',
  'emit-parity/toy-cst', 'emit-parity/guard-refutation', 'emit-parity/guard-lead', 'emit-parity/predictive-first',
  'emit-parity/parser-ir-library', 'core/recovery', 'core/template-holes', 'core/diagnostic-labels', 'core/issue-cases',
  'core/env-spec-regressions', 'core/nullable-rules', 'core/agnostic', 'core/tag-open-entry', 'core/left-recursion',
  'core/indent-extensions', 'core/inert-elements', 'core/text-dialect', 'conformance/js', 'conformance/js-checks', 'conformance/tsx', 'conformance/jsx', 'conformance/html', 'conformance/xml', 'highlighter/xml-scopes', 'conformance/gitconfig', 'highlighter/gitconfig-scopes',
  'conformance/ts-ast-structure', 'highlighter/textmate-guards', 'highlighter/tree-sitter-assertions', 'highlighter/textmate-dialect',
  'highlighter/textmate-diagnostics', 'highlighter/angle-depth', 'highlighter/monarch-dialect', 'highlighter/raw-text-case-sites',
  'highlighter/textmate-lookahead-words', 'highlighter/textmate-long-line', 'highlighter/textmate-modifier-follow', 'highlighter/real-code-style', 'yaml/textmate-sites', 'yaml/issue12-regressions',
]);
for (const g of GATES) if (QUICK_GATES.has(`${g.group}/${g.name}`)) g.quick = true;
if (QUICK_GATES.size !== GATES.filter((g) => g.quick).length) throw new Error('check.ts: a QUICK_GATES name names no gate');

// CI runs the gates as parallel JOBS (.github/workflows/ci.yml: the matrix of the `gates` job runs
// `check.ts --job=<name>` once per name; the `test` job then runs `check.ts --aggregate=<dir>` over
// their results, which fails unless every gate of GATES ran in exactly one job). A gate named here
// runs in that job, every other gate in DEFAULT_JOB. Balanced by the gates' CPU seconds on CI (the
// `cpu` column of the gate lines; a job of 4 cores finishes in about max(sum of its CPU / 4, its
// longest gate)), and the portable-targets gates that build the same grammars' Go / Rust parsers
// kept together, since the build cache is per runner (test/build-cache.ts).
// Balanced by CPU seconds on CI (49050312081, 49050826044). A runner is one of several CPU models,
// and the slowest seen (AMD EPYC 7763) takes about 1.5x the fastest (Xeon 6975P-C) on the same gate,
// so a job holds no more than about 270 s of the fastest's CPU and its longest gate decides its time.
const CI_JOBS: Record<string, string[]> = {
  // typescriptreact's edits (113 s), the longest gate, with the shards that build the same grammars
  'portable-a': ['emit-parity/portable-targets/edits-1', 'emit-parity/portable-targets/corpus-1', 'emit-parity/portable-targets/recovery-1', 'emit-parity/portable-targets/recovery-2', 'emit-parity/portable-targets/wide-2'],
  // typescript's and javascript's edits, javascript's wide corpus, recovery-3, test262
  'portable-b': ['emit-parity/portable-targets/edits-2', 'emit-parity/portable-targets/edits-3', 'emit-parity/portable-targets/recovery-3', 'emit-parity/portable-targets/wide-1', 'conformance/test262', 'conformance/checks-emit', 'conformance/checks-emit/test262'],
  // the small grammars, whose Go / Rust builds corpus-2 and lists share
  'portable-c': ['emit-parity/portable-targets/corpus-2', 'emit-parity/portable-targets/edits-4', 'emit-parity/portable-targets/lists', 'emit-parity/undefined-names'],
  // gates that build their own Go / Rust programs
  'native-a': ['emit-parity/shape-typed-rust', 'conformance/shape-typed-tsc', 'emit-parity/builder-reuse', 'emit-parity/alloc-work', 'emit-parity/parser-ir-library', 'emit-parity/look-extent'],
  'native-b': ['emit-parity/portable-targets/edits-small', 'core/cst-text-invariant', 'core/incremental-grammars', 'conformance/shape2-oracle', 'emit-parity/portable-work',
    'emit-parity/emit-standalone', 'emit-parity/parser-ir-split', 'emit-parity/lexer-reservation', 'emit-parity/bad-input', 'emit-parity/lexer-work', 'emit-parity/lex-family'],
};
const DEFAULT_JOB = 'rest';
// the type check of the whole project runs in this job
const TYPECHECK_JOB = DEFAULT_JOB;
const JOB_OF = new Map<string, string>();
for (const [job, labels] of Object.entries(CI_JOBS)) for (const l of labels) {
  if (!GATES.some((g) => `${g.group}/${g.name}` === l)) throw new Error(`check.ts: CI_JOBS.${job} names no gate: ${l}`);
  if (JOB_OF.has(l)) throw new Error(`check.ts: ${l} is in two CI jobs (${JOB_OF.get(l)}, ${job})`);
  JOB_OF.set(l, job);
}
const jobOf = (g: Gate): string => JOB_OF.get(`${g.group}/${g.name}`) ?? DEFAULT_JOB;
const JOBS = [...Object.keys(CI_JOBS), DEFAULT_JOB];

// Usage: check.ts [<substr>]                  every gate (CI), or those whose group/name holds substr
//        check.ts --changed [<base>] [<substr>] the INNER LOOP: the gates of tier other than 'ci'
//                                               whose inputs changed since <base> (default
//                                               origin/master: committed, staged, unstaged and
//                                               untracked changes); prints what it skips and why
//        check.ts --all ...                     with --changed: the 'ci' tier too
const argv = process.argv.slice(2);
//        check.ts --changed --list ...          only print what would run and what is skipped
//        check.ts --changed --commit=<rev> ...  the files <rev> changed (its diff from its parent)
//                                               instead of the working tree's: how long the inner
//                                               loop takes for a past commit
//        check.ts --job=<name>                  the gates of one CI job (CI_JOBS); --job=list prints the names
//        check.ts [--job=<name>] --list         only print the gates that would run
//        check.ts --aggregate=<dir>             the CI jobs' results (their CHECK_OUT_DIR, merged): every
//                                               gate's line and the total; fails unless every gate ran
//                                               in exactly one job and passed
const quickMode = argv.includes('--quick');
const changedMode = argv.includes('--changed') || quickMode;
const all = argv.includes('--all');
const listOnly = argv.includes('--list');
const commit = argv.find((a) => a.startsWith('--commit='))?.slice('--commit='.length);
const job = argv.find((a) => a.startsWith('--job='))?.slice('--job='.length);
const aggregate = argv.find((a) => a.startsWith('--aggregate='))?.slice('--aggregate='.length);
const rest = argv.filter((a) => a !== '--changed' && a !== '--quick' && a !== '--all' && a !== '--list' && !a.startsWith('--commit=') && !a.startsWith('--job=') && !a.startsWith('--aggregate='));
let base = 'origin/master';
if (changedMode && rest.length && !GATES.some((g) => (g.group + ' ' + g.name).includes(rest[0]!)) && !rest[0]!.startsWith('-')) base = rest.shift()!;
const filter = rest[0];
// (one filter: an argument after it was ignored, and `check.ts recovery --grammars=x` ran every grammar)
if (rest.length > 1) { console.error(`check.ts takes one filter; not understood: ${rest.slice(1).join(' ')} (a class's own options go to its file: node test/portable-recovery.ts --grammars=a,b)`); process.exit(1); }
if (job === 'list') { console.log(JSON.stringify(JOBS)); process.exit(0); }
if (job && !JOBS.includes(job)) { console.error(`no CI job "${job}" (CI_JOBS: ${JOBS.join(', ')})`); process.exit(1); }
let gates = filter ? GATES.filter((g) => (g.group + ' ' + g.name).includes(filter)) : GATES;
if (job) gates = gates.filter((g) => jobOf(g) === job);
if (!gates.length) { console.error(`no gate matches "${filter}"`); process.exit(1); }
if (listOnly && !changedMode) { for (const g of gates) console.log(`    → run  ${g.group}/${g.name}  (${g.args.join(' ')})`); console.log(`  ${gates.length} gate(s)`); process.exit(0); }

interface Result { gate: Gate; ok: boolean; ms: number; cpu?: number; summary: string; output: string }
const gateLine = (r: { ok: boolean; label: string; ms: number; cpu?: number; summary: string }): string =>
  `    ${r.ok ? '✓' : '✗'} ${r.label.padEnd(34)} ${String(r.ms).padStart(6)}ms${r.cpu === undefined ? '' : ` ${r.cpu.toFixed(1).padStart(6)}s cpu`}  ${r.ok ? r.summary : ''}`;

// The CI jobs' results: each job's CHECK_OUT_DIR holds results-<job>.json (written below); the
// directories merged into one are read here. A gate that ran in no job, or in two, fails the run:
// that is what makes the split into jobs unable to drop a gate.
if (aggregate) {
  type Rec = { label: string; job: string; ok: boolean; ms: number; cpu?: number; summary: string };
  const recs: Rec[] = [];
  for (const f of readdirSync(aggregate).filter((n) => /^results-.*\.json$/.test(n)).sort()) recs.push(...(JSON.parse(readFileSync(join(aggregate, f), 'utf8')) as Rec[]));
  const problems: string[] = [];
  let pass = 0;
  for (const g of GATES) {
    const label = `${g.group}/${g.name}`;
    const rs = recs.filter((r) => r.label === label);
    if (rs.length !== 1) { problems.push(`${label}: ran in ${rs.length ? `${rs.length} jobs (${rs.map((r) => r.job).join(', ')})` : `no job (its job: ${jobOf(g)})`}`); console.log(gateLine({ ok: false, label, ms: 0, summary: '' })); continue; }
    console.log(gateLine(rs[0]!));
    if (rs[0]!.ok) pass++; else problems.push(`${label}: failed in job ${rs[0]!.job} (its output: that job's log)`);
  }
  for (const r of recs) if (!GATES.some((g) => `${g.group}/${g.name}` === r.label)) problems.push(`${r.label}: ran in job ${r.job}, but is no gate of check.ts`);
  console.log(`\n  per job (wall s of its gates' run, CPU s of its gates):`);
  for (const j of [...new Set(recs.map((r) => r.job))]) {
    const rs = recs.filter((r) => r.job === j);
    console.log(`    ${j.padEnd(12)} ${String(rs.length).padStart(3)} gates  longest ${(Math.max(...rs.map((r) => r.ms)) / 1000).toFixed(0).padStart(4)} s  CPU ${rs.reduce((n, r) => n + (r.cpu ?? 0), 0).toFixed(0).padStart(5)} s`);
  }
  console.log(`\n${'─'.repeat(70)}`);
  console.log(`  ${pass}/${GATES.length} gates pass` + (problems.length ? `  — FAILED:\n${problems.map((p) => `    ${p}`).join('\n')}` : ' ✓'));
  process.exit(problems.length ? 1 : 0);
}

// The type check of the whole project (tsconfig.json: src, test, the grammar files), with the
// project's `typescript` (7: the native compiler; the parser oracle is `tsc-oracle`). It is the one
// invocation: every run without a gate filter does it first, `--quick` and `--changed` included
// (a few seconds; it reads the generated *.cst-match.ts, so `npm run gen` comes first).
if (!filter && !listOnly && (!job || job === TYPECHECK_JOB)) {
  const t0 = Date.now();
  try {
    execFileSync(join('node_modules', '.bin', 'tsc'), ['--noEmit', '-p', '.'], { encoding: 'utf8', stdio: 'pipe' });
    console.log(`    ✓ typecheck (tsc --noEmit, whole project) ${Date.now() - t0}ms`);
  } catch (e) {
    const out = e as { stdout?: string; stderr?: string };
    console.log(`    ✗ typecheck (tsc --noEmit, whole project) ${Date.now() - t0}ms\n${out.stdout ?? ''}${out.stderr ?? ''}`);
    process.exit(1);
  }
}

if (changedMode) {
  const { gateTargetDeps, gateDeps } = await import('./gate-deps.ts');
  const git = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8' }).split('\n').filter(Boolean);
  // Where HEAD left `base`: a shallow checkout has no such ref.
  const forkPoint = (): string => {
    try { return execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { console.error(`    The gates are chosen by what changed since ${base}, and git finds no common commit with it here: fetch ${base}, or run the full tier (node test/check.ts).`); process.exit(1); }
  };
  const changed = new Set(commit ? git('diff', '--name-only', `${commit}^`, commit) : [
    ...git('diff', '--name-only', forkPoint()),
    ...git('ls-files', '--others', '--exclude-standard'),
  ]);
  // A change to the runner, the package manifest or the TypeScript setup can affect every gate.
  const GLOBAL = ['test/check.ts', 'package.json', 'package-lock.json', 'tsconfig.json'];
  const global = GLOBAL.filter((f) => changed.has(f));
  console.log(`  --changed: ${changed.size} file(s) changed ${commit ? `by ${commit}` : `since ${base}`}${global.length ? ` (global: ${global.join(', ')})` : ''}`);
  const run: Gate[] = [], skipped: string[] = [], notQuick: Gate[] = [];
  for (const g of gates) {
    const label = `${g.group}/${g.name}`;
    const script = g.args.find((a) => a.endsWith('.ts'))!;
    // a gate of the ci tier runs when its own script changed: the change is to that gate
    if (g.tier === 'ci' && !all && !changed.has(script)) { skipped.push(`${label.padEnd(36)} tier ci (runs in CI; --all runs it)`); continue; }
    if (quickMode && !g.quick && !changed.has(script)) { notQuick.push(g); continue; }
    const { common, targets } = gateTargetDeps(script, g.reads, GENERATED);
    const size = common.size + [...targets.values()].reduce((n, t) => n + t.size, 0);
    const hitTargets = [...targets].filter(([, fs]) => [...changed].some((f) => fs.has(f))).map(([t]) => t);
    // the quick tier compiles a real grammar's Go parser when the Go target's own code changed
    if (quickMode && g.quick && hitTargets.includes('go')) g.env = { ...g.env, CHECK_QUICK_GO: '1' };
    if (global.length || [...changed].some((f) => common.has(f))) { run.push(g); continue; }
    if (!hitTargets.length) { skipped.push(`${label.padEnd(36)} none of its ${size} input file(s) changed`); continue; }
    // only target code changed: a gate that runs its targets apart runs those targets
    run.push(g.targets && hitTargets.length < targets.size ? { ...g, env: { ...g.env, CHECK_TARGETS: hitTargets.join(',') } } : g);
  }
  for (const s of skipped) console.log(`    · skip ${s}`);
  // the gates --changed would run that the quick tier leaves out: they run in `--changed` and CI
  const affected = notQuick.filter((g) => [...changed].some((f) => gateDeps(g.args.find((a) => a.endsWith('.ts'))!, g.reads, GENERATED).has(f)) || global.length);
  if (affected.length) console.log(`    · not in the quick tier (\`--changed\` and CI run them): ${affected.map((g) => `${g.group}/${g.name}`).join(', ')}`);
  gates = quickMode ? run.map((g) => (g.quick ? { ...g, env: { ...g.env, CHECK_QUICK: '1' } } : g)) : run;
  if (listOnly) { for (const g of gates) console.log(`    → run  ${g.group}/${g.name}${g.env ? `  (${Object.entries(g.env).map(([k, v]) => `${k}=${v}`).join(' ')})` : ''}`); console.log(`  ${gates.length} gate(s) to run, ${skipped.length} skipped`); process.exit(0); }
  if (!gates.length) { console.log('\n  no gate is affected by the change ✓'); process.exit(0); }
}

const lastLine = (s: string): string => { const ls = s.trimEnd().split('\n').filter((l) => l.trim()); return ls.length ? ls[ls.length - 1].trim().slice(0, 70) : ''; };


// Each gate is an independent subprocess (it re-emits its own parser and reads its own
// corpus), so they run CONCURRENTLY across a worker pool — the gates share no mutable
// state and write only into their own per-run scratch dirs (test/scratch.ts), so parallelism
// is safe — within one invocation and across concurrent ones — and turns the
// wall-clock from sum-of-gates into ~max(sum/pool, slowest-gate). Results stream as each
// finishes (completion order); the final summary is printed in gate order.
// With CHECK_TRACE_DEPS=1 (CI) each gate runs with test/trace-reads.ts preloaded, which lists the
// repository files it opened; a file test/gate-deps.ts does not derive for it fails the run below.
const TRACE = process.env.CHECK_TRACE_DEPS === '1' ? mkdtempSync(join(tmpdir(), 'monogram-check-trace-')) : null;
const traceFile = (gate: Gate) => join(TRACE!, `${gate.group}-${gate.name}`.replace(/[^A-Za-z0-9.-]/g, '_'));
// A gate's CPU seconds (user + sys, its subprocesses included: Go / Rust builds, the emitted parsers'
// runs) through GNU time where it exists (Linux): what the CI jobs' shards are balanced by, since a
// gate's wall time depends on what runs beside it.
const TIME = existsSync('/usr/bin/time') ? mkdtempSync(join(tmpdir(), 'monogram-check-cpu-')) : null;
function run(gate: Gate): Promise<Result> {
  const t0 = Date.now();
  const nodeArgs = TRACE ? ['--import', './test/trace-reads.ts', ...gate.args] : gate.args;
  const cpuFile = TIME && join(TIME, `${gate.group}-${gate.name}`.replace(/[^A-Za-z0-9.-]/g, '_'));
  const [cmd, args] = cpuFile ? ['/usr/bin/time', ['-q', '-f', '%U %S', '-o', cpuFile, 'node', ...nodeArgs]] : ['node', nodeArgs];
  const env = { ...process.env, ...gate.env, ...(TRACE ? { CHECK_TRACE: traceFile(gate) } : {}) };
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const output = (stdout ?? '') + (stderr ?? '');
      let cpu: number | undefined;
      if (cpuFile) { try { const [u, s] = readFileSync(cpuFile, 'utf8').trim().split('\n').pop()!.split(' ').map(Number); cpu = u + s; } catch { /* no record: the line shows none */ } }
      resolve({ gate, ok: !err, ms: Date.now() - t0, cpu, summary: lastLine(output), output });
    });
  });
}

// CI runs a gate per core (a GitHub runner: 4 cores, 16 GB); a developer box keeps two cores free.
const POOL = process.env.CI ? cpus().length : Math.max(2, cpus().length - 2);
// Shared prerequisites are brought in HERE, serially, before any gate runs: a gate never fetches
// into the clone while another gate may be doing the same (test/corpus-pin.ts).
{
  const { fetchCorpusCommit } = await import('./corpus-pin.ts');
  fetchCorpusCommit();
  if (gates.some((g) => g.name === 'real-code-style')) await (await import('./real-code.ts')).fetchSample();
}
const results: Result[] = [];
let next = 0;
// The 'ci' tier holds the long gates: they start first, so the slowest one is not the last to begin.
const queue = [...gates.filter((g) => g.tier === 'ci'), ...gates.filter((g) => g.tier !== 'ci')];
async function worker(): Promise<void> {
  while (next < queue.length) {
    const gate = queue[next++];
    const r = await run(gate);
    results.push(r);
    // CHECK_OUT_DIR (CI, uploaded as the job's `gate-output` artifact): every gate's whole output
    if (process.env.CHECK_OUT_DIR) { mkdirSync(process.env.CHECK_OUT_DIR, { recursive: true }); writeFileSync(join(process.env.CHECK_OUT_DIR, `${gate.group}-${gate.name}.txt`.replace(/[^A-Za-z0-9.-]/g, '_')), r.output); }
    process.stdout.write(gateLine({ ...r, label: r.gate.group + '/' + r.gate.name + (r.gate.env?.CHECK_TARGETS ? ` [${r.gate.env.CHECK_TARGETS}]` : '') + (r.gate.env?.CHECK_QUICK ? (r.gate.env.CHECK_QUICK_GO ? ' [quick+go]' : ' [quick]') : '') }) + '\n');
  }
}
await Promise.all(Array.from({ length: Math.min(POOL, gates.length) }, worker));

const ordered = gates.map((g) => results.find((r) => r.gate === g)!);
if (TRACE) {
  const { gateDeps } = await import('./gate-deps.ts');
  for (const r of ordered) {
    let traced: string[] = [];
    try { traced = readFileSync(traceFile(r.gate), 'utf8').split('\n').filter(Boolean); } catch { continue; }
    const deps = gateDeps(r.gate.args.find((a) => a.endsWith('.ts'))!, r.gate.reads, GENERATED);
    const missing = traced.filter((f) => !deps.has(f));
    if (!missing.length) continue;
    r.ok = false;
    r.output += `\n✗ gate-deps: the gate opened ${missing.length} repository file(s) test/gate-deps.ts does not derive for it, so \`check.ts --changed\` could skip it wrongly: ${missing.join(', ')}\n  name each in the gate's \`reads\` (test/check.ts), or make the path a literal in the gate's source`;
  }
  rmSync(TRACE, { recursive: true, force: true });
}
if (TIME) rmSync(TIME, { recursive: true, force: true });
const failed = ordered.filter((r) => !r.ok);
// CHECK_OUT_DIR: the run's results for `check.ts --aggregate` (CI: one file per job, read by the `test` job)
if (process.env.CHECK_OUT_DIR) {
  mkdirSync(process.env.CHECK_OUT_DIR, { recursive: true });
  writeFileSync(join(process.env.CHECK_OUT_DIR, `results-${job ?? 'all'}.json`), JSON.stringify(ordered.map((r) => ({ label: `${r.gate.group}/${r.gate.name}`, job: job ?? 'all', ok: r.ok, ms: r.ms, cpu: r.cpu, summary: r.summary }))));
}
console.log(`\n${'─'.repeat(70)}`);
console.log(`  ${ordered.length - failed.length}/${ordered.length} gates pass` + (failed.length ? `  — FAILED: ${failed.map((f) => f.gate.name).join(', ')}` : ' ✓'));
for (const f of failed) {
  console.log(`\n── ✗ ${f.gate.name} (node ${f.gate.args.join(' ')}) ──`);
  console.log(f.output.trimEnd().split('\n').slice(-25).join('\n'));
}
process.exit(failed.length ? 1 : 0);
