// algo-TS: run-time logic shared by the parser targets, authored as restricted TypeScript
// (`src/ir/*.algo.ts`) and compiled here, at `npm run gen` (after typescript.ts's artifacts, whose
// typescript.cst-match.ts the reader uses), into `src/ir/*.algo.gen.ts`: a module that builds the
// algo-ir Fns in plain TypeScript. The emit path imports only that module, never this file nor a
// source: reading a source costs a parse with the interpreter (about a second per process with the
// grammar's setup), building from the module microseconds. The generated modules
// are committed (a fresh clone emits without running gen) and CI fails when one drifts from its
// source (ci.yml, the artifact step).
//
// Each source function becomes one exported function of the module that returns its Fn:
// `f($, rename)`: `$` the generation-time inputs the function reads (only those), `rename` the
// names this instance gives to the source's function names (template instances).
//
// The reader: a source parsed with monogram's OWN TypeScript grammar (typescript.ts, through the
// interpreter) and mapped to an algo-ir TEMPLATE: algo-ir Fns in which the generation-time
// constructs are still nodes (`$if`, `$anyEq`), resolved when the generated module is instantiated.
//
// THE ONE PLACE that knows typescript.ts's CST shape: every node is read through the generated
// destructurers of typescript.cst-match.ts (one `match<Rule>` per rule, its arms named by the
// grammar). A change of typescript.ts that renames an arm or a field this file reads fails
// `npx tsc --noEmit` here; one that makes a construct of the subset parse as another arm fails
// `npm run gen` with the arm's name (`outside` below).
//
// The subset (what an author writes; anything else fails with file:line:col and the construct):
//   import { … } from './algo-ts-prelude.ts';        the vocabulary, for tsc only
//   declare const $: { name: bool | int | readonly int[]; … };   generation-time inputs
//   declare const T: table;                         a constant int table (algo-ir IntTable), read as T[i]
//   declare let f: ty;                              an engine field (algo-ir EngineField): a method
//                                                   reads it as `f` and assigns it as `f = e`; one of type
//                                                   `ints` also as `f[i] = e`, `f.push(e, …)`, `f.length = n` (n <= its length)
//   [export] declare function f(p: ty, …): ret;     an extern (the target prints it)
//   [export] function f(p: ty, …): ret { … }        a function; ret: void | ty | [ty, …]
//   `//` lines directly above a function: its doc; a last line of @tags sets flags
//   (@inline @cold @rare @method @reads). `//` lines in a body: a printed comment statement.
//   `/* … */`: a note in the source only.
// Statements: let x: ty = e; let [a, b] = f(…); x = e; f(…); if/else; while; return [e];
//   if ($.flag) … (resolved at instantiation); let x: ty = $when($.flag, e) (x exists only there).
// Expressions: int / bool literals, locals, engine fields, calls, ! && || === !== < <= > >= + - << >>,
//   & | (of ints), ( ), xs.length, xs[i], s.charCodeAt(i) (a string's code unit), t.lid (a token's int fields: algo-ir TokInt),
//   $anyEq(x, $.list), $.n (a generation-time int).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BinOp, EngineField, Expr, Fn, Param, Stmt, TokInt, Ty } from './ir/algo-ir.ts';
import { createParser } from './interpreter/interpreter.ts';
import typescript from '../typescript.ts';
import {
  type Cst, type Leaf, type Node, matchBinding, matchBindingPattern, matchArrayBindingElement, matchBindingElement,
  matchBlock, matchDecl, matchExpr, matchImportClause, matchImportSpecifier, matchMemberName, matchParam, matchProgram,
  matchStmt, matchType, matchTypeMember,
} from '../typescript.cst-match.ts';

// A generation-time node inside the template (printed as code over `$`).
export type GenIf = { k: '$if'; flag: string; then: Stmt[]; else?: Stmt[] };
export type GenAnyEq = { k: '$anyEq'; x: Expr; list: string };
// `$.name` of a generation-time int, as an int literal.
export type GenInt = { k: '$int'; name: string };
export interface GenInput { name: string; kind: 'flag' | 'list' | 'int'; tyText: string }
export interface Template {
  file: string;
  gen: GenInput[];
  fields: EngineField[];
  fns: Fn[];
  // Where each Fn and statement was authored: [line, col] (1-based), for the side table.
  at: Map<object, [number, number]>;
}

export class AlgoTsError extends Error {}

const PRELUDE = './algo-ts-prelude.ts';
const TAGS = ['inline', 'cold', 'rare', 'method', 'reads'] as const;
const TYS = new Set(['int', 'lid', 'depth', 'pos', 'idx', 'bool', 'str', 'meta', 'tok', 'edit', 'toks', 'ints']);
const TOK_INTS = new Set<string>(['off', 'end', 'kid', 'lid', 'fl'] satisfies TokInt[]);
const BIN: Record<string, BinOp> = { '||': 'or', '&&': 'and', '===': 'eq', '!==': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge', '<<': 'shl', '>>': 'shr', '+': 'add', '-': 'sub', '&': 'band', '|': 'bor' };

let parser: ReturnType<typeof createParser> | null = null;

export function readAlgoTs(src: string, file: string): Template {
  parser ??= createParser(typescript);
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const pos = (off: number): [number, number] => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lineStarts[m] <= off) lo = m; else hi = m - 1; }
    return [lo + 1, off - lineStarts[lo] + 1];
  };
  const fail = (c: { offset: number; end: number }, msg: string): never => {
    const [l, col] = pos(c.offset);
    const t = src.slice(c.offset, c.end).split('\n')[0];
    throw new AlgoTsError(`${file}:${l}:${col}: ${msg}: \`${t.length > 60 ? t.slice(0, 60) + '…' : t}\``);
  };
  // A construct of TypeScript outside the subset, by the grammar's name for it.
  const outside = (c: { offset: number; end: number }, rule: string, arm: string): never =>
    fail(c, `${rule} \`${arm}\` is outside algo-TS (if it is in the subset, typescript.ts's CST shape changed: see src/algo-ts.ts)`);
  const text = (c: { offset: number; end: number }): string => src.slice(c.offset, c.end);
  // An argument or array element (typescript.ts's SpreadElement or Expr): a spread is outside algo-TS.
  const operand = (a: { branch: 'spreadElement'; spreadElement: Node<'SpreadElement'> } | { branch: 'expr'; expr: Node<'Expr'> }): Node<'Expr'> =>
    a.branch === 'expr' ? a.expr : outside(a.spreadElement, 'expression', 'spread');

  let cst: Node<'Program'>;
  try {
    cst = parser.parse(src) as Node<'Program'>;
  } catch (e) {
    const m = /farthest: offset (\d+)/.exec(String(e)) ?? /offset (\d+)/.exec(String(e));
    if (m) fail({ offset: Number(m[1]), end: Number(m[1]) + 1 }, `syntax error (${(e as Error).message})`);
    throw new AlgoTsError(`${file}: syntax error: ${(e as Error).message}`);
  }

  // ── `//` comments: each one is consumed by a doc or a comment statement, else it is an error ──
  const consumed = new Set<number>();
  // The `//` lines in src[a, b) as groups (a blank line ends one); `own`: a comment must stand on
  // its own line (not after code on the line where src[a, b) starts).
  const commentGroups = (a: number, b: number): { lines: string[]; start: number; end: number }[] => {
    const groups: { lines: string[]; start: number; end: number }[] = [];
    let cur: (typeof groups)[number] | null = null;
    let off = a;
    for (const raw of src.slice(a, b).split('\n')) {
      const l = raw.replace(/\/\*[\s\S]*?\*\//g, '').trim();
      const at = off + raw.indexOf('//');
      if (l.startsWith('//')) {
        if (off === a && src.slice(lineStarts[pos(a)[0] - 1], a).trim() !== '') fail({ offset: at, end: at + 2 }, 'a printed `//` comment stands on its own line');
        const t = l.slice(2);
        if (!cur) { cur = { lines: [], start: at, end: at }; groups.push(cur); }
        cur.lines.push(t.startsWith(' ') ? t.slice(1) : t);
        cur.end = off + raw.length;
        consumed.add(at);
      } else if (l === '') cur = null;
      off += raw.length + 1;
    }
    return groups;
  };

  // ── generation-time inputs (`declare const $`) and their uses ──
  const gen: GenInput[] = [];
  const genOf = (e: Node<'Expr'>): GenInput | undefined => {
    const m = matchExpr(e, src);
    if (m.arm !== 'led_dot' || m.alt.branch !== 'ident' || text(m.left) !== '$') return undefined;
    const name = text(m.alt.ident);
    return gen.find((g) => g.name === name) ?? fail(e, `$ has no member ${name}`);
  };
  const flagOf = (e: Node<'Expr'>): string | undefined => {
    const g = genOf(e);
    if (g && g.kind !== 'flag') fail(e, `$.${g.name} is ${g.kind === 'list' ? 'a list' : 'an int'}, not a flag`);
    return g?.name;
  };

  // ── engine fields (`declare let f: ty`): a local or parameter never takes one's name ──
  const fields: EngineField[] = [];
  const isField = (name: string): boolean => fields.some((f) => f.name === name);
  const listField = (n: Cst): string | undefined => { const f = fields.find((x) => x.name === text(n)); return f?.ty === 'ints' ? f.name : undefined; };
  const tables = new Set<string>();
  const local = (l: Leaf): string => (isField(text(l)) ? fail(l, `${text(l)} is an engine field`) : text(l));

  // ── types ──
  const ty = (t: Node<'Type'>): Ty => {
    const s = text(t);
    if (!TYS.has(s)) fail(t, `not an algo-TS type (${[...TYS].join(' ')})`);
    return s as Ty;
  };
  const retTy = (t: Node<'Type'> | undefined, at: Cst): Ty[] => {
    if (!t) return fail(at, 'a function needs a return type');
    const m = matchType(t, src);
    if (m.arm === 'bracket') return m.type.map(ty);
    return text(t) === 'void' ? [] : [ty(t)];
  };
  const params = (ps: Node<'Param'>[]): Param[] => ps.map((p) => {
    const m = matchParam(p, src);
    if (m.arm !== 'plain' || m.decorator.length || m.binding.branch !== 'single' || m.binding.name.branch !== 'ident' || m.binding.value) return outside(p, 'parameter', m.arm);
    if (!m.binding.type) return fail(p, 'a parameter needs a type');
    return { name: local(m.binding.name.ident), ty: ty(m.binding.type) };
  });

  // ── declarations ──
  const fns: Fn[] = [];
  const at = new Map<object, [number, number]>();
  const bodies: { fn: Fn; block: Node<'Block'> }[] = [];
  let prevEnd = 0;
  const fnHead = (d: Cst, nameLeaf: Leaf, ps: Node<'Param'>[], ret: Node<'Type'> | undefined, extern: boolean): Fn => {
    // The doc: the `//` group that ends on the line just above the declaration.
    const groups = commentGroups(prevEnd, d.offset);
    const last = groups.at(-1);
    const adjacent = last !== undefined && src.slice(last.end, d.offset).split('\n').length <= 2;
    for (const g of adjacent ? groups.slice(0, -1) : groups) fail({ offset: g.start, end: g.end }, 'a `//` comment outside a body is the doc of the function right below it (a note is /* … */)');
    const lines = adjacent ? [...last!.lines] : [];
    const tags = lines.length && /^(@\w+\s*)+$/.test(lines[lines.length - 1]) ? lines.pop()!.split(/\s+/).filter(Boolean) : [];
    const fn: Fn = { name: text(nameLeaf), doc: lines.join('\n'), params: params(ps), ret: retTy(ret, d), body: [] };
    for (const t of tags) {
      const k = t.slice(1) as (typeof TAGS)[number];
      if (!TAGS.includes(k)) fail(d, `unknown tag ${t} (${TAGS.map((x) => '@' + x).join(' ')})`);
      fn[k] = true;
    }
    if (extern) fn.extern = true;
    if (fns.some((f) => f.name === fn.name)) fail(nameLeaf, `${fn.name} is declared twice`);
    fns.push(fn);
    at.set(fn, pos(d.offset));
    return fn;
  };
  const decl = (d: Node<'Decl'>, top: Node<'Decl'>): void => {
    const m = matchDecl(d, src);
    switch (m.arm) {
      case 'importDeclaration': {
        if (m.form.branch !== 'clause' || text(m.form.source).slice(1, -1) !== PRELUDE) return fail(d, `an algo-TS source imports only from '${PRELUDE}'`);
        const c = matchImportClause(m.form.clause, src);
        if (c.arm !== 'named' || c.specifier.some((s) => matchImportSpecifier(s, src).arm !== 'plain')) return fail(d, 'import { name, type name, … }');
        return;
      }
      case 'exportDeclaration':
        if (m.declaration.branch !== 'decl') return outside(d, 'export', m.declaration.branch);
        return decl(m.declaration.decl, top);
      case 'declared': {
        if (m.declaration.branch === 'statement') return declareGen(m.declaration.stmt);
        const inner = matchDecl(m.declaration.decl, src);
        return outside(d, 'declaration', `declare ${inner.arm}`);
      }
      case 'declare':
        if (m.typeParams) return outside(d, 'declaration', 'generic function');
        fnHead(top, m.ident, m.param, m.returnType?.type, true);
        return;
      case 'function_':
        if (m.typeParameters) return outside(d, 'declaration', 'generic function');
        if (m.body.branch !== 'block') return fail(d, 'a function without a body is `declare function`');
        bodies.push({ fn: fnHead(top, m.name, m.parameter, m.returnType?.type, false), block: m.body.block });
        return;
      default:
        return outside(d, 'declaration', m.arm);
    }
  };
  const declareGen = (s: Node<'Stmt'>): void => {
    const m = matchStmt(s, src);
    if (m.arm !== 'variable' || m.kind === 'var' || m.bindingRest.length) return outside(s, 'declaration', 'declare ' + m.arm);
    const b = matchBinding(m.binding, src);
    if (m.kind === 'let') {
      if (b.name.branch !== 'ident' || !b.type || b.value) return fail(s, 'an engine field is `declare let name: ty;`');
      const name = text(b.name.ident);
      if (isField(name) || fns.some((f) => f.name === name)) fail(s, `${name} is declared twice`);
      fields.push({ name, ty: ty(b.type) });
      return;
    }
    if (b.name.branch === 'ident' && b.type && text(b.type) === 'table') { tables.add(text(b.name.ident)); return; }
    if (b.name.branch !== 'ident' || text(b.name.ident) !== '$' || !b.type) return fail(s, 'the generation-time inputs are `declare const $: { … }` (or a table: `declare const T: table`)');
    const t = matchType(b.type, src);
    if (t.arm !== 'brace') return fail(b.type, 'the generation-time inputs are `declare const $: { … }`');
    if (gen.length) fail(s, '$ is declared twice');
    for (const tm of t.typeMember) {
      const x = matchTypeMember(tm, src);
      if (x.arm !== 'seq2' || x.alt.branch !== 'seq' || !x.alt.type) return fail(tm, 'a generation-time input is `name: bool`, `name: int` or `name: readonly int[]`');
      const xt = x.alt.type;
      const k = matchMemberName(x.key, src);
      if (k.arm !== 'ident') return fail(tm, 'a generation-time input is named by an identifier');
      const tyText = text(xt).replace(/\s+/g, ' ');
      const kind = tyText === 'bool' ? 'flag' : tyText === 'int' ? 'int' : tyText === 'readonly int[]' ? 'list' : fail(xt, 'a generation-time input is `bool`, `int` or `readonly int[]`');
      gen.push({ name: text(k.ident), kind, tyText });
    }
  };

  const prog = matchProgram(cst, src);
  for (const item of prog.alt) {
    if (item.branch !== 'decl') return fail(item.stmt, 'a statement at the top level of an algo-TS source');
    decl(item.decl, item.decl);
    prevEnd = item.decl.end;
  }
  for (const g of commentGroups(prevEnd, src.length)) fail({ offset: g.start, end: g.end }, 'a `//` comment outside a body is the doc of the function right below it (a note is /* … */)');

  // ── bodies ──
  const sigs = new Map(fns.map((f) => [f.name, f]));
  // A local that exists only under a flag (`$when`), and the flags of the `if ($.flag)` around.
  let whenLocals = new Map<string, string>();
  const flagsOn: string[] = [];

  const ex = (n: Node<'Expr'>): Expr => {
    const m = matchExpr(n, src);
    switch (m.arm) {
      case 'number': {
        const t = text(m.number);
        if (!/^\d+$/.test(t)) fail(n, 'an int literal is decimal digits');
        return { k: 'int', v: Number(t) };
      }
      case 'true_': return { k: 'bool', v: true };
      case 'false_': return { k: 'bool', v: false };
      case 'ident': {
        const name = text(m.ident);
        const flag = whenLocals.get(name);
        if (flag !== undefined && !flagsOn.includes(flag)) fail(n, `${name} exists only where $.${flag} holds: use it inside \`if ($.${flag})\``);
        return isField(name) ? { k: 'eng', f: name } : { k: 'var', name };
      }
      case 'paren':
        if (m.rest.length) return outside(n, 'expression', 'comma');
        return ex(m.first);
      case 'prefixOp': {
        const op = text(m.op);
        if (op === '!') return { k: 'not', e: ex(m.operand) };
        if (op === '-') { const v = ex(m.operand); if (v.k === 'int') return { k: 'int', v: -v.v }; }
        return fail(n, `prefix ${op} is outside algo-TS`);
      }
      case 'binaryOp': {
        const op = BIN[text(m.op)];
        if (!op) return fail(n, `operator ${text(m.op)} is outside algo-TS`);
        return { k: 'bin', op, a: ex(m.left), b: ex(m.right) };
      }
      case 'led_dot': {
        const f = m.alt.branch === 'ident' ? text(m.alt.ident) : '';
        if (text(m.left) === '$') return genOf(n)?.kind === 'int' ? { k: '$int', name: f } satisfies GenInt as unknown as Expr : fail(n, '$.name is an int, a flag (`if ($.flag)`) or a list (`$anyEq`)');
        if (f === 'length') return { k: 'len', e: ex(m.left) };
        if (TOK_INTS.has(f)) return { k: 'tokInt', t: ex(m.left), f: f as TokInt };
        return fail(n, `a member is .length or a token's int field (${[...TOK_INTS].join(' ')})`);
      }
      case 'led_bracket':
        if (m.exprRest.length) return outside(n, 'expression', 'comma');
        if (tables.has(text(m.left))) return { k: 'tab', t: text(m.left), i: ex(m.expr) };
        return { k: 'at', list: ex(m.left), i: ex(m.expr) };
      case 'led_paren': {
        const callee = text(m.left);
        if (callee === '$anyEq') {
          if (m.expr.length !== 2) return fail(n, '$anyEq(x, $.list)');
          const g = genOf(operand(m.expr[1]));
          if (!g || g.kind !== 'list') return fail(operand(m.expr[1]), '$anyEq takes a generation-time list $.name');
          return { k: '$anyEq', x: ex(operand(m.expr[0])), list: g.name } satisfies GenAnyEq as unknown as Expr;
        }
        if (callee === '$when') return fail(n, '$when(…) is only the initial value of a `let`');
        const cl = matchExpr(m.left, src);
        if (cl.arm === 'led_dot' && cl.alt.branch === 'ident' && text(cl.alt.ident) === 'charCodeAt' && m.expr.length === 1) return { k: 'code', s: ex(cl.left), i: ex(operand(m.expr[0])) };
        const f = sigs.get(callee);
        if (!f) return fail(m.left, `unknown function ${callee}`);
        return { k: 'call', fn: callee, args: m.expr.map((a) => ex(operand(a))) };
      }
      default:
        return outside(n, 'expression', m.arm);
    }
  };
  const call = (n: Node<'Expr'>): Expr & { k: 'call' } => {
    const e = ex(n);
    return e.k === 'call' ? e : fail(n, 'a call expected');
  };

  // The statements of a block, with the `//` comment groups between them.
  const block = (b: Node<'Block'>): Stmt[] => {
    const out: Stmt[] = [];
    let prev = b.offset + 1;
    const comments = (to: number) => {
      for (const g of commentGroups(prev, to)) {
        const c: Stmt = { k: 'comment', text: g.lines.join('\n') };
        at.set(c, pos(g.start));
        out.push(c);
      }
    };
    for (const s of matchBlock(b, src).stmt) {
      comments(s.offset);
      out.push(...stmt(s));
      prev = s.end;
    }
    comments(b.end - 1);
    return out;
  };
  // A statement as a body (an if's branch, a loop's body): a block's statements, or the one.
  const body = (s: Node<'Stmt'>): Stmt[] => {
    const m = matchStmt(s, src);
    return m.arm === 'block' ? block(m.block) : stmt(s);
  };
  const stmt = (s: Node<'Stmt'>): Stmt[] => {
    const r = stmt1(s);
    if (r !== null) at.set(r, pos(s.offset));
    return r === null ? [] : [r];
  };
  const stmt1 = (s: Node<'Stmt'>): Stmt | null => {
    const m = matchStmt(s, src);
    switch (m.arm) {
      case 'variable': {
        if (m.kind !== 'let') return fail(s, 'a local is `let`');
        if (m.bindingRest.length) return fail(s, 'one binding per let');
        const b = matchBinding(m.binding, src);
        if (!b.value) return fail(s, 'a let has an initial value');
        if (b.name.branch === 'bindingPattern') {
          if (b.type) return fail(s, 'a destructuring let takes its types from the call');
          const p = matchBindingPattern(b.name.bindingPattern, src);
          if (p.arm !== 'array' || !p.element) return outside(s, 'binding pattern', p.arm);
          const names = [p.element, ...p.elementRest].map((el) => {
            const a = matchArrayBindingElement(el, src);
            if (a.arm !== 'bindingElement') return outside(el, 'binding element', a.arm);
            const be = matchBindingElement(a.bindingElement, src);
            if (be.name.branch !== 'ident' || be.value) return fail(el, 'a destructured name is a plain identifier');
            return local(be.name.ident);
          });
          return { k: 'letCall', names, call: call(b.value) };
        }
        if (!b.type) return fail(s, 'a let needs a type');
        const name = local(b.name.ident);
        const v = matchExpr(b.value, src);
        if (v.arm === 'led_paren' && text(v.left) === '$when') {
          const flag = v.expr.length === 2 ? flagOf(operand(v.expr[0])) : undefined;
          if (!flag) return fail(b.value, '$when($.flag, init)');
          const l: Stmt = { k: 'let', name, ty: ty(b.type), init: ex(operand(v.expr[1])) };
          at.set(l, pos(s.offset));
          whenLocals.set(name, flag);
          return { k: '$if', flag, then: [l] } satisfies GenIf as unknown as Stmt;
        }
        return { k: 'let', name, ty: ty(b.type), init: ex(b.value) };
      }
      case 'if_': {
        if (m.conditionRest.length) return outside(s, 'expression', 'comma');
        const flag = flagOf(m.condition);
        if (flag !== undefined) {
          flagsOn.push(flag);
          const then = body(m.consequence);
          flagsOn.pop();
          const g: GenIf = { k: '$if', flag, then };
          if (m.alternative) g.else = body(m.alternative);
          return g as unknown as Stmt;
        }
        const r: Stmt = { k: 'if', c: ex(m.condition), then: body(m.consequence) };
        if (m.alternative) r.else = body(m.alternative);
        return r;
      }
      case 'while_':
        if (m.conditionRest.length) return outside(s, 'expression', 'comma');
        return { k: 'while', c: ex(m.condition), body: body(m.body) };
      case 'return_':
        if (m.argumentRest.length) return outside(s, 'expression', 'comma');
        if (!m.argument) return { k: 'return', es: [] };
        {
          const a = matchExpr(m.argument, src);
          if (a.arm === 'array') return { k: 'return', es: (a.element ? [a.element, ...a.elementRest] : []).map((e) => ex(operand(e))) };
          return { k: 'return', es: [ex(m.argument)] };
        }
      case 'expr': {
        if (m.rest.length) return outside(s, 'expression', 'comma');
        const e = matchExpr(m.first, src);
        if (e.arm === 'binaryOp' && text(e.op) === '=') {
          const lhs = matchExpr(e.left, src);
          if (lhs.arm === 'led_bracket' && !lhs.exprRest.length && listField(lhs.left)) return { k: 'setAt', list: text(lhs.left), i: ex(lhs.expr), e: ex(e.right), eng: true };
          if (lhs.arm === 'led_dot' && lhs.alt.branch === 'ident' && text(lhs.alt.ident) === 'length' && listField(lhs.left)) return { k: 'truncate', list: text(lhs.left), n: ex(e.right), eng: true };
          if (lhs.arm !== 'ident') return fail(e.left, 'an assignment target is a local, an engine field, or an element or the length of a list field');
          const name = text(lhs.ident);
          return isField(name) ? { k: 'setEng', f: name, e: ex(e.right) } : { k: 'set', name, e: ex(e.right) };
        }
        if (e.arm === 'led_paren') {
          const c = matchExpr(e.left, src), l = c.arm === 'led_dot' && c.alt.branch === 'ident' && text(c.alt.ident) === 'push' ? listField(c.left) : undefined;
          if (l !== undefined) {
            const [first, ...more] = e.expr.map((a) => ex(operand(a)));
            if (!first) return fail(m.first, 'push takes a value');
            return { k: 'push', list: l, e: first, ...(more.length ? { more } : {}), eng: true };
          }
        }
        return { k: 'run', call: call(m.first) };
      }
      case 'empty': return null;
      default:
        return outside(s, 'statement', m.arm);
    }
  };

  for (const { fn, block: b } of bodies) {
    whenLocals = new Map();
    fn.body = block(b);
  }

  // Every `//` comment was consumed (a doc or a comment statement): one anywhere else is not printed.
  let prev = 0;
  const gaps: [number, number][] = [];
  for (const tok of parser.tokenize(src)) { gaps.push([prev, tok.offset]); prev = tok.offset + tok.text.length; }
  gaps.push([prev, src.length]);
  for (const [a, b] of gaps) {
    let i = src.indexOf('//', a);
    while (i >= 0 && i < b) {
      if (!consumed.has(i) && !insideBlockComment(src, a, i)) fail({ offset: i, end: i + 2 }, 'this `//` comment is not printed anywhere (a printed comment stands between statements; a note is /* … */)');
      const eol = src.indexOf('\n', i);
      i = eol < 0 ? -1 : src.indexOf('//', eol);
    }
  }
  return { file, gen, fields, fns, at };
}

// Whether offset i of src (inside the trivia gap starting at `from`) is inside a `/* */` comment.
function insideBlockComment(src: string, from: number, i: number): boolean {
  let open = false;
  for (let j = from; j < i; j++) {
    if (!open && src.startsWith('/*', j)) { open = true; j++; } else if (open && src.startsWith('*/', j)) { open = false; j++; } else if (!open && src.startsWith('//', j)) { const e = src.indexOf('\n', j); j = e < 0 ? i : e; }
  }
  return open;
}

// ── the generated module ──
const q = (s: string): string => JSON.stringify(s);
const key = (k: string): string => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : q(k));

export function compileAlgoTs(t: Template): string {
  const out: string[] = [];
  // The `$` members and the renamable names one function's printed code reads.
  let used: Set<string>;
  const names = new Set(t.fns.map((f) => f.name));
  const fns = new Set<unknown>(t.fns);
  const name = (n: string): string => (names.has(n) ? `r.${n} ?? ${q(n)}` : q(n));

  // A template value as code: algo-ir nodes as object literals, generation-time nodes as code over
  // `$`, a recorded node wrapped in `at(line, col, …)`.
  const val = (v: unknown, ind: string): string => {
    if (Array.isArray(v)) return list(v, ind);
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    const o = v as Record<string, unknown>;
    if (o.k === '$int') { used.add(o.name as string); return `{ k: "int", v: $.${o.name as string} }`; }
    if (o.k === '$anyEq') { used.add(o.list as string); return `anyEq(${val(o.x, ind)}, $.${o.list as string})`; }
    const fields = Object.entries(o).filter(([, x]) => x !== undefined).map(([k, x]) =>
      `${key(k)}: ${(k === 'fn' && o.k === 'call') || (k === 'name' && fns.has(v)) ? name(x as string) : val(x, ind)}`);
    const lit = `{ ${fields.join(', ')} }`;
    const p = t.at.get(v);
    return p ? `at(${p[0]}, ${p[1]}, ${lit})` : lit;
  };
  // A list; one whose items are statements is printed one per line, a `$if` spread into it.
  const list = (xs: unknown[], ind: string): string => {
    if (xs.length === 0) return '[]';
    const isStmts = xs.some((x) => x !== null && typeof x === 'object' && (t.at.has(x) || (x as { k?: string }).k === '$if'));
    if (!isStmts) return `[${xs.map((x) => val(x, ind)).join(', ')}]`;
    const ind2 = ind + '  ';
    const item = (x: unknown): string => {
      const o = x as { k: string; flag?: string; then?: unknown[]; else?: unknown[] };
      if (o.k !== '$if') return val(x, ind2);
      used.add(o.flag!);
      return `...($.${o.flag} ? ${list(o.then!, ind2)} : ${o.else ? list(o.else, ind2) : '[]'})`;
    };
    return `[\n${xs.map((x) => `${ind2}${item(x)},`).join('\n')}\n${ind}]`;
  };

  const rel = t.file;
  out.push(`// GENERATED by src/algo-ts.ts (npm run gen) from ${rel}: do not edit.`);
  out.push(`import type { ${t.fields.length ? 'EngineField, ' : ''}Fn } from './algo-ir.ts';`);
  const runtimeAt = out.push('') - 1; // the runtime import, written once the functions are (anyEq only when one uses it)
  // (only the prelude types the Gen type spells: an unused import fails tsc)
  const genTys = ['int', 'bool'].filter((ty) => t.gen.some((g) => new RegExp(`\\b${ty}\\b`).test(g.tyText)));
  if (genTys.length) out.push(`import type { ${genTys.join(', ')} } from './algo-ts-prelude.ts';`);
  out.push('');
  if (t.gen.length) out.push(`export type Gen = { ${t.gen.map((g) => `${g.name}: ${g.tyText}`).join('; ')} };`);
  out.push(`const at = authoredIn(${q(rel)});`);
  if (t.fields.length) out.push('', '// The engine fields the methods read and write (`declare let`).', `export const ENGINE_FIELDS: EngineField[] = ${val(t.fields, '')};`);
  for (const f of t.fns) {
    used = new Set();
    const body = val(f, '  ');
    const ps = [...(used.size ? [`$: Pick<Gen, ${[...used].map(q).join(' | ')}>`] : []), 'r: Rename = {}'];
    out.push('', `export function ${f.name}(${ps.join(', ')}): Fn {`, `  return ${body};`, '}');
  }
  out[runtimeAt] = `import { ${out.some((l) => l.includes('anyEq(')) ? 'anyEq, ' : ''}authoredIn, type Rename } from './algo-ts-runtime.ts';`;
  return out.join('\n') + '\n';
}

// `node src/algo-ts.ts`: (re)write every generated module whose source changed it.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dir = join(root, 'src', 'ir');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.algo.ts')).sort()) {
    const file = join(dir, f), outFile = file.replace(/\.algo\.ts$/, '.algo.gen.ts');
    const rel = relative(root, file);
    let code: string;
    try {
      code = compileAlgoTs(readAlgoTs(readFileSync(file, 'utf8'), rel));
    } catch (e) {
      // An author's error names the source place; any other is the reader meeting a CST it does not
      // know: typescript.ts changed shape under it, and `npx tsc --noEmit` names the reader's line.
      console.error(e instanceof AlgoTsError ? `✗ ${e.message}` : `✗ ${rel}: the algo-TS reader failed (did typescript.ts's CST shape change? \`npx tsc --noEmit\` names the line of src/algo-ts.ts that no longer fits): ${(e as Error).stack}`);
      process.exit(1);
    }
    let old = '';
    try { old = readFileSync(outFile, 'utf8'); } catch { /* new */ }
    if (old !== code) writeFileSync(outFile, code);
    console.log(`→ Generated ${relative(root, outFile)}`);
  }
}
