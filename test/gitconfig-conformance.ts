// gitconfig.ts against git: `node test/gitconfig-conformance.ts [--random <n>] [<file or directory>...]`.
// `git config --file <text> --list -z` reads each text of test/gitconfig-cases.ts and <n> texts drawn from the pieces of the
// syntax (seeded, 100 in the gate), or the files given. Both must accept or both refuse, and where they accept the
// entries read from the tree (names lower-cased, a subsection and a value unescaped, a boolean without a value) are git's.
// git only lists here: includes are off, and no configuration of the machine is read.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import grammar from '../gitconfig.ts';
import { createParser, type CstLeaf, type CstNode } from '../src/interpreter/interpreter.ts';
import { GITCONFIG_ACCEPTED, GITCONFIG_DEVIATIONS, GITCONFIG_REJECTED } from './gitconfig-cases.ts';

type Entry = [name: string, value?: string];
const args = process.argv.slice(2), at = args.indexOf('--random'), random = +(at < 0 ? 100 : args.splice(at, 2)[1]!);
const parser = createParser(grammar), dir = mkdtempSync(join(tmpdir(), 'monogram-gitconfig-'));
const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: tmpdir() };

function git(text: string): Entry[] | null {
  const file = join(dir, 'text'); writeFileSync(file, text);
  const r = spawnSync('git', ['config', '--file', file, '--no-includes', '--list', '-z'], { cwd: dir, env, encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) { if (!/bad config line/.test(r.stderr)) throw new Error(`git: ${r.stderr}`); return null; }
  return r.stdout.split('\0').slice(0, -1).map((e): Entry => { const i = e.indexOf('\n'); return i < 0 ? [e] : [e.slice(0, i), e.slice(i + 1)]; });
}

// The value of a `= …` token: quotes removed, escapes taken, white space trimmed at both ends outside quotes.
const ESCAPE: Record<string, string> = { n: '\n', t: '\t', b: '\b' };
function valueOf(token: string): string {
  let out = '', kept = 0, quoted = false;   // `kept`: what of `out` a trailing blank may not take away
  for (let i = 1; i < token.length; i++) {
    const c = token[i]!;
    if (!quoted && ' \t\r'.includes(c)) { if (out) out += c; continue; }
    if (c === '\\') { kept = out.length; const d = token[++i] ?? '\n'; if (d === '\r') i++; if (d === '\r' || d === '\n') continue; out += ESCAPE[d] ?? d; }
    else if (c === '"') { quoted = !quoted; if (!quoted) continue; } else out += c;
    kept = out.length;
  }
  return out.slice(0, kept);
}
const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
function entries(text: string): Entry[] | null {
  let root: CstNode; try { root = parser.parse(text); } catch { return null; }
  const out: Entry[] = []; let prefix = '';
  const walk = (n: CstNode): void => {
    const leaf = (type: string) => { const l = n.children.find((c): c is CstLeaf => !('children' in c) && c.tokenType === type); return l && text.slice(l.offset, l.end); };
    if (n.rule === 'Header') { const sub = leaf('Subsection'); prefix = `${lower(leaf('Section') ?? '')}${sub === undefined ? '' : `.${sub.slice(1, -1).replace(/\\([^])/g, '$1')}`}.`; }
    else if (n.rule === 'Entry') { const v = leaf('Assign'), name = prefix + lower(leaf('Key')!); out.push(v === undefined ? [name] : [name, valueOf(v)]); }
    else for (const c of n.children) if ('children' in c) walk(c);
  };
  walk(root);
  return out;
}

const failures: string[] = [], show = (e: Entry[] | null) => e === null ? 'refused' : JSON.stringify(e).slice(0, 160);
let accepted = 0, refused = 0, listed = 0;
function agree(text: string, what: string, expected?: boolean): void {
  const g = git(text), m = entries(text);
  if (g) { accepted++; listed += g.length; } else refused++;
  if (expected !== undefined && (g !== null) !== expected) failures.push(`${what}: the row says ${expected ? 'accepted' : 'refused'}, git ${show(g)}`);
  if (JSON.stringify(g) !== JSON.stringify(m)) failures.push(`${what}: git ${show(g)}, gitconfig.ts ${show(m)}`);
}
const PIECES = ['[a]', '[a "b"]', '[A.b "c\\"d"]', '[', ']', '"', '"', 'k', 'Key-1', 'x', 'true', '7', '=', ' = ', '=', '#', ';', ' ', '\t', '\n', '\n', '\n', '\r\n', '\r', '\\', '\\\n', '\\"', '\\n', '\\t', '\\b', '\\\\', '\\q', '.', '-', '_', "'", 'é'];
try {
  const files = (p: string): string[] => (statSync(p).isDirectory() ? readdirSync(p).sort().flatMap((f) => files(join(p, f))) : [p]);
  if (args.length) for (const f of args.flatMap(files)) agree(readFileSync(f, 'utf8'), f);
  else {
    for (const [t, why] of GITCONFIG_ACCEPTED) agree(t, `${JSON.stringify(t)} (${why})`, true);
    for (const [t, why] of GITCONFIG_REJECTED) agree(t, `${JSON.stringify(t)} (${why})`, false);
    for (const [t, why] of GITCONFIG_DEVIATIONS) if (git(t) !== null || entries(t) === null) failures.push(`${JSON.stringify(t)} (${why}): no longer a deviation, move the row`);
    let seed = 7; const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    for (let i = 0; i < random; i++) { let t = next(3) ? '[s]\nk=' : ''; for (let n = 1 + next(9); n > 0; n--) t += PIECES[next(PIECES.length)]; agree(t, JSON.stringify(t)); }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`${accepted + refused} texts: git accepts ${accepted} (${listed} entries), refuses ${refused}; ${failures.length} differ`);
for (const f of failures.slice(0, 20)) console.log(`  ${f}`);
if (failures.length) process.exit(1);
console.log('gitconfig conformance: ok');
