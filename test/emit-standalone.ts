// Gate: an emitted jsTarget module is a self-contained deliverable.
//
// For every lexing mode the JS target supports (TypeScript: token stream, YAML: indent,
// HTML: markup, envspec: newline) the emitted source
//   1. has no import / require / dynamic import / import.meta and no producer filesystem path;
//   2. type-checks ALONE under `tsc --strict` from a temp directory outside the repository;
//   3. runs there under plain `node` (no monogram source reachable) and, per sample, agrees
//      with the runtime interpreter on accept/reject and the CST, and with the frozen lexer
//      golden on the full token stream (or lex error).
// The other shipped grammars (JavaScript, TypeScript React, JavaScript React) are type-checked
// too: their emitted module alone under `tsc --strict`, in one tsc run (formerly emit-tsc-gate:
// every grammar's emission — token width, mode-specific lexer code, empty vocab sets — stays
// type-sound and erasable).
// The portable TypeScript target's modules (default and with total parsing) type-check alone
// under `tsc --strict` plus noUnusedLocals, noUnusedParameters, allowUnusedLabels: false,
// allowUnreachableCode: false: an emitted module contains nothing unused (target-js is exempt
// from those four: see the section at the end).
//
//   node test/emit-standalone.ts
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { emitHighlighter } from '../src/emit.ts';
import { jsTarget } from '../src/targets/target-js.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { goldenStream, streamOf } from './golden-lexer.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { scratchDir } from './scratch.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const TSC = join(ROOT, 'node_modules', '.bin', 'tsc');

let ok = 0, fail = 0;
const check = (label: string, cond: boolean, detail = '') => {
  if (cond) ok++;
  else { fail++; console.log(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
};

const CASES: { name: string; path: string; samples: string[] }[] = [
  { name: 'typescript', path: '../typescript.ts', samples: ['let a = 1 + b;\n', 'function f(x: number) { return `t${x}` / 2; }\n', 'const r = /a+b/g.test(s);', 'let = ;'] },
  { name: 'yaml', path: '../yaml.ts', samples: ['a: 1\nb:\n  - x\n  - y\nc: {k: v, n: [1, 2]}\n', '# comment\nkey: "quoted"\nblock: |\n  line one\n  line two\n', 'a:\n'] },
  { name: 'html', path: '../html.ts', samples: ['<div class="a">hi<br>there</div>', '<!-- c --><p>a < b</p><script>if (a < b) {}</script>', '<ul><li>one</li><li>two</li></ul>', '<p>unclosed <b>bold'] },
  { name: 'envspec', path: './fixtures/envspec.ts', samples: ['A=1\nB=2\n', 'A=fn(1,\n2)\nB=3\n', 'A=1\n# c\nB=2', 'A=1\n\n\nB=2'] },
];

// The direct highlighter's expected spans (start, end, role) per input: see its check at the end.
const HIGHLIGHT_GOLDEN: { grammar: 'typescript' | 'javascript'; src: string; tree: boolean; spans: [number, number, string][] }[] = [
  { grammar: 'typescript', src: "function f<T>(x: T): Map<T, number> {}", tree: true, spans: [[0, 8, 'storage.type.function'], [9, 10, 'entity.name.function'], [10, 11, 'punctuation.definition.typeparameters.begin'], [11, 12, 'entity.name.type'], [12, 13, 'punctuation.definition.typeparameters.end'], [13, 14, 'punctuation.bracket.round'], [14, 15, 'variable.other'], [15, 16, 'keyword.operator.type.annotation'], [17, 18, 'entity.name.type'], [18, 19, 'punctuation.bracket.round'], [19, 20, 'keyword.operator.type.annotation'], [21, 24, 'entity.name.type'], [24, 25, 'punctuation.definition.typeparameters.begin'], [25, 26, 'entity.name.type'], [26, 27, 'punctuation.separator.comma'], [28, 34, 'entity.name.type'], [34, 35, 'punctuation.definition.typeparameters.end'], [36, 37, 'punctuation.bracket.curly'], [37, 38, 'punctuation.bracket.curly']] },
  { grammar: 'typescript', src: "let o = { k: 1 }; o.k;", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 9, 'punctuation.bracket.curly'], [10, 11, 'variable.other.property'], [11, 12, 'punctuation'], [13, 14, 'constant.numeric.decimal'], [15, 16, 'punctuation.bracket.curly'], [16, 17, 'punctuation.terminator.statement'], [18, 19, 'variable.other'], [19, 20, 'punctuation.accessor'], [20, 21, 'variable.other.property'], [21, 22, 'punctuation.terminator.statement']] },
  { grammar: 'typescript', src: "for (const of of get) async(type);", tree: true, spans: [[0, 3, 'keyword.control.loop'], [4, 5, 'punctuation.bracket.round'], [5, 10, 'storage.type'], [11, 13, 'variable.other'], [14, 16, 'keyword.control.loop'], [17, 20, 'variable.other'], [20, 21, 'punctuation.bracket.round'], [22, 27, 'entity.name.function'], [27, 28, 'punctuation.bracket.round'], [28, 32, 'variable.other'], [32, 33, 'punctuation.bracket.round'], [33, 34, 'punctuation.terminator.statement']] },
  { grammar: 'typescript', src: "/** d */ type A = B; // c", tree: true, spans: [[0, 8, 'comment.block.documentation'], [9, 13, 'storage.type.type'], [14, 15, 'entity.name.type'], [16, 17, 'keyword.operator.assignment'], [18, 19, 'entity.name.type'], [19, 20, 'punctuation.terminator.statement'], [21, 25, 'comment.line.double-slash']] },
  { grammar: 'typescript', src: "let t = `a${b}c`;", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 10, 'string.quoted.other.template'], [10, 12, 'punctuation.definition.template-expression'], [12, 13, 'variable.other'], [13, 14, 'punctuation.definition.template-expression'], [14, 16, 'string.quoted.other.template'], [16, 17, 'punctuation.terminator.statement']] },
  { grammar: 'typescript', src: "let s = \"abc", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 12, 'string.quoted.double']] },
  { grammar: 'typescript', src: "let q = `\\u{zz}`; x", tree: false, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment']] },
  { grammar: 'javascript', src: "class C { get x() { return this.y; } }", tree: true, spans: [[0, 5, 'storage.type.class'], [6, 7, 'entity.name.type'], [8, 9, 'punctuation.bracket.curly'], [10, 13, 'storage.type.property'], [14, 15, 'variable.other.property'], [15, 16, 'punctuation.bracket.round'], [16, 17, 'punctuation.bracket.round'], [18, 19, 'punctuation.bracket.curly'], [20, 26, 'keyword.control.flow'], [27, 31, 'variable.language.this'], [31, 32, 'punctuation.accessor'], [32, 33, 'variable.other.property'], [33, 34, 'punctuation.terminator.statement'], [35, 36, 'punctuation.bracket.curly'], [37, 38, 'punctuation.bracket.curly']] },
];

// The output layer's HTML (highlightToHtml) for three inputs: escaping (`<`, `&`), a merged run
// (`))`), a comment, an unterminated string, a template hole, and a text with no tree (an invalid
// template escape), whose text after the lexer error is left unwrapped.
const HTML_GOLDEN: { grammar: 'typescript' | 'javascript'; src: string; html: string }[] = [
  { grammar: 'typescript', src: "if (a < b && c) g(f(x)); // <b>&", html: "<span class=\"hl-keyword-control-conditional\">if</span> <span class=\"hl-punctuation-bracket-round\">(</span><span class=\"hl-variable-other\">a</span> <span class=\"hl-keyword-operator-relational\">&lt;</span> <span class=\"hl-variable-other\">b</span> <span class=\"hl-keyword-operator-logical\">&amp;&amp;</span> <span class=\"hl-variable-other\">c</span><span class=\"hl-punctuation-bracket-round\">)</span> <span class=\"hl-entity-name-function\">g</span><span class=\"hl-punctuation-bracket-round\">(</span><span class=\"hl-entity-name-function\">f</span><span class=\"hl-punctuation-bracket-round\">(</span><span class=\"hl-variable-other\">x</span><span class=\"hl-punctuation-bracket-round\">))</span><span class=\"hl-punctuation-terminator-statement\">;</span> <span class=\"hl-comment-line-double-slash\">// &lt;b&gt;&amp;</span>" },
  { grammar: 'typescript', src: "let s = 'a&b", html: "<span class=\"hl-storage-type\">let</span> <span class=\"hl-variable-other\">s</span> <span class=\"hl-keyword-operator-assignment\">=</span> <span class=\"hl-string-quoted-double\">'a&amp;b</span>" },
  { grammar: 'javascript', src: "x = `t${y}` + `\\u{`;", html: "<span class=\"hl-variable-other\">x</span> <span class=\"hl-keyword-operator-assignment\">=</span> <span class=\"hl-string-quoted-other-template\">`t</span><span class=\"hl-punctuation-definition-template-expression\">${</span><span class=\"hl-variable-other\">y</span><span class=\"hl-punctuation-definition-template-expression\">}</span><span class=\"hl-string-quoted-other-template\">`</span> <span class=\"hl-keyword-operator-arithmetic\">+</span> `\\u{`;" },
];

// An example theme, as a caller passes one to highlightToHtml / highlightRuns: what common editor
// themes distinguish, with plain identifiers (`variable.other`), punctuation and operators left in
// the default colour. The longest prefix wins, so `keyword.operator` (null) excludes operators from
// `keyword`, and a role no prefix names (punctuation) is unstyled too.
const EXAMPLE_THEME: { [prefix: string]: string | null } = {
  comment: 'comment', keyword: 'keyword', 'keyword.control': 'control', 'keyword.operator': null, 'keyword.operator.expression': 'keyword',
  storage: 'storage', string: 'string', 'string.regexp': 'regexp', constant: 'constant', 'constant.numeric': 'number',
  'entity.name.function': 'function', 'entity.name.type': 'type', variable: 'variable', 'variable.other': null,
  'variable.other.property': 'property', 'variable.language': 'keyword', 'support.variable': 'support', 'support.variable.property': 'property',
  'punctuation.definition.template-expression': 'keyword', invalid: 'invalid',
};
// The HTML of HTML_GOLDEN's inputs under EXAMPLE_THEME: unstyled roles (identifiers, punctuation,
// operators) unwrapped, a template's string and hole apart (two keys), the text after the lexer
// error unwrapped as without a theme.
const THEMED_GOLDEN: string[] = [
  "<span class=\"control\">if</span> (a &lt; b &amp;&amp; c) <span class=\"function\">g</span>(<span class=\"function\">f</span>(x)); <span class=\"comment\">// &lt;b&gt;&amp;</span>",
  "<span class=\"storage\">let</span> s = <span class=\"string\">'a&amp;b</span>",
  "x = <span class=\"string\">`t</span><span class=\"keyword\">${</span>y<span class=\"keyword\">}</span><span class=\"string\">`</span> + `\\u{`;",
];

const RUNNER = (samples: string[]) => `import { parse, visit, tree, tokenize } from './parser.ts';
import { objectify } from './obj.ts';
declare const process: { stdout: { write(s: string): void } };
const samples: string[] = ${JSON.stringify(samples)};
const out = samples.map((s) => {
  let cst: unknown = null, err: string | null = null;
  try { const r = parse(s); cst = objectify(tree, (fns) => visit(r, fns)); } catch (e) { err = (e as Error).message; }
  let toks: unknown = null;
  try { toks = tokenize(s); } catch (e) { toks = { error: (e as Error).message }; }
  return { cst, err, toks };
});
process.stdout.write(JSON.stringify(out));
`;

const FORBIDDEN: [string, RegExp][] = [
  ['static import/export-from', /^\s*(?:import\s[^(]|export\s[^=]*\sfrom\s)/m],
  ['require()', /\brequire\s*\(/],
  ['dynamic import()', /(?:^|[=(,;\s])import\s*\(/m],
  ['import.meta', /\bimport\.meta\b/],
  ['file:// URL', /file:\/\//],
];

for (const c of CASES) {
  const grammar: Grammar = (await import(c.path)).default;
  const src = emitParser(grammar, jsTarget);
  const label = c.name;

  for (const [what, re] of FORBIDDEN) check(`${label}: no ${what}`, !re.test(src));
  check(`${label}: no producer path`, !src.includes(ROOT) && !src.includes(HERE) && !/\/(?:Users|home)\/[^\s'"`]/.test(src));

  const dir = scratchDir(`standalone-${c.name}`);
  check(`${label}: temp dir is outside the repository`, !resolve(dir).startsWith(ROOT));
  writeFileSync(join(dir, 'parser.ts'), src);
  writeFileSync(join(dir, 'obj.ts'), readFileSync(join(HERE, 'emitted-obj.ts'), 'utf8'));
  writeFileSync(join(dir, 'run.ts'), RUNNER(c.samples));

  const tsc = (files: string[], extra: string[] = []) => {
    try {
      execFileSync(TSC, ['--strict', '--noEmit', '--target', 'ES2022', '--module', 'ES2022', '--moduleResolution', 'Bundler', '--lib', 'ES2022', ...extra, ...files], { cwd: dir, stdio: 'pipe' });
      return '';
    } catch (e) { return String((e as { stdout?: Buffer }).stdout ?? e).slice(0, 600); }
  };
  const alone = tsc(['parser.ts']);
  check(`${label}: emitted module type-checks alone (tsc --strict)`, alone === '', alone);
  const withRunner = tsc(['run.ts'], ['--allowImportingTsExtensions']);
  check(`${label}: consumer program type-checks`, withRunner === '', withRunner);

  let results: { cst: unknown; err: string | null; toks: unknown }[] = [];
  try {
    results = JSON.parse(execFileSync(process.execPath, ['run.ts'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 }));
    check(`${label}: runs under plain node outside the repository`, results.length === c.samples.length);
  } catch (e) { check(`${label}: runs under plain node outside the repository`, false, String(e).slice(0, 600)); continue; }

  const oracle = createParser(grammar);
  c.samples.forEach((s, i) => {
    const r = results[i];
    let want: unknown = null, wantOk = true;
    try { want = oracle.parse(s); } catch { wantOk = false; }
    const tag = JSON.stringify(s.slice(0, 28));
    check(`${label}: accept/reject ≡ interpreter for ${tag}`, wantOk === (r.err === null), `interp ${wantOk ? 'accept' : 'reject'}, emitted ${r.err ?? 'accept'}`);
    if (wantOk && r.err === null) check(`${label}: CST ≡ interpreter for ${tag}`, JSON.stringify(want) === JSON.stringify(r.cst));
    const wantToks = goldenStream(c.name, s);
    check(`${label}: tokens ≡ lexer golden for ${tag}`, wantToks !== undefined && JSON.stringify(wantToks) === JSON.stringify(streamOf(r.toks as any)),
      wantToks === undefined ? 'input not in the golden' : '');
  });
}

// The other shipped grammars: each emitted module type-checks alone under `tsc --strict`. One tsc
// run checks all of them (each file is standalone, so its diagnostics name only that file).
{
  const TSC_ONLY: [string, string][] = [['javascript', '../javascript.ts'], ['typescriptreact', '../typescriptreact.ts'], ['javascriptreact', '../javascriptreact.ts']];
  const dir = scratchDir('standalone-tsc');
  for (const [name, path] of TSC_ONLY) writeFileSync(join(dir, `${name}.ts`), emitParser((await import(path)).default as Grammar, jsTarget));
  let log = '';
  try {
    execFileSync(TSC, ['--strict', '--noEmit', '--target', 'ES2022', '--module', 'ES2022', '--moduleResolution', 'Bundler', '--lib', 'ES2022', ...TSC_ONLY.map(([n]) => `${n}.ts`)], { cwd: dir, stdio: 'pipe' });
  } catch (e) { log = String((e as { stdout?: Buffer }).stdout ?? e) || String(e); }
  // A failed run whose diagnostics name none of the files (tsc itself failed) fails every grammar.
  const attributed = TSC_ONLY.some(([n]) => log.includes(`${n}.ts(`));
  for (const [name] of TSC_ONLY) {
    const errs = log.split('\n').filter((l) => l.startsWith(`${name}.ts(`));
    check(`${name}: emitted module type-checks alone (tsc --strict)`, log === '' || (attributed && errs.length === 0),
      errs.slice(0, 10).join('\n') || log.slice(0, 600));
  }
}

// The portable TypeScript target's module (what a user of the target builds), default and with
// total parsing, for every grammar it emits, and the direct highlighter module (emitHighlighter:
// the parser with total parsing and trivia, and src/editor/gen-direct.ts) of javascript and
// typescript: each type-checks alone under `tsc --strict` with the options that reject anything
// unused (as the project's own tsconfig.json), in one tsc run. The highlighter module then runs
// from there on the inputs of HIGHLIGHT_GOLDEN and gives exactly their (start, end, role) spans, and
// on the inputs of HTML_GOLDEN exactly their HTML.
// target-js is exempt from these four options: it is retiring (replaced by this target) and its
// emission still has 159 such diagnostics (112 unreachable statements after a matcher's
// exhaustive return, 41 unused locals, 6 all-unused declarations); the exemption ends when
// src/targets/target-js.ts is deleted.
{
  const UNUSED = ['--noUnusedLocals', '--noUnusedParameters', '--allowUnusedLabels', 'false', '--allowUnreachableCode', 'false'];
  // Every shipped grammar the TS target emits both modules for (yaml: no recovery emission yet, and its
  // default one does not type-check yet: it joins when both hold).
  const PORTABLE: [string, string][] = [['typescript', '../typescript.ts'], ['javascript', '../javascript.ts'], ['typescriptreact', '../typescriptreact.ts'], ['javascriptreact', '../javascriptreact.ts'], ['html', '../html.ts']];
  const dir = scratchDir('standalone-ts-target');
  const files: string[] = [];
  for (const [name, path] of PORTABLE) {
    const grammar = (await import(path)).default as Grammar;
    for (const [suffix, opts] of [['', {}], ['-recovery', { recovery: true }]] as const) {
      writeFileSync(join(dir, `${name}${suffix}.ts`), emitParser(grammar, tsTarget, opts));
      files.push(`${name}${suffix}.ts`);
    }
    if (name === 'typescript' || name === 'javascript') { writeFileSync(join(dir, `${name}-highlight.ts`), emitHighlighter(grammar)); files.push(`${name}-highlight.ts`); }
  }
  let log = '';
  try {
    execFileSync(TSC, ['--strict', '--noEmit', '--target', 'ES2022', '--module', 'ES2022', '--moduleResolution', 'Bundler', '--lib', 'ES2022', ...UNUSED, ...files], { cwd: dir, stdio: 'pipe' });
  } catch (e) { log = String((e as { stdout?: Buffer }).stdout ?? e) || String(e); }
  const attributed = files.some((f) => log.includes(`${f}(`));
  for (const f of files) {
    const errs = log.split('\n').filter((l) => l.startsWith(`${f}(`));
    check(`tsTarget ${f}: type-checks alone (tsc --strict, nothing unused)`, log === '' || (attributed && errs.length === 0), errs.slice(0, 10).join('\n') || log.slice(0, 600));
  }

  // The direct highlighter's spans, written out so that a change of a role shows in review: a
  // declaration name, a type reference and type parameter, a member key and a property access,
  // contextual words read as names (`of`, `get`, `async`, `type`), comments, a template with a hole,
  // an unterminated string (total parsing), a text total lexing does not continue past (an invalid
  // escape in a template: no tree, the tokens' own roles up to the error), and javascript's.
  for (const c of HIGHLIGHT_GOLDEN) {
    const m = await import(pathToFileURL(join(dir, `${c.grammar}-highlight.ts`)).href) as { highlight(src: string): { spans: Uint32Array; tree: boolean }; HIGHLIGHT_ROLES: readonly string[] };
    const { spans, tree } = m.highlight(c.src);
    const got: [number, number, string][] = [];
    for (let i = 0; i < spans.length; i += 3) got.push([spans[i]!, spans[i + 1]!, m.HIGHLIGHT_ROLES[spans[i + 2]!]!]);
    const show = (xs: [number, number, string][]) => xs.map(([a, b, r]) => `${JSON.stringify(c.src.slice(a, b))} ${r}`).join(', ');
    check(`highlight (${c.grammar}) ${JSON.stringify(c.src)}`, tree === c.tree && JSON.stringify(got) === JSON.stringify(c.spans), `tree ${tree}; got ${show(got)}\n    want ${show(c.spans)}`);
  }
  type Theme = { [prefix: string]: string | null };
  type HlModule = {
    highlight(src: string): { spans: Uint32Array }; HIGHLIGHT_ROLES: readonly string[]; HIGHLIGHT_CLASSES: readonly string[];
    highlightToHtml(src: string, theme?: Theme): string; highlightRuns(src: string, theme?: Theme): { runs: Uint32Array; styles: readonly string[] };
  };
  const load = async (g: string) => await import(pathToFileURL(join(dir, `${g}-highlight.ts`)).href) as HlModule;
  for (const [i, c] of HTML_GOLDEN.entries()) {
    const m = await load(c.grammar);
    const got = m.highlightToHtml(c.src);
    check(`highlightToHtml (${c.grammar}) ${JSON.stringify(c.src)}`, got === c.html, `got ${JSON.stringify(got)}\n    want ${JSON.stringify(c.html)}`);
    const themed = m.highlightToHtml(c.src, EXAMPLE_THEME);
    check(`highlightToHtml (${c.grammar}, example theme) ${JSON.stringify(c.src)}`, themed === THEMED_GOLDEN[i], `got ${JSON.stringify(themed)}\n    want ${JSON.stringify(THEMED_GOLDEN[i])}`);
  }

  // Merging shows nothing different: every character's style from the runs equals its style from
  // the unmerged spans mapped through the theme by this independent resolver (and, without a theme,
  // its role's class). It catches a run that swallows unstyled or differently styled text, or a
  // prefix matched off a dot boundary, on every golden input and on one real file.
  const styleOf = (theme: Theme, role: string): string | null => {
    let best = '', key: string | null = null;
    for (const [p, k] of Object.entries(theme)) if ((role === p || role.startsWith(p + '.')) && p.length > best.length) { best = p; key = k; }
    return key;
  };
  const inputs: { grammar: string; src: string }[] = [...HIGHLIGHT_GOLDEN, ...HTML_GOLDEN, { grammar: 'typescript', src: readFileSync(join(ROOT, 'src/editor/region-view.ts'), 'utf8') }];
  for (const c of inputs) {
    const m = await load(c.grammar);
    const { spans } = m.highlight(c.src);
    for (const theme of [EXAMPLE_THEME, undefined]) {
      const want: (string | null)[] = new Array(c.src.length).fill(null), got: (string | null)[] = new Array(c.src.length).fill(null);
      for (let i = 0; i < spans.length; i += 3) want.fill(theme ? styleOf(theme, m.HIGHLIGHT_ROLES[spans[i + 2]!]!) : m.HIGHLIGHT_CLASSES[spans[i + 2]!]!, spans[i]!, spans[i + 1]!);
      const { runs, styles } = m.highlightRuns(c.src, theme);
      for (let i = 0; i < runs.length; i += 3) got.fill(styles[runs[i + 2]!]!, runs[i]!, runs[i + 1]!);
      const at = want.findIndex((s, i) => s !== got[i]);
      check(`highlightRuns (${c.grammar}, ${theme ? 'example theme' : 'no theme'}) ${JSON.stringify(c.src.slice(0, 28))}: each character's style ≡ its span's`, at < 0,
        `offset ${at}: runs ${got[at]}, spans ${want[at]}`);
    }
  }
}

console.log(`\n${ok}/${ok + fail} standalone-emit checks pass${fail ? '' : ' ✓'}`);
if (fail) process.exit(1);
