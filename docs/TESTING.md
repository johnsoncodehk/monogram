# Testing — the report taxonomy

The suite produces **four kinds of report**, each answering a different question. They are
*not* interchangeable, and no one number is "the" test result. Read them in this order.

| Kind | Question it answers | One command | Output |
|---|---|---|---|
| **1. Gate** | Is the repo CORRECT? (pass/fail) | `npm run check` | one ✓/✗ summary + exit code |
| **2. Metric** | How does Monogram compare to the OFFICIAL grammar/parser? | `npm run coverage:table` | the coverage table in [RESULTS.md](RESULTS.md) |
| **3. Ledger** | What valid-input highlighter GAPS exist that the metric is blind to? | `npm run ledger` | `KNOWN-GAPS.md` (+ auto-filed issues) |
| **4. Bench** | How fast / how much is covered? (informational) | `npm run bench:*`, `npm run bench:perf` | per-tool numbers, on demand |

---

## 1. Gates — `npm run check`

The CI-blocking pass/fail checks. One runner, one ✓/✗ table, one
exit code — instead of a dozen scripts with a dozen formats. Covers: sanity / agnostic /
issue-cases · conformance (js, tsx, jsx, html, xml, gitconfig, test262) · highlighter guards + RedCMD
diagnostics + Monarch + HTML embed/lexer · YAML issue-12 + the TextMate site checks · the
generative **scope≡role** check (with its detector's mutation proof). `node test/check.ts <substr>`
runs a subset (e.g. `… yaml`).

Gates that need an external corpus (the TypeScript conformance corpus at `/tmp/ts-repo`, test262 at
`/tmp/test262`; CI clones both) say NOT RUN without it and fail.

### Records that are not gates

- `docs/ALLOCATIONS.md` (what one parse allocates per target, by site) is a REPORT: `node
  test/alloc-work.ts --write` writes it, and the README auto-regen workflow (`readme-bench.yml`)
  rewrites it on master. The gate `alloc-work` checks only its invariants: per-token counts do not
  grow with the input, a Go parse allocates at most 5% more bytes than growing its result's
  slices by append costs, and a reused Go builder allocates nothing.
- `docs/emit-sizes.json` (emitted parser bytes) is compared by the `measure profile` job, which
  lists a size more than ±0.25% from the record as a regression. A landing that changes a size on
  purpose re-records it (`node test/emit-size-record.ts --write`).

### Gate renames, merges and deletions (2026-11-23)

The old gates map to new ones as follows. Cases are each gate's own count line, or ✓ lines /
`fail(` sites where it prints none. "before" is the absorber's cases plus the absorbed gate's.

| old gate | now | cases before → after (dropped) |
|---|---|---|
| emit-parity/ast-builder | emit-parity/builder-reuse | 343 + 115 → 448 (10: the demo ESTree golden) |
| emit-parity/emit-tsc-gate | emit-parity/emit-standalone (also tsc --strict on js, jsx, tsx) | 83 + 6 → 86 (3 duplicate tsc runs) |
| emit-parity/emit-tokenize | emit-parity/emit-reentrancy | 63 + 39 → 100 (2; 13 reduced to what lexer-verify does not check) |
| emit-parity/emit-ts-cst | emit-parity/parser-ir-split | 80 + 21 → 101 |
| emit-parity/shape-codegen | emit-parity/shape-parity (deleted with the first shape generation; its CST half is emit-parity/toy-cst) | 85 + 21 → 105 (1 duplicate) |
| emit-parity/syntax-agnostic | emit-parity/define-parser-target | 16 + 4 → 20 checks |
| emit-parity/relex-family | emit-parity/lex-family (tier ci) | 45 + 5 → 50 checks |
| core/incremental-verify | core/incremental-grammars | 29,109 + 256 → 29,245 steps (120 seeded random steps) |
| core/refactor-guard | CURATED_TS_CST of test/emit-corpus.ts (target-js-verify, emit-reject-messages) | 112 → 107 snippets (5 exact duplicates) |
| highlighter/html-monarch | highlighter/monarch-dialect | 150 rows + 14 checks → 164 rows |
| highlighter/html-embed-js | highlighter/raw-text-case-sites | 16 + 7 → 16 cells + 7 checks |
| highlighter/self-close-sites | generative/scope≡role | 6 languages, 32 cells → same |
| generative/gap-ledger-selftest | generative/scope≡role (its mutation proof and classifier locks) | 13 → 6 moved, 7 ledger-only dropped |
| yaml/depth-witnesses, depth-sites, flow-sites, compact-nest-sites, deepest-sibling, blockscalar-depth | yaml/textmate-sites (`test/yaml-sites.ts`) | 22 + 16 + 8 + 57 + 576 + 72 → 751 |
| emit-parity/decision-dead | emit-parity/decision-report (the witnesses, then the dead alternatives; the pages are `npm run gen` outputs) | unchanged |
| emit-parity/portable-targets/edits-1 … edits-5 | edits-1, edits-2 | unchanged (grammars regrouped) |
| conformance/js-corpus | deleted, with `docs/JS-CONFORMANCE.md` (test262 is JavaScript's oracle) | |
| generative/gap-ledger-check | deleted (`npm run ledger:check` remains, for gap-issues.yml) | |
| highlighter/textmate-capture-patterns | deleted (a pinned count with no decision attached) | |
| emit-parity/emit-size-record | not a gate: the profile job compares the record | |

`conformance/test262` measures the JS grammar against test262, JavaScript's own conformance suite: every
test under `test/language/` and `test/annexB/language/` of the checkout at `/tmp/test262` (pin:
`test/test262.sha`, the one place it is stated; CI clones it), each test's expected parse verdict read
from its front matter. Every disagreement carries a cause class (`test/test262-classes.ts`); the files
are pinned in `test/test262-record.txt` and the scoreboard in the generated `docs/TEST262.md`
(regenerate: `node test/test262.ts --write`). A file moving in either direction fails it until recorded.

`conformance/cpython` (`node test/cpython.ts`; not a gate of `check.ts` but the CI job `python`, which
installs the oracle) measures `python.ts` (interpreter) against `ast.parse` of Python 3.10.12 over every
`.py` file of CPython's `Lib/` at the pin in `test/cpython.sha` (the job clones it; locally
`~/.cache/monogram-agents/restore-cpython.sh <repo>`; another Python is NOT RUN). Every
disagreement carries a cause class (in `test/cpython.ts`); the files are pinned in
`test/cpython-record.txt` (regenerate: `node test/cpython.ts --write`). It is the second language's
oracle: [docs/SECOND-LANGUAGE.md](SECOND-LANGUAGE.md).

`highlighter/monarch-dialect/agreement` (`node test/monarch-dialect.ts --agreement`, tier ci) runs
the committed TextMate and Monarch grammars of javascript and typescript over the same real code and
counts their disagreements by class against `test/textmate-monarch-agreement.json`. It is a one-sided
record. It FAILS when a class rises above the record, when a new class appears, or when a corpus's
agreement percentage falls. A class that FALLS passes, printing one line (`fell: … re-record when
convenient`), for every class, small ones included: a disagreement that disappears is never a
failure, so a grammar landing is never stopped by an improvement it brings to the highlighters. The
landing that improves the agreement on purpose re-records it (`--write`), so the record stays that
landing's evidence.

`conformance/verdict-scan` (`node test/verdict-scan.ts`, tier ci, about 15 s) measures the interpreter's
VERDICT against the language's own parsers on small inputs generated from each grammar's operator and
continuation tables (`verdictInputs(grammar, lang)`): every operand form as the left operand of every
continuation and inside every operand slot, in a statement and an assignment, and for TypeScript every
type form beside every type continuation and in every type slot. The oracles: tsc's parser for
TypeScript, acorn and tsc's JS mode for JavaScript (tsc here, and in every oracle-based gate and
record, is the package `tsc-oracle`, the classic compiler `typescript@5.9.3` pinned exactly; the
project's `typescript` is 7, the type checker only). OWED: the oracle stays on 5.9.3 because
TypeScript 7 ships no stable parser API (its package's `.` export is a version file; the API is
under `unstable/*`); moving needs a stable 7 API giving a source file's syntax tree and parse
diagnostics, then one re-record of every oracle-based record (verdict scan, test262, conformance).
It sees what no engine-against-engine gate can:
a defect every engine shares (all engines derive from one grammar and one set of mechanisms). Each
disagreement falls in a CLASS with a disposition (engine / grammar / lexer / policy /
oracle-tolerance / oracle-defect); the record `test/verdict-scan-record.txt` holds each class's count
and shortest witness. Green: no disagreement outside a class and no class growing; a class that
shrinks or vanishes is a fix: a landing that fixes a class re-records the scan in the same landing
(`node test/verdict-scan.ts --write`, and `--python --write` in the Python job's environment, a CPython
3.10.12 named by `MONOGRAM_PYTHON`), and the diff of the record is the evidence. Its
Python half (`--python`, record `test/verdict-scan-python-record.txt`) runs in the `python` CI job,
against `ast.parse` of the same Python 3.10.12.

A gate is binary and authoritative: if `npm run check` is green, every guaranteed property holds.

### The inner loop — `node test/check.ts --changed [<base>]`

What an agent or a developer runs while working: only the gates whose inputs changed since `<base>`
(default `origin/master`; committed, staged, unstaged and untracked changes all count), and only the
gates not of tier `ci`. A gate's inputs are DERIVED from its source by `test/gate-deps.ts` (its module
graph and every repository path a string literal in it names; a template's holes match any text),
plus the `reads` its entry in `test/check.ts` declares; a generated file that git ignores
(`*.cst-match.ts`) stands for its generator and grammar, `GENERATED` in `test/check.ts`; a change to `test/check.ts`, `package.json`,
the lockfile or `tsconfig.json` runs every gate. It prints each skipped gate and why. It GUARANTEES
that no skipped gate of the inner tier could have seen the change: CI runs every gate with
`CHECK_TRACE_DEPS=1`, which traces the files each gate opens and fails when one is not among its
derived inputs. It does NOT run the `ci` tier (whole-corpus crosses and gates of more than about ten
seconds: the portable-targets corpus / edits / recovery classes, test262, textmate-mutation, look-extent,
…): those run in CI on every `land/**` push and on master, `--changed --all` runs them too, and a
`ci`-tier gate whose own script changed runs in the inner loop (the change is to that gate). It
assumes the generated artifacts are current (`npm run gen`). Inputs are split BY TARGET: each emit
target's module (`src/targets/target-ts.ts`, `src/targets/target-go.ts`, `src/targets/target-rust.ts`)
imports only the core `src/targets/target.ts`, never another target (`src/emit.ts`, the public surface,
re-exports all three: a gate that imports it depends on every target), so a gate of one target does
not run for another target's change; a gate marked `targets: true` (the portable-targets classes),
whose inputs changed only in some targets' code, runs with `CHECK_TARGETS=<those targets>` and checks
only them (the TypeScript target, their reference, always runs). A test-only or docs change takes
seconds; a grammar or generator change runs most of the inner tier (see the commit message of the
landing that introduced it for measured times).

### The tiers: `--quick`, `--changed`, CI

Three tiers for three moments, each a subset of the next, all selected by the same derived inputs:

| tier | command | what runs | when |
|---|---|---|---|
| quick | `node test/check.ts --quick` | the affected gates listed in `QUICK_GATES` (`test/check.ts`), each with `CHECK_QUICK=1`: its declared sample | after every edit: it must stay in seconds |
| inner | `node test/check.ts --changed` | every affected gate not of tier `ci`, whole | before pushing a `land/**` branch |
| CI | `node test/check.ts --job=<name>` per job of `CI_JOBS` in parallel, then `--aggregate` (every push of `land/**`, master) | every gate, the `ci` tier included, whole, each in exactly one job (the `test` job fails otherwise); plus the other jobs (tree-sitter, engine parity over the full corpus, the artifacts' drift) | the truth |

A push to master does not run the gates a second time on a commit that already has a green CI run:
the landing queue checks a batch on `land/q-batch` and fast-forwards master to that same commit. The
`reuse` job of `ci.yml` finds that run (`test/ci-green-run.sh`: the same commit, a push, green, every
gate's result there and passed) and the `test` job reads its results and names it; the other jobs run
as ever. Anything less (a refreshed README on top, an equal tree under another commit, a red run
beside the green one, an API error) runs the gates. The nightly run and a run by hand always do.

A newer push of a `land/**` branch cancels the older runs of that branch (CI and `measure profile`):
read the run of the newest commit. Nothing else is cancelled by a push: not master's runs, not
another branch's, not the nightly run, a run by hand or a re-run.

A red quick run is a real failure of the change (fix it before going on); a green quick run is
NOT a green `--changed`, and a green `--changed` is not a green CI. The quick tier is not asked to
catch everything: it is the part of `--changed` that fits in seconds.

The quick tier's samples (`QUICK` in `test/check-targets.ts`): the portable-targets classes run
three grammars (`calc`, `templatejs`, and `javascript` on the TypeScript target only:
`QUICK_GRAMMARS` in `test/portable-harness.ts`), and `javascript` on Go too when the Go target's own
code changed (`CHECK_QUICK_GO=1`, set by `check.ts`: only a Go compile sees a variable declared and
not used, the commonest Go printer mistake, and a small grammar's parser may not reach the code that
has it); define-parser-target prints its fixtures but not the javascript grammar; edits-small runs one in
three of its exhaustive one-character edits (`QUICK_EDIT_STRIDE`,
`test/portable-edits.ts`); `parser-ir-library` runs its source checks of every target's emitted library (the
exported surface, package-level state, imports) and the TypeScript target's runtime checks, not the
Go / Rust build and run. A gate in `QUICK_GATES` without a sample runs whole (it costs about a
second). `--quick` prints the affected gates it leaves out.

Measured cost (`.github/workflows/measure-inner-loop.yml`, a 4-core runner, seconds, cold = empty
build cache and Go cache / warm = the same command again; the change is the named commit's files):

| change (commit) | `--quick`: gates, cold s, warm s | `--changed`: gates, cold s, warm s |
|---|---|---|
| docs (c6cab09) | 0, 0.6, 0.5 | 0, 0.7, 0.6 |
| a test script (d6d12b8) | 1, 13.3, 13.2 | 1, 13.3, 13.2 |
| Rust printer (9164d57) | 4, 4.0, 2.4 | 10, 80.1, 19.9 |
| Go printer (11a7c70) | 5, 19.3, 2.9 | 11, 89.2, 19.9 |
| generator (211029f) | 9, 24.2, 7.1 | 15, 100.6, 24.7 |
| grammar (de35876) | 30, 25.6, 14.8 | 48, 151.7, 76.0 |

(run 45274009651; the same table on another runner of the same kind, 45263725570, is 15-30% faster
throughout: read the rows against each other, not as absolutes.) Cold includes Go's own build cache
emptied; in the loop of edits the Go cache is warm and only the changed parser is compiled, so a Go
printer edit costs between the two columns. A test script that changed runs whole, whatever its tier (here a 13 s gate).

On the shared 2-core dev box the same Rust printer change took 17.5 s warm at a load of 5.6 to 6.5
(three other agents' heavy commands beside it; each of its four gates 4 to 9 s, four to six times
the runner): on a box that oversubscribed the quick tier does not reach 10 s, and the number moves
with the load more than with the tier.

What each tier catches, measured on the real failures of `land/**` branches (2026-11-22/23: the
first failing head of each, put back onto the tree; `test/inner-loop-measure.sh catch`, judged by
the failing gate and message of the original CI run): of the 12 that reproduce, `--quick` caught 7
(a probable eighth), `--changed` 10, CI all 12. The quick tier's misses, by class:
- a Go compile error in code only a real grammar's parser reaches (land/decisions-commit: `declared
  and not used` in the javascript grammar's Go parser; `--changed` caught it in the native gates).
  Since covered: `CHECK_QUICK_GO` compiles the javascript grammar's Go parser when the Go target's
  code changed. The failure itself no longer reproduces on today's tree (its put-back conflicts with
  later work), so the class is shown by a mutation (measure-inner-loop's `go-unused` job, run
  45277371255): a variable declared and not used in the relexable lexer's regex-context state, which
  calc's and templatejs's parsers do not print, fails `--quick` in portable-targets/lists (`declared
  and not used: unusedProbe`, the javascript grammar's Go build); edits-small, on the small
  grammars' Go builds, passes.
- an emitted module under `tsc --strict` (land/regions-spec-lex-error: `emit-standalone`, a
  `--changed` gate, then on jsTarget's code; it now checks the TypeScript target's modules).
- inputs only the wide corpora hold (land/lexer-ident-ext, land/lexer-small-items: a Unicode
  identifier and a lexer item seen only by the parity corpus / edits-2 / wide / test262, the `ci`
  tier). `--changed` misses them too: only CI sees this class.

What `--quick` does not run at all: a Rust parser of a real grammar, the Go parser of a real grammar
unless the Go target changed, the Go / Rust library build and run, every `ci`-tier gate (the parity
corpus, edits-1 / edits-2, recovery, wide, test262, look-extent, textmate-mutation, ...), the native work
and allocation gates (portable-work, lexer-work, lexer-reservation, builder-reuse,
parser-ir-split, alloc-work), the standalone type check of emitted modules (emit-standalone), and the
generated artifacts' drift (CI runs `npm run gen` and diffs).

The caches (`test/build-cache.ts`, `test/emit-cache.ts`): Go / Rust builds and emitted parsers are
kept under `<os tmpdir>/monogram-build-cache/`, keyed by content (a changed input misses; nothing to
invalidate by hand); entries older than a day, then the least recently used above 3 GB, are dropped.
To clear: `rm -rf "$(node -p 'require("os").tmpdir()')/monogram-build-cache"`; to bypass the
emission cache: `MONOGRAM_EMIT_CACHE=0`.

### Before adding a gate

Name the real failure it would catch that no existing gate catches. Prefer widening the inputs of an
existing check (a new row, a new corpus, a new grammar) to adding a gate; a number pinned with no
decision attached to it is a report, not a gate.

### The portable-targets gates

`emit-parity/portable-targets/*` prove the portable TypeScript, Go and Rust parsers ≡ the interpreter.
`test/portable-harness.ts` holds what the classes share (the runners, emission, the Go / Rust BUILD
CACHE: an entry per sha-256 of the emitted sources, the build command and the toolchain, under
`<tmpdir>/monogram-build-cache/`, built once by whichever process takes its lock, swept when unused
for 24 h or above 3 GB); `test/portable-cases.ts` the grammars and their hand-written lists; one file
per class: `portable-lists.ts` (lists, tok-spans, Unicode, default prefix, empty
entry), `portable-edits.ts` (one-character edits, edit sessions), `portable-corpus.ts` (the parity
corpus: verdict, CST byte for byte, tokens, literal ids, Doc; sharded by grammar in `check.ts`),
`portable-recovery.ts` (total parsing). `--grammars=a,b` (or `PORTABLE_GRAMMARS`) and
`PORTABLE_TARGETS=go,rust` narrow a run; a grammar the class does not run is an error, not a pass.

### The edit fuzzer — `test/fuzz-edits.ts` (nightly, not a gate)

The edit gates replay fixed matrices (every one-character edit of a few documents, hand-written
sessions); the fuzzer draws random edit sessions instead, and found a relex defect those matrices
missed (a Vue text token directly before a `{{ }}`, fixed in d85403bc). A session is a small text
of 2 to 11 of the grammar's accepted snippets (`test/portable-cases.ts`) and up to 40 edits; one
session in four opens on an empty, blank or comment-only text and gets those snippets with its first
edit. After EVERY edit it compares, in the TypeScript target:

- the total document (`createTotalDoc`, validating): its relexed tokens ≡ a fresh total lex's, and
  its tree, diagnostics and strict error ≡ a fresh `parseTotal`'s;
- the strict document (`createDoc`, validating): its relexed stream and tree ≡ a fresh parse's, and
  its root ≡ a fresh `parse`'s (none where that rejects).

Three generators: `raw` (1 to 3 characters inserted, deleted or replaced at an offset of the text or
inside one of its tokens, the inserted text a token or a character of the snippets, or the last edit
undone: most of these edits leave a broken text, so they exercise relex and recovery), `valid`
(a whole line replaced, inserted or deleted with a snippet, a token replaced by another of its kind,
whitespace inserted or deleted between tokens, a `()` `[]` `{}` group duplicated, deleted or
emptied, an undo; the first of up to 8 such candidates that a fresh parse accepts is applied, and
one edit in ten as it comes, so most of these edits go from a valid text to a valid one, where the
strict document reuses its rows), and `held` (a valid text broken at one place, a bracket, a quote or a comment opened, edited
while it is broken, then repaired: the rows a document keeps meanwhile must be the right ones). A mismatch is shrunk and printed as `REPRO {grammar, mode, seed,
t0, log}`; the run then exits 1. Each run prints, per grammar and generator, the share of edits that
leave a valid text and the rows reused per edit.

A generator of its own, `deep`, keeps to texts at the nesting limit: brackets, elements or `if`s nested to it or up to three levels
below, edited at the innermost place. A parse that passes the limit in an attempt it then drops is refused after it has read, and
reused, the whole text; no other generator nests that far.

- `node test/fuzz-edits.ts --grammars=vuetpl --seed=3 --edits=20000` (defaults: the 24 grammars of
  the edit gates, all three generators, 2,000 edits each; `--seconds=S` bounds each grammar's generator).
- `node test/fuzz-edits.ts --replay='<the REPRO JSON>'` replays one session and prints the first
  edit whose documents differ, both alignments and the first differing node.
- `--targets=go,rust` also replays every session through those targets' total documents (each state's
  tokens ≡ a fresh total lex, its tree and diagnostics ≡ that target's own `parseTotal`) and their
  strict documents (the document's own validation holds, and its tree ≡ that target's own fresh
  parse, none where that rejects).
- The workflow `fuzz-edits.yml` runs it nightly (seed = the date, 40,000 edits per grammar and
  generator, at most 60 s each, TypeScript target; a second job replays sessions with
  `--targets=go,rust`, a subset of the grammars per weekday, each grammar once a week) and on demand
  (`gh workflow run fuzz-edits.yml -f seed=… -f edits=… -f grammars=… -f targets=go,rust`); a failed run's summary holds the repro and its replay
  command. Per push, `emit-parity/fuzz-edits-smoke` (`--smoke`: javascript, 60 edits of each
  generator, about 3 s) only proves that the fuzzer still runs.

What it does not cover: texts of a few hundred characters at most (tens of tokens; a relex window or
a reuse table over thousands of tokens is the edit gates' `large` scenarios); characters beyond those
of the snippets (Unicode only as far as the accept lists hold it); soft texts (an unterminated token
the total lex reports) only as far as raw edits make them; a builder other than the CST. Every grammar
of `test/portable-cases.ts` can be driven (`--grammars=`); a grammar that declares target contexts
(python's, the pattern fixtures) has no total document, so its strict document alone is fuzzed.

## 2. Metrics — `npm run coverage:table`

The COMPARATIVE numbers (Monogram **vs the official** grammar / parser) [RESULTS.md](RESULTS.md) publishes:
- **Parser** (`test/src-coverage*`) — Monogram's accept/reject (and HTML tree shape) vs the
  official parser, weighted by the official parser's own branch coverage.
- **Highlighter** (`test/style-grade.ts`) — what themes draw wrong on a pinned sample of real code, with
  Monogram's TextMate grammar and with the official one, against the official parser's roles
  (`test/style-roles.ts`); how it counts is in
  [HIGHLIGHTER-EVIDENCE.md](HIGHLIGHTER-EVIDENCE.md#reading-the-coverage-table).

- **Highlighter, one theme at a time** (`test/style-kinds.ts`) — the tokens that in at least one of ten themes one grammar draws wrong and the other does not, or draws in two looks, where
  `style-grade.ts` asks for a default theme or four of ten. Its judge is the gate `highlighter/kinds-judge` (`--cases`); its counts are no gate.

The parser metric needs the external corpora (the TS repo, Test262, yaml-test-suite), the highlighter
one the official grammars, themes and real code of `test/real-code.ts` (`node test/real-code.ts --fetch`, about
1 GB in `/tmp/monogram-real-code`), so they run in the README-bench workflow, **not** in `check`. Both run
through ONE driver each (`style-grade.ts <lang>`, `src-coverage-run.ts <lang>`).

The gate `highlighter/real-code-style` (`node test/style-grade.ts --gate`) is the highlighter metric on a few
files per grammar, generated grammars only: it fails when a region of the grammar is still open after the
code it stands for has ended (`test/style-leaks.ts`; the message names the rule and where it was opened), and when more
tokens are drawn wrong, or more edits recolour the lines below them (code being typed), than `test/style-record.json` holds. When a change draws fewer wrong it fails
too, until the better number is kept with `node test/style-grade.ts --gate --write`: a record left too high
would let the next change lose the gain unseen. `test/check.ts` fetches the files (about 5 MB, once) before the gates start.

`node test/style-grade.ts --typing` (five minutes, every night in the workflow `code-being-typed.yml`, not a gate) is about code being typed
alone: every kind of unfinished line, put into the whole sample. It fails when more lines below change colour after one kind of edit than
`test/style-typing-record.json` holds for it. There is no tolerance: the count is the same on every run. A better number it writes into the
record. Whoever changes `src/editor/gen-textmate.ts` runs it before the change goes to master and commits the record: a night finds a loss only
afterwards, and a gain nobody recorded can be lost unseen. It also names the kinds after which more
lines change than with VS Code's grammar. The averages over all kinds were better than VS Code's while an unfinished tag above another tag
was twice as bad as theirs. A red night is seen on the repository's Actions page and in GitHub's mail about a failed scheduled run.

> A metric number is **comparative and bounded**: it speaks of the *fixed corpus* it was
> taken on, never of all code.

## 3. Ledger — `KNOWN-GAPS.md` (`npm run ledger`)

The metrics above are corpus-bound — so they are
structurally blind to a whole class of real bugs. The **generative scope≡role check**
(`test/generative.ts`, a gate) is **floor-blind** and **systematic** (it generates inputs from the
grammar, deterministically), so it finds divergences where Monogram's own highlighter disagrees
with its own parser. `test/gap-ledger.ts` operationalizes those into `KNOWN-GAPS.md`: each gap is
**delta-debug-minimized**, **oracle-classified** (only valid-input gaps kept), and **fingerprinted**
(stable across commits). `.github/workflows/gap-issues.yml` projects the ledger onto GitHub issues
idempotently (open on appearance, auto-close on fix).

### The random run — `test/random-run.ts` (nightly, not a gate)

The interpreter and every generated parser work from one analysis of a grammar, and the generated `check` and typed trees from one plan of a
spec: a mistake there is the same in all of them, and no gate that compares them with each other sees it. People who write a grammar of their
own met a dozen of these that the grammars of this repository do not have. The random run draws small grammars, checks specs and typed shapes,
and holds what ships against a reading that has less in common with it:

| part | drawn by | what ships | held against |
|---|---|---|---|
| `sets` | `test/random-grammar.ts` | the interpreter, the generated TypeScript parser | the interpreter without start sets |
| `checks` | `test/random-checks.ts` | the generated `check` | the walk over the tree by the spec itself (`checkTree`) |
| `shapes` | `test/random-shapes.ts`, with small grammars of its own | the generated typed parser | the shape itself (`evaluateShape`) |

- `node test/random-run.ts --seed=20261224 [--sets=N] [--checks=N] [--shapes=N]`: the cases of a seed.
- `node test/random-run.ts --part=sets --case=202612240017`: one case again.

The first three failures of each part are cut down, text and grammar, and printed as source that can be pasted into a file, with both
readings and the command that does the case again. A reading that does not end, and an error that is no message of ours, are failures too.
The counts below each part say what the generator refused and why, and which faults are known and not cured yet (`KNOWN` in
`test/random-parts.ts`). The job `random` of `fuzz-edits.yml` runs all three every night with the date as seed. The gates
`start-sets`, `checks-emit` and `random-shapes` do a few fixed cases of each on every change.

It does not see: what the interpreter without start sets shares with the others (the operator loop and its levels, the lexer, the memo), Go and
Rust, grammars with indentation or markup, a second entry rule, assignment targets, recovery, edits.

### Why a gate AND a metric, AND a ledger — they catch DIFFERENT classes

- A **metric** "Monogram-wrong" is a disagreement with the EXTERNAL oracle (tsc / the official
  grammar) — mostly *semantic identifier* roles (is `e` a type or a value?). Monogram's parser and
  highlighter **agree** there (self-consistent); they just make a different *semantic* call than
  tsc. The gate/ledger can't see it (no self-inconsistency, and a CFG can't decide it).
- A **ledger/gate** gap is a disagreement between Monogram's highlighter and its own PARSER — a
  *structural* mis-paint (a `-` indicator scoped as a string/name) the metric floors out and the
  corpus may never contain. The metric can't see it.

Neither subsumes the other. `check` (self-consistency) does **not** replace the metric
(external-semantic alignment) or the negative tests — round-trip proves only self-consistency.

## 4. Bench — on demand

`npm run bench:perf`, `bench:html-official`, `bench:issues` (the bug ledger in `HIGHLIGHTER-EVIDENCE.md`, its summary in `RESULTS.md`),
`gate:tree-sitter`, `compat`. Informational — perf, official-comparison detail, repo-compat. Not gates.

---

### TL;DR

```
npm run check          # gates — is it correct? (one ✓/✗ summary)
npm run coverage:table # metrics — how it compares to official (docs/RESULTS.md table)
npm run ledger         # ledger — valid-input gaps the metric is blind to (KNOWN-GAPS.md)
```
