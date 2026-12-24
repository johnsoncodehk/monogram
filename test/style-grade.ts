// style-grade.ts — what a reader of real code SEES: every token of a pinned sample of real files
// (test/real-code.ts), drawn by the generated TextMate grammar and by VS Code's official one, against
// what the parser says the token is (test/style-roles.ts).
//   node test/style-grade.ts <ts|tsx|js|jsx|html|yaml> [--show=N] [--json=<file>]   both grammars on the whole sample
//                                                                                   and of code being typed (test/style-typing.ts)
//   node test/style-grade.ts --typing [--write | --unseen | …]                      code being typed alone, in every language, kind of edit by
//                                                                                   kind: fails when more lines below change after one of them
//                                                                                   than test/style-typing-record.json holds, and keeps a better
//                                                                                   number in it; names the kinds behind VS Code's grammar.
//                                                                                   Another set of files is only counted.
//   node test/style-grade.ts --places                                               the places known to be drawn right or wrong
//   node test/style-grade.ts --gate [--write]                                       the gate: --places, and the generated grammars
//                                                                                   on the small sample: no rule may stay open
//                                                                                   (test/style-leaks.ts), and the counts against style-record.json
// A theme DRAWS a token by the style (colour and font style) vscode-textmate gives its scope chain. A
// token is drawn wrong in a theme when that style is none of the styles the theme gives the scopes that
// state the token's role; plain text counts as right only for a role that may be plain, or in a theme that
// leaves the role's first scope plain. It counts as DRAWN WRONG here when that holds in VS Code's
// default dark or light theme, or in at least four of the ten themes below.
// Not measured: what VS Code's language service adds on top (semantic highlighting), and files the
// official parser rejects.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import { EMBEDDED, parseRoles, REGIONS, STATES } from './style-roles.ts';
import { checkCases, Code, draw, ruleNames, type Leak } from './style-leaks.ts';
import { behind, typing, type Typed } from './style-typing.ts';
import { corpus, officialPath, refuseUnknown, sampleFiles, themePath, type CodeFile, type Lang } from './real-code.ts';

const { INITIAL, Registry, parseRawGrammar } = vsctm;
const require = createRequire(import.meta.url);
const wasm = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer);

export const LANGS: Record<Lang, { scope: string; suffix: string; generated: string; official: string }> = {
  ts: { scope: 'source.ts', suffix: '.ts', generated: 'typescript.tmLanguage.json', official: 'TypeScript' },
  tsx: { scope: 'source.tsx', suffix: '.tsx', generated: 'typescriptreact.tmLanguage.json', official: 'TypeScriptReact' },
  js: { scope: 'source.js', suffix: '.js', generated: 'javascript.tmLanguage.json', official: 'JavaScript' },
  jsx: { scope: 'source.js.jsx', suffix: '.js.jsx', generated: 'javascriptreact.tmLanguage.json', official: 'JavaScriptReact' },
  html: { scope: 'text.html.basic', suffix: '.html', generated: 'html.tmLanguage.json', official: 'html' },
  yaml: { scope: 'source.yaml', suffix: '.yaml', generated: 'yaml.tmLanguage.json', official: 'yaml' },
};
// Both HTML grammars embed the official JavaScript and CSS ones: the HTML row compares the HTML grammars.
let EMBEDS: Record<string, string> = {
  'source.js': 'JavaScript', 'source.css': 'css', 'source.yaml.1.0': 'yaml-1.0', 'source.yaml.1.1': 'yaml-1.1', 'source.yaml.1.2': 'yaml-1.2', 'source.yaml.1.3': 'yaml-1.3', 'source.yaml.embedded': 'yaml-embedded',
};
async function loadGrammar(scope: string, path: string): Promise<vsctm.IGrammar> {
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p) => new onig.OnigScanner(p), createOnigString: (s) => new onig.OnigString(s) }),
    loadGrammar: async (name) => {
      const p = name === scope ? path : EMBEDS[name] && officialPath(EMBEDS[name]);
      // left out, an embedded grammar's code would be plain text and the counts would depend on what was fetched
      if (p && !existsSync(p)) throw new Error(`${p} is missing: run \`node test/real-code.ts --fetch=sample\``);
      return p ? parseRawGrammar(readFileSync(p, 'utf8'), `${name}.json`) : null;
    },
  });
  const g = await registry.loadGrammar(scope);
  if (!g) throw new Error(`cannot load ${path}`);
  return g;
}

/** VS Code's default dark and light colours, then eight widely installed themes. */
export const THEMES = ['dark-plus', 'light-plus', 'monokai', 'solarized-dark', 'github-dark', 'github-light', 'one-dark-pro', 'dracula', 'night-owl', 'catppuccin-mocha'];
const DEFAULTS = 0b11, MANY = 4;
const bits = (x: number): number => { let n = 0; for (; x; x &= x - 1) n++; return n; };
export const seen = (wrongIn: number): boolean => (wrongIn & DEFAULTS) !== 0 || bits(wrongIn) >= MANY;

// The style of a scope chain, from vscode-textmate's own theme matcher (the walk its AttributedScopeStack does).
type Matcher = { getDefaults(): { foregroundId: number }; match(path: object): { fontStyle: number; foregroundId: number } | null };
const matchers: Matcher[] = [];
const styles: Map<string, number>[] = THEMES.map(() => new Map());
/** One spelling per colour: the theme matcher compares the text, and Light+ writes its plain black as both `#000000` and `#000000ff`. */
const colour = (text: string): string => text.toLowerCase().replace(/^#([\da-f])([\da-f])([\da-f])$/, '#$1$1$2$2$3$3').replace(/^(#[\da-f]{6})ff$/, '$1');
export function loadThemes(): void {
  for (const name of matchers.length ? [] : THEMES) {
    const path = themePath(name);
    if (!existsSync(path)) throw new Error(`${path} is missing: run \`node test/real-code.ts --fetch=sample\` (test/check.ts does it before the gates start)`);
    const theme = JSON.parse(readFileSync(path, 'utf8')), foreground = colour(theme.colors?.['editor.foreground'] ?? '#888888');
    const rules = (theme.tokenColors ?? theme.settings).map((r: { settings: { foreground?: string } }) => (r.settings?.foreground ? { ...r, settings: { ...r.settings, foreground: colour(r.settings.foreground) } } : r));
    const registry = new Registry({
      onigLib: Promise.resolve({} as vsctm.IOnigLib), loadGrammar: async () => null,
      theme: { settings: [{ settings: { foreground, background: '#000001' } }, ...rules] },
    });
    matchers.push((registry as unknown as { _syncRegistry: { _theme: Matcher } })._syncRegistry._theme);
  }
}
export function style(theme: number, chain: readonly string[]): number {
  const key = chain.join(' ');
  let s = styles[theme]!.get(key);
  if (s === undefined) {
    const m = matchers[theme]!;
    let colour = m.getDefaults().foregroundId, font = 0, path: object | null = null;
    for (const scopes of chain) for (const scopeName of scopes.split(' ')) {
      path = { scopeName, parent: path };
      const r = m.match(path);
      if (r && r.fontStyle !== -1) font = r.fontStyle;
      if (r?.foregroundId) colour = r.foregroundId;
    }
    styles[theme]!.set(key, (s = colour * 64 + (font & 63)));
  }
  return s;
}

/** One grammar on one language: tokenizes, and says in which themes a scope chain draws a role wrong (a bit per theme). */
export class Drawing {
  readonly chains: string[][] = [];
  private ids = new Map<string, number>();
  private memo = new Map<string, number>();
  private accepted = new Map<string, Set<number>[]>();
  private root: string;
  private suffix: string;
  readonly grammar: vsctm.IGrammar;
  constructor(lang: Lang, grammar: vsctm.IGrammar) { this.root = LANGS[lang].scope; this.suffix = LANGS[lang].suffix; this.grammar = grammar; }
  /** The chain id at every position (-1: line end). */
  run(text: string): Int32Array {
    const at = new Int32Array(text.length + 1).fill(-1);
    let state = INITIAL, offset = 0;
    for (const raw of text.split('\n')) { state = this.line(raw.endsWith('\r') ? raw.slice(0, -1) : raw, state, at, offset); offset += raw.length + 1; }
    return at;
  }
  /** Tokenizes one line that starts at `offset`: the chain ids go to `at`. */
  line(line: string, state: vsctm.StateStack, at: Int32Array, offset: number): vsctm.StateStack {
    const r = this.grammar.tokenizeLine(line, state);
    for (const t of r.tokens) {
      const key = t.scopes.join(' ');
      let id = this.ids.get(key);
      if (id === undefined) { this.ids.set(key, (id = this.chains.length)); this.chains.push(t.scopes); }
      at.fill(id, offset + t.startIndex, offset + Math.min(t.endIndex, line.length));
    }
    return r.ruleStack;
  }
  /** How code being typed disturbs the lines below it (test/style-typing.ts), in VS Code's default dark theme. */
  typing(lang: Lang, files: CodeFile[], perFile: number): Typed {
    return typing(lang, files, perFile, INITIAL, (line, state) => {
      const r = this.grammar.tokenizeLine(line, state), runs: number[] = [];
      for (const t of r.tokens) {
        const s = style(0, t.scopes);
        if (s !== runs[runs.length - 1] && line.slice(t.startIndex, t.endIndex).trim()) runs.push(t.startIndex, s);
      }
      return [runs.join(), r.ruleStack];
    });
  }
  chain(id: number): string[] { return id < 0 ? [this.root] : this.chains[id]!; }
  private stylesOf(role: string, scopes = STATES[role]): Set<number>[] {
    let a = this.accepted.get(role);
    if (!a) {
      if (!scopes) throw new Error(`role ${role} has no row in STATES`);
      const styleOf = (theme: number, s: string) => style(theme, s ? [this.root, s + this.suffix] : [this.root]);
      this.accepted.set(role, (a = THEMES.map((_, k) => {
        const plain = styleOf(k, ''), set = new Set(scopes.map((s) => styleOf(k, s)));
        if (!scopes.includes('') && styleOf(k, scopes[0]!) !== plain) set.delete(plain);
        return set;
      })));
    }
    return a;
  }
  /** `scopes`: for a role that has no row in STATES. */
  wrongIn(id: number, role: string, scopes?: string[]): number {
    const key = `${id} ${role}`;
    let wrong = this.memo.get(key);
    if (wrong !== undefined) return wrong;
    const chain = this.chain(id), region = REGIONS[role] ?? EMBEDDED[role];
    wrong = 0;
    if (region) {
      const i = chain.findIndex((s) => region.test(s));
      THEMES.forEach((_, k) => {
        const plain = style(k, [this.root]);
        // outside the region, or reset to plain text inside one that has a colour
        if (i < 0 || (REGIONS[role] && /^(meta|source)\./.test(chain[chain.length - 1]!) && style(k, chain.slice(0, i + 1)) !== plain && style(k, chain) === plain)) wrong! |= 1 << k;
      });
    } else this.stylesOf(role, scopes).forEach((ok, k) => { if (!ok.has(style(k, chain))) wrong! |= 1 << k; });
    this.memo.set(key, wrong);
    return wrong;
  }
}

export interface Group { n: number; files: Set<string>; example: string }
interface Side { drawing: Drawing; wrong: number; files: number; wrongs: Map<string, Group>; /** rules that stayed open after the code they stand for */ leaks: number; leaked: Map<string, Group> }
export interface Grade { files: number; rejected: number; tokens: number; /** places the open rules are asked at: statements and members that start a line */ places: number; sides: Side[] }

export const short = (chain: string[]): string => chain.slice(1).map((s) => s.replace(/\.(tsx?|js\.jsx|jsx?|html|yaml|basic)$/, '')).pop() ?? 'plain';
export function note(groups: Map<string, Group>, key: string, file: CodeFile, at: number): void {
  let g = groups.get(key);
  if (!g) {
    const a = file.text.lastIndexOf('\n', at - 1) + 1, e = file.text.indexOf('\n', at);
    const line = `${file.text.slice(Math.max(a, at - 60), at)}«${file.text.slice(at, Math.min(e < 0 ? file.text.length : e, at + 60))}`;
    groups.set(key, (g = { n: 0, files: new Set(), example: `${file.name}:${file.text.slice(0, at).split('\n').length}: ${line.trim()}` }));
  }
  g.n++; g.files.add(file.name);
}

export function grade(lang: Lang, files: CodeFile[], drawings: Drawing[]): Grade {
  loadThemes();
  const out: Grade = { files: 0, rejected: 0, tokens: 0, places: 0, sides: drawings.map((drawing) => ({ drawing, wrong: 0, files: 0, wrongs: new Map(), leaks: 0, leaked: new Map() })) };
  for (const file of files) {
    const { text } = file;
    // a `.js` file with no element in it belongs to the JavaScript row
    const parsed = lang === 'jsx' && !/<[A-Za-z>]/.test(text) ? undefined : parseRoles(lang, text);
    if (!parsed) { out.rejected++; continue; }
    out.files++;
    const visible = parsed.roles.filter((t) => text.slice(t.start, t.end).trim() !== '');
    out.tokens += visible.length;
    const code = parsed.sf && new Code(parsed.sf);
    out.places += code?.places.length ?? 0;
    for (const side of out.sides) {
      const { drawing } = side, { at, leaks } = code ? draw(drawing, code, text, false) : { at: drawing.run(text), leaks: [] as Leak[] }, before = side.wrong;
      for (const t of visible) {
        // the worst place of the token decides: a comment that turns into code half-way is wrong
        let worst = 0, where = t.start, last = -2;
        for (let p = t.start; p < t.end; p++) {
          const id = at[p]!;
          if (id === last || text.charCodeAt(p) <= 32) continue;
          last = id;
          const w = drawing.wrongIn(id, t.role);
          if (bits(w) > bits(worst) || (seen(w) && !seen(worst))) { worst = w; where = p; }
        }
        if (seen(worst)) { side.wrong++; note(side.wrongs, `${t.role} [${t.parent}] drawn ${short(drawing.chain(at[where]!))}`, file, where); }
      }
      if (side.wrong > before) side.files++;
      if (!leaks.length) continue;
      const names = ruleNames(drawing.grammar);
      for (const l of draw(drawing, code!, text, true).leaks) if (l.by) { side.leaks++; note(side.leaked, `${names.get(l.rule)}, still open at the next ${l.kind}; opened at`, file, l.start); }
    }
  }
  return out;
}
export const generated = async (lang: Lang): Promise<Drawing> => new Drawing(lang, await loadGrammar(LANGS[lang].scope, LANGS[lang].generated));
export const official = async (lang: Lang): Promise<Drawing> => {
  const path = officialPath(LANGS[lang].official);
  if (!existsSync(path)) throw new Error(`${path} is missing: run \`node test/real-code.ts --fetch\``);
  return new Drawing(lang, await loadGrammar(LANGS[lang].scope, path));
};

// ── the judge itself: places a reader can check by eye ───────────────────────────────────────
// code, the token, the scopes that draw it, and whether that is right. The chains are written out (what a
// grammar did when the row was added), so a row tests the roles and the grade, never a grammar.
const PLACES: [lang: Lang, code: string, token: string, scopes: string, right: boolean][] = [
  ['ts', 'this.pattern = 1;', 'pattern', 'variable.other.property', true],
  ['ts', 'this.pattern = 1;', 'pattern', 'entity.other.property', false],                      // no theme has a colour for it: plain text
  ['ts', '/** A named one. */', 'named', 'comment.block.documentation', true],
  ['ts', '/** A named one. */', 'named', 'comment.block.documentation meta.embedded.block.jsdoc', false],   // reset to plain text
  ['js', '/** @param {number} [size=1] a size */', '1]', 'comment.block.documentation variable.other source.embedded', true],   // a default value is code
  ['js', '/** @param {number} [size=1] a size */', 'a size', 'comment.block.documentation variable.other source.embedded', false],   // and the text after it is not
  ['js', '/** @param {number} [size=1] a size */', '1]', 'string.quoted.double', false],       // and it stands in the comment
  ['ts', '/// <reference path="a.d.ts" />', '=', 'comment.line.triple-slash.directive meta.tag keyword.operator.assignment', true],
  ['ts', 'if (a) out.add(1);', 'out', 'variable.other.object', true],
  ['ts', 'if (a) out.add(1);', 'out', 'storage.modifier', false],                              // a name, not the modifier
  ['ts', 'for (const k in object) {}', 'object', 'support.type.primitive', false],             // a variable, not the type
  ['ts', "const k = 'a' as const;", 'const;', 'storage.modifier', true],
  ['ts', "const k = 'a' as const;", 'const;', 'entity.name.type', false],
  ['ts', 'x = a as B;', 'as', 'keyword.control.as', true],
  ['ts', 'x = a as B;', 'as', 'keyword.operator.expression.as', false],                       // blue in VS Code's themes, where `as` is purple
  ['ts', 'for (const a of b) {}', 'of', 'keyword.operator.expression.of', true],
  ['ts', 'for (const a of b) {}', 'of', 'keyword.control.loop', false],
  ['ts', "import type { A } from 'a';", 'type', 'keyword.control.type', true],
  ['ts', "import type { A } from 'a';", 'type', 'storage.type.type', false],
  ['ts', 'type A = B;', 'type', 'storage.type.type', true],                                   // the same word, at the head of a declaration
  ['ts', "type A = import('a').B;", 'import', 'keyword.operator.expression.import', true],
  ['ts', "import 'a';", 'import', 'keyword.operator.expression.import', false],
  ['ts', 'type A = new () => B;', 'new', 'keyword.control.new', true],
  ['ts', 'new A();', 'new', 'keyword.control.new', false],
  ['ts', 'const limit = 1;', 'limit', 'variable.other.constant', true],
  ['ts', 'const limit = 1;', 'limit', 'variable.other.readwrite', false],                      // it is not read-write
  ['ts', '{ using file = open(); }', 'file', 'variable.other.constant', true],                 // a resource's name cannot be assigned again either
  ['ts', '{ using file = open(); }', 'file', 'variable.other.readwrite', false],
  ['ts', '{ await using file = open(); }', 'file', 'variable.other.constant', true],
  ['ts', '{ await using file = open(); }', 'file', 'variable.other.readwrite', false],
  ['ts', 'for (using file of files) {}', 'file ', 'variable.other.readwrite', false],
  ['ts', '{ await using file = open(); }', 'await', 'storage.type', true],                     // one declaration with `using`, in its colour
  ['ts', '{ await using file = open(); }', 'await', 'keyword.control.flow', false],
  ['ts', 'for await (using file of files) {}', 'await', 'keyword.control.loop', true],         // the loop's word
  ['ts', 'await open();', 'await', 'storage.type', false],
  ['ts', 'const run = () => 1;', 'run', 'entity.name.function', true],
  ['ts', 'const run = () => 1;', 'run', 'variable.other.constant', true],
  ['ts', 'let { width = MIN } = a;', 'MIN', 'variable.other.constant', true],                 // the default of a name is a value, not the name declared
  ['ts', 'let { width = MIN } = a;', 'MIN', 'entity.name.function', false],
  ['ts', 'let { width = MIN } = a;', 'width', 'variable.other.constant', false],
  ['ts', 'interface A { size: number }', 'size', 'variable.object.property', true],
  ['ts', 'interface A { size: number }', 'size', 'entity.name.function', false],
  ['ts', 'type A = B<string>;', 'B', 'entity.name.type', true],
  ['ts', 'f(a as B, c);', 'B', 'variable.other.readwrite', false],
  ['ts', 'type A = typeof limit;', 'limit', 'entity.name.type', false],                        // the operand of `typeof` is a value
  ['ts', 'class A extends b.C {}', 'C', 'entity.other.inherited-class', true],
  ['ts', 'class A extends b.C {}', 'C', 'variable.other.property', false],                     // a base class, not a property
  ['ts', 'z.object({});', 'object', 'support.type.primitive', false],
  ['ts', 'f!(x);', 'f', 'entity.name.function', true],                                        // `!` changes the type and nothing else: a call
  ['ts', 'f!(x);', 'f', 'variable.other.readwrite', false],
  ['ts', 'f!!(x);', 'f', 'entity.name.function', true],
  ['ts', 'a.b!(x);', 'b', 'entity.name.function', true],
  ['ts', 'a.b!(x);', 'b', 'variable.other.property', false],
  ['ts', 'a!.b(x);', 'a', 'entity.name.function', false],                                      // the `b` of `a` is called, `a` is not
  ['ts', 'f!<T>(x);', 'f', 'entity.name.function', true],
  ['ts', 'new A!(x);', 'A', 'entity.name.function', true],
  ['ts', 'new a.B!(x);', 'B', 'entity.name.function', true],
  ['ts', 'f!`x`;', 'f', 'entity.name.function', true],
  ['ts', '(f)(x);', 'f', 'entity.name.function', false],                                       // only `!` is stepped through: a value, as VS Code draws it
  ['ts', '(f as B)(x);', 'f', 'entity.name.function', false],
  ['ts', 'x = /ab+/g;', '+', 'string.regexp keyword.operator.quantifier.regexp', true],
  ['ts', 'class A { @b.c() d }', 'c(', 'variable.other.property', true],
  ['ts', 'x = a < b;', '<', 'keyword.operator.relational', true],
  ['ts', 'x = a < b;', '<', 'punctuation.definition.typeparameters.begin', false],
  ['ts', 'new A<B>();', '<', 'keyword.operator.relational', false],
  ['ts', 'x = /ab/g;', '/ab/', 'string.regexp', true],
  ['ts', "x = 'ab';", 'ab', 'string.regexp', false],                                           // a string swallowed by a regular expression
  ['ts', 'x = `a${b.c}`;', '${', 'string.template punctuation.definition.template-expression.begin', true],
  ['ts', 'x = `a${b.c}`;', '.', 'string.template', false],                                     // code, drawn as text
  ['tsx', 'x = <Foo.Bar a="1">b</Foo.Bar>;', 'Foo', 'support.class.component', true],
  ['tsx', 'x = <Foo.Bar a="1">b</Foo.Bar>;', 'Foo', 'variable.other.object', false],           // a part of the tag's name
  ['tsx', 'x = <div a="1">b</div>;', 'a=', 'entity.other.attribute-name', true],
  ['tsx', 'x = <div>if</div>;', 'if', 'keyword.control', false],
  ['js', 'x = <div>b</div>;', 'div', 'entity.name.tag', true],
  ['js', 'x = <div>b</div>;', 'div', 'variable.other.readwrite', false],                       // VS Code's JavaScript has elements
  ['html', '<p class="a">b &amp; c</p>', 'class', 'entity.other.attribute-name', true],
  ['html', '<p class="a">b &amp; c</p>', 'amp', 'constant.character.entity', true],
  ['html', '<p class="a">b &amp; c</p>', 'amp', '', false],
  ['html', '<p class="a">b &amp; c</p>', 'b ', 'string.quoted.double', false],
  ['yaml', "a: 'b'\n", "'b'", 'string.quoted.single', true],
  ['yaml', "a: 'b'\n", "'b'", '', false],
  ['yaml', 'a: |\n  b: c\nd: e\n', 'd', 'string.unquoted.block', false],                        // a key swallowed by the block above it
  // the comparison itself: what is the same style, what is another, and in how many themes it must be another
  ['tsx', 'x = <p>{f(a)}</p>;', '(', 'meta.tag meta.jsx.children meta.embedded.expression punctuation.bracket.round', true],   // Light+ writes this black `#000000ff` and its plain text `#000000`
  ['tsx', 'x = <p a={f(b)}></p>;', '(', 'meta.tag meta.embedded.expression punctuation.bracket.round', true],   // coloured in Night Owl alone: fewer than four themes
  ['ts', 'x = `a${f(b)}`;', '(', 'string.template meta.template.expression meta.embedded.line meta.brace.round', true],   // a string's colour in three themes: fewer than four
  ['ts', 'x = `a${f(b)}`;', '(', 'string.quoted.other.template meta.embedded.expression punctuation.bracket.round', false],   // and in five: plain in Dark+ and Light+, and still wrong
  ['tsx', 'x = <p a={f(b)}></p>;', '(', 'meta.tag meta.embedded.expression string.quoted.double', false],   // another colour, in the default themes too
  ['ts', 'f(a);', '(', 'markup.strikethrough', false],                                         // the same colour, another font style
];
function checkPlaces(): number {
  loadThemes();
  let failed = 0;
  for (const [lang, code, token, scopes, right] of PLACES) {
    const at = code.indexOf(token), role = parseRoles(lang, code)?.roles.find((t) => t.start <= at && at < t.end)?.role;
    const chain = [LANGS[lang].scope, ...scopes.split(' ').filter(Boolean).map((s) => s + LANGS[lang].suffix)];
    const drawing = new Drawing(lang, null as unknown as vsctm.IGrammar);
    drawing.chains.push(chain);
    if (role !== undefined && seen(drawing.wrongIn(0, role)) === !right) continue;
    failed++;
    console.log(`✗ ${JSON.stringify(code)}: ${JSON.stringify(token)} (${role ?? 'no role'}) drawn as ${scopes || 'plain text'} must grade ${right ? 'right' : 'wrong'}`);
  }
  return failed;
}

// ── entry points ─────────────────────────────────────────────────────────────────────────────
const RECORD = 'test/style-record.json';
type Rec = Record<string, { tokens: number; wrong: number; edits: number; editsSpread: number; editsToEnd: number }>;
// Edits per file. The gate has few files: with 12 it tried `import {` in six places of JavaScript, and a list that no longer ended
// above code (9 % more edits that spread) went by unseen.
const GATE_EDITS = 144, EDITS = 12;
async function gate(write: boolean): Promise<number> {
  // the sample is fetched without the embedded grammars: a full --fetch on this machine must not change its counts
  EMBEDS = {};
  let failed = checkPlaces() + checkCases();
  const old: Rec = existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, 'utf8')) : {}, now: Rec = {}, line: string[] = [];
  for (const lang of Object.keys(LANGS) as Lang[]) {
    const g = grade(lang, sampleFiles(lang), [await generated(lang)]), side = g.sides[0]!, was = old[lang];
    const typed = side.drawing.typing(lang, sampleFiles(lang), GATE_EDITS);
    if (g.rejected) { console.log(`✗ ${lang}: the parser rejects ${g.rejected} files of the sample`); failed++; }
    now[lang] = { tokens: g.tokens, wrong: side.wrong, edits: typed.edits, editsSpread: typed.spread, editsToEnd: typed.toEnd };
    line.push(`${lang} ${side.wrong}/${g.tokens}`);
    if (side.leaks) { failed++; console.log(`✗ ${lang}: ${side.leaks} rule(s) of the grammar stay open after the code they stand for has ended:`); show(side.leaked, 12); }
    if (write) continue;
    if (was?.tokens !== g.tokens || was.edits !== typed.edits) { console.log(`✗ ${lang}: ${g.tokens} tokens and ${typed.edits} edits, the record has ${was?.tokens} and ${was?.edits}: the sample or the measure changed; re-record with --gate --write`); failed++; continue; }
    for (const [what, a, b, groups] of [['tokens drawn wrong', was.wrong, side.wrong, side.wrongs], ['edits after which more than three lines below are drawn otherwise', was.editsSpread, typed.spread, typed.groups], ['edits after which everything down to the end of the file is drawn otherwise', was.editsToEnd, typed.toEnd, typed.groups]] as const) {
      if (a === b) continue;
      failed++;
      if (b < a) { console.log(`✗ ${lang}: ${what}: ${b}, the record has ${a}. Better: keep it with \`node test/style-grade.ts --gate --write\``); continue; }
      console.log(`✗ ${lang}: ${what} rose from ${a} to ${b}. The most frequent now:`);
      show(groups, 12);
    }
  }
  if (write) { writeFileSync(RECORD, `{\n${Object.entries(now).map(([l, r]) => `  ${JSON.stringify(l)}: ${JSON.stringify(r)}`).join(',\n')}\n}\n`); console.log(`${RECORD} written`); }
  console.log(failed ? `${failed} failure(s)` : `${PLACES.length} places graded as they should be; tokens drawn wrong on the sample: ${line.join(', ')}`);
  return failed;
}
const typingFiles = (lang: Lang): CodeFile[] => corpus(lang).filter((f) => f.text.length < 60_000);
const TYPING_RECORD = 'test/style-typing-record.json';
/**
 * Code being typed in every language, kind of edit by kind: the averages over all kinds were better than VS Code's while an unfinished tag
 * above another tag was twice as bad as theirs. Against the record of the first set of files; a better number replaces the recorded one, a worse one only with `write`.
 */
async function typingGate(write: boolean): Promise<number> {
  loadThemes();
  const record: Record<string, Record<string, [edits: number, lines: number]>> = existsSync(TYPING_RECORD) ? JSON.parse(readFileSync(TYPING_RECORD, 'utf8')) : {};
  const recorded = process.argv.slice(2).every((a) => a === '--typing' || a === '--write');
  let failed = 0, better = 0;
  for (const lang of Object.keys(LANGS) as Lang[]) {
    const files = typingFiles(lang);
    if (!files.length) continue;
    const [ours, theirs] = [(await generated(lang)).typing(lang, files, EDITS), (await official(lang)).typing(lang, files, EDITS)];
    const per = (n: { lines: number; edits: number }) => (n.lines / n.edits).toFixed(2), share = (t: Typed, n: number) => `${((100 * n) / t.edits).toFixed(1)}%`;
    console.log(`${lang}: ${ours.edits} edits, lines below drawn otherwise per edit ${per(ours)}, VS Code's ${per(theirs)}; more than three after ${share(ours, ours.spread)}, VS Code's ${share(theirs, theirs.spread)}, up to the file's end after ${share(ours, ours.toEnd)}, VS Code's ${share(theirs, theirs.toEnd)}; a line begun above itself ${per(ours.begun)}, VS Code's ${per(theirs.begun)}`);
    for (const k of behind(ours, theirs)) console.log(`  behind VS Code's: ${k.kind}: ${k.ours.toFixed(2)} lines, VS Code's ${k.theirs.toFixed(2)}, ${k.edits} edits`);
    if (!recorded) continue;
    const old = record[lang] ?? {}, now: typeof old = {};
    for (const [kind, n] of [...ours.kinds].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const was = old[kind];
      now[kind] = [n.edits, n.lines];
      if (write || (was?.[0] === n.edits && was[1] === n.lines)) continue;
      if (was?.[0] === n.edits && n.lines < was[1]) { better++; continue; }
      failed++;
      if (was) now[kind] = was;
      console.log(`  ✗ ${kind}: ${n.lines} lines below ${n.edits} edits are drawn otherwise, the record has ${was ? `${was[1]} below ${was[0]}` : 'none'}`);
    }
    for (const kind of Object.keys(old)) if (!now[kind] && !write) { failed++; now[kind] = old[kind]!; console.log(`  ✗ ${kind}: in the record, and no longer typed`); }
    record[lang] = now;
  }
  if (recorded && (write || better)) writeFileSync(TYPING_RECORD, `{\n${Object.entries(record).map(([l, kinds]) => `  ${JSON.stringify(l)}: {\n${Object.entries(kinds).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n  }`).join(',\n')}\n}\n`);
  console.log(failed ? `${failed} kind(s) of edit after which more lines change than recorded (where that is right: \`node test/style-grade.ts --typing --write\`, with the reason in the commit)` : `no kind of edit changes more lines than recorded${better ? `; ${better} change fewer, now in ${TYPING_RECORD}` : ''}`);
  return failed;
}
function show(groups: Map<string, Group>, n: number): void {
  for (const [key, g] of [...groups].sort((a, b) => b[1].n - a[1].n).slice(0, n)) console.log(`  ${String(g.n).padStart(6)} in ${String(g.files.size).padStart(4)} files  ${key}\n           ${g.example}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2), option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  refuseUnknown(args, ['--gate', '--write', '--places', '--typing', '--show=', '--json=']);
  if (args.includes('--gate')) process.exit((await gate(args.includes('--write'))) ? 1 : 0);
  if (args.includes('--places')) { const f = checkPlaces() + checkCases(); console.log(f ? `${f} failure(s)` : 'every place is judged as it should be'); process.exit(f ? 1 : 0); }
  if (args.includes('--typing')) process.exit((await typingGate(args.includes('--write'))) ? 1 : 0);
  const lang = args[0] as Lang;
  if (!LANGS[lang]) { console.error('usage: node test/style-grade.ts <ts|tsx|js|jsx|html|yaml> [--show=N] [--json=<file>] | --gate [--write] | --places'); process.exit(1); }
  const g = grade(lang, corpus(lang), [await generated(lang), await official(lang)]);
  const pct = (n: number) => `${((100 * n) / g.tokens).toFixed(2)}%`, shown = Number(option('show') ?? 15);
  console.log(`${lang}: ${g.files} files (${g.rejected} left out), ${g.tokens} tokens, ${g.places} statements and members that start a line`);
  ['Monogram', 'official'].forEach((name, i) => {
    const s = g.sides[i]!;
    console.log(`\n${name}: ${s.wrong} tokens drawn wrong (${pct(s.wrong)}) in ${s.files} files; ${s.leaks} rules left open`);
    show(s.wrongs, shown); show(s.leaked, shown);
    const t = s.drawing.typing(lang, typingFiles(lang), EDITS);
    console.log(`  typed: ${t.edits} edits, ${(t.lines / t.edits).toFixed(2)} lines below drawn otherwise per edit; more than three after ${t.spread}, up to the file's end after ${t.toEnd}`);
    show(t.groups, 8);
  });
  const dump = (m: Map<string, Group>) => [...m].sort((a, b) => b[1].n - a[1].n).map(([key, v]) => ({ key, n: v.n, files: v.files.size, example: v.example }));
  const file = option('json');
  if (file) writeFileSync(file, JSON.stringify({ lang, files: g.files, rejected: g.rejected, tokens: g.tokens, places: g.places, sides: g.sides.map((s) => ({ wrong: s.wrong, files: s.files, wrongs: dump(s.wrongs), leaks: s.leaks, leaked: dump(s.leaked) })) }, null, 1));
  // read by test/coverage-table.ts
  console.log(`##STYLE## ${JSON.stringify({ tokens: g.tokens, places: g.places, wrong: g.sides.map((s) => s.wrong), leaks: g.sides.map((s) => s.leaks) })}`);
}
