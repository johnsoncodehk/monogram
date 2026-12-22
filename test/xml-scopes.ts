// The TextMate grammar of xml.ts, and another one beside it, graded by the parser:
//   node test/xml-scopes.ts [--official <xml.tmLanguage.json>] [--list <n>] <file or directory>...
// Without files: test/xml-cases.ts's documents, the gate. Every non-blank character of a document the parser accepts has
// a ROLE from the tree (a tag's name, an attribute value, text, …) and so a class a theme colours; a grammar is wrong
// where the scopes it gives the character are of another class. The tree itself is expat's (test/xml-conformance.ts).
// xml.tmLanguage.json must have no wrong character; the other grammar's are counted by role.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import grammar from '../xml.ts';
import { createParser, type CstLeaf, type CstNode } from '../src/interpreter/interpreter.ts';
import { decodeXml } from './xml-oracle.ts';
import { XML_WELL_FORMED } from './xml-cases.ts';

const args = process.argv.slice(2), take = (f: string) => { const i = args.indexOf(f); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const officialPath = take('--official'), list = +(take('--list') ?? 0);
const require = createRequire(import.meta.url), wasm = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
const load = async (path: string) => (await new vsctm.Registry({
  onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
  loadGrammar: async (s) => (s === 'text.xml' ? vsctm.parseRawGrammar(readFileSync(path, 'utf8'), path) : null),
}).loadGrammar('text.xml'))!;

// The class a theme gives a scope stack: the innermost scope of one it styles.
const STYLED: [RegExp, string][] = [[/^comment/, 'comment'], [/^constant/, 'reference'], [/^punctuation\.definition\.tag/, 'bracket'], [/^entity\.name\.tag/, 'tag name'],
  [/^entity\.other\.attribute-name/, 'attribute name'], [/^string/, 'string'], [/^(keyword|storage|variable\.language\.entity)/, 'keyword'], [/^invalid/, 'invalid'], [/^variable/, 'name']];
const classOf = (scopes: string[]): string => { for (let i = scopes.length - 1; i > 0; i--) for (const [re, c] of STYLED) if (re.test(scopes[i])) return c; return 'plain'; };
function classes(g: vsctm.IGrammar, src: string): string[] {
  const out: string[] = new Array(src.length).fill('plain'); let st = vsctm.INITIAL, at = 0;
  for (const raw of src.split('\n')) {
    const r = g.tokenizeLine(raw.replace(/\r$/, ''), st); st = r.ruleStack;
    for (const t of r.tokens) { const c = classOf(t.scopes); for (let i = t.startIndex; i < t.endIndex && i < raw.length; i++) out[at + i] = c; }
    at += raw.length + 1;
  }
  return out;
}

// The roles: [from, to, role, the classes that are right].
type Role = [number, number, string, string[]];
function roles(root: CstNode, src: string): Role[] {
  const out: Role[] = [], add = (a: number, b: number, role: string, ...ok: string[]) => { out.push([a, b, role, ok]); };
  // a quoted value: its references are drawn in it
  const quoted = (a: number, b: number, role: string) => { add(a, b, role, 'string'); for (const m of src.slice(a, b).matchAll(/&[^;\s"']+;/g)) add(a + m.index, a + m.index + m[0].length, 'reference in a value', 'reference'); };
  const declaration = (a: number, b: number) => {
    const s = src.slice(a, b);
    for (const m of s.matchAll(/<!--[^]*?-->|<\?[^]*?\?>|"[^"]*"|'[^']*'|<!([A-Z]+)|(?<=\s|\()(?:#[A-Z]+|CDATA|EMPTY|ANY|NDATA|SYSTEM|PUBLIC|ID(?:REFS?)?|NMTOKENS?|ENTIT(?:Y|IES))(?=[\s>)*])|>/g)) {
      const x = a + m.index, y = x + m[0].length;
      if (m[0].startsWith('<!--')) add(x, y, 'comment in a DOCTYPE', 'comment'); else if (m[0].startsWith('<?')) add(x, x + 2, 'instruction in a DOCTYPE', 'bracket');
      else if (/^["']/.test(m[0])) add(x, y, 'string in a DOCTYPE', 'string', 'reference'); else if (m[1]) { add(x, x + 2, 'bracket in a DOCTYPE', 'bracket'); add(x + 2, y, 'keyword in a DOCTYPE', 'keyword', 'tag name'); }
      else if (m[0] === '>') add(x, y, 'bracket in a DOCTYPE', 'bracket'); else add(x, y, 'keyword in a DOCTYPE', 'keyword');
    }
  };
  const walk = (n: CstNode): void => {
    for (const k of n.children) {
      if ('children' in k) { walk(k); continue; }
      const { offset: a, end: b, tokenType: t } = k as CstLeaf, s = src.slice(a, b);
      if (t === 'Name') add(a, b, 'tag name', 'tag name'); else if (t === 'AttrName') add(a, b, 'attribute name', 'attribute name');
      else if (t === 'AttrValue') quoted(a, b, 'attribute value'); else if (t === 'Comment') add(a, b, 'comment', 'comment'); else if (t === 'CData') add(a, b, 'CDATA section', 'string');
      else if (t === 'Reference') add(a, b, 'reference', 'reference'); else if (t === 'Text' || t === 'Blank') add(a, b, 'text', 'plain');
      else if (t === 'Doctype') declaration(a, b);
      else if (t === 'PI' || t === 'XMLDecl') {
        const name = /^<\?[^\s?]+/.exec(s)![0].length;
        add(a, a + 2, 'instruction', 'bracket'); add(a + 2, a + name, 'instruction', 'tag name'); add(b - 2, b, 'instruction', 'bracket');
        if (t === 'XMLDecl') for (const m of s.slice(name).matchAll(/([a-z]+)\s*=\s*(["'][^"']*["'])/g)) { const x = a + name + m.index; add(x, x + m[1].length, 'instruction', 'attribute name'); const y = x + m[0].length; add(y - m[2].length, y, 'instruction', 'string'); }
      } else if (s === '=') add(a, b, '`=`', 'plain'); else add(a, b, 'bracket', 'bracket');
    }
  };
  walk(root);
  return out;
}

const files = (p: string): string[] => (statSync(p).isDirectory() ? readdirSync(p).sort().flatMap((f) => files(join(p, f))) : [p]);
const docs: [string, string][] = args.length ? args.flatMap(files).flatMap((f): [string, string][] => { const s = decodeXml(readFileSync(f)); return s === null ? [] : [[f, s]]; }) : XML_WELL_FORMED.map(([s]) => [JSON.stringify(s), s]);
const parser = createParser(grammar), mono = await load('xml.tmLanguage.json'), official = officialPath ? await load(officialPath) : null;
let parsed = 0, chars = 0; const refused: string[] = [];
const total: Record<string, number> = {}, wrong = { mono: {} as Record<string, number>, official: {} as Record<string, number> }, seen: Record<string, string[]> = {};
for (const [name, src] of docs) {
  let root: CstNode; try { root = parser.parse(src); } catch (e) { refused.push(`${name}: ${(e as Error).message.split('\n')[0]}`); continue; }
  parsed++;
  const role: (Role | undefined)[] = new Array(src.length); for (const r of roles(root, src)) role.fill(r, r[0], r[1]);
  const a = classes(mono, src), b = official ? classes(official, src) : a;
  for (let i = 0; i < src.length; i++) {
    const r = role[i]; if (!r || /\s/.test(src[i])) continue;
    chars++; total[r[2]] = (total[r[2]] ?? 0) + 1;
    for (const [who, c] of [['mono', a[i]], ['official', b[i]]] as const) if (!r[3].includes(c)) {
      wrong[who][r[2]] = (wrong[who][r[2]] ?? 0) + 1;
      const key = `${who}: ${r[2]} drawn ${c}`, l = seen[key] ??= [];
      if (l.length < 3 && !l.some((x) => x.startsWith(name))) l.push(`${name}@${i} ${JSON.stringify(src.slice(Math.max(0, i - 25), i))}▸${JSON.stringify(src.slice(i, i + 25))}`);
    }
  }
}
const sum = (o: Record<string, number>) => Object.values(o).reduce((x, y) => x + y, 0);
console.log(`${docs.length} documents, ${parsed} parsed, ${chars} characters with a role; wrong: xml.tmLanguage.json ${sum(wrong.mono)}${official ? `, the other grammar ${sum(wrong.official)}` : ''}`);
if (official) for (const r of Object.keys(total).sort((x, y) => (wrong.official[y] ?? 0) - (wrong.official[x] ?? 0))) console.log(`  ${r}: ${total[r]} characters, wrong ${wrong.mono[r] ?? 0} / ${wrong.official[r] ?? 0}`);
for (const r of refused.slice(0, list)) console.log(`  not parsed: ${r}`);
for (const [k, l] of Object.entries(seen)) if (k.startsWith('mono') || list) console.log(`  ${k}\n    ${l.join('\n    ')}`);
if (sum(wrong.mono)) process.exit(1);
console.log('xml scopes: ok');
