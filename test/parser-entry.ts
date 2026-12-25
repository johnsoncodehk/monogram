// What a program that parses with Monogram imports and calls (docs/PARSER.md), as that program meets it:
//   - `monogram/interpreter` is an entry of the package, and what it loads runs where there is no `process`, no `Buffer` and no
//     module of Node's, as in a browser. Caught: `process.env` read by every createParser, so that no page could parse;
//   - an options argument that is no object, or that names an option that is not there, is an error in the interpreter and in the
//     emitted TypeScript parser. Caught: `parse(text, 'Tag')`, the form of before 2026-12, which parsed as the grammar's entry;
//   - `src/cli.ts <grammar> --parser <file>` writes one parser that runs, and says where it is from. Caught: an option the CLI
//     lost, and a first line that stops the file from being TypeScript.
//   - `src/declarations.mjs <folder>` writes declarations that a program with stricter settings than ours compiles against. Caught: an
//     entry that imports a file outside src/, and a declaration that names a type `tsc` cannot find.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { EmitOptions, emitParser as Emit } from '../src/targets/target.ts';
import { scratchDir } from './scratch.ts';

let failures = 0;
const check = (what: string, got: unknown, want: unknown): void => {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a !== b) { failures++; console.log(`  ✗ ${what}\n      got  ${a}\n      want ${b}`); }
};
const outcome = (f: () => unknown): string => { try { f(); return 'no error'; } catch (e) { return `${(e as Error).name}: ${(e as Error).message}`; } };

const ENTRY = './src/interpreter.ts', TEXT = 'a.b(x="1") t\n  c';
check('the package entry', JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).exports['./interpreter'], ENTRY);

// The program of a page: no `process`, no `Buffer`, and a module of Node's is not found. (The interpreter's modules are loaded here first.)
const NODE = ['process', 'Buffer'] as const, node = NODE.map((n) => Object.getOwnPropertyDescriptor(globalThis, n)!);
const page = registerHooks({ resolve(spec, context, next) { if (spec.startsWith('node:')) throw new Error(`a browser has no module ${spec}`); return next(spec, context); } });
for (const n of NODE) Reflect.deleteProperty(globalThis, n);
let run: { parser: ReturnType<typeof import('../src/interpreter.ts').createParser>; name: string } | string;
try {
  const { createParser, getText } = await import('../src/interpreter.ts');
  const grammar = (await import('./fixtures/outline.ts')).default;
  const parser = createParser(grammar);
  run = { parser, name: getText(parser.parse(TEXT, { entry: 'Lines' }).children[0]!, TEXT) };
} catch (e) { run = `${e}`; }
NODE.forEach((n, i) => Object.defineProperty(globalThis, n, node[i]!));
page.deregister();
check('the interpreter in a page', typeof run === 'string' ? run : run.name, TEXT);

if (typeof run !== 'string') {
  const { parse, parseTotal } = run.parser, any = (v: unknown) => v as object;
  check('a rule as a string', outcome(() => parse(TEXT, any('Tag'))), 'TypeError: parse: the second argument is an object of options; to parse the text as a rule: parse(text, { entry: "Tag" })');
  check('an option that is not there', outcome(() => parse(TEXT, any({ rule: 'Tag' }))), "TypeError: parse: unknown option 'rule' (known: entry, goal, arms)");
  check('a goal that is not there, in total parsing', outcome(() => parseTotal(TEXT, { goal: 'module' })), "Error: goal 'module': the grammar declares no goal");
  // `at`, the place to underline: a target that cannot be assigned to refuses the `=` behind it, not what follows the `=`.
  // Caught: the interpreter named the token after the `=`, which nothing had asked for.
  const { createParser } = await import('../src/interpreter.ts'), targets = createParser((await import('./fixtures/startargets.ts')).default);
  const at = (text: string): number | undefined | string => { try { targets.parse(text); return 'no error'; } catch (e) { return (e as { at?: number }).at; } };
  const PLACES: [string, number][] = [['a + b = x;', 6], ['f() = x;', 4], ['[a, b] += x;', 7], ['a = f() = x;', 8], ['(a, f()) = x;', 9], ['del *a;', 6], ['a = = x;', 4], ['a = 1', 5]];
  check('the place of a refused target', PLACES.map(([text]) => [text, at(text)]), PLACES);
  check('no options', [outcome(() => parse(TEXT)), outcome(() => parse(TEXT, {})), outcome(() => parseTotal(TEXT))], ['no error', 'no error', 'no error']);
}

// The emitted parser: outline has no goals (`parse` takes the text alone), javascript has.
const { emitParser } = await import('../src/targets/target.ts') as { emitParser: typeof Emit }, { tsTarget } = await import('../src/targets/target-ts.ts');
const { goTarget } = await import('../src/targets/target-go.ts'), { rustTarget } = await import('../src/targets/target-rust.ts');
const { alt, ctx, defineGrammar, left, many, never, noneOf, op, opt, plus, range, rule, seq, token, when } = await import('../src/api.ts');
const dir = scratchDir('parser-entry');
const emitted = async (name: string, grammar: Parameters<typeof Emit>[0], opts: EmitOptions) => {
  const file = join(dir, `${name}.ts`);
  writeFileSync(file, emitParser(grammar, tsTarget, opts));
  return await import(pathToFileURL(file).href) as Record<string, (...args: unknown[]) => unknown>;
};
const small = await emitted('outline', (await import('./fixtures/outline.ts')).default, { recovery: true });
const js = await emitted('javascript', (await import('../javascript.ts')).default, {});
check('emitted createDoc', outcome(() => small.createDoc!(TEXT, { validated: true })), "TypeError: createDoc: unknown option 'validated' (known: validate, builder)");
check('emitted createTotalDoc', outcome(() => small.createTotalDoc!(TEXT, 'validate')), 'TypeError: createTotalDoc: the options are an object (known: validate)');
check('emitted parse', outcome(() => js.parse!('a;', 'module')), 'TypeError: parse: the options are an object (known: goal)');
check('emitted parseWith', outcome(() => js.parseWith!('a;', js.cstBuilder, { Goal: 'module' })), "TypeError: parseWith: unknown option 'Goal' (known: goal)");
check('emitted, right', [outcome(() => js.parse!('a;', { goal: 'module' })), outcome(() => small.createDoc!(TEXT, { validate: true })), outcome(() => small.parse!(TEXT))], ['no error', 'no error', 'no error']);

const calc0 = (await import('./fixtures/calc.ts')).default, html = (await import('../html.ts')).default;
const start = await emitted('startrules', (await import('./fixtures/startrules.ts')).default, { entries: ['Item'], recovery: true });
const ruleOf = (r: unknown) => (r as { rule: string }).rule;
check('emitted entry', [ruleOf(start.parse!('a=1;', { entry: 'Item' })), ruleOf(start.parse!('a=1;')), ruleOf((start.createDoc!('a=1;') as { root(): unknown }).root())], ['Item', 'File', 'File']);
check('an entry the file does not have', outcome(() => start.parse!('a', { entry: 'Expr' })), "Error: unknown entry 'Expr' (this parser's entries: File, Item)");
// (a parse that throws leaves its entry to no other)
check('after an error', [outcome(() => start.parse!('a', { entry: 'Item' })).slice(0, 11), ruleOf(start.parse!('')), ruleOf((start.parseTotal!('a=1;') as { root: unknown }).root)], ['SyntaxError', 'File', 'File']);
check('an entry that is no rule', outcome(() => emitParser(calc0, tsTarget, { entries: ['Statement'] })), "Error: emitParser: entries: the grammar has no rule 'Statement' (its rules: Expr, Stmt, Program)");
check('an entry that stands inside a tag', outcome(() => emitParser(html, tsTarget, { entries: ['Element', 'Attr'] })), "Error: emitParser: entries: a text cannot begin with the rule 'Attr': it stands inside a tag, and outside one the lexer gives only '<', Text, Comment, Doctype");

// What a generated parser has no room for is refused, by name and for every target alike: nine context parameters did not compile in Go and
// Rust and shared a bit past 32 in TypeScript, and an edited document could keep a node of rule n for one of rule n + 256. Line ends that are tokens
// beside a `/` of two meanings: the TypeScript parser was generated and threw a ReferenceError at `(a) /`, Go and Rust named a function of their own.
const Ident = token(plus(range('a', 'z')), { identifier: true });
const contexts = (n: number) => { const on = (i: number) => rule(() => [[`w${i}`, when(`+p${i}`, '!')]]); const P = Array.from({ length: n }, (_, i) => on(i)), File = rule(() => [many(alt(...P.map((p, i) => [`k${i}`, ctx({ [`p${i}`]: true }, p)])))]);
  return defineGrammar({ name: 'contexts', scopeName: 'source.contexts', tokens: { Ident }, params: Object.fromEntries(P.map((_, i) => [`p${i}`, false])), rules: { ...Object.fromEntries(P.map((p, i) => [`P${i}`, p])), File }, entry: File }); };
const blocks = (n: number) => { const R: ReturnType<typeof rule>[] = Array.from({ length: n }, (_, i) => rule(() => [[Ident, ';'], ['{', many(R[i]!), '}'], [when('+c', 'yes', ';')]])), Stmt = rule(() => R.flatMap((r, i) => [[`k${i}`, '{', many(r), '}'], [`c${i}`, '{', ctx({ c: true }, many(r)), '}']])), File = rule(() => [many(Stmt)]);
  return defineGrammar({ name: 'blocks', scopeName: 'source.blocks', tokens: { Ident }, params: { c: false }, rules: { File, Stmt, ...Object.fromEntries(R.map((r, i) => [`R${i}`, r])) }, entry: File }); };
const { createParser: reader } = await import('../src/interpreter.ts');
const awk = (() => { const Newline = token(never(), {}), Regex = token(seq('/', plus(noneOf('/', '\n')), '/'), { regex: true, regexContext: { divisionAfterTypes: ['Ident'], divisionAfterTexts: [')'] } });
  const Expr = rule(($) => [Ident, Regex, ['(', $, ')'], [$, op, $]]), File = rule(() => [[opt(Expr), many(Newline, opt(Expr))]]);
  return defineGrammar({ name: 'awk', scopeName: 'source.awk', tokens: { Ident, Regex, Newline }, prec: [left('~'), left('/')], newline: { token: 'Newline', flowOpen: ['('], flowClose: [')'] }, rules: { Expr, File }, entry: File }); })();
check('line ends as tokens and a `/` of two meanings: the interpreter', ['a / b', 'a ~ /b/\n/c/ ~ a', '(a) / b'].map((t) => outcome(() => reader(awk).parse(t))), ['no error', 'no error', 'no error']);
for (const [name, target] of [['TypeScript', tsTarget], ['Go', goTarget], ['Rust', rustTarget]] as const) {
  check(`${name}: 8 context parameters`, outcome(() => emitParser(contexts(8), target)), 'no error');
  check(`${name}: 9 context parameters`, outcome(() => emitParser(contexts(9), target)), 'Error: portable: 9 context parameters (params: p0, p1, p2, p3, p4, p5, p6, p7, p8): a generated parser holds 8');
  check(`${name}: line ends as tokens and a \`/\` of two meanings`, outcome(() => emitParser(awk, target)), 'Error: portable: a generated parser cannot have both `newline` (line ends are tokens) and a regular expression token, Regex, that begins like an operator (/). The interpreter reads such a grammar (createParser of monogram/interpreter). For a generated parser, leave out `newline` and put `sameLine` in the rules where a line end matters, or have no operator that begins like Regex');
}
check('too many repeated rules', outcome(() => emitParser(blocks(254), tsTarget)).replace(/: R\d+.*/, ''), 'Error: portable: 256 kinds of nodes that a document keeps for reuse: a key holds 255 (rules called in a repetition that hold such calls themselves');
check('as many as fit', outcome(() => emitParser(blocks(253), tsTarget)), 'no error');

const cli = scratchDir('parser-cli'), written = join(cli, 'calc-parser.ts'), at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
execFileSync('node', [at('../src/cli.ts'), at('./fixtures/calc.ts'), '--parser', written, '--recovery', '--entries', 'Expr'], { stdio: 'ignore' });
check('the CLI writes one file', readdirSync(cli), ['calc-parser.ts']);
// A file somebody wrote stays: the grammar named as its own parser. An empty one, and the command's own, are written over.
const mine = join(cli, 'grammar.ts'), text = readFileSync(at('./fixtures/calc.ts'), 'utf8').replace('../../src/', `${at('../src/')}`);
writeFileSync(mine, text);
const exitOf = (file: string): number => spawnSync('node', [at('../src/cli.ts'), mine, '--parser', file], { stdio: 'ignore' }).status!;
check('the CLI leaves a file it did not write', [exitOf(mine), readFileSync(mine, 'utf8') === text], [1, true]);
// A rule nothing calls is not in the parser: said, unless it is a start of its own.
const spare = join(cli, 'spare.ts'), said = (...args: string[]): string => spawnSync('node', [at('../src/cli.ts'), spare, '--parser', join(cli, 'spare-parser.ts'), ...args], { encoding: 'utf8' }).stderr;
writeFileSync(spare, `import { defineGrammar, many, plus, range, rule, token } from '${at('../src/api.ts')}';
const Id = token(plus(range('a', 'z'))), Inner = rule(() => [Id]), Args = rule(() => [['(', Inner, ')']]), File = rule(() => [many(Id)]);
export default defineGrammar({ name: 'spare', scopeName: 'source.spare', tokens: { Id }, rules: { Inner, Args, File }, entry: File });\n`);
check('the CLI names the rules nothing calls', [said(), said('--entries', 'Inner'), said('--entries', 'Args')], [
  `${spare}: not in the parser, as nothing calls them from File: Inner, Args (--entries Inner keeps one)\n`, `${spare}: not in the parser, as nothing calls it from File, Inner: Args (--entries Args keeps it)\n`, '']);
writeFileSync(join(cli, 'empty.ts'), '');
check('and writes over an empty one and its own', [exitOf(join(cli, 'empty.ts')), exitOf(join(cli, 'empty.ts'))], [0, 0]);
const head = readFileSync(written, 'utf8').split('\n', 1)[0]!;
check('it says where it is from', /^\/\/ Code generated by monogram [0-9a-f]{40}( \(changed\))?, from calc\.ts with --recovery --entries Expr; DO NOT EDIT\.$/.test(head) || head, true);
const calc = await import(pathToFileURL(written).href) as Record<string, (...args: unknown[]) => unknown>;
check('and it parses', [outcome(() => calc.parse!('1 + 2;')), outcome(() => calc.parse!('1 + 2', { entry: 'Expr' })), JSON.stringify((calc.parseTotal!('1 + ;') as { errors: unknown[] }).errors.length)], ['no error', 'no error', '1']);

// README.md's first example, as printed there: the grammar, and the program that parses with it. (Fails when an API change leaves the page behind.)
const first = scratchDir('readme'), [calcPage, tryPage] = [...readFileSync(at('../README.md'), 'utf8').matchAll(/```ts\n([^]*?)```/g)].map((m) => m[1]!.replaceAll("'./src/", `'${pathToFileURL(at('../src/')).href}`));
writeFileSync(join(first, 'calc.ts'), calcPage!);
writeFileSync(join(first, 'try.ts'), tryPage!);
const ran = spawnSync('node', [join(first, 'try.ts')], { encoding: 'utf8' });
check('the README\'s example', ran.status === 0 ? ran.stdout.trim().split('\n').at(-1) : ran.stderr, tryPage!.match(/\/\/ (Parse error.*)/)![1]);

// The page's own grammar file and a program that uses it, against the declarations alone (no source of ours is on the path).
const strictDir = scratchDir('parser-types'), modules = join(strictDir, 'node_modules'), guide = readFileSync(at('../docs/PARSER.md'), 'utf8');
mkdirSync(modules); symlinkSync(at('../node_modules/typescript'), join(modules, 'typescript'), 'dir');
const nodeIn = (...args: string[]): string => { const r = spawnSync('node', args, { cwd: strictDir, encoding: 'utf8' }); return r.status === 0 ? '' : `exit ${r.status}: ${(r.stdout + r.stderr).slice(0, 600)}`; };
check('the declarations are written', nodeIn(at('../src/declarations.mjs'), 'types/monogram'), '');
writeFileSync(join(strictDir, 'package.json'), '{"type":"module"}');
writeFileSync(join(strictDir, 'settings.ts'), /```ts\n(import \{ alt, defineGrammar[^]*?)```/.exec(guide)?.[1] ?? 'the page has no settings.ts');
writeFileSync(join(strictDir, 'use.ts'), `import { createParser, getText, type CstNode } from 'monogram/interpreter';
import { emitParser, tsTarget } from 'monogram/emit';
import settings from './settings.ts';
const tree: CstNode = createParser(settings).parse('port = 8080;');
export const name: string = getText(tree, 'port = 8080;'), file: string = emitParser(settings, tsTarget, { recovery: true });
// @ts-expect-error (the types are there: an offset is no string)
export const wrong: string = tree.offset;
`);
writeFileSync(join(strictDir, 'tsconfig.json'), JSON.stringify({ files: ['use.ts'], compilerOptions: { target: 'es2023', module: 'nodenext', noEmit: true, types: [], allowImportingTsExtensions: true, skipLibCheck: false, strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noPropertyAccessFromIndexSignature: true, ...JSON.parse(/```json\n(\{ "compilerOptions": \{ "paths"[^]*?)```/.exec(guide)?.[1] ?? '{}').compilerOptions } }));
check('a strict program compiles against them', nodeIn(join(modules, 'typescript', 'bin', 'tsc'), '-p', '.'), '');

console.log(failures === 0 ? '\n✓ the parser entry: monogram/interpreter without Node, and options that are checked' : `\n✗ the parser entry: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
