// Compiling and running a typed Rust shape-building parser (emitParser(g, rustTarget, { shape })), for the gates that read its
// trees: test/shape-typed-rust.ts (against the evaluator) and test/shape-typed-tsc.ts (against tsc).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emitParser } from '../src/targets/target.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import type { Shape } from '../src/shape/shape2-eval.ts';
import { cachedRustc } from './build-cache.ts';
import { scratchDir } from './scratch.ts';

export const TYPED_TMP = scratchDir('shape-typed-rust');
const MAIN = `
fn shown(a: &Ast) -> String { format!("A\\t{}\\t{}", a.to_json(), a.slab.len()) }
fn refused(e: ShapeError) -> String { match e { ShapeError::Syntax(e) => format!("R\\t{}", e), e => format!("M\\t{}", e) } }
fn panicked(e: Box<dyn std::any::Any + Send>) -> String { format!("P\\t{}", e.downcast_ref::<String>().cloned().or(e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()) }
fn main() {
    use std::io::Read;
    let mut all = String::new();
    std::io::stdin().read_to_string(&mut all).unwrap();
    std::panic::set_hook(Box::new(|_| {}));
    std::thread::Builder::new().stack_size(512 << 20).spawn(move || {
        // the sources' byte lengths on the first line, then the sources
        let (head, mut rest) = all.split_once('\\n').unwrap();
        let mut kept = Ast::default();
        for n in head.split(' ') {
            let (src, r) = rest.split_at(n.parse().unwrap());
            rest = r;
            let line = match std::panic::catch_unwind(|| match parse_shape(src) {
                Ok(a) => shown(&a),
                Err(e) => refused(e),
            }) { Ok(l) => l, Err(e) => panicked(e) };
            // the same source into the tree that held the one before it: nothing of that one may stay
            let again = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match parse_shape_into(src, &mut kept) {
                Ok(()) => shown(&kept),
                Err(e) => refused(e),
            })) { Ok(l) => l, Err(e) => { kept = Ast::default(); panicked(e) } };
            let line = if again == line { line } else { format!("K\\t{}\\tnot\\t{}", again, line) };
            println!("{}", line.replace('\\n', " "));
        }
    }).unwrap().join().unwrap();
}
`;
/** The Rust parser's offsets are BYTES, the evaluator's UTF-16 units: a source with a non-ASCII character (a BOM) is compared
 * after mapping the typed AST's `start` / `end` (the node keys of these shapes) to units. */
export function utf16Offsets(v: unknown, src: string): unknown {
  if (!/[^\x00-\x7f]/.test(src)) return v;
  const at = new Map<number, number>();
  let b = 0;
  for (let i = 0; i < src.length;) { const cp = src.codePointAt(i)!; at.set(b, i); b += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4; i += cp > 0xffff ? 2 : 1; }
  at.set(b, src.length);
  const walk = (x: unknown): unknown => Array.isArray(x) ? x.map(walk) : x !== null && typeof x === 'object'
    ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, (k === 'start' || k === 'end') && typeof y === 'number' ? (at.get(y) ?? y) : walk(y)])) : x;
  return walk(v);
}
/** One line a source, from the typed parser of `shape` (compiled once per `name`): `A\t<the AST as JSON>\t<the words its lists take>` accepted, `R\t<message>`
 * a syntax error, `M\t<why>` a missing value, `P\t<message>` a panic, `K\t…` another answer when
 * the source is parsed into the tree of the source before it (parse_shape_into). */
export function typedRustLines(name: string, shape: Shape, srcs: string[]): string[] {
  // (a directory each: the build cache reads every .rs file beside the crate root)
  const dir = join(TYPED_TMP, name), file = join(dir, 'main.rs'), bin = join(dir, 'main');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, emitParser(shape.source, rustTarget, { shape }) + MAIN);
  // OWED: compiled without RUSTC_LINTS for now. The shape-building module (emit option `shape`)
  // still holds unused code: 26 findings on namedcalc, 1399 on tsc-synthesized (2026-11-24), nearly
  // all from the shape family's arm constructors (unread lo / hi / off / end, per-arm temporaries
  // assigned and never read), plus Parser methods (look_end, look_reset, sh_tag, finish), EntryMeta's
  // fields and Ast helpers the shape plan does not call. This line takes RUSTC_LINTS when they are 0.
  cachedRustc(['-A', 'warnings', '-C', 'opt-level=1', file, '-o', bin], { timeout: 600_000 });
  // maxBuffer: the whole-file JSON of the tsc rows is several MB now that types are mapped (the default is 1 MB)
  const lines = execFileSync(bin, { input: `${srcs.map((x) => Buffer.byteLength(x)).join(' ')}\n${srcs.join('')}`, maxBuffer: 1 << 30 }).toString().trimEnd().split('\n');
  if (lines.length !== srcs.length) throw new Error(`${name}: ${lines.length} answers to ${srcs.length} sources`);
  return lines;
}
