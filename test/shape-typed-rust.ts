// The typed Rust shape-building parser (emitParser(g, rustTarget, { shape }), src/targets/rust-shape.ts)
// ≡ the evaluator (src/shape/shape2-eval.ts evaluateShape over the interpreter's CST): its AST, written
// as JSON by the per-kind typed writers, is the evaluator's value, on each row (accepted texts;
// a rejected text is rejected; a missing value is missing). What it catches that no other check
// does: a typed Rust build that differs from the reference (a construct, a type, a writer).
// Needs rustc (on this box through the rustlink wrapper: PATH=$SHARED/rustlink/bin:$PATH).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { evaluateShape, defineShape } from '../src/shape/shape2-eval.ts';
import { c, child, cook, node, syn, text } from '../src/shape/shape2-schema.ts';
import { token, rule, defineGrammar, many, plus, oneOf, range, arm, field } from '../src/api.ts';
import { cachedRustc } from './build-cache.ts';
import calcExample from './fixtures/shape-namedcalc.ts';

type AnyShape = Parameters<typeof evaluateShape>[0];
const TMP = join(tmpdir(), 'monogram-shape-typed-rust');
mkdirSync(TMP, { recursive: true });
const MAIN = `
fn main() {
    use std::io::Read;
    let mut all = String::new();
    std::io::stdin().read_to_string(&mut all).unwrap();
    std::panic::set_hook(Box::new(|_| {}));
    std::thread::Builder::new().stack_size(512 << 20).spawn(move || {
        for src in all.split('\\u{0}') {
            let line = match std::panic::catch_unwind(|| match parse_shape(src) {
                Ok(a) => format!("A\\t{}", a.to_json()),
                Err(e) if e == "syntax error" => "R\\t".to_string(),
                Err(e) => format!("M\\t{}", e),
            }) { Ok(l) => l, Err(e) => format!("P\\t{}", e.downcast_ref::<String>().cloned().or(e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()) };
            println!("{}", line);
        }
    }).unwrap().join().unwrap();
}
`;
/** Keys sorted (a kind's fields are the union over its terms, so a writer's key order is the union's). */
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v);
/** The first path at which two JSON values differ. */
const firstDiff = (a: unknown, b: unknown, at = ''): string | null => {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`); if (d) return d; }
  }
  return `${at}: rust ${JSON.stringify(a)?.slice(0, 160)} eval ${JSON.stringify(b)?.slice(0, 160)}`;
};
const want = (shape: AnyShape, src: string): string => {
  try { return `A\t${JSON.stringify(canon(JSON.parse(JSON.stringify(evaluateShape(shape, createParser(shape.source).parse(src), src) ?? null))))}`; }
  catch (e) { return /Parse error|Unexpected character/.test(String(e)) ? 'R' : 'M'; }
};
/** The Rust parser's offsets are BYTES, the evaluator's UTF-16 units: a source with a non-ASCII character (a BOM) is compared
 * after mapping the typed AST's `start` / `end` (the node keys of these shapes) to units. */
function utf16Offsets(v: unknown, src: string): unknown {
  if (!/[^\x00-\x7f]/.test(src)) return v;
  const at = new Map<number, number>();
  let b = 0;
  for (let i = 0; i < src.length;) { const cp = src.codePointAt(i)!; at.set(b, i); b += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4; i += cp > 0xffff ? 2 : 1; }
  at.set(b, src.length);
  const walk = (x: unknown): unknown => Array.isArray(x) ? x.map(walk) : x !== null && typeof x === 'object'
    ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, (k === 'start' || k === 'end') && typeof y === 'number' ? (at.get(y) ?? y) : walk(y)])) : x;
  return walk(v);
}
let failures = 0, rows = 0;
const kinds = new Map<string, number>();
function check(name: string, shape: AnyShape, srcs: string[], quiet = false): void {
  const file = join(TMP, `${name}.rs`), bin = join(TMP, name);
  writeFileSync(file, emitParser(shape.source, rustTarget, { shape }) + MAIN);
  // OWED: compiled without RUSTC_LINTS for now. The shape-building module (emit option `shape`)
  // still holds unused code: 26 findings on namedcalc, 1399 on tsc-synthesized (2026-11-24), nearly
  // all from the shape family's arm constructors (unread lo / hi / off / end, per-arm temporaries
  // assigned and never read), plus Parser methods (look_end, look_reset, sh_tag, finish), EntryMeta's
  // fields and Ast helpers the shape plan does not call. This line takes RUSTC_LINTS when they are 0.
  cachedRustc(['-A', 'warnings', '-C', 'opt-level=1', file, '-o', bin], { timeout: 600_000 });
  // maxBuffer: the whole-file JSON of the tsc rows is several MB now that types are mapped (the default is 1 MB)
  const out = execFileSync(bin, { input: srcs.join('\0'), maxBuffer: 1 << 30 }).toString().trimEnd().split('\n');
  srcs.forEach((src, i) => {
    const line = out[i] ?? '';
    // A lex error panics in parse_with (the interpreter throws it too): a rejection.
    const got = /^P\tUnexpected character/.test(line) ? 'R' : line.startsWith('A\t') ? `A\t${JSON.stringify(canon(utf16Offsets(JSON.parse(line.slice(2)), src)))}` : line.slice(0, 1);
    const w = want(shape, src);
    rows++; kinds.set(`${name} ${got.slice(0, 1)}`, (kinds.get(`${name} ${got.slice(0, 1)}`) ?? 0) + 1);
    if (got !== w) { failures++; if (quiet && failures > 20) return; console.error(`✗ ${name} ${JSON.stringify(src).slice(0, 200)}:\n    ${got[0] === 'A' && w[0] === 'A' ? firstDiff(JSON.parse(got.slice(2)), JSON.parse(w.slice(2))) : `rust ${line.slice(0, 300)}\n    eval ${w.slice(0, 300)}`}`); }
  });
}

// The doc example's calc shape (docs/SHAPE.md), on shape2-eval's rows for the TypeScript build.
check('namedcalc', calcExample, ['let x = 1 + 2 * y;', '-3; (a - b) / c;', 'x;', '', 'let a = -(1); b * -c - d;', '(((n)));', 'a + ;', 'let = 1;', 'let x = -(1 + y);', 'let z = 12 * 345 / q;']);
// Synthesized attributes that are no bool, read across operators: a Pratt rule hands its value over in two registers,
// whose flags hold bools only; these words travel aside (rust-shape.ts RsShape.wide). `first`: the leftmost name or
// number of an operand (its default for a parenthesized one); `depth`: a number.
{
  const E = calcExample.source, first = (name: string) => syn('first', name);
  check('scalar-attributes', defineShape(E, { name: 'scalar-attributes', synthesized: {
    first: { type: 'string', default: 'none', rules: { Expr: { number: text('number'), name: text('ident'), binaryOp: first('left'), prefixOp: first('operand') } } },
    depth: { type: 'number', default: 7, rules: { Expr: { number: cook('numberValue', 'number'), prefixOp: c(1), binaryOp: syn('depth', 'right') } } },
  }, rules: {
    Program: { program: node('Program', { body: child('statement') }) },
    Stmt: { letDeclaration: node('Let', { name: text('binding'), first: first('initializer'), init: child('initializer') }), expression: node('Es', { depth: syn('depth', 'expression'), e: child('expression') }) },
    Expr: {
      number: node('Num', { value: cook('numberValue', 'number') }), name: node('Name', { name: text('ident') }), parenthesized: child('expression'),
      binaryOp: node('Bin', { left: child('left'), lf: first('left'), rf: first('right'), rd: syn('depth', 'right'), right: child('right') }),
      prefixOp: node('Neg', { f: first('operand'), operand: child('operand') }), postfixOp: child('operand'),
    },
  } }), ['let x = a + 2 * y;', '-3; (a - b) / c;', 'let q = -(1) * -c - d * 5;', 'a * (b + 4) - 6;', 'a + ;']);
}
// A losing candidate: S.short at `x` is built and beaten by S.long; it is in no value returned.
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const A = rule(() => [arm('a', ID)]);
  const S = rule(() => [arm('short', field('head', A)), arm('long', field('head', A), '!')]);
  const P = rule(() => [arm('program', many(field('stmt', S)))]);
  const g = defineGrammar({ name: 'losing', tokens: { WS, ID }, rules: { A, S, P }, entry: P });
  check('losing', defineShape(g, { name: 'losing-ast', rules: {
    A: { a: node('A', { name: text('iD') }) },
    S: { short: node('Short', { head: child('head') }), long: node('Long', { head: child('head') }) },
    P: { program: node('P', { body: child('stmt') }) },
  } }), ['x! y', 'x y! z', '']);
}

// Names that are Rust keywords, in the grammar (a token, rules and arms named `type`, `loop`, `match`,
// `self`, `super`) and in the shape (kinds `self`, `match`, `Self`; fields `type`, `self`, `crate`, `super`,
// `fn`, `gen`): each must print as an identifier the Rust compiler takes (src/targets/target-rust.ts rsIdent).
// Four of them (`self`, `Self`, `crate`, `super`) cannot be raw identifiers (`r#self` is an error).
{
  const type = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const loop = rule(() => [arm('type', field('name', type))]);
  const match = rule(() => [arm('self', field('first', loop), ';', field('second', loop))]);
  const program = rule(() => [arm('crate', many(field('item', match)))]);
  const g = defineGrammar({ name: 'reservednames', tokens: { WS, type }, rules: { loop, match, program }, entry: program });
  check('reservednames', defineShape(g, { name: 'reservednames-ast', rules: {
    loop: { type: node('self', { type: text('name'), fn: text('name'), super: text('name') }) },
    match: { self: node('match', { self: child('first'), crate: child('second') }) },
    program: { crate: node('Self', { gen: child('item') }) },
  } }), ['a;b c;d', '', 'a;', 'a b;']);
}

// The tsc expression shape's synthesized subset (every inherited attribute at its default) on the
// TypeScript conformance expressions (the pinned corpus; skipped when absent): whole files.
{
  const dir = '/tmp/ts-repo/tests/cases/conformance/expressions';
  if (existsSync(dir)) {
    const files: string[] = [];
    const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.ts')) files.push(p); } };
    walk(dir);
    const tscSyn = (await import('./fixtures/shape-tsc-synthesized.ts')).default;
    check('tsc-synthesized', tscSyn, files.map((f) => readFileSync(f, 'utf8')), true);
    // Escaped identifiers (the corpus has none): an IdentifierName is its span only while no
    // identifier of the source has an escape (cookIdentSpan); backslashes in strings and regular
    // expressions do not count, one escaped identifier anywhere sends every identifier to the cook.
    const escRows = ['"a\\nb"; /x\\d/; abc;', '\\u0061bc; x.\\u{62}c; abc;', 'f("\\t", y); \\u{78}y = 1;'];
    // Arms built from locals (src/shape/direct-plan.ts), one statement a row, so that nothing else in the text decides it:
    // a value the shape has not refuses the text also where nobody reads it (a modifier on an object's member: accepted
    // once); an iteration that fails after a token puts it back (`export` as a name, not a modifier: rejected once); a
    // node that ends inside a branch starts at its arm's first token (`a: 1` started at its colon once).
    const armRows = ['({ readonly a: 1 });', '({ in a() {} });', '({ export: [], static: 1, get: 2 });', '({ a: 1, b() {}, get c() { return 1; }, [d]: 2, ...e, f });',
      'for (let i = 0, j = 1; i < 2; i++, j--) {}', 'for (;;) x;', 'for (const a of b) c;', 'for (var a in b, c) d;', 'if (a, b) c; else d;', 'const a = 1, { b, ...c } = d;',
      'class A<T> extends B<T> implements C { readonly a = 1; static b() {} constructor(private x?: D) { super(); } }', 'export abstract class B {}', 'enum E { A, B = 1 }',
      'import a, { b as c } from "d";', 'export { a as b };', 'function f<T>(this: A, a?: B, ...c: D[]): a is B {}', 'try { a; } catch { b; } finally { c; }', 'return a, b;'];
    check('tsc-rows', tscSyn, [...escRows, ...armRows], true);
    // The TypeScript target's shape build carries the same fact (target-ts.ts escScan): its parse()
    // on the same rows.
    const tsFile = join(TMP, 'tsc-escapes.ts');
    writeFileSync(tsFile, emitParser(tscSyn.source, tsTarget, { shape: tscSyn }));
    const tsm = await import(pathToFileURL(tsFile).href);
    for (const src of escRows) {
      const got = `A\t${JSON.stringify(canon(JSON.parse(JSON.stringify(tsm.parse(src)))))}`, w = want(tscSyn, src);
      rows++; kinds.set('tsc-escapes ts A', (kinds.get('tsc-escapes ts A') ?? 0) + 1);
      if (got !== w) { failures++; console.error(`✗ tsc-escapes (ts) ${JSON.stringify(src)}:\n    ${firstDiff(JSON.parse(got.slice(2)), JSON.parse(w.slice(2)))}`); }
    }
  } else console.log('  (conformance/expressions absent: run $SHARED/restore-corpus.sh; the tsc rows skipped)');
}

if (failures) { console.error(`\n✗ shape-typed-rust: ${failures} of ${rows} rows differ`); process.exit(1); }
console.log(`✓ shape-typed-rust: the typed Rust AST ≡ evaluateShape on ${rows} rows (${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}; A built, R rejected, M missing)`);
