// The profile's `shape` rows (run.sh, phase shape). Two uses:
//   node shape-inputs.ts emit <tree> <out.rs> [tsx]  the typed Rust shape-building parser
//     (src/targets/rust-shape.ts) of the tsc shape of TypeScript (test/fixtures/shape-tsc-synthesized.ts),
//     or of TSX (test/fixtures/shape-tsc-tsx.ts), emitted by <tree>;
//   node shape-inputs.ts inputs <tree> <input>...    for each input <dir>/<name>.<ext> its COVERED part
//     <dir>/<name>.cov.<ext>, what both builds and oxc are measured on: the whole input where the shape builds all of it.
// The covered part of any other: every outermost statement or declaration (a value of the rules Stmt / Decl) whose
// value the shape builds (not missing), in source order, whole. Found by the tree's TypeScript target building the same
// shape, and joined into one text (typed-cover.ts says how). That such a value is tsc's node is the gate
// test/shape-typed-tsc.ts, on these inputs.
// Nothing is left out for being rejected: the joined text must be accepted by the CST parser and
// built by the shape-building one, else this fails (until 2026-12-22 four `yield` statements, cut out of
// their generators, ended the parse of the covered part early in both builds, and the row compared two
// rejected parses).
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { builtOf, coveredText } from './typed-cover.ts';

const [mode, tree0, ...rest] = process.argv.slice(2);
if ((mode !== 'emit' && mode !== 'inputs') || !tree0 || rest.length === 0) throw new Error('usage: shape-inputs.ts emit <tree> <out.rs> | inputs <tree> <input>...');
const tree = resolve(tree0);
const imp = (p: string) => import(pathToFileURL(join(tree, p)).href);
const { emitParser } = await imp('src/targets/target.ts');
const shapeOf = async (tsx: boolean) => (await imp(`test/fixtures/shape-tsc-${tsx ? 'tsx' : 'synthesized'}.ts`)).default;
if (mode === 'emit') {
  const shape = await shapeOf(rest[1] === 'tsx');
  const { rustTarget } = await imp('src/targets/target-rust.ts');
  writeFileSync(rest[0]!, emitParser(shape.source, rustTarget, { shape }));
} else {
  const { tsTarget } = await imp('src/targets/target-ts.ts');
  const parsers = new Map<boolean, Promise<{ cst: any; m: any }>>();
  const load = async (tsx: boolean) => {
    const shape = await shapeOf(tsx), mod = async (opts: object, name: string) => {
      const file = resolve(`${rest[0]!}.${name}.mts`);
      writeFileSync(file, emitParser(shape.source, tsTarget, opts));
      try { return await import(pathToFileURL(file).href); } finally { rmSync(file); }
    };
    return { cst: await mod({}, `cst${tsx ? 'x' : ''}`), m: await mod({ shape }, `shape${tsx ? 'x' : ''}`) };
  };
  for (const input of rest) {
    const tsx = input.endsWith('.tsx');
    if (!parsers.has(tsx)) parsers.set(tsx, load(tsx));
    const { cst, m } = await parsers.get(tsx)!;
    const src = readFileSync(input, 'utf8'), built = builtOf(m, src);
    if (built === null) throw new Error(`${input}: the shape-building parser rejects it`);
    const whole = built.root !== undefined, keep = whole ? [{ off: 0, end: src.length, value: built.root }] : built.units, text = whole ? src : coveredText(src, keep);
    const out = input.replace(/(\.[a-z]+)$/, '.cov$1');
    if (cst.parse(text) == null) throw new Error(`${out}: the CST parser rejects the covered part`);
    if (m.parse(text) == null) throw new Error(`${out}: the shape-building parser rejects the covered part`);   // throws ShapeMissing where a value is missing
    writeFileSync(out, text);
    const bytes = keep.reduce((n, u) => n + (u.end - u.off), 0);
    console.log(`SHAPECOV ${input.split('/').pop()} ${whole ? 'whole' : `units=${keep.length}`} bytes=${bytes} of ${src.length} share=${(bytes / src.length).toFixed(4)} -> ${out.split('/').pop()}`);
  }
}
