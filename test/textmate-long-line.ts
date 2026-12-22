// textmate-long-line.ts: an ordinary long line costs a TextMate scanner work in proportion to its length.
//
// THE FAILURE: on a line of 1,000 bytes and more vscode-oniguruma searches every rule by itself, over the rest of the line.
// A rule that reads far ahead before it can fail (YAML: a mapping key is a plain scalar up to a `:`) is then retried from
// every character, and the line costs the square of its length: 8,000 characters of prose with one URL took an editor
// seconds, at every keystroke in the line, where 900 characters had taken under a millisecond.
//
// Each row is a line a real file holds, at two lengths. What is compared is a COUNT of executed instructions
// (test/onig-cost.ts), the same in every run: twice the length may cost at most LIMIT times as much.
//
// Run: node test/textmate-long-line.ts
import { readFileSync } from 'node:fs';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import { loadCountedOnig } from './onig-cost.ts';

const LENGTHS = [1100, 2200] as const, LIMIT = 2.6;
const cost = await loadCountedOnig();
const fill = (unit: string, n: number): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const items = (item: (i: number) => string, n: number): string => { let o = ''; for (let i = 0; o.length < n; i++) o += item(i); return o; };
const prose = (n: number): string => fill('the quick brown fox jumps over the lazy dog, and runs away again. ', n);
const url = 'see http://example.com/a?b=c for more', base64 = (n: number): string => fill('QWxhZGRpbjpvcGVuIHNlc2FtZQ/+9aZ0kLmNo', n);
const json = (n: number): string => `[${items(i => `{"id":${i},"name":"web-${i}","tags":["a","b c"],"ok":true},`, n)}{}]`;

type Rows = Record<string, (n: number) => string>;
const ROWS: Record<string, Rows> = {
  yaml: {
    'a plain value of prose with a URL': n => `d: ${prose(n)}${url}`,
    'a sequence item of prose with a URL': n => `- ${prose(n)}${url}`,
    'a list of URLs': n => `d: ${items(i => `https://a.b:80${i}/c `, n)}`,
    'a double-quoted value of prose': n => `d: "${prose(n)}${url}"`,
    'JSON in a double-quoted value': n => `d: ${JSON.stringify(json(n))}`,
    'JSON in a single-quoted value': n => `d: '${json(n)}'`,
    "a single-quoted value with '' escapes": n => `d: '${fill("it''s the word; ", n)}'`,
    'a flow mapping of JSON': n => `d: ${json(n)}`,
    'a comment': n => `# ${prose(n)}${url}`,
    // half of the line is its indentation: a rule that gives the indentation back a space at a time reads the rest each time
    'a deeply indented command with pipes': n => `${' '.repeat(n / 2)}run: ${fill('cat a | ', n / 2)}`,
    'a workflow condition': n => `if: ${fill("github.event_name == 'push' || startsWith(github.ref, 'refs/tags/') && ", n)}`,
  },
  // TSX has every rule of the other three script grammars that a long line meets
  typescriptreact: {
    'a string of prose': n => `const a = "${prose(n)}${url}";`,
    'a line comment': n => `// ${prose(n)}${url}`,
    'a data: URL': n => `const a = "data:image/png;base64,${base64(n)}==";`,
    'an array of numbers': n => `const a = [${items(i => `${i * 37}, `, n)}];`,
    'an object': n => `const a = ${json(n)};`,
    'a parameter aligned far from its comma': n => `function f(a,${' '.repeat(n / 2)}${fill('b: B, ', n / 2)}) {}`,
    'a union type': n => `type A = ${items(i => `"name-${i}" | `, n)}"z";`,
    'JSX text': n => `const a = <p>${prose(n)}</p>;`,
    'a class attribute': n => `const a = <p className="${fill('px-4 py-2 hover:bg-gray-100 ', n)}">x</p>;`,
  },
  html: {
    'text': n => `<p>${prose(n)}${url}</p>`,
    'a class attribute': n => `<p class="${fill('px-4 py-2 hover:bg-gray-100 ', n)}">x</p>`,
    'a data: URL': n => `<img src="data:image/png;base64,${base64(n)}">`,
    'a line of tags': n => items(() => '<li class="a"><a href="/b">one two</a></li>', n),
    'a comment': n => `<!-- ${prose(n)} -->`,
  },
};

const only = process.argv[2];
let checked = 0; const wrong: string[] = [];
for (const [name, rows] of Object.entries(ROWS)) {
  if (only !== undefined && only !== name) continue;
  const raw = vsctm.parseRawGrammar(readFileSync(`${name}.tmLanguage.json`, 'utf8'), `${name}.json`);
  const grammar = (await new vsctm.Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
    loadGrammar: async scope => (scope === raw.scopeName ? raw : null),
  }).loadGrammar(raw.scopeName))!;
  for (const [what, line] of Object.entries(rows)) {
    const [short, long] = LENGTHS.map(n => {
      const text = line(n);
      grammar.tokenizeLine2(text, vsctm.INITIAL);   // compiles the patterns the line needs
      const before = cost();
      grammar.tokenizeLine2(text, vsctm.INITIAL);
      return cost() - before;
    }) as [number, number];
    checked++;
    if (long > short * LIMIT) wrong.push(`${name}: ${what}: ${LENGTHS[0]} characters cost ${(short / 1e6).toFixed(1)} million instructions, ${LENGTHS[1]} cost ${(long / 1e6).toFixed(1)} (${(long / short).toFixed(1)} times)`);
  }
}
for (const w of wrong) console.log(`  ✗ ${w}`);
console.log(`${checked} long lines, ${wrong.length} cost more than ${LIMIT} times as much at twice the length`);
process.exit(wrong.length ? 1 : 0);
