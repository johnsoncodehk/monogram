// node real-input.ts <out dir> [--oxc-check=<oxc-check binary>]: writes <out dir>/real.tsx, the TSX
// input of ordinary React code: whole files of the pinned .tsx corpus (test/real-code.ts
// corpus('tsx'): shadcn/ui, excalidraw, react-spectrum, material-ui's docs, next.js's examples;
// fetched here if absent; data, nothing of it is run or committed).
//
// Which files, by rule: of the corpus's files that hold an element (tsc's AST), in name order, every
// STEP-th from the first; STEP = 13 is the least that keeps them near 500 KB. No parser of ours or
// oxc takes part in that choice. Then a chosen file is left out if tsc's parser or
// typescriptreact.ts rejects it (checked here) or if it is in EXCLUDED: oxc rejects it, or one of
// its statements has no typed AST (test/fixtures/shape-tsc-tsx.ts).
//
// The files are joined by `\n;\n` as element-inputs.ts joins its parts. Unlike the test cases there,
// nearly every real file has an `export default`, so a file that exports a name an earlier one
// exported is not left out (that would keep one component in the whole input): the name is made
// unique with a suffix (`export default X` -> `export const default_7 = X`), a few bytes a file.
//
// SHA256 is the result's: a moved corpus pin or a changed verdict fails here instead of changing the
// input silently. With --oxc-check (the full profile and the benchmark pass it) every file and the
// joined text go through oxc, and a rejection fails here with the entry EXCLUDED needs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import ts from 'tsc-oracle';
import { createParser } from '../../src/interpreter/interpreter.ts';
import { corpus, fetchCorpus } from '../real-code.ts';

const STEP = 13;
const EXCLUDED: Record<string, string> = {};
const SHA256 = '42923803a27e5f8ea906ee1994d07e6aeef8ca460f19e8307f09fe187d03411d';

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith('--'));
const oxcCheck = args.find((a) => a.startsWith('--oxc-check='))?.slice('--oxc-check='.length);
if (!out) throw new Error('usage: real-input.ts <out dir> [--oxc-check=<bin>]');

const sourceFile = (text: string) => ts.createSourceFile('t.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const hasElement = (n: ts.Node): boolean =>
  ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || !!ts.forEachChild(n, (c) => hasElement(c) || undefined);

// `text` with every export of a name in `taken` given the suffix `_<id>`; the names it exports are added to `taken`.
function uniqueExports(text: string, id: number, taken: Set<string>): string {
  const sf = sourceFile(text), mine = new Set<string>(), edits: [from: number, to: number, put: string][] = [];
  const claim = (name: string) => { mine.add(name); return taken.has(name); };
  const suffix = (at: number) => edits.push([at, at, `_${id}`]);
  const bound = (n: ts.BindingName) => {
    if (ts.isIdentifier(n)) { if (claim(n.text)) suffix(n.end); }
    else for (const e of n.elements) if (!ts.isOmittedExpression(e)) bound(e.name);
  };
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st)) {
      if (claim('default')) edits.push([st.getStart(sf), st.expression.getStart(sf), `export const default_${id} = `]);
    } else if (ts.isExportDeclaration(st)) {
      const clause = st.exportClause;
      if (!clause) continue;
      for (const e of ts.isNamedExports(clause) ? clause.elements : [clause]) {
        if (!claim(e.name.text)) continue;
        if (ts.isExportSpecifier(e) && !e.propertyName) edits.push([e.name.end, e.name.end, ` as ${e.name.text}_${id}`]);
        else suffix(e.name.end);
      }
    } else {
      const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) ?? [] : [];
      if (!mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const def = mods.find((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (ts.isVariableStatement(st)) { for (const d of st.declarationList.declarations) bound(d.name); continue; }
      const name = (st as ts.DeclarationStatement).name;
      if (def) {
        if (!claim('default')) continue;
        if (!name || !ts.isIdentifier(name)) throw new Error('real.tsx: an anonymous `export default` declaration cannot be given a name of its own');
        edits.push([def.getStart(sf), def.end + 1, '']);   // `export default function F` -> `export function F`
      }
      if (name && ts.isIdentifier(name) && claim(name.text)) suffix(name.end);
    }
  }
  for (const n of mine) taken.add(n);
  return edits.sort((a, b) => b[0] - a[0]).reduce((t, [from, to, put]) => t.slice(0, from) + put + t.slice(to), text);
}

// oxc-check over the given texts, each written as <out>/oxc-check-real/<i>.tsx: the first error of each rejected one.
const oxcVerdicts = (texts: string[]): (string | null)[] => {
  const dir = `${out}/oxc-check-real`;
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const files = texts.map((t, i) => { const p = `${dir}/${i}.tsx`; writeFileSync(p, t); return p; });
  const res: (string | null)[] = texts.map(() => null);
  const lines = execFileSync(oxcCheck!, files, { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n');
  lines.forEach((l, j) => {
    const m = /^REJECT (\S+)/.exec(l);
    if (m) res[files.indexOf(m[1]!)] = /message: "((?:[^"\\]|\\.)*)"/.exec(lines[j + 1] ?? '')?.[1] ?? 'rejected';
  });
  rmSync(dir, { recursive: true, force: true });
  return res;
};

await fetchCorpus('tsx');
const withElement = corpus('tsx').sort((a, b) => (a.name < b.name ? -1 : 1)).filter((f) => hasElement(sourceFile(f.text)));
const chosen = withElement.filter((_, i) => i % STEP === 0);
const { parse } = createParser((await import('../../typescriptreact.ts')).default);
const ok = (s: string) => { try { parse(s); return true; } catch { return false; } };
const tscOk = chosen.filter((f) => !(sourceFile(f.text) as any).parseDiagnostics.length);
const both = tscOk.filter((f) => ok(f.text));
const kept = both.filter((f) => !(f.name in EXCLUDED));
const taken = new Set<string>();
const parts = kept.map((f, i) => uniqueExports(f.text.replace(/^\uFEFF/, ''), i, taken));
const text = parts.join('\n;\n');
if (oxcCheck) {
  const v = oxcVerdicts(parts);
  const bad = kept.flatMap((f, i) => (v[i] !== null ? [`  ${JSON.stringify(f.name)}: ${JSON.stringify(`oxc: ${v[i]}`)},`] : []));
  if (bad.length) throw new Error(`real.tsx: oxc rejects ${bad.length} file(s); EXCLUDED needs:\n${bad.join('\n')}`);
  const [why] = oxcVerdicts([text]);
  if (why !== null) throw new Error(`real.tsx: the joined files are rejected by oxc: ${why}`);
}
if (!ok(text)) throw new Error('real.tsx: the joined files are rejected by typescriptreact.ts');
const sha = createHash('sha256').update(text).digest('hex');
console.log(`real.tsx: ${kept.length} files (of ${chosen.length} chosen, one in ${STEP} of ${withElement.length} with an element; tsc rejects ${chosen.length - tscOk.length}, the interpreter ${tscOk.length - both.length}, excluded ${both.length - kept.length}), ${Buffer.byteLength(text)} bytes, sha256 ${sha}`);
if (sha !== SHA256) throw new Error(`real.tsx: sha256 ${sha}, pinned ${SHA256}: the files or the verdicts moved`);
writeFileSync(`${out}/real.tsx`, text);
