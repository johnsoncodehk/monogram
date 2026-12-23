import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { generateLanguageConfig } from './editor/gen-vscode-config.ts';
import { registeredHighlighters, highlighterInput } from './editor/define-highlighter.ts';
import { treeSitterFiles } from './editor/highlighters.ts';
import { generateCstMatch } from './shape/gen-cst-match.ts';
import type { Grammar, RuleExpr } from './grammar/types.ts';
import { tokenPatternSource } from './grammar/token-pattern.ts';
import { GrammarRefused } from './grammar/grammar-analysis.ts';
import { decisionReport } from './ir/decision-report.ts';

// `--decisions` also writes <name>.decisions.md: how the generated parser decides every choice
// point, with the dead alternatives and declaration-order ties to act on (src/ir/decision-report.ts).
// It is a diagnostic for the grammar's author, not an artifact a consumer ships, so it is not in
// the default output set that `npm run gen` commits.
//
// `--shape <shape.ts>` checks a shape (the module's default export, a `defineShape` result: see
// docs/SHAPE.md) against the grammar and prints its coverage: every arm mapped, left out and
// reached from the entry rule (with a term to start from), or left out and not reached.
// `--shape-skeleton` prints a complete shape module mapping every arm to a node of its named
// children: the file to start a shape from. Both write no artifact.
//
// `--vscode <dir> [--publisher <id>]` writes a VS Code extension folder for one or more grammars
// (src/editor/vscode-extension.ts), and nothing else. The folder's name is the extension's name.
const args = process.argv.slice(2);
const decisions = args.includes('--decisions');
const shapeAt = args.indexOf('--shape');
const shapeFile = shapeAt >= 0 ? args[shapeAt + 1] : undefined;
// The flags that take the next argument as their value; every other argument is a grammar file.
const valued = ['--shape', '--vscode', '--publisher'];
const valueOf = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const fail = (line: string): never => { console.error(line); process.exit(1); };
const flags = ['--decisions', '--shape-skeleton', '--help', ...valued];
const unknown = args.find((a) => a.startsWith('--') && !flags.includes(a));
if (unknown) fail(`unknown option ${unknown} (known: ${flags.join(', ')})`);
const files = args.filter((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]));
const file = files[0];
const vscodeDir = valueOf('--vscode');
const publisher = valueOf('--publisher');
if (!file || args.includes('--help') || valued.some(f => args.includes(f) && (valueOf(f) ?? '--').startsWith('--')) || (files.length > 1 && !vscodeDir) || (publisher !== undefined && !vscodeDir)) {
  console.error('Usage: node src/cli.ts <grammar.ts> [--decisions] | <grammar.ts> --shape <shape.ts> | <grammar.ts> --shape-skeleton\n       node src/cli.ts <grammar.ts>... --vscode <dir> [--publisher <id>]');
  process.exit(args.includes('--help') ? 0 : 1);
}
const missing = [...files, ...(shapeFile ? [shapeFile] : [])].find((f) => !existsSync(f));
if (missing !== undefined) fail(`no such file: ${missing}`);

if (vscodeDir) {
  const { vscodeExtension } = await import('./editor/vscode-extension.ts');
  const { generateContributes } = await import('./editor/gen-textmate.ts');
  const dir = resolve(vscodeDir);
  const manifest = join(dir, 'package.json');
  if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).generatedBy !== 'monogram') {
    console.error(`${manifest} is not a generated extension manifest: give --vscode a folder of its own`);
    process.exit(1);
  }
  const grammars: Grammar[] = [];
  for (const f of files) grammars.push((await import(resolve(f))).default as Grammar);
  const name = basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  const written = vscodeExtension(grammars, { name, publisher: publisher ?? 'local' });
  for (const g of grammars) {
    const [language] = generateContributes(g).languages;
    if (!(language.extensions?.length || language.filenames?.length || language.filenamePatterns?.length)) {
      console.warn(`warning: ${g.name} declares no file extensions, so VS Code applies it to no file: add \`manifest: { extensions: ['.${g.name}'] }\` to defineGrammar`);
    }
  }
  mkdirSync(dir, { recursive: true });
  for (const f of written) writeFileSync(join(dir, f.path), f.content);
  console.log(`→ Generated VS Code extension ${publisher ?? 'local'}.${name} in ${dir} (${written.length} files)`);
  process.exit(0);
}

const mod = await import(resolve(file));
const grammar = mod.default as Grammar;
const langName = grammar.name;

if (args.includes('--shape-skeleton')) {
  const { shapeSkeleton } = await import('./shape/shape-coverage.ts');
  console.log(shapeSkeleton(grammar, `./${basename(file)}`));
  process.exit(0);
}
if (shapeFile) {
  const { shapeCoverage, coverageReport } = await import('./shape/shape-coverage.ts');
  // Loading the module runs defineShape: a spec that does not fit throws ShapeSpecError here.
  const shape = (await import(resolve(shapeFile))).default as import('./shape/shape2-eval.ts').Shape;
  if (shape?.source !== grammar) {
    console.error(`${shapeFile}: its default export is not a shape defined on ${file} (export default defineShape(grammar, { ... }) with grammar imported from ${file})`);
    process.exit(1);
  }
  console.log(coverageReport(shapeCoverage(shape)));
  process.exit(0);
}

console.log(`Parsed ${file}:`);
console.log(`  ${grammar.tokens.length} tokens`);
console.log(`  ${grammar.precs.length} precedence levels`);
console.log(`  ${grammar.rules.length} rules`);
console.log();

// Dump parsed model
console.log('── Tokens ──');
for (const t of grammar.tokens) {
  const flags = t.flags.length > 0 ? `  @${t.flags.join(' @')}` : '';
  console.log(`  ${t.name}: /${tokenPatternSource(t)}/${flags}`);
}

console.log('\n── Precedence ──');
for (const p of grammar.precs) {
  const ops = p.operators.map(o => {
    const pos = o.position !== 'infix' ? `${o.position} ` : '';
    return `${pos}'${o.value}'`;
  }).join(' ');
  console.log(`  ${p.assoc}: ${ops}`);
}

console.log('\n── Rules ──');
for (const r of grammar.rules) {
  console.log(`  ${r.name} = ${formatExpr(r.body)}`);
}

// ── The highlighters (src/editor/highlighters.ts, registered with defineHighlighter): each renders its
// files from the grammar's highlight facts; a construct one declines is listed with its reason.
const emit = (rel: string, content: string) => {
  const full = join(dirname(file), rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content.endsWith('\n') ? content : content + '\n');
  console.log(`→ Generated ${full}`);
};
// A generator that draws nothing of this grammar (GrammarRefused) is listed with its reason; the others go on.
const refused = (write: () => void): boolean => {
  try { write(); return false; } catch (e) { if (!(e instanceof GrammarRefused)) throw e; console.log(`  refused: ${e.message}`); return true; }
};
const hlInput = highlighterInput(grammar, langName);
console.log();
for (const hl of registeredHighlighters()) {
  if (refused(() => { for (const f of hl.render(hlInput)) emit(f.path, f.content); })) continue;
  for (const r of hl.refusals(hlInput)) console.log(`  ${hl.name} refuses ${r.construct}: ${r.reason}`);
}

// Generate VS Code language configuration (editor behaviors)
const langConfig = generateLanguageConfig(grammar);
const cfgPath = join(dirname(file), `${langName}.language-configuration.json`);
writeFileSync(cfgPath, JSON.stringify(langConfig, null, 2) + '\n');
console.log(`→ Generated ${cfgPath}`);

// ── Parser-ecosystem + type targets (one grammar → every ecosystem) ──

// tree-sitter: grammar.js + highlight queries + (optionally) an external scanner.
// Namespaced under tree-sitter/<name>/ so multiple grammars coexist (a tree-sitter
// package keeps grammar.js + queries/ + src/ together). Markup grammars get a
// purpose-built grammar with NO external tokens (v1), so no scanner.c is emitted.
// (The highlight queries are the treesitter-highlights highlighter's, written above.)
refused(() => {
const treeSitter = treeSitterFiles(grammar, langName);
emit(`tree-sitter/${langName}/grammar.js`, treeSitter.grammarJs);
if (treeSitter.scannerC.trim()) emit(`tree-sitter/${langName}/src/scanner.c`, treeSitter.scannerC);
emit(`tree-sitter/${langName}/tree-sitter.json`, treeSitter.treeSitterJson);
// A package.json so `tree-sitter generate`/`build` can load grammar.js as CommonJS
// (the repo root is "type":"module", which would otherwise treat .js as ESM and
// fail on `module.exports`). Minimal — just enough to build the wasm in CI.
emit(`tree-sitter/${langName}/package.json`,
  JSON.stringify({ name: `tree-sitter-${langName}`, version: '0.0.0', private: true }, null, 2));
});

// Per-arm CST destructurers.
emit(`${langName}.cst-match.ts`, generateCstMatch(grammar));

// The decision report (on request).
if (decisions) {
  const { text, findings } = decisionReport(grammar, langName);
  emit(`${langName}.decisions.md`, text);
  console.log(`  ${findings.dead.length} dead alternatives, ${findings.ties.length} declaration-order ties, ${findings.unreached.length} unreached alternatives`);
}

function formatExpr(expr: RuleExpr): string {
  switch (expr.type) {
    case 'literal': return `'${expr.value}'`;
    case 'ref': return expr.name;
    case 'op': return 'op';
    case 'prefix': return 'prefix';
    case 'postfix': return 'postfix';
    case 'seq': return expr.items.map(formatExpr).join(' ');
    case 'alt': return expr.items.map(formatExpr).join(' | ');
    case 'quantifier': return `${formatExpr(expr.body)}${expr.kind}`;
    case 'group': return `(${formatExpr(expr.body)})`;
    case 'not': return `not(${formatExpr(expr.body)})`;
    case 'sameLine': return 'sameLine';
    case 'adjacent': return 'adjacent';
    case 'assignTarget': return `assignTarget('${expr.ctx}')`;
    case 'noCommentBefore': return 'noCommentBefore';
    case 'noMultilineFlowBefore': return 'noMultilineFlowBefore';
    case 'notLeftLeaf': return `notLeftLeaf(${expr.words.map(w => `'${w}'`).join(', ')})`;
    case 'sep': return `sep(${formatExpr(expr.element)}, '${expr.delimiter}')`;
  }
}
