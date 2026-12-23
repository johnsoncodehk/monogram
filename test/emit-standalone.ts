// Gate: an emitted parser module of the TypeScript target is a self-contained deliverable.
//
// The TypeScript target's modules (default and with total parsing) for every grammar it emits
// both for, and the direct highlighter modules of javascript and typescript:
//   1. have no import / require / dynamic import / import.meta and no producer filesystem path;
//   2. type-check ALONE under `tsc --strict` plus noUnusedLocals, noUnusedParameters,
//      allowUnusedLabels: false, allowUnreachableCode: false, from a temp directory outside the
//      repository: an emitted module contains nothing unused. A module tells a consumer's compiler to
//      check nothing in it (`// @ts-nocheck`); the gate removes that line first;
//   2b. as emitted, give a consumer under strict settings no error, and keep their exported types
//      (a parser that builds a shape too);
//   3. the highlighter modules run from there (no monogram source reachable) and give the
//      golden spans and HTML below.
// That a module's verdict and CST equal the interpreter's is the portable-targets gates'; that
// its `tokenize` equals the lexer golden is parser-ir-library's.
//
//   node test/emit-standalone.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { emitHighlighter } from '../src/emit.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import type { Grammar } from '../src/grammar/types.ts';
import calc from './fixtures/namedcalc.ts';
import calcShape from './fixtures/shape-namedcalc.ts';
import { scratchDir } from './scratch.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const TSC = join(ROOT, 'node_modules', '.bin', 'tsc');

let ok = 0, fail = 0;
const check = (label: string, cond: boolean, detail = '') => {
  if (cond) ok++;
  else { fail++; console.log(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
};

// The direct highlighter's expected spans (start, end, role) per input: see its check at the end.
const HIGHLIGHT_GOLDEN: { grammar: 'typescript' | 'javascript'; src: string; tree: boolean; spans: [number, number, string][] }[] = [
  { grammar: 'typescript', src: "function f<T>(x: T): Map<T, number> {}", tree: true, spans: [[0, 8, 'storage.type.function'], [9, 10, 'entity.name.function'], [10, 11, 'punctuation.definition.typeparameters.begin'], [11, 12, 'entity.name.type'], [12, 13, 'punctuation.definition.typeparameters.end'], [13, 14, 'punctuation.bracket.round'], [14, 15, 'variable.other'], [15, 16, 'keyword.operator.type.annotation'], [17, 18, 'entity.name.type'], [18, 19, 'punctuation.bracket.round'], [19, 20, 'keyword.operator.type.annotation'], [21, 24, 'entity.name.type'], [24, 25, 'punctuation.definition.typeparameters.begin'], [25, 26, 'entity.name.type'], [26, 27, 'punctuation.separator.comma'], [28, 34, 'entity.name.type'], [34, 35, 'punctuation.definition.typeparameters.end'], [36, 37, 'punctuation.bracket.curly'], [37, 38, 'punctuation.bracket.curly']] },
  { grammar: 'typescript', src: "let o = { k: 1 }; o.k;", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 9, 'punctuation.bracket.curly'], [10, 11, 'variable.other.property'], [11, 12, 'punctuation'], [13, 14, 'constant.numeric.decimal'], [15, 16, 'punctuation.bracket.curly'], [16, 17, 'punctuation.terminator.statement'], [18, 19, 'variable.other'], [19, 20, 'punctuation.accessor'], [20, 21, 'variable.other.property'], [21, 22, 'punctuation.terminator.statement']] },
  { grammar: 'typescript', src: "for (const of of get) async(type);", tree: true, spans: [[0, 3, 'keyword.control.loop'], [4, 5, 'punctuation.bracket.round'], [5, 10, 'storage.type'], [11, 13, 'variable.other'], [14, 16, 'keyword.operator.expression.of'], [17, 20, 'variable.other'], [20, 21, 'punctuation.bracket.round'], [22, 27, 'entity.name.function'], [27, 28, 'punctuation.bracket.round'], [28, 32, 'variable.other'], [32, 33, 'punctuation.bracket.round'], [33, 34, 'punctuation.terminator.statement']] },
  { grammar: 'typescript', src: "/** d */ type A = B; // c", tree: true, spans: [[0, 8, 'comment.block.documentation'], [9, 13, 'storage.type.type'], [14, 15, 'entity.name.type'], [16, 17, 'keyword.operator.assignment'], [18, 19, 'entity.name.type'], [19, 20, 'punctuation.terminator.statement'], [21, 25, 'comment.line.double-slash']] },
  { grammar: 'typescript', src: "let t = `a${b}c`;", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 10, 'string.quoted.other.template'], [10, 12, 'punctuation.definition.template-expression'], [12, 13, 'variable.other'], [13, 14, 'punctuation.definition.template-expression'], [14, 16, 'string.quoted.other.template'], [16, 17, 'punctuation.terminator.statement']] },
  { grammar: 'typescript', src: "let s = \"abc", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 12, 'string.quoted.double']] },
  // an invalid escape in an untagged template is the parser's error: the text still has a tree
  { grammar: 'typescript', src: "let q = `\\u{zz}`; x", tree: true, spans: [[0, 3, 'storage.type'], [4, 5, 'variable.other'], [6, 7, 'keyword.operator.assignment'], [8, 16, 'string.quoted.other.template'], [16, 17, 'punctuation.terminator.statement'], [18, 19, 'variable.other']] },
  { grammar: 'javascript', src: "class C { get x() { return this.y; } }", tree: true, spans: [[0, 5, 'storage.type.class'], [6, 7, 'entity.name.type'], [8, 9, 'punctuation.bracket.curly'], [10, 13, 'storage.type.property'], [14, 15, 'variable.other.property'], [15, 16, 'punctuation.bracket.round'], [16, 17, 'punctuation.bracket.round'], [18, 19, 'punctuation.bracket.curly'], [20, 26, 'keyword.control.flow'], [27, 31, 'variable.language.this'], [31, 32, 'punctuation.accessor'], [32, 33, 'variable.other.property'], [33, 34, 'punctuation.terminator.statement'], [35, 36, 'punctuation.bracket.curly'], [37, 38, 'punctuation.bracket.curly']] },
];

// The output layer's HTML (highlightToHtml) for three inputs: escaping (`<`, `&`), a merged run
// (`))`), a comment, an unterminated string, a template hole, and an untagged template with an
// invalid escape (the parser's error: the text has a tree, so the template is highlighted).
const HTML_GOLDEN: { grammar: 'typescript' | 'javascript'; src: string; html: string }[] = [
  { grammar: 'typescript', src: "if (a < b && c) g(f(x)); // <b>&", html: "<span class=\"hl-keyword-control-conditional\">if</span> <span class=\"hl-punctuation-bracket-round\">(</span><span class=\"hl-variable-other\">a</span> <span class=\"hl-keyword-operator-relational\">&lt;</span> <span class=\"hl-variable-other\">b</span> <span class=\"hl-keyword-operator-logical\">&amp;&amp;</span> <span class=\"hl-variable-other\">c</span><span class=\"hl-punctuation-bracket-round\">)</span> <span class=\"hl-entity-name-function\">g</span><span class=\"hl-punctuation-bracket-round\">(</span><span class=\"hl-entity-name-function\">f</span><span class=\"hl-punctuation-bracket-round\">(</span><span class=\"hl-variable-other\">x</span><span class=\"hl-punctuation-bracket-round\">))</span><span class=\"hl-punctuation-terminator-statement\">;</span> <span class=\"hl-comment-line-double-slash\">// &lt;b&gt;&amp;</span>" },
  { grammar: 'typescript', src: "let s = 'a&b", html: "<span class=\"hl-storage-type\">let</span> <span class=\"hl-variable-other\">s</span> <span class=\"hl-keyword-operator-assignment\">=</span> <span class=\"hl-string-quoted-double\">'a&amp;b</span>" },
  { grammar: 'javascript', src: "x = `t${y}` + `\\u{`;", html: "<span class=\"hl-variable-other\">x</span> <span class=\"hl-keyword-operator-assignment\">=</span> <span class=\"hl-string-quoted-other-template\">`t</span><span class=\"hl-punctuation-definition-template-expression\">${</span><span class=\"hl-variable-other\">y</span><span class=\"hl-punctuation-definition-template-expression\">}</span><span class=\"hl-string-quoted-other-template\">`</span> <span class=\"hl-keyword-operator-arithmetic\">+</span> <span class=\"hl-string-quoted-other-template\">`\\u{`</span><span class=\"hl-punctuation-terminator-statement\">;</span>" },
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
// operators) unwrapped, a template's string and hole apart (two keys).
const THEMED_GOLDEN: string[] = [
  "<span class=\"control\">if</span> (a &lt; b &amp;&amp; c) <span class=\"function\">g</span>(<span class=\"function\">f</span>(x)); <span class=\"comment\">// &lt;b&gt;&amp;</span>",
  "<span class=\"storage\">let</span> s = <span class=\"string\">'a&amp;b</span>",
  "x = <span class=\"string\">`t</span><span class=\"keyword\">${</span>y<span class=\"keyword\">}</span><span class=\"string\">`</span> + <span class=\"string\">`\\u{`</span>;",
];

const FORBIDDEN: [string, RegExp][] = [
  // one line: `export …` followed by prose with ` from ` on a later line is not a re-export
  ['static import/export-from', /^\s*(?:import\s[^(]|export\s[^=\n]*\sfrom\s)/m],
  ['require()', /\brequire\s*\(/],
  ['dynamic import()', /(?:^|[=(,;\s])import\s*\(/m],
  ['import.meta', /\bimport\.meta\b/],
  ['file:// URL', /file:\/\//],
];

// The portable TypeScript target's module (what a user of the target builds), default and with
// total parsing, for every grammar it emits, and the direct highlighter module (emitHighlighter:
// the parser with total parsing and trivia, and src/editor/gen-direct.ts) of javascript and
// typescript: each type-checks alone under `tsc --strict` with the options that reject anything
// unused (as the project's own tsconfig.json), in one tsc run. The highlighter module then runs
// from there on the inputs of HIGHLIGHT_GOLDEN and gives exactly their (start, end, role) spans, and
// on the inputs of HTML_GOLDEN exactly their HTML. Every module is first checked for imports and
// producer paths (FORBIDDEN).
{
  const UNUSED = ['--noUnusedLocals', '--noUnusedParameters', '--allowUnusedLabels', 'false', '--allowUnreachableCode', 'false'];
  // Every shipped grammar the TS target emits both modules for, and the newline-mode fixture envspec.
  const PORTABLE: [string, string][] = [['typescript', '../typescript.ts'], ['javascript', '../javascript.ts'], ['typescriptreact', '../typescriptreact.ts'], ['javascriptreact', '../javascriptreact.ts'], ['html', '../html.ts'], ['yaml', '../yaml.ts'], ['envspec', './fixtures/envspec.ts']];
  const dir = scratchDir('standalone-ts-target');
  check('temp dir is outside the repository', !resolve(dir).startsWith(ROOT));
  const files: string[] = [];
  // The files as emitted, for the consumer's check below (2b): the modules checked here are without the line.
  const asEmitted = join(dir, 'as-emitted');
  mkdirSync(asEmitted, { recursive: true });
  const NOCHECK = '\n// @ts-nocheck\n';
  const write = (file: string, src: string) => {
    check(`${file}: tells a consumer's compiler to check nothing in it`, src.split(NOCHECK).length === 2);
    writeFileSync(join(asEmitted, file), src);
    for (const [what, re] of FORBIDDEN) check(`${file}: no ${what}`, !re.test(src));
    check(`${file}: no producer path`, !src.includes(ROOT) && !src.includes(HERE) && !/\/(?:Users|home)\/[^\s'"`]/.test(src));
    writeFileSync(join(dir, file), src.replace(NOCHECK, '\n'));
    files.push(file);
  };
  for (const [name, path] of PORTABLE) {
    const grammar = (await import(path)).default as Grammar;
    for (const [suffix, opts] of [['', {}], ['-recovery', { recovery: true }]] as const) {
      write(`${name}${suffix}.ts`, emitParser(grammar, tsTarget, opts));
    }
    if (name === 'typescript' || name === 'javascript') write(`${name}-highlight.ts`, emitHighlighter(grammar));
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

  // 2b. What a consumer's compiler says of the files as emitted, under more than `--strict` asks
  // (`tsc --init` turns noUncheckedIndexedAccess on). The `@ts-expect-error` line fails the run where an
  // exported type has become `any`.
  writeFileSync(join(asEmitted, 'calc-shaped.ts'), emitParser(calc, tsTarget, { shape: calcShape }));
  writeFileSync(join(asEmitted, 'consumer.ts'), `import { parse, createDoc, tokenize, type Cst, type Token } from './typescript.ts';
import { parse as shaped, type ShapeValue } from './calc-shaped.ts';
export const tree: Cst = parse('x');
export const doc = createDoc('x');
export const tokens: Token[] = tokenize('x');
export const value: ShapeValue = shaped('x;');
// @ts-expect-error a tree is no number
export const wrong: number = parse('x');
// @ts-expect-error nor is a shape's value one
export const wrongShape: boolean[] = shaped('x;') as ShapeValue;
`);
  let consumer = '';
  try {
    execFileSync(TSC, ['--strict', '--noUncheckedIndexedAccess', '--exactOptionalPropertyTypes', '--noEmit', '--target', 'ES2022', '--module', 'ES2022', '--moduleResolution', 'Bundler', '--lib', 'ES2022', '--allowImportingTsExtensions', 'consumer.ts'], { cwd: asEmitted, stdio: 'pipe' });
  } catch (e) { consumer = String((e as { stdout?: Buffer }).stdout ?? e) || String(e); }
  check('a consumer under strict settings has no error from an emitted module, and sees its types', consumer === '', consumer.slice(0, 600));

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
