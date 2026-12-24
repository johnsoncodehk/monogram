// The typed Rust shape-building parser (emitParser(g, rustTarget, { shape }), src/targets/rust-shape.ts)
// ≡ the evaluator (src/shape/shape2-eval.ts evaluateShape over the interpreter's CST): its AST, written
// as JSON by the per-kind typed writers, is the evaluator's value, on each row (accepted texts;
// a rejected text is rejected; a missing value is missing). What it catches that no other check
// does: a typed Rust build that differs from the reference (a construct, a type, a writer).
// Needs rustc (on this box through the rustlink wrapper: PATH=$SHARED/rustlink/bin:$PATH).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { DEPTH_LIMIT } from '../src/ir/parser-ir.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { evaluateShape, defineShape } from '../src/shape/shape2-eval.ts';
import { absent, armOf, branch, c, child, cook, field as of, fold, iff, list, map, match, node, not as not_, onKind, or, orElse, present, spread, syn, text, v } from '../src/shape/shape2-schema.ts';
import type { Term } from '../src/shape/shape2-schema.ts';
import { alt, altPattern, anyChar, token, rule, defineGrammar, many, many1, noneOf, not, opt, plus, oneOf, range, sep, seq, star, arm, field, left, withHoles } from '../src/api.ts';
import { cachedRustc } from './build-cache.ts';
import { TYPED_TMP, typedRustLines, utf16Offsets } from './typed-rust-run.ts';
import calcExample from './fixtures/shape-namedcalc.ts';

type AnyShape = Parameters<typeof evaluateShape>[0];
const TMP = TYPED_TMP;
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
let failures = 0, rows = 0;
const kinds = new Map<string, number>();
function check(name: string, shape: AnyShape, srcs: string[], quiet = false): void {
  const out = typedRustLines(name, shape, srcs);
  srcs.forEach((src, i) => {
    const line = out[i] ?? '';
    // A lex error panics in parse_with (the interpreter throws it too): a rejection.
    const got = line.startsWith('A\t') ? `A\t${JSON.stringify(canon(utf16Offsets(JSON.parse(line.split('\t')[1]!), src)))}` : line.slice(0, 1);
    const w = want(shape, src);
    rows++; kinds.set(`${name} ${got.slice(0, 1)}`, (kinds.get(`${name} ${got.slice(0, 1)}`) ?? 0) + 1);
    if (got !== w) { failures++; if (quiet && failures > 20) return; console.error(`✗ ${name} ${JSON.stringify(src).slice(0, 200)}:\n    ${got[0] === 'A' && w[0] === 'A' ? firstDiff(JSON.parse(got.slice(2)), JSON.parse(w.slice(2))) : `rust ${line.slice(0, 300)}\n    eval ${w.slice(0, 300)}`}`); }
  });
}

/** The same rows for the TypeScript parser. */
async function checkTs(name: string, shape: AnyShape, srcs: string[]): Promise<void> {
  const file = join(TMP, `${name}.ts`);
  writeFileSync(file, emitParser(shape.source, tsTarget, { shape }));
  const ts = await import(pathToFileURL(file).href);
  for (const src of srcs) {
    let got: string;
    try { got = `A\t${JSON.stringify(canon(JSON.parse(JSON.stringify(ts.parse(src)))))}`; } catch (e) { got = /Parse error|Unexpected/i.test(String(e)) ? 'R' : String(e); }
    rows++;
    if (got !== want(shape, src)) { failures++; console.error(`✗ ${name} in TypeScript ${JSON.stringify(src)}:\n    ${got}\n    ${want(shape, src)}`); }
  }
}

// The doc example's calc shape (docs/SHAPE.md), on shape2-eval's rows for the TypeScript build.
check('namedcalc', calcExample, ['let x = 1 + 2 * y;', '-3; (a - b) / c;', 'x;', '', 'let a = -(1); b * -c - d;', '(((n)));', 'a + ;', 'let = 1;', 'let x = -(1 + y);', 'let z = 12 * 345 / q;']);
// docs/SHAPE.md "Reading the typed Rust AST", as a user has it: the parser in a module of its own, the document's functions outside. What it
// catches: a reader's accessor or type that is not public, or that the document shows wrong (the rows above read through to_json, from inside).
{
  const doc = /```rust\n(fn eval[\s\S]*?)```/.exec(readFileSync(join(import.meta.dirname, '../docs/SHAPE.md'), 'utf8'))![1]!;
  const file = join(TMP, 'doc-reader.rs'), bin = join(TMP, 'doc-reader');
  writeFileSync(file, `mod calc {\n${emitParser(calcExample.source, rustTarget, { shape: calcExample })}\n}\nuse calc::*;\n${doc}\nfn main() {
    println!("{:?}", values(&parse_shape("1 + 2 * 3; let x = 1; -(4 - 6) / 4;").unwrap()));
    let (a, b) = (parse_shape("1 + 2;").unwrap(), parse_shape("let x = 34; 5;").unwrap());
    let e = std::panic::catch_unwind(|| values_of(&b, &a)).unwrap_err();
    println!("{}", e.downcast_ref::<String>().unwrap());
}
/// The nodes of a, looked for in b.
fn values_of(b: &Ast, a: &Ast) -> f64 { let ProgramValue::Program(p) = a.root(); a.items(a.get(p).body).map(|s| match s { Stmt::ExpressionStatement(id) => eval(b, a.get(id).expression), Stmt::Let(_) => 0.0 }).sum() }\n`);
  cachedRustc(['-A', 'warnings', '-C', 'opt-level=1', '-C', 'debug-assertions=on', '--edition', '2021', file, '-o', bin], { timeout: 600_000 });
  const got = execFileSync(bin, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n');
  rows += 2; kinds.set('doc-reader A', 2);
  if (got[0] !== '[7.0, 0.5]') { failures++; console.error(`✗ the reader of docs/SHAPE.md: ${got[0]}, not [7.0, 0.5]`); }
  // An id given to another tree: with debug assertions `get` names the mistake (without the check: a wrong value or another panic).
  if (!/^Ast::get: this tree has no Add at id /.test(got[1] ?? '')) { failures++; console.error(`✗ an id of another tree: ${got[1]}`); }
}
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

// What an arm built from locals (src/shape/direct-plan.ts) reads of a list: its first element's start, its last one's end, whether it is
// there, also of a one-or-more list, of a list inside an iteration, and of one an attempt matched before it failed and put its tokens back
// (`x - a - b;`: the `!` is missing, so the marks are read again as plain ones); and two arms that begin alike, each with its own node.
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const N = rule(() => [arm('name', field('head', ID), many('.', field('member', ID), many('+', field('more', ID))))]);
  const S = rule(() => [
    arm('short', '<', field('name', N), many(field('at', N)), ';'),
    arm('long', '<', field('name', N), many(field('at', N)), '>', many(field('kid', N)), '/', field('last', N), ';'),
    arm('marks', field('word', ID), opt(many1('-', field('mark', ID)), '!'), many('-', field('late', ID)), ';'),
  ]);
  const D = rule(() => [arm('dashes', '(', alt([many1('-', field('dash', ID)), '-'], '+'), ';'), arm('stmt', field('stmt', S))]);
  const P = rule(() => [arm('program', many(field('stmt', D)))]);
  const g = defineGrammar({ name: 'listreads', tokens: { WS, ID }, rules: { N, S, D, P }, entry: P });
  const ats = iff(present('at'), node('Ats', { of: child('at') }, { from: 'at', to: 'at' }), absent);
  const dot = (to: string) => node('Dot', { of: v('acc'), name: text('member', to) }, { from: 'acc', to });
  check('listreads', defineShape(g, { name: 'listreads-ast', rules: {
    N: { name: fold('member', node('Id', { name: text('head') }, { from: 'head', to: 'head' }), 'acc', iff(present('more'), dot('more'), dot('member'))) },
    S: {
      short: node('Short', { name: child('name'), ats }), long: node('Long', { name: child('name'), ats, kids: child('kid'), last: child('last') }),
      marks: node('Marks', { marks: iff(present('mark'), text('word', 'mark'), absent), late: iff(present('late'), c(true), absent) }),
    },
    D: { dashes: node('Dashes', {}), stmt: child('stmt') },
    P: { program: node('P', { body: child('stmt') }) },
  } }), ['<a;', '<a b c.d;', '<a.b+c+d.e f;', '<a>/b;', '<a.b c d>e f.g/h.i+j;', '<a b>c;', 'x;', 'x - a!;', 'x - a - b! - c - d;', 'x - a - b;', 'x - a - b!- ;', '( - a -;', '( - a - b -;', '( -;', '( +;', '<a <b;', '']);
}

// A branch that is an optional (`give` alone, `give a`): that the branch is taken does not say that its item is there. Read as if it were,
// the slot past the arm's own held what an abandoned attempt had left (`(a, b); give;` gave `b` in TypeScript; shape-plan.ts Pos.conds).
// Such a branch that left nothing is still the branch taken (`[ | , ];`: two holes), its text is empty; and the text of an alternation goes to
// the last delimiter of the list it ends in (`< + a, >;`). The proof (slot-proof.ts) must refuse none of these: the emission would throw.
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const E = rule(() => [
    arm('give', 'give', field('what', alt(arm('star', '*', field('all', E)), arm('some', opt(field('one', E)))))),
    arm('tuple', '(', sep(field('of', E), ','), ')'), arm('name', not('give'), field('id', ID)),
    arm('list', '[', field('head', alt(arm('none', opt(field('word', ID))), arm('mark', '!'))), '|', sep(field('el', alt(arm('hole', opt(field('x', E))), arm('all', '*', field('y', E)))), ','), ']'),
    arm('run', '<', field('of', alt(arm('many', '+', sep(field('z', ID), ',')), arm('one', '-'))), '>'),
  ]);
  const P = rule(() => [arm('program', many(field('item', E), ';'))]);
  const g = defineGrammar({ name: 'optbranch', tokens: { WS, ID }, rules: { E, P }, entry: P });
  const shape = defineShape(g, { name: 'optbranch-ast', rules: {
    E: {
      give: branch('what', { star: node('GiveAll', { of: child('all') }), some: node('Give', { bare: not_(present('one')), of: orElse(child('one'), c(null)) }) }),
      tuple: node('Tuple', { of: child('of') }), name: node('Name', { name: text('id') }),
      list: node('List', { head: text('head'), is: armOf('head'), any: present('el'), els: map('el', node('El', { is: armOf('el') })) }), run: node('Run', { of: text('of') }),
    },
    P: { program: node('P', { body: child('item') }) },
  } });
  const texts = ['[ | ];', '[ a | a, , * b ];', '[ ! | , ];', '(a, b); [ | , , ];', '< + a, b >;', '< + a, >;', '< + >; < - >;', 'give;', 'give a;', 'give * a;', '(a, b); give;', '(a, give);', '(a, (b, c), give);', '(a, b); give give;', '(a, b); give * give;', 'give *;'];
  check('optbranch', shape, texts);
  await checkTs('optbranch', shape, texts);
}

// A list's item that took nothing has no part in its node's span: the node ends at the last thing before it (`[ a ,  ;`; it ended at offset 0),
// and begins at the next token when it is the first (`{ , a | };`). The text of an alternation that took nothing is empty wherever it stands
// (`- a ;`; it was absent), and absent only where the optional around it is (`@ ;`). In Rust a text, a cook and a branch of what may be absent
// are optional (`? ;` gave a text of one NUL), an item may be made before its arm has ended, and a list of templates
// leaves nothing behind (`&&`x`,`y`;`: the program began at the first template).
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const TPL = token(seq('`', star(altPattern(noneOf('`', '\\'), seq('\\', anyChar()))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
  const el = (): any => field('el', alt(arm('hole', opt(field('x', ID))), arm('mark', '!')));
  const First = rule(() => [arm('first', sep(el(), ','), '|')]);
  const E: any = rule(() => [
    arm('last', '[', sep(el(), ',')), arm('first', '{', field('f', First), '}'), arm('nest', '#', sep(field('row', alt(arm('r', sep(el(), ',')))), '&')),
    arm('tail', '+', field('w', alt(arm('l', '=', sep(el(), ',')), arm('m', '*'))), opt(field('z', '^'))),
    arm('float', '-', opt(field('y', ID)), field('w', alt(arm('none', opt(field('x', '!'))), arm('m', '*'))), opt(field('z', '^'))),
    arm('inopt', '@', opt('=', field('w', alt(arm('none', opt(field('x', '!'))), arm('m', '*')))), opt(field('z', '^'))),
    arm('maybe', '?', opt(field('word', ID)), opt(':', field('w', alt(arm('n', field('x', ID)), arm('m', '*'))))),
    arm('inner', '%', many(field('w', alt(arm('n', '=', opt(field('x', ID))), arm('m', '*')))), opt('^')), arm('tpl', field('t', withHoles(TPL, E))), arm('tpls', '&&', sep(field('q', withHoles(TPL, E)), ',')),
  ]);
  const P = rule(() => [arm('program', many(field('item', E), ';'))]);
  const g = defineGrammar({ name: 'emptyitem', tokens: { WS, ID, TPL }, rules: { First, E, P }, entry: P });
  const els = (): Term => map('el', node('El', { is: armOf('el'), el: branch('el', { hole: node('Hole', { x: orElse(text('x'), c(null)) }), mark: node('Mark', {}) }) }));
  const shape = defineShape(g, { name: 'emptyitem-ast', rules: {
    First: { first: node('First', { els: els() }) },
    E: {
      last: node('Last', { els: els() }), first: node('Braces', { f: child('f') }), nest: node('Nest', { rows: map('row', node('Row', { r: branch('row', { r: node('R', { els: els() }) }) })) }),
      tail: node('Tail', { w: text('w') }), float: node('Float', { w: text('w'), is: armOf('w') }), inopt: node('Inopt', { w: orElse(text('w'), c(null)), there: present('w') }),
      maybe: node('Maybe', { word: text('word'), w: branch('w', { n: node('N', { x: text('x') }), m: node('M', {}) }) }),
      inner: node('Inner', { of: map('w', node('Of', { x: branch('w', { n: orElse(text('x'), c(null)), m: c('*') }) })) }),
      tpl: branch('t', { noSubstitution: node('Tpl', { of: list() }), substitution: node('Tpl', { of: child('expr') }) }), tpls: node('Tpls', { of: map('q', node('Q', {})) }),
    },
    P: { program: node('P', { body: child('item') }) },
  } });
  const lists = ['', 'a', ',', 'a ,', ', a', ', ,', 'a , , b', '! , !', ', !'];
  const texts = lists.flatMap((l) => [`[ ${l} ;`, `[ ${l}  ; [ ;`, `{  ${l} | };`, `# ${l} & ${l} ;`, `+ = ${l} ^ ;`, `+ = ${l}  ;`])
    .concat(['+ * ;', '- ;', '- a ;', '-  ^ ;', '- a ^ ;', '- a ! ;', '- a * ^ ;', '@ ;', '@ = ;', '@ =  ^ ;', '@ = ! ;', '@ = * ^ ;', '? ;', '? a ;', '? : b ;', '? a : * ;', '% ;', '% = * = a ^ ;', '`x`;', '`x${? a}y${`z`}`;', '&& ;', '? a ; && `x`, `y${? a}`;', '&&`x`,`y`; ? a ;', '[ a , ']);
  check('emptyitem', shape, texts);
  await checkTs('emptyitem', shape, texts);
  // A template token that no rule reads with holes, in a grammar that remembers no failure: its parser must compile.
  const T = rule(() => [arm('name', field('id', ID))]);
  check('unusedtpl', defineShape(defineGrammar({ name: 'unusedtpl', tokens: { WS, ID, TPL }, rules: { T }, entry: T }), { name: 'unusedtpl-ast', rules: { T: { name: node('Name', { id: text('id') }) } } }), ['a', '`x`']);
}

// Lists whose elements have several forms, each with its own values (`^ …` and `_ …`), and a list inside such an element: read whole, or after
// a first element that has a name of its own, or empty. An element ends with its last token, a separator after the inner list too (`^ a,`).
// Marks are one of four alternatives at one place. At `@ - a }` the last member is given up at the `}`: what it
// put in its list must be gone from the list of members. The first of the one or more parts of `#a.b.c;` is a part as the others are. (src/shape/direct-plan.ts: a clause of a class, a member's modifiers.)
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const E = rule(() => [arm('name', field('id', ID)), arm('paren', '(', field('inner', E), ')')]);
  const el = (): any => alt([not('_'), field('base', E)]);
  const els = (): any => field('els', alt(arm('list', not(alt(ID, '(')), sep(field('rest', el()), ',')), arm('first', field('first', el()), opt(',', sep(field('rest', el()), ',')))));
  const C = rule(() => [
    arm('clauses', 'c', many(field('clause', alt(arm('up', field('word', '^'), els()), arm('down', field('word', '_'), els())))), '{', many(field('member', M)), opt('@', many('-', field('rest', E))), '}'),
  ]);
  const marks = (name: string): any => many(field(name, alt(['!', not(';')], ['?', not(';')], ['*', not(';')], ['+', not(';')])));
  const M = rule(() => [arm('member', marks('mark'), opt('-', marks('after')), field('name', ID), ';'), arm('group', '@', many('-', field('of', E)), ';'), arm('chain', '#', field('head', ID), many1('.', field('part', ID)), ';')]);
  const P = rule(() => [arm('program', many(field('item', C)))]);
  const g = defineGrammar({ name: 'listforms', tokens: { WS, ID }, rules: { E, C, M, P }, entry: P });
  const wrapped = (name: string) => branch(name, { e: onKind('base', { Paren: child('base') }, node('Wrap', { of: child('base') }, { from: 'base', to: 'base' })) });
  const clause = (word: string) => {
    const of = (types: any, to: string) => node('Clause', { word: c(word), types }, { from: 'word', to });
    return branch('els', { list: iff(present('rest'), of(map('rest', wrapped('rest')), 'els'), of(list(), 'word')), first: of(list(wrapped('first'), spread(map('rest', wrapped('rest')))), 'els') });
  };
  const words = (name: string) => spread(map(name, match(text(name), { '!': c('Bang'), '?': c('Ask'), '*': c('Star'), '+': c('Plus') })));
  check('listforms', defineShape(g, { name: 'listforms-ast', rules: {
    E: { name: node('Id', { name: text('id') }), paren: node('Paren', { of: child('inner') }) },
    C: { clauses: node('Class', { clauses: iff(present('clause'), map('clause', branch('clause', { up: clause('Up'), down: clause('Down') })), absent), members: child('member'), rest: child('rest') }) },
    M: { member: node('Member', { marks: iff(or(present('mark'), present('after')), list(words('mark'), words('after')), absent), name: text('name') }), group: node('Group', { of: child('of') }),
      chain: node('Chain', { name: fold('part', node('Id', { name: text('head') }, { from: 'head', to: 'head' }), 'acc', node('Dot', { of: v('acc'), name: text('part') }, { from: 'acc', to: 'part' })) }) },
    P: { program: node('P', { body: child('item') }) },
  } }), ['c { }', 'c ^ a { }', 'c ^ a, { }', 'c ^ a, b { }', 'c ^ a, (b), c, { }', 'c ^ { }', 'c ^ _ { }', 'c ^ a _ (b), c ^ (c) _ { }', 'c ^ (a) { x; } c _ b { }', 'c ^ , { }', 'c a { }',
    'c { ! a; }', 'c { ! ? * + a; b; }', 'c { ! - a; - ? * a; + - ! ? b; - c; ! - ?; }', 'c { ! - a; - ? * a; + - ! ? b; - c; }', 'c { ! * ; }', 'c { x; @ - a - b; @; y; }', 'c { x; @ - a - b; @ - c - d }', 'c { @ - a }', 'c { @ }', 'c { @ - }', 'c { #a.b; #a . b.c; #a.b.c.d; }', 'c { #a; }', 'c ^ a { ! x; } c { ? y; }', '']);
}

// A list that begins with all of another (the members of a union, to which each operator adds one; what a `fold` gathers) extends
// that one. Copied for every member, 32,000 members took the TypeScript parser 13 seconds, and more than 5,800 made the Rust
// parser panic (shape-plan.ts vListOn). The rows: short, and past the length from which a copy is given room; members that make
// lists of their own in between; and the same union read again after one alternative with it was given up.
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const T = rule(($) => [arm('name', field('id', ID)), arm('tuple', '<', sep(field('of', $), ','), '>'), arm('group', '(', field('inner', $), ')'), arm('or', $, '|', not('|'), field('next', $))], { prec: [left('|')] });
  const S = rule(() => [arm('one', field('a', T), '!'), arm('two', field('b', T), '?'), arm('all', '=', many(field('item', T)), ';')]);
  const P = rule(() => [arm('program', many(field('item', S)))]);
  const g = defineGrammar({ name: 'liston', tokens: { WS, ID }, rules: { T, S, P }, entry: P });
  // (`kept`: the node also holds the members its left operand had, so that list must stay as it is)
  const shapeOf = (name: string, more: Record<string, Term>) => defineShape(g, { name, rules: {
    T: { name: node('Name', { name: text('id') }), tuple: node('Tuple', { of: child('of') }), group: node('Group', { inner: child('inner') }),
      or: node('Or', { types: onKind('left', { Or: list(spread(of('left', 'types')), child('next')) }, list(child('left'), child('next'))), ...more }) },
    S: { one: node('One', { a: child('a') }), two: node('Two', { b: child('b') }), all: node('All', { items: fold('item', list(), 'acc', list(spread(v('acc')), child('item'))) }) },
    P: { program: node('P', { body: child('item') }) },
  } });
  const shape = shapeOf('liston-ast', {}), kept = shapeOf('listkept-ast', { before: onKind('left', { Or: of('left', 'types') }, absent) });
  const union = (n: number, member: (i: number) => string): string => Array.from({ length: n }, (_, i) => member(i)).join(' | ');
  const plain = (): string => 'a', mixed = (i: number): string => (i % 3 === 0 ? '<a, b | c>' : i % 7 === 0 ? `(${union(20, (j) => (j % 2 ? '<b>' : 'c'))})` : 'd');
  const texts = ['a | b!', 'a | b | c?', 'a | <b, c> | d | <e>?', ...[15, 16, 17, 33, 60].flatMap((n) => [plain, mixed].map((m) => `${union(n, m)}?`)), `(${union(40, mixed)}) | a!`,
    `= a <b> ${'a <b, c> '.repeat(30)}(a | b);`, `= ${'a '.repeat(40)};`, '= ;', 'a | b', 'a | | b!'];
  check('liston', shape, texts);
  check('listkept', kept, texts);
  // The TypeScript parser, which extends the array itself: its trees, and how many items it moves as the union doubles.
  const build = async (name: string, s: AnyShape) => { const file = join(TMP, `${name}.ts`); writeFileSync(file, emitParser(g, tsTarget, { shape: s })); return import(pathToFileURL(file).href); };
  const ts = await build('liston', shape), tsKept = await build('listkept', kept);
  for (const [m, sh, name] of [[ts, shape, 'liston'], [tsKept, kept, 'listkept']] as const) for (const src of texts) {
    let got: string;
    try { const x = m.parse(src); got = x === null ? 'R' : `A\t${JSON.stringify(canon(JSON.parse(JSON.stringify(x))))}`; } catch (e) { got = /Parse error|Unexpected|syntax/i.test(String(e)) ? 'R' : String(e); }
    rows++; kinds.set(`${name} ts`, (kinds.get(`${name} ts`) ?? 0) + 1);
    if (got !== want(sh, src)) { failures++; console.error(`✗ ${name} (ts) ${JSON.stringify(src).slice(0, 120)}:\n    ${got.slice(0, 200)}`); }
  }
  const moved = (src: string): number => {
    const { push, concat } = Array.prototype;
    let n = 0;
    Array.prototype.push = function (...x) { n += x.length; return push.apply(this, x); };
    Array.prototype.concat = function (...x: any[]) { n += this.length; return concat.apply(this, x); };
    try { return ts.parse(src).body[0].a.types.length === src.split(' | ').length || src.includes('<') ? n : NaN; } finally { Object.assign(Array.prototype, { push, concat }); }
  };
  const sizes = [1000, 2000], words = typedRustLines('liston', shape, sizes.flatMap((n) => [plain, mixed].map((m) => `${union(n, m)}!`))).map((l) => Number(l.split('\t')[2]));
  for (const [k, m] of [plain, mixed].entries()) {
    const at = sizes.map((n) => moved(`${union(n, m)}!`)), ws = sizes.map((_, i) => words[2 * i + k]!);
    rows += 2; kinds.set('liston linear', (kinds.get('liston linear') ?? 0) + 2);
    if (!(at[1]! < 2.5 * at[0]!)) { failures++; console.error(`✗ liston (ts): ${sizes} members move ${at} items`); }
    if (!(ws[1]! < 2.5 * ws[0]!)) { failures++; console.error(`✗ liston: ${sizes} members take ${ws} words of lists`); }
  }
  // No parse gives up an alternative after it has extended a list that the next one extends too (a node is built once its arm is
  // accepted), so the Rust builder's method is called here: lists made, extended (often the same one twice), and all taken back
  // to an earlier state, at random; after each step every list that is left has its own items. Then counted: extended a million
  // times, with another list made each time, it takes at most a fixed number of words an item.
  const dir = join(TMP, 'liston-model'), main = join(dir, 'main.rs'), bin = join(dir, 'main');
  mkdirSync(dir, { recursive: true });
  writeFileSync(main, `${emitParser(g, rustTarget, { shape })}
fn main() {
    let (mut a, mut x, mut item) = (Ast::default(), 88172645463325252u64, 0u64);
    let mut rnd = |n: usize| { x ^= x << 13; x ^= x >> 7; x ^= x << 17; (x >> 16) as usize % n };
    let mut lists: Vec<(W, Vec<W>)> = Vec::new();
    let mut marks: Vec<((usize, usize), usize)> = Vec::new();
    let (mut extended, mut undone, mut twice) = (0, 0, 0);
    let mut last = usize::MAX;
    for step in 0..60000 {
        match rnd(20) {
            0..=2 => marks.push((a.checkpoint(), lists.len())),
            3 if !marks.is_empty() => { let at = rnd(marks.len()); a.restore(marks[at].0); lists.truncate(marks[at].1); marks.truncate(at + 1); undone += 1; }
            4 if !marks.is_empty() => { marks.pop(); }
            5 | 6 => { let n = rnd(24); let at = a.ls.len(); let mut own = Vec::new(); for _ in 0..n { item += 1; a.ls.push(item); own.push(item); } lists.push((a.w_list(at), own)); }
            _ if !lists.is_empty() => {
                // (one of the newest, or the one that was extended last, again)
                let i = if last < lists.len() && rnd(3) == 0 { twice += 1; last } else { lists.len() - 1 - rnd(lists.len().min(3)) };
                last = i;
                let (from, mut own) = lists[i].clone();
                let at = a.ls.len();
                for _ in 0..1 + rnd(4) { item += 1; a.ls.push(item); own.push(item); }
                lists.push((a.w_list_on(from, at), own));
                extended += 1;
            }
            _ => {}
        }
        // (the newest ones each time, all of them now and then)
        let from = if step % 500 == 0 { 0 } else { lists.len().saturating_sub(12) };
        for (w, own) in &lists[from..] { assert!(w_items(&a.slab, *w).eq(own.iter().copied()), "step {step}: a list does not have its own items"); }
        if a.slab.len() > 200000 { a.slab.clear(); lists.clear(); marks.clear(); }
    }
    println!("{}", extended > 20000 && undone > 1000 && twice > 5000);
    let mut b = Ast::default();
    let mut w = b.w_list(0);
    for i in 0..1000000u64 { b.ls.push(i); w = b.w_list_on(w, 0); b.ls.push(7); b.w_list(0); }
    println!("{}", w as usize & 0xFF_FFFF == 1000000 && b.slab.len() <= 6000000 && w_items(&b.slab, w).eq(0..1000000));
}
`);
  cachedRustc(['-A', 'warnings', '-C', 'opt-level=1', '-C', 'debug-assertions=on', '--edition', '2021', main, '-o', bin], { timeout: 600_000 });
  let got: string;
  try { got = execFileSync(bin, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(); } catch (e) { got = String((e as { stderr?: Buffer }).stderr).slice(0, 300); }
  rows += 2; kinds.set('liston model', 2);
  if (got !== 'true\ntrue') { failures++; console.error(`✗ liston, lists extended, undone and extended again: ${got}`); }
}

// The nesting limit (parser-ir.ts DepthPlan): the typed parser prints a step that several arms share in place, where the CST
// parser calls one function; a call that counts a level there counts none here unless every place is marked, and a deep text
// overflows the stack (`(` a thousand deep aborted the typed TypeScript parser). Accepted at the limit, rejected one deeper.
{
  const ID = token(plus(oneOf(range('a', 'z'))), { identifier: true });
  const WS = token(plus(oneOf(' ')), { skip: true });
  const E: ReturnType<typeof rule> = rule(() => [arm('name', field('head', ID), opt('(', field('of', E), ')')), arm('minus', '-', field('head', ID), opt('(', field('of', E), ')'))]);
  const shape = defineShape(defineGrammar({ name: 'nestlimit', tokens: { WS, ID }, rules: { E }, entry: E }), { name: 'nestlimit-ast', rules: { E: {
    name: node('Name', { of: iff(present('of'), child('of'), absent) }), minus: node('Minus', { of: iff(present('of'), child('of'), absent) }) } } });
  const nest = (d: number): string => `${'-a('.repeat(d)}a${')'.repeat(d)}`;   // (through the second arm: the first one's step is the function's own)
  const got = typedRustLines('nestlimit', shape, [DEPTH_LIMIT, DEPTH_LIMIT + 1, 3 * DEPTH_LIMIT].map(nest)).map((l) => l.slice(0, 1)).join('');
  rows += 3; kinds.set('nestlimit', 3);
  if (got !== 'ARR') { failures++; console.error(`✗ nestlimit: ${DEPTH_LIMIT}, ${DEPTH_LIMIT + 1} and ${3 * DEPTH_LIMIT} levels give ${got}, expected ARR (accepted, rejected, rejected)`); }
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
    // Names with an escape (the corpus has none): a name is its text only while no name of the source has one (cookIdentSpan),
    // which the lexer notes. Backslashes in strings and regular expressions do not count. In one parser one after the other, with
    // rows without an escape between; and before, in and behind a part that is lexed again (`{} /` divides), where the
    // TypeScript parser gave the name as it is written.
    const escRows = ['"a\\nb"; /x\\d/; abc;', '\\u0061bc; x.\\u{62}c; abc;', 'f("\\t", y); \\u{78}y = 1;', 'abc;', '\\u0061b = {} / 2 / c;', 'x = {} / 2 / c;', 'x = {} / \\u0061b / c;', 'x = y;',
      'x = {} / 2 / c; \\u0061b;', 'x = {} / \\u0061 / b; y = {} / \\u{62} / c;', '\\u0061 = ;', 'ab;'];
    // Arms built from locals (src/shape/direct-plan.ts), one statement a row, so that nothing else in the text decides it:
    // a value the shape has not refuses the text also where nobody reads it (a modifier on an object's member: accepted
    // once); an iteration that fails after a token puts it back (`export` as a name, not a modifier: rejected once); a
    // node that ends inside a branch starts at its arm's first token (`a: 1` started at its colon once).
    const armRows = ['({ readonly a: 1 });', '({ in a() {} });', '({ export: [], static: 1, get: 2 });', '({ a: 1, b() {}, get c() { return 1; }, [d]: 2, ...e, f });',
      'for (let i = 0, j = 1; i < 2; i++, j--) {}', 'for (;;) x;', 'for (const a of b) c;', 'for (var a in b, c) d;', 'if (a, b) c; else d;', 'const a = 1, { b, ...c } = d;',
      'class A<T> extends B<T> implements C { readonly a = 1; static b() {} constructor(private x?: D) { super(); } }', 'export abstract class B {}', 'enum E { A, B = 1 }',
      'import a, { b as c } from "d";', 'export { a as b };', 'function f<T>(this: A, a?: B, ...c: D[]): a is B {}', 'try { a; } catch { b; } finally { c; }', 'return a, b;',
      // (from the last name to the first; without parentheses the type arguments are `new`'s only where a line ends after them, which no shape sees)
      'namespace A.B.C { x; namespace D.E {} }', 'module A.B { x; y; }', 'module A {}', 'class A extends new C<T>(1, b) {}', 'class A extends new C(1) {}', 'class A extends new C<T> {}'];
    check('tsc-rows', tscSyn, [...escRows, ...armRows], true);
    // The TypeScript target's shape build carries the same fact (target-ts.ts _esc): its parse()
    // on the same rows, each after the one before it.
    const tsFile = join(TMP, 'tsc-escapes.ts');
    writeFileSync(tsFile, emitParser(tscSyn.source, tsTarget, { shape: tscSyn }));
    const tsm = await import(pathToFileURL(tsFile).href);
    for (const src of escRows) {
      const w = want(tscSyn, src);
      let got: string;
      try { got = `A\t${JSON.stringify(canon(JSON.parse(JSON.stringify(tsm.parse(src)))))}`; } catch (e) { if (!(e instanceof SyntaxError)) throw e; got = 'R'; }
      if (got === 'R' || !w.startsWith('A')) { rows++; if (got[0] !== w[0]) { failures++; console.error(`✗ tsc-escapes (ts) ${JSON.stringify(src)}: ${got.slice(0, 80)}, not ${w.slice(0, 80)}`); } continue; }
      rows++; kinds.set('tsc-escapes ts A', (kinds.get('tsc-escapes ts A') ?? 0) + 1);
      if (got !== w) { failures++; console.error(`✗ tsc-escapes (ts) ${JSON.stringify(src)}:\n    ${firstDiff(JSON.parse(got.slice(2)), JSON.parse(w.slice(2)))}`); }
    }
  } else console.log('  (conformance/expressions absent: run $SHARED/restore-corpus.sh; the tsc rows skipped)');
}

if (failures) { console.error(`\n✗ shape-typed-rust: ${failures} of ${rows} rows differ`); process.exit(1); }
console.log(`✓ shape-typed-rust: the typed Rust AST ≡ evaluateShape on ${rows} rows (${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}; A built, R rejected, M missing)`);
