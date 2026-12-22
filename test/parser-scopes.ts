// A TextMate grammar, and another one beside it, graded by the parser of the grammar it is generated from: every non-blank
// character of a document the parser accepts has a ROLE from the tree and so the classes a theme may colour it as; a grammar
// is wrong where the scopes it gives the character are of another class. Read by test/xml-scopes.ts and
// test/gitconfig-scopes.ts: `[--official <tmLanguage.json>] [--list <n>] <file or directory>...`, without files the
// language's own rows, the gate.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import { createParser, type CstNode } from '../src/interpreter/interpreter.ts';

/** [from, to, role, the classes that are right]; a later one covers an earlier one. */
export type Role = [number, number, string, string[]];
export interface Graded {
  name: string; scopeName: string;
  officialScope?: string;                                    // the other grammar's scope name, where it is another
  grammar: Parameters<typeof createParser>[0];
  styled: [RegExp, string][];                                // scope → the class a theme gives it, the innermost first
  roles(root: CstNode, src: string): Role[];
  decode(file: Buffer): string | null;                       // null: not a text of the language
  rows: readonly string[];
}

export async function gradeScopes(lang: Graded): Promise<void> {
  const args = process.argv.slice(2), take = (f: string) => { const i = args.indexOf(f); return i < 0 ? undefined : args.splice(i, 2)[1]; };
  const officialPath = take('--official'), list = +(take('--list') ?? 0);
  const require = createRequire(import.meta.url), wasm = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const load = async (path: string, scope: string) => (await new vsctm.Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
    loadGrammar: async (s) => (s === scope ? vsctm.parseRawGrammar(readFileSync(path, 'utf8'), path) : null),
  }).loadGrammar(scope))!;
  const classOf = (scopes: string[]): string => { for (let i = scopes.length - 1; i > 0; i--) for (const [re, c] of lang.styled) if (re.test(scopes[i])) return c; return 'plain'; };
  function classes(g: vsctm.IGrammar, src: string): string[] {
    const out: string[] = new Array(src.length).fill('plain'); let st = vsctm.INITIAL, at = 0;
    for (const raw of src.split('\n')) {
      const r = g.tokenizeLine(raw.replace(/\r$/, ''), st); st = r.ruleStack;
      for (const t of r.tokens) { const c = classOf(t.scopes); for (let i = t.startIndex; i < t.endIndex && i < raw.length; i++) out[at + i] = c; }
      at += raw.length + 1;
    }
    return out;
  }

  const files = (p: string): string[] => (statSync(p).isDirectory() ? readdirSync(p).sort().flatMap((f) => files(join(p, f))) : [p]);
  const docs: [string, string][] = args.length ? args.flatMap(files).flatMap((f): [string, string][] => { const s = lang.decode(readFileSync(f)); return s === null ? [] : [[f, s]]; }) : lang.rows.map((s) => [JSON.stringify(s), s]);
  const tm = `${lang.name}.tmLanguage.json`;
  const parser = createParser(lang.grammar), mono = await load(tm, lang.scopeName), official = officialPath ? await load(officialPath, lang.officialScope ?? lang.scopeName) : null;
  let parsed = 0, chars = 0; const refused: string[] = [];
  const drawn: Record<string, Record<string, number>> = {};   // the other grammar's wrong characters, by the class it gives them
  const total: Record<string, number> = {}, wrong = { mono: {} as Record<string, number>, official: {} as Record<string, number> }, seen: Record<string, string[]> = {};
  for (const [name, src] of docs) {
    let root: CstNode; try { root = parser.parse(src); } catch (e) { refused.push(`${name}: ${(e as Error).message.split('\n')[0]}`); continue; }
    parsed++;
    const role: (Role | undefined)[] = new Array(src.length); for (const r of lang.roles(root, src)) role.fill(r, r[0], r[1]);
    const a = classes(mono, src), b = official ? classes(official, src) : a;
    for (let i = 0; i < src.length; i++) {
      const r = role[i]; if (!r || /\s/.test(src[i])) continue;
      chars++; total[r[2]] = (total[r[2]] ?? 0) + 1;
      for (const [who, c] of [['mono', a[i]], ['official', b[i]]] as const) if (!r[3].includes(c)) {
        wrong[who][r[2]] = (wrong[who][r[2]] ?? 0) + 1;
        if (who === 'official') { const as = drawn[r[2]] ??= {}; as[c] = (as[c] ?? 0) + 1; }
        const key = `${who}: ${r[2]} drawn ${c}`, l = seen[key] ??= [];
        if (l.length < 3 && !l.some((x) => x.startsWith(name))) l.push(`${name}@${i} ${JSON.stringify(src.slice(Math.max(0, i - 25), i))}▸${JSON.stringify(src.slice(i, i + 25))}`);
      }
    }
  }
  const sum = (o: Record<string, number>) => Object.values(o).reduce((x, y) => x + y, 0);
  console.log(`${docs.length} documents, ${parsed} parsed, ${chars} characters with a role; wrong: ${tm} ${sum(wrong.mono)}${official ? `, the other grammar ${sum(wrong.official)}` : ''}`);
  if (official) for (const r of Object.keys(total).sort((x, y) => (wrong.official[y] ?? 0) - (wrong.official[x] ?? 0))) console.log(`  ${r}: ${total[r]} characters, wrong ${wrong.mono[r] ?? 0} / ${wrong.official[r] ?? 0}${drawn[r] ? ` (drawn ${Object.entries(drawn[r]).map(([c, n]) => `${c} ${n}`).join(', ')})` : ''}`);
  for (const r of refused.slice(0, list)) console.log(`  not parsed: ${r}`);
  for (const [k, l] of Object.entries(seen)) if (k.startsWith('mono') || list) console.log(`  ${k}\n    ${l.join('\n    ')}`);
  if (sum(wrong.mono)) process.exit(1);
  console.log(`${lang.name} scopes: ok`);
}
