// coverage-table.ts — regenerate docs/RESULTS.md's per-language table: per grammar, the parser against the
// official parser (test/src-coverage-run.ts) and the TextMate grammar against VS Code's on real code
// (test/style-grade.ts), each run as a subprocess whose ##COV## / ##STYLE## summary line is read.
//   node test/coverage-table.ts            # print the table (don't touch the page)
//   node test/coverage-table.ts --write    # rewrite the page's region between <!-- coverage:start --> / <!-- coverage:end -->
// Needs the parser corpora (/tmp/ts-repo, /tmp/test262, /tmp/yaml-test-suite) and the real code
// (`node test/real-code.ts --fetch`, and `--fetch=html,yaml --unseen`); an adapter whose inputs are missing renders as "—".
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

const WRITE = process.argv.includes('--write');

async function runAdapter(script: string, args: string[], marker: string): Promise<any | null> {
  try {
    const { stdout } = await promisify(execFile)('node', ['--max-old-space-size=3500', script, ...args], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
    const line = stdout.split('\n').find((l) => l.startsWith(marker));
    return line ? JSON.parse(line.slice(marker.length).trim()) : null;
  } catch (e) { console.error(`  ${script} ${args.join(' ')}: ${String((e as { stderr?: string }).stderr ?? e).trim().split('\n').slice(-3).join(' | ')}`); return null; }
}

// Both metrics run through ONE data-driven driver each, parameterised by the `<lang>` code. The
// parser's TS/JS rows use deterministic stride subsets for speed; the rest run their full corpus.
const COV = [
  { lang: 'TypeScript', script: 'test/src-coverage-run.ts', args: ['ts', '1500'] },
  { lang: 'JavaScript', script: 'test/src-coverage-run.ts', args: ['js', '800'] },
  { lang: 'JSX', script: 'test/src-coverage-run.ts', args: ['jsx'] },
  { lang: 'TSX', script: 'test/src-coverage-run.ts', args: ['tsx'] },
  { lang: 'HTML', script: 'test/src-coverage-run.ts', args: ['html'] },
  { lang: 'YAML', script: 'test/src-coverage-run.ts', args: ['yaml'] },
];
const STYLE = [
  { lang: 'TypeScript', arg: 'ts' }, { lang: 'JavaScript', arg: 'js' }, { lang: 'JSX', arg: 'jsx' },
  { lang: 'TSX', arg: 'tsx' }, { lang: 'HTML', arg: 'html' }, { lang: 'YAML', arg: 'yaml' },
];
// The second corpus of test/real-code.ts (`--unseen`): projects that are not in the first one, a row below the language's own.
const SECOND = ['HTML', 'YAML'], second = (lang: string) => `${lang}, second set of projects`;
for (const lang of SECOND) STYLE.push({ lang: second(lang), arg: `${lang.toLowerCase()} --unseen` });

const pct = (v: number | null | undefined) => (v == null ? '—' : v.toFixed(1) + '%');

console.error('Running src-coverage adapters…');
const covBy = new Map<string, any>();
for (const a of COV) { console.error('  ' + a.lang); covBy.set(a.lang, await runAdapter(a.script, a.args, '##COV##')); }
console.error('Grading the TextMate grammars on real code…');
const styleBy = new Map<string, any>(await Promise.all(STYLE.map(async (a) => [a.lang, await runAdapter('test/style-grade.ts', a.arg.split(' '), '##STYLE##')] as const)));
const LANGS = ['TypeScript', 'JavaScript', 'JSX', 'TSX', 'HTML', 'YAML'];
const ROWS = LANGS.flatMap((lang) => (SECOND.includes(lang) ? [lang, second(lang)] : [lang]));

let md = '';
// The columns are explained in docs/HIGHLIGHTER-EVIDENCE.md ("Reading the coverage table"): this region is
// DATA only, so the prose can be reworded without a regen.
md += '| Grammar | Parser: agree · covered | Tokens drawn wrong: Monogram vs official | Regions that did not end: Monogram vs official |\n|---|---|---|---|\n';
for (const lang of ROWS) {
  const c = covBy.get(lang), g = styleBy.get(lang);
  const parser = !LANGS.includes(lang) ? '' : c ? `${pct(c.agreePct)} · ${pct(c.denoms?.[c.denoms.length - 1]?.completeness)}` : '—';
  const wrong = g ? g.wrong.map((n: number) => ((100 * n) / g.tokens).toFixed(2) + '%').join(' vs ') : '—';
  const leaks = g ? (g.places ? g.leaks.join(' vs ') + `, looked for at ${g.places.toLocaleString('en-US')} places` : 'not counted') : '—';
  md += `| ${lang} | ${parser} | ${wrong} | ${leaks} |\n`;
}

const block = '<!-- coverage:start -->\n' + md + '<!-- coverage:end -->';
if (!WRITE) { console.log('\n' + md); process.exit(0); }

// Refuse to clobber the committed table with a partial one: a missing corpus or official
// grammar makes an adapter return null → "—". Every cell must be present before we overwrite.
const missing: string[] = [];
for (const lang of ROWS) if (!styleBy.get(lang)) missing.push(`${lang} highlighter`);
for (const lang of LANGS) if (!covBy.get(lang)) missing.push(`${lang} parser`);
if (missing.length) {
  console.error('Refusing to write a partial coverage table — missing: ' + missing.join(', '));
  process.exit(1);
}

const PAGE = 'docs/RESULTS.md';
let txt = readFileSync(PAGE, 'utf8');
if (!/<!-- coverage:start -->[\s\S]*?<!-- coverage:end -->/.test(txt)) {
  console.error('No <!-- coverage:start/end --> markers in docs/RESULTS.md — add them first.');
  process.exit(1);
}

// Refuse to publish a metric COLLAPSE: a harness broken by an internal contract change
// (not a real regression) produces an absurd drop, and the auto-regen workflow would
// commit it silently — the HTML parser axis once sat at 1.2% for two regens because a
// duplicated normalizer kept reading a deleted CST field. Compare each new parser-agree
// value against the committed table; a fall of more than 20 points is treated as a
// broken harness, not a result.
{
  const committed = txt.match(/<!-- coverage:start -->[\s\S]*?<!-- coverage:end -->/)![0];
  const collapsed: string[] = [];
  for (const lang of LANGS) {
    const c = covBy.get(lang);
    if (!c) continue;
    const row = committed.match(new RegExp(`\\|\\s*${lang}\\s*\\|\\s*([\\d.]+)%`));
    if (row && Number(row[1]) - c.agreePct > 20) {
      collapsed.push(`${lang}: ${row[1]}% → ${c.agreePct.toFixed(1)}%`);
    }
  }
  if (collapsed.length) {
    console.error('Refusing to write a collapsed parser-agree value (broken harness, not a result): ' + collapsed.join(', '));
    process.exit(1);
  }
}

txt = txt.replace(/<!-- coverage:start -->[\s\S]*?<!-- coverage:end -->/, () => block);
writeFileSync(PAGE, txt);
console.error('✓ docs/RESULTS.md coverage region updated.');
