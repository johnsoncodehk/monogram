// What a program that parses with Monogram imports and calls (docs/PARSER.md), as that program meets it:
//   - `monogram/interpreter` is an entry of the package, and what it loads runs where there is no `process`, no `Buffer` and no
//     module of Node's, as in a browser. Caught: `process.env` read by every createParser, so that no page could parse;
//   - an options argument that is no object, or that names an option that is not there, is an error in the interpreter and in the
//     emitted TypeScript parser. Caught: `parse(text, 'Tag')`, the form of before 2026-12, which parsed as the grammar's entry;
//   - `src/cli.ts <grammar> --parser <file>` writes one parser that runs, and says where it is from. Caught: an option the CLI
//     lost, and a first line that stops the file from being TypeScript.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
  check('no options', [outcome(() => parse(TEXT)), outcome(() => parse(TEXT, {})), outcome(() => parseTotal(TEXT))], ['no error', 'no error', 'no error']);
}

// The emitted parser: outline has no goals (`parse` takes the text alone), javascript has.
const { emitParser } = await import('../src/targets/target.ts') as { emitParser: typeof Emit }, { tsTarget } = await import('../src/targets/target-ts.ts');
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

const cli = scratchDir('parser-cli'), written = join(cli, 'calc-parser.ts'), at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
execFileSync('node', [at('../src/cli.ts'), at('./fixtures/calc.ts'), '--parser', written, '--recovery', '--entries', 'Expr'], { stdio: 'ignore' });
check('the CLI writes one file', readdirSync(cli), ['calc-parser.ts']);
// A file somebody wrote stays: the grammar named as its own parser. An empty one, and the command's own, are written over.
const mine = join(cli, 'grammar.ts'), text = readFileSync(at('./fixtures/calc.ts'), 'utf8').replace('../../src/', `${at('../src/')}`);
writeFileSync(mine, text);
const exitOf = (file: string): number => spawnSync('node', [at('../src/cli.ts'), mine, '--parser', file], { stdio: 'ignore' }).status!;
check('the CLI leaves a file it did not write', [exitOf(mine), readFileSync(mine, 'utf8') === text], [1, true]);
writeFileSync(join(cli, 'empty.ts'), '');
check('and writes over an empty one and its own', [exitOf(join(cli, 'empty.ts')), exitOf(join(cli, 'empty.ts'))], [0, 0]);
const head = readFileSync(written, 'utf8').split('\n', 1)[0]!;
check('it says where it is from', /^\/\/ Code generated by monogram [0-9a-f]{40}( \(changed\))?, from calc\.ts with --recovery --entries Expr; DO NOT EDIT\.$/.test(head) || head, true);
const calc = await import(pathToFileURL(written).href) as Record<string, (...args: unknown[]) => unknown>;
check('and it parses', [outcome(() => calc.parse!('1 + 2;')), outcome(() => calc.parse!('1 + 2', { entry: 'Expr' })), JSON.stringify((calc.parseTotal!('1 + ;') as { errors: unknown[] }).errors.length)], ['no error', 'no error', '1']);

console.log(failures === 0 ? '\n✓ the parser entry: monogram/interpreter without Node, and options that are checked' : `\n✗ the parser entry: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
