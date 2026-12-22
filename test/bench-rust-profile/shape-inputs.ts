// The profile's `shape` rows (run.sh, phase shape). Two uses:
//   node shape-inputs.ts emit <tree> <out.rs>        the typed Rust shape-building parser
//     (src/targets/rust-shape.ts) of the tsc shape's synthesized subset
//     (test/fixtures/shape-tsc-synthesized.ts), emitted by <tree>;
//   node shape-inputs.ts inputs <tree> <input>...    for each input <dir>/<name>.<ext> its COVERED part
//     <dir>/<name>.cov.<ext>, what both builds and oxc are measured on.
// The covered part: every outermost statement or declaration (a value of the rules Stmt / Decl) whose
// value the shape builds (not missing), in source order, whole. Found by the tree's TypeScript target building the same
// shape (its observeBuilt seam). A unit is cut out of the function, loop or generator it stood in,
// and `yield`, `return`, `break` are read by where they stand: the units go into the body of one
// `async function*` with a loop around them, except an `import` / `export` / `declare`, which stays at the top level.
// Nothing is left out for being rejected: the joined text must be accepted by the CST parser and
// built by the shape-building one, else this fails (until 2026-12-22 four `yield` statements, cut out of
// their generators, ended the parse of the covered part early in both builds, and the row compared two
// rejected parses).
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, tree0, ...rest] = process.argv.slice(2);
if ((mode !== 'emit' && mode !== 'inputs') || !tree0 || rest.length === 0) throw new Error('usage: shape-inputs.ts emit <tree> <out.rs> | inputs <tree> <input>...');
const tree = resolve(tree0);
const imp = (p: string) => import(pathToFileURL(join(tree, p)).href);
const { emitParser } = await imp('src/targets/target.ts');
const shape = (await imp('test/fixtures/shape-tsc-synthesized.ts')).default;
if (mode === 'emit') {
  const { rustTarget } = await imp('src/targets/target-rust.ts');
  writeFileSync(rest[0]!, emitParser(shape.source, rustTarget, { shape }));
} else {
  const { tsTarget } = await imp('src/targets/target-ts.ts');
  const load = async (opts: object, name: string) => {
    const mod = resolve(`${rest[0]!}.${name}.mts`);
    writeFileSync(mod, emitParser(shape.source, tsTarget, opts));
    try { return await import(pathToFileURL(mod).href); } finally { rmSync(mod); }
  };
  const cst = await load({}, 'cst'), m = await load({ shape }, 'shape');
  const arms = m.shapeArms as { rule: string; arm: string }[];
  for (const input of rest) {
    const src = readFileSync(input, 'utf8');
    const units: [number, number][] = [];
    m.observeBuilt((id: number, off: number, end: number, v: unknown) => {
      if ((arms[id]!.rule === 'Stmt' || arms[id]!.rule === 'Decl') && !(v instanceof m.ShapeMissing)) units.push([off, end]);
    });
    try { m.parse(src); } catch (e) { if (!(e instanceof m.ShapeMissing)) throw e; } finally { m.observeBuilt(null); }
    units.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const keep: [number, number][] = [];
    for (const s of units) { const last = keep[keep.length - 1]; if (last && s[0] < last[1]) continue; keep.push(s); }
    const top: string[] = [], body: string[] = [];
    for (const [a, b] of keep) { const t = src.slice(a, b); (/^(import|export|declare)\b/.test(t) ? top : body).push(/[;}]$/.test(t) ? t : t + ';'); }
    const text = `${top.join('\n')}\nasync function* covered() {\nfor (;;) {\n${body.join('\n')}\n}\n}\n`;
    const out = input.replace(/(\.[a-z]+)$/, '.cov$1');
    if (cst.parse(text) == null) throw new Error(`${out}: the CST parser rejects the covered part`);
    if (m.parse(text) == null) throw new Error(`${out}: the shape-building parser rejects the covered part`);   // throws ShapeMissing where a value is missing
    writeFileSync(out, text);
    const bytes = keep.reduce((n, [a, b]) => n + (b - a), 0);
    console.log(`SHAPECOV ${input.split('/').pop()} units=${keep.length} bytes=${bytes} of ${src.length} share=${(bytes / src.length).toFixed(4)} -> ${out.split('/').pop()}`);
  }
}
