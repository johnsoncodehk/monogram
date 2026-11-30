// Prototype (study/algo-source, NOT for landing): "algo-TS", a restricted TypeScript source form for
// algo-ir. `toSource` prints Fn[] (+ records) as algo-TS; `fromSource` reads algo-TS with MONOGRAM'S
// OWN TypeScript grammar (the interpreter) and maps the CST to algo-ir.
import type { Expr, Fn, Param, RecordDecl, Stmt, Ty, BinOp } from '../src/ir/algo-ir.ts';

// ───────────────────────────── printer: algo-ir -> algo-TS ─────────────────────────────
const OPS: Record<BinOp, [string, number]> = {
  or: ['||', 1], and: ['&&', 2], eq: ['===', 3], ne: ['!==', 3], lt: ['<', 4], le: ['<=', 4], gt: ['>', 4], ge: ['>=', 4],
  shl: ['<<', 5], shr: ['>>', 5], add: ['+', 6], sub: ['-', 6],
};
const q = (s: string): string => JSON.stringify(s);
const tyS = (t: Ty, ref?: boolean): string => (ref ? `Ref<${t}>` : t);
const retS = (r: Ty[]): string => (r.length === 0 ? 'void' : r.length === 1 ? r[0] : `[${r.join(', ')}]`);
const keyS = (k: string): string => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : q(k));

export function exprS(e: Expr, ctx = 0): string {
  const I = (name: string, ...a: string[]) => `$${name}(${a.join(', ')})`;
  const X = (x: Expr) => exprS(x);
  const P = (x: Expr) => exprS(x, 9);  // operand of a postfix / member
  switch (e.k) {
    case 'int': return e.v < 0 && ctx >= 7 ? `(${e.v})` : String(e.v);
    case 'bool': return String(e.v);
    case 'str': return q(e.v);
    case 'var': return e.name;
    case 'bin': {
      const [op, p] = OPS[e.op];
      const s = `${exprS(e.a, p)} ${op} ${exprS(e.b, p + 1)}`;
      return ctx > p ? `(${s})` : s;
    }
    case 'not': return `!${exprS(e.e, 7)}`;
    case 'len': return `${P(e.e)}.length`;
    case 'at': return `${P(e.list)}[${X(e.i)}]`;
    case 'metaInt': case 'metaFlag': return `${P(e.m)}.${e.f}`;
    case 'tokInt': return `${P(e.t)}.${e.f}`;
    case 'tokNl': return `${P(e.t)}.nl`;
    case 'editInt': return `${P(e.e)}.${e.f}`;
    case 'editText': return `${P(e.e)}.text`;
    case 'field': return `${P(e.e)}.${e.f}`;
    case 'call': return `${e.fn}(${e.args.map(X).join(', ')})`;
    case 'metaText': return I('metaText', X(e.text), X(e.m));
    case 'mkRec': return I('mkRec', q(e.rec), `{ ${Object.entries(e.fields).map(([k, v]) => `${keyS(k)}: ${X(v)}`).join(', ')} }`);
    case 'none': return I('none', q(e.rec));
    case 'some': return I('some', X(e.e));
    case 'isSome': return I('isSome', X(e.e));
    case 'unwrap': return I('unwrap', X(e.e));
    case 'substr': return I('substr', X(e.s), X(e.a), X(e.b));
    case 'lidOf': return I('lidOf', X(e.s));
    case 'mkMeta': { const { k: _k, ...f } = e; return I('mkMeta', `{ ${Object.entries(f).map(([k, v]) => `${k}: ${X(v as Expr)}`).join(', ')} }`); }
    case 'shiftMeta': return I('shiftMeta', X(e.m), X(e.delta));
    case 'metaEq': return I('metaEq', X(e.a), X(e.b));
    case 'splice': return I('splice', X(e.s), X(e.a), X(e.b), X(e.ins));
    case 'own': return I('own', X(e.e));
    case 'newList': return I('newList', q(e.ty), ...(e.cap ? [X(e.cap)] : []));
    case 'falses': return I('falses', X(e.n));
    case 'prefix': return I('prefix', X(e.list), X(e.n), X(e.estimate));
    case 'code': return I('code', X(e.s), X(e.i));
    case 'hasAt': return I('hasAt', X(e.s), X(e.i), q(e.lit));
    case 'litLen': return I('litLen', q(e.lit));
    case 'inSet': return I('inSet', q(e.set), X(e.c));
    case 'runEnd': return I('runEnd', q(e.set), X(e.s), X(e.i));
    case 'find': return I('find', X(e.s), X(e.i), q(e.lit));
    case 'findAny': return I('findAny', X(e.s), X(e.i), `[${e.stops.join(', ')}]`);
    case 'cat': return I('cat', ...e.parts.map(X));
    case 'tab': return I('tab', q(e.t), X(e.i));
    case 'vConst': return I('vConst', e.v === null ? 'null' : typeof e.v === 'string' ? q(e.v) : String(e.v));
    case 'vAbsent': return I('vAbsent');
    case 'vText': return I('vText', X(e.e));
    case 'mkNode': return I('mkNode', X(e.kind), `[${e.kinds.map(q).join(', ')}]`, `{ ${e.fields.map((f) => `${q(f.name)}: ${X(f.e)}`).join(', ')} }`, X(e.start), X(e.end));
    case 'mkRecord': return I('mkRecord', `{ ${e.fields.map((f) => `${q(f.name)}: ${X(f.e)}`).join(', ')} }`);
    case 'vList': return I('vList', X(e.e));
    case 'vNewList': return I('vNewList');
    case 'vItems': return I('vItems', X(e.e));
    case 'vIs': return I('vIs', X(e.e), e.v === null ? 'null' : typeof e.v === 'string' ? q(e.v) : String(e.v));
    case 'vPresent': return I('vPresent', X(e.e));
    case 'vNeed': return I('vNeed', X(e.e));
    case 'vMissing': return I('vMissing', q(e.where), q(e.why));
  }
}

function stmtS(s: Stmt, ind: string, prevComment: boolean): string[] {
  const B = (b: Stmt[]) => blockS(b, ind + '  ');
  const X = (e: Expr) => exprS(e);
  const pat = (ns: string[]) => `[${ns.map((n) => (n === '_' ? '' : n)).join(', ')}${ns[ns.length - 1] === '_' ? ',' : ''}]`;
  switch (s.k) {
    case 'comment': return [...(prevComment ? [''] : []), ...s.text.split('\n').map((l) => `${ind}//${l === '' ? '' : ' ' + l}`)];
    case 'let': return [`${ind}let ${s.name}: ${s.ty} = ${X(s.init)};`];
    case 'set': return [`${ind}${s.name} = ${X(s.e)};`];
    case 'setAt': return [`${ind}${s.list}[${X(s.i)}] = ${X(s.e)};`];
    case 'push': return [`${ind}${s.list}.push(${X(s.e)});`];
    case 'vPush': return [`${ind}$vPush(${s.list}, ${X(s.e)});`];
    case 'extend': return [`${ind}$extend(${s.list}, ${X(s.from)});`];
    case 'setField': return [`${ind}${s.name}.${s.f} = ${X(s.e)};`];
    case 'run': return [`${ind}${X(s.call)};`];
    case 'if': {
      const out = [`${ind}if (${X(s.c)}) {`, ...B(s.then)];
      if (s.else) out.push(`${ind}} else {`, ...B(s.else));
      return [...out, `${ind}}`];
    }
    case 'while': return [`${ind}while (${X(s.c)}) {`, ...B(s.body), `${ind}}`];
    case 'for': return [`${ind}for (let ${s.v} = ${X(s.from)}; ${s.v} < ${X(s.to)}; ${s.v}++) {`, ...B(s.body), `${ind}}`];
    case 'forEach': return [`${ind}for (const ${s.v} of ${X(s.list)}) {`, ...B(s.body), `${ind}}`];
    case 'break': return [`${ind}break;`];
    case 'return': return [`${ind}return${s.es.length === 0 ? '' : s.es.length === 1 ? ' ' + X(s.es[0]) : ` [${s.es.map(X).join(', ')}]`};`];
    case 'letCall': return [`${ind}let ${pat(s.names)} = ${X(s.call)};`];
    case 'setCall': return [`${ind}${pat(s.names)} = ${X(s.call)};`];
    case 'lexStep': return [`${ind}$lexStep(${X(s.text)}, ${s.pos}, ${s.out}, ${s.err}, [${s.state.join(', ')}]${s.total ? ', true' : ''});`];
    case 'lexAll': return [`${ind}let [${s.out}, ${s.err}] = $lexAll(${X(s.text)}${s.total ? ', true' : ''});`];
    case 'switch': return [`${ind}switch (${X(s.on)}) {`, ...s.cases.flatMap((c) => [`${ind}  case ${q(c.v)}: {`, ...blockS(c.body, ind + '    '), `${ind}  }`]), `${ind}  default: {`, ...blockS(s.else, ind + '    '), `${ind}  }`, `${ind}}`];
  }
}
function blockS(b: Stmt[], ind: string): string[] {
  return b.flatMap((s, i) => stmtS(s, ind, i > 0 && b[i - 1].k === 'comment' && s.k === 'comment'));
}

export function fnS(f: Fn): string {
  const tags = (['inline', 'cold', 'method', 'reads'] as const).filter((t) => f[t] === true).map((t) => `@${t}`);
  const doc = [...(f.doc === '' ? [] : f.doc.split('\n')), ...(tags.length ? [tags.join(' ')] : [])].map((l) => `//${l === '' ? '' : ' ' + l}`);
  const params = f.params.map((p) => `${p.name}: ${tyS(p.ty, p.ref)}`).join(', ');
  const head = `${f.extern ? 'declare ' : ''}function ${f.name}(${params}): ${retS(f.ret)}`;
  return [...doc, f.extern ? `${head};` : `${head} {`, ...(f.extern ? [] : [...blockS(f.body, '  '), '}'])].join('\n');
}
export function toSource(fns: Fn[], records: RecordDecl[] = []): string {
  const recs = records.map((r) => `interface rec_${r.name} { ${r.fields.map((f) => `${f.name}: ${f.ty};`).join(' ')} }`);
  return [...recs, ...fns.map(fnS)].join('\n\n') + '\n';
}

// ───────────────────────────── reader: algo-TS -> algo-ir ─────────────────────────────
type Node = { rule: string; children: Child[]; offset: number; end: number };
type Leaf = { tokenType: string; offset: number; end: number };
type Child = Node | Leaf;
const isNode = (c: Child): c is Node => 'rule' in c;

let parser: { parse(src: string): Node } | null = null;
export let parserSetupMs = 0;
async function getParser(wt: string) {
  if (!parser) {
    const t0 = performance.now();
    const { createParser } = await import(`${wt}/src/interpreter/interpreter.ts`);
    parser = createParser((await import(`${wt}/typescript.ts`)).default);
    parserSetupMs = performance.now() - t0;
  }
  return parser!;
}

// Generation-time inputs of an authored source: `$.<name>` constants (numbers, booleans) and
// bare UPPER_CASE constants; an `if` on a generation-time boolean is resolved while reading.
export interface GenEnv { consts?: Record<string, number | boolean>; lists?: Record<string, number[]>; rename?: Record<string, string> }

export class AlgoSrcError extends Error {}

export async function fromSource(src: string, wt: string, gen: GenEnv = {}, file = '<algo>'): Promise<{ fns: Fn[]; records: RecordDecl[]; fields: { name: string; ty: Ty }[] }> {
  await getParser(wt);
  return readSource(src, gen, file);
}
export { getParser };
// Synchronous once the parser is loaded (getParser).
export function readSource(src: string, gen: GenEnv = {}, file = '<algo>'): { fns: Fn[]; records: RecordDecl[]; fields: { name: string; ty: Ty }[] } {
  const cst = parser!.parse(src);
  const errs = (cst as unknown as { errors?: { offset: number; message: string }[] }).errors;
  const lineOf = (off: number) => src.slice(0, off).split('\n').length;
  if (errs?.length) throw new AlgoSrcError(`${file}:${lineOf(errs[0].offset)}: syntax: ${errs[0].message}`);
  const text = (c: Child) => src.slice(c.offset, c.end);
  const fail = (c: Child, msg: string): never => { throw new AlgoSrcError(`${file}:${lineOf(c.offset)}: ${msg}: \`${text(c).slice(0, 60)}\``); };
  const nodes = (n: Node, rule?: string) => n.children.filter((c): c is Node => isNode(c) && (!rule || c.rule === rule));
  const leaf = (n: Node, i: number) => n.children[i] && !isNode(n.children[i]) ? text(n.children[i]) : undefined;
  // `//` comment lines in src[a, b) as groups (a blank line ends a group).
  const commentGroups = (a: number, b: number): string[][] => {
    const groups: string[][] = [];
    let cur: string[] | null = null;
    for (const raw of src.slice(a, b).split('\n')) {
      const l = raw.trim();
      if (l.startsWith('//')) { const t = l.slice(2); (cur ??= (groups.push([]), groups[groups.length - 1])).push(t.startsWith(' ') ? t.slice(1) : t); }
      else if (l === '') cur = null;
    }
    return groups;
  };

  const records: RecordDecl[] = [];
  const sigs = new Map<string, Fn>();
  const decls: { fn: Fn; body?: Node }[] = [];
  const fields: { name: string; ty: Ty }[] = [];
  const macros = new Map<string, { fn: Fn; ret: Node }>();
  let subst = new Map<string, Expr>();
  let prevEnd = 0;
  for (const d of cst.children) {
    if (!isNode(d)) continue;
    const kw = leaf(d, 0);
    if (kw === 'interface') {
      const name = text(d.children[1]);
      if (!name.startsWith('rec_')) fail(d, 'a record interface is named rec_<Name>');
      const members = d.children.filter(isNode).flatMap((m) => m.rule === 'TypeMember' || m.rule === 'ObjectType' ? [m] : []);
      // field list read from text: `f: ty;` pairs (the prototype keeps it simple)
      const body = text(d).slice(text(d).indexOf('{') + 1, text(d).lastIndexOf('}'));
      void members;
      records.push({ name: name.slice(4), fields: body.split(';').map((x) => x.trim()).filter(Boolean).map((x) => { const [f, t] = x.split(':').map((y) => y.trim()); return { name: f, ty: t as 'int' }; }) });
    } else if (kw === 'class') {
      // An engine: its fields (`name: ty;`) and its methods (every member with a body is a method).
      let prev = d.children[2]?.offset ?? d.offset;
      for (const m of nodes(d, 'ClassMember')) {
        const name = text(nodes(m, 'MemberName')[0]);
        const blk = nodes(m, 'Block')[0];
        if (!blk) { fields.push({ name, ty: text(nodes(m, 'Type')[0]).trim() as Ty }); prev = m.end; continue; }
        decls.push({ fn: header(m, name, prev, false, true), body: blk });
        prev = m.end;
      }
    } else if (kw === 'function' || kw === 'declare') {
      const extern = kw === 'declare';
      const name0 = text(d.children.find((c) => !isNode(c) && c.tokenType === 'Ident')!), name = gen.rename?.[name0] ?? name0;
      decls.push({ fn: header(d, name, prevEnd, extern, false), body: nodes(d, 'Block')[0] });
    } else fail(d, 'only `interface rec_X`, `class`, `function` and `declare function` are algo-TS declarations');
    prevEnd = d.end;
  }
  function header(d: Node, name: string, from: number, extern: boolean, method: boolean): Fn {
      const lines = commentGroups(from, d.offset).flat();
      const tagLine = lines.length && /^(@\w+\s*)+$/.test(lines[lines.length - 1]) ? lines.pop()! : '';
      const tags = new Set(tagLine.split(/\s+/).filter(Boolean).map((t) => t.slice(1)));
      const params: Param[] = nodes(d, 'Param').map((p) => {
        const ty = nodes(p, 'Type')[0];
        if (!ty) fail(p, 'a parameter needs a type');
        const tt = text(ty).replace(/\s+/g, '');
        const m = /^Ref<(.+)>$/.exec(tt);
        return m ? { name: text(p.children[0]), ty: m[1] as Ty, ref: true } : { name: text(p.children[0]), ty: tt as Ty };
      });
      const rt = nodes(d, 'Type').at(-1);
      if (!rt) fail(d, 'a function needs a return type');
      const rts = text(rt!).replace(/\s+/g, '');
      const ret = (rts === 'void' ? [] : rts.startsWith('[') ? rts.slice(1, -1).split(',') : [rts]) as Ty[];
      const fn: Fn = { name, doc: lines.join('\n'), params, ret, body: [] };
      for (const t of tags) {
        if (!['inline', 'cold', 'method', 'reads', 'macro'].includes(t)) fail(d, `unknown tag @${t}`);
        (fn as unknown as Record<string, boolean>)[t] = true;
      }
      if (method) fn.method = true;
      if (extern) fn.extern = true;
      sigs.set(name, fn);
      return fn;
  }

  // ── types, for the field reads that depend on the object's type ──
  let env = new Map<string, Ty>();
  const recField = (rec: string, f: string) => records.find((r) => r.name === rec)?.fields.find((x) => x.name === f)?.ty;
  const tyOf = (e: Expr): Ty | undefined => {
    switch (e.k) {
      case 'var': return env.get(e.name);
      case 'eng' as never: return fields.find((x) => x.name === (e as unknown as { f: string }).f)?.ty;
      case 'at': { const l = tyOf(e.list); return l === 'toks' ? 'tok' : l === 'metas' ? 'meta' : l === 'edits' ? 'edit' : l === 'ints' ? 'int' : l === 'bools' ? 'bool' : l === 'depths' ? 'depth' : l?.startsWith('recs_') ? `rec_${l.slice(5)}` as Ty : undefined; }
      case 'call': { const f = sigs.get(e.fn); return f && f.ret.length === 1 ? f.ret[0] : undefined; }
      case 'unwrap': { const t = tyOf(e.e); return t?.startsWith('opt_') ? `rec_${t.slice(4)}` as Ty : undefined; }
      case 'mkRec': return `rec_${e.rec}` as Ty;
      case 'field': { const t = tyOf(e.e); return t?.startsWith('rec_') ? recField(t.slice(4), e.f) : undefined; }
      case 'mkMeta': case 'shiftMeta': return 'meta';
      default: return undefined;
    }
  };
  const META_INT = ['off', 'end', 'kid', 'pd', 'fd', 'td'], META_FLAG = ['nl', 'lc', 'lb', 'hd', 'cmt', 'flw'], TOK_INT = ['off', 'end', 'kid', 'lid', 'fl'];

  const genConst = (n: Node): number | boolean | undefined => {
    const t = text(n);
    if (/^\$\.\w+$/.test(t) || (/^[A-Z][A-Z0-9_]*$/.test(t) && !env.has(t))) {
      const k = t.startsWith('$.') ? t.slice(2) : t;
      if (!(k in (gen.consts ?? {}))) fail(n, `unknown generation-time constant ${k}`);
      return gen.consts![k];
    }
    return undefined;
  };

  const strLit = (n: Child): string => {
    const t = text(n).trim();
    if (!/^"(?:[^"\\]|\\.)*"$/.test(t)) fail(n, 'a string literal in double quotes expected');
    return JSON.parse(t);
  };
  const objFields = (n: Node): [string, Node][] => {
    // { k: e, "k": e }: Expr node whose children are `{` Property... `}`
    const props = n.children.filter(isNode);
    return props.map((p) => {
      const key = p.children[0];
      const kt = text(key).trim();
      const k = kt.startsWith('"') ? strLit(key) : kt;
      const val = p.children.filter(isNode).at(-1)!;
      // a shorthand `{ kind }` is `{ kind: kind }`
      return [k, !val || val.rule === 'MemberName' ? ({ rule: 'Expr', children: [isNode(key) ? key.children[0] : key], offset: key.offset, end: key.end } as Node) : val];
    });
  };
  const args = (n: Node): Node[] => n.children.slice(1).filter(isNode);
  const BIN: Record<string, BinOp> = { '*': 'mul' as BinOp, '||': 'or', '&&': 'and', '===': 'eq', '!==': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge', '<<': 'shl', '>>': 'shr', '+': 'add', '-': 'sub' };

  const ex = (n: Node): Expr => {
    if (n.rule !== 'Expr') fail(n, `expression expected (${n.rule})`);
    const c = n.children;
    const g = genConst(n);
    if (g !== undefined) return typeof g === 'number' ? { k: 'int', v: g } : { k: 'bool', v: g };
    if (c.length === 1 && !isNode(c[0])) {
      const t = text(c[0]);
      if (c[0].tokenType === 'Number') return { k: 'int', v: Number(t) };
      if (c[0].tokenType === 'String') return { k: 'str', v: strLit(c[0]) };
      if (t === 'true' || t === 'false') return { k: 'bool', v: t === 'true' };
      if (c[0].tokenType === 'Ident') return subst.get(t) ?? { k: 'var', name: t };
      fail(n, 'not an algo-TS expression');
    }
    if (c.length === 3 && !isNode(c[0]) && text(c[0]) === '(') return ex(c[1] as Node);
    if (c.length === 2 && !isNode(c[0]) && text(c[0]) === '!') return { k: 'not', e: ex(c[1] as Node) };
    if (c.length === 2 && !isNode(c[0]) && text(c[0]) === '-' && isNode(c[1])) { const v = ex(c[1]); if (v.k === 'int') return { k: 'int', v: -v.v }; }
    if (c.length === 3 && isNode(c[0]) && !isNode(c[1]) && c[1].tokenType === '$operator' && BIN[text(c[1])]) return { k: 'bin', op: BIN[text(c[1])], a: ex(c[0]), b: ex(c[2] as Node) };
    if (c.length === 3 && isNode(c[0]) && text(c[0]) === 'this' && text(c[1]) === '.') {
      const f = text(c[2]);
      if (!fields.some((x) => x.name === f)) fail(n, `the engine has no field ${f}`);
      return { k: 'eng', f } as unknown as Expr;
    }
    if (c.length === 3 && isNode(c[0]) && text(c[1]) === '.') {
      const o = ex(c[0]), f = text(c[2]), t = tyOf(o);
      if (f === 'length') return { k: 'len', e: o };
      if (t === 'tok') { if (f === 'nl') return { k: 'tokNl', t: o }; if (TOK_INT.includes(f)) return { k: 'tokInt', t: o, f: f as 'off' }; }
      if (t === 'meta') { if (META_INT.includes(f)) return { k: 'metaInt', m: o, f: f as 'off' }; if (META_FLAG.includes(f)) return { k: 'metaFlag', m: o, f: f as 'nl' }; }
      if (t === 'edit') { if (f === 'start' || f === 'end') return { k: 'editInt', e: o, f }; if (f === 'text') return { k: 'editText', e: o }; }
      if (t?.startsWith('rec_')) { if (!recField(t.slice(4), f)) fail(n, `record ${t} has no field ${f}`); return { k: 'field', e: o, f }; }
      fail(n, `field ${f} of a value of type ${t ?? 'unknown'}`);
    }
    if (c.length === 4 && isNode(c[0]) && text(c[1]) === '[') return { k: 'at', list: ex(c[0]), i: ex(c[2] as Node) };
    if (isNode(c[0]) && !isNode(c[1]) && text(c[1]) === '(') {
      const callee0 = text(c[0]).replace(/^this\./, ''), callee = gen.rename?.[callee0] ?? callee0, as = args(n);
      if (callee === '$anyEq') {
        const x = ex(as[0]), k = text(as[1]).replace(/^\$\./, ''), xs = gen.lists?.[k];
        if (!xs) fail(as[1], `unknown generation-time list ${k}`);
        return xs!.length ? xs!.map((v): Expr => ({ k: 'bin', op: 'eq', a: x, b: { k: 'int', v } })).reduce((a, b) => ({ k: 'bin', op: 'or', a, b })) : { k: 'bool', v: false };
      }
      if (callee.startsWith('$')) return intrinsic(n, callee.slice(1), as);
      if (!/^\w+$/.test(callee)) fail(n, 'a call names a function');
      if (!sigs.has(callee)) fail(n, `unknown function ${callee}`);
      const mac = macros.get(callee);
      if (mac) {
        const argv = as.map(ex), saved = subst;
        subst = new Map(mac.fn.params.map((p, i) => [p.name, argv[i]]));
        try { return ex(mac.ret); } finally { subst = saved; }
      }
      return { k: 'call', fn: callee, args: as.map(ex) };
    }
    return fail(n, 'not an algo-TS expression');
  };
  const vlit = (a: Node): string | number | boolean | null => { const t = text(a); return t === 'null' ? null : t === 'true' ? true : t === 'false' ? false : t.startsWith('"') ? strLit(a) : Number(t); };
  const intrinsic = (n: Node, name: string, a: Node[]): Expr => {
    const E = (i: number) => ex(a[i]);
    const S = (i: number) => strLit(a[i]);
    switch (name) {
      case 'metaText': return { k: 'metaText', text: E(0), m: E(1) };
      case 'mkRec': return { k: 'mkRec', rec: S(0), fields: Object.fromEntries(objFields(a[1]).map(([k, v]) => [k, ex(v)])) };
      case 'none': return { k: 'none', rec: S(0) };
      case 'some': return { k: 'some', e: E(0) };
      case 'isSome': return { k: 'isSome', e: E(0) };
      case 'unwrap': return { k: 'unwrap', e: E(0) };
      case 'substr': return { k: 'substr', s: E(0), a: E(1), b: E(2) };
      case 'lidOf': return { k: 'lidOf', s: E(0) };
      case 'mkMeta': return { k: 'mkMeta', ...Object.fromEntries(objFields(a[0]).map(([k, v]) => [k, ex(v)])) } as Expr;
      case 'shiftMeta': return { k: 'shiftMeta', m: E(0), delta: E(1) };
      case 'metaEq': return { k: 'metaEq', a: E(0), b: E(1) };
      case 'splice': return { k: 'splice', s: E(0), a: E(1), b: E(2), ins: E(3) };
      case 'own': return { k: 'own', e: E(0) };
      case 'newList': return a.length > 1 ? { k: 'newList', ty: S(0) as 'ints', cap: E(1) } : { k: 'newList', ty: S(0) as 'ints' };
      case 'falses': return { k: 'falses', n: E(0) };
      case 'prefix': return { k: 'prefix', list: E(0), n: E(1), estimate: E(2) };
      case 'code': return { k: 'code', s: E(0), i: E(1) };
      case 'hasAt': return { k: 'hasAt', s: E(0), i: E(1), lit: S(2) };
      case 'litLen': return { k: 'litLen', lit: S(0) };
      case 'inSet': return { k: 'inSet', set: S(0), c: E(1) };
      case 'runEnd': return { k: 'runEnd', set: S(0), s: E(1), i: E(2) };
      case 'find': return { k: 'find', s: E(0), i: E(1), lit: S(2) };
      case 'findAny': return { k: 'findAny', s: E(0), i: E(1), stops: a[2].children.filter(isNode).map((x) => Number(text(x))) };
      case 'cat': return { k: 'cat', parts: a.map(ex) };
      case 'tab': return { k: 'tab', t: S(0), i: E(1) };
      case 'vConst': return { k: 'vConst', v: vlit(a[0]) };
      case 'vAbsent': return { k: 'vAbsent' };
      case 'vText': return { k: 'vText', e: E(0) };
      case 'mkNode': return { k: 'mkNode', kind: E(0), kinds: a[1].children.filter(isNode).map(strLit), fields: objFields(a[2]).map(([name, v]) => ({ name, e: ex(v) })), start: E(3), end: E(4) };
      case 'mkRecord': return { k: 'mkRecord', fields: objFields(a[0]).map(([name, v]) => ({ name, e: ex(v) })) };
      case 'vList': return { k: 'vList', e: E(0) };
      case 'vNewList': return { k: 'vNewList' };
      case 'vItems': return { k: 'vItems', e: E(0) };
      case 'vIs': return { k: 'vIs', e: E(0), v: vlit(a[1]) };
      case 'vPresent': return { k: 'vPresent', e: E(0) };
      case 'vNeed': return { k: 'vNeed', e: E(0) };
      case 'vMissing': return { k: 'vMissing', where: S(0), why: S(1) as 'unmapped' };
    }
    return fail(n, `unknown intrinsic $${name}`);
  };
  const asCall = (e: Expr, n: Node): Expr & { k: 'call' } => (e.k === 'call' ? e : fail(n, 'a call expected'));
  const patNames = (p: Node): string[] => {
    // [a, , b] (BindingPattern or Expr array): an elision is `_`; a trailing comma adds no slot
    const out: string[] = [];
    let cur: string | null = null;
    for (const c of p.children.slice(1)) {
      if (isNode(c)) { cur = text(c).trim(); continue; }
      if (text(c) === ',') { out.push(cur ?? '_'); cur = null; } else if (text(c) === ']' && cur !== null) out.push(cur);
    }
    return out;
  };
  const block = (b: Node): Stmt[] => {
    const out: Stmt[] = [];
    let prev = b.offset + 1;
    for (const s of nodes(b, 'Stmt')) {
      for (const g of commentGroups(prev, s.offset)) out.push({ k: 'comment', text: g.join('\n') });
      out.push(...stmt(s));
      prev = s.end;
    }
    for (const g of commentGroups(prev, b.end - 1)) out.push({ k: 'comment', text: g.join('\n') });
    return out;
  };
  const body = (s: Node): Stmt[] => (isNode(s.children[0]) && s.children[0].rule === 'Block' ? block(s.children[0]) : stmt(s));
  const stmt = (s: Node): Stmt[] => {
    const c = s.children, kw = leaf(s, 0);
    if (kw === 'let') {
      const b = nodes(s, 'Binding')[0];
      const init = b && nodes(b, 'Expr')[0];
      if (init && /^\$lexAll\(/.test(text(init))) {
        const names = patNames(b.children[0] as Node), as = args(init);
        env.set(names[0], 'toks'); env.set(names[1], 'opt_LexErr' as Ty);
        const st: Stmt = { k: 'lexAll', text: ex(as[0]), out: names[0], err: names[1] };
        if (as[1]) st.total = true;
        return [st];
      }
    }
    if (kw === 'let' || kw === 'const') {
      const b = nodes(s, 'Binding')[0];
      if (!b) fail(s, 'one binding per let');
      if (isNode(b.children[0]) && b.children[0].rule === 'BindingPattern') {
        const names = patNames(b.children[0]), init = nodes(b, 'Expr')[0];
        const call = ex(init);
        if (call.k === 'call') {
          const f = sigs.get(call.fn)!;
          names.forEach((nm, i) => { if (nm !== '_') env.set(nm, f.ret[i]); });
          return [{ k: 'letCall', names, call }];
        }
        return fail(s, 'a destructuring let takes a call');
      }
      const ty = nodes(b, 'Type')[0], init = nodes(b, 'Expr')[0];
      if (!ty) fail(s, 'a let needs a type');
      const name = text(b.children[0]);
      const tyS = text(ty).replace(/\s+/g, '') as Ty;
      // $lexAll is a destructuring intrinsic
      const e = ex(init);
      env.set(name, tyS);
      return [{ k: 'let', name, ty: tyS, init: e }];
    }
    if (kw === 'if') {
      const condN = c[2] as Node, g = genConst(condN);
      const stmts = c.filter(isNode).filter((x) => x.rule === 'Stmt');
      if (g !== undefined) return g ? body(stmts[0]) : stmts[1] ? body(stmts[1]) : [];
      const st: Stmt = { k: 'if', c: ex(condN), then: body(stmts[0]) };
      if (stmts[1]) st.else = body(stmts[1]);
      return [st];
    }
    if (kw === 'while') return [{ k: 'while', c: ex(c[2] as Node), body: body(c[4] as Node) }];
    if (kw === 'for') {
      const h = c[2] as Node;
      const binding = nodes(h, 'ForBinding')[0], v = text(binding.children[0]);
      if (leaf(h, 2) === 'of') {
        const list = ex(nodes(h, 'Expr')[0]);
        const lt = tyOf(list);
        env.set(v, lt === 'toks' ? 'tok' : lt === 'metas' ? 'meta' : lt === 'edits' ? 'edit' : lt?.startsWith('recs_') ? `rec_${lt.slice(5)}` as Ty : 'int');
        return [{ k: 'forEach', v, list, body: body(c[4] as Node) }];
      }
      env.set(v, 'int');
      const [cond] = nodes(h, 'Expr');
      const from = ex(nodes(binding, 'Expr')[0]);
      if (!(cond.children.length === 3 && text(cond.children[0]) === v && text(cond.children[1]) === '<')) fail(h, 'a for loop is `for (let v = a; v < b; v++)`');
      return [{ k: 'for', v, from, to: ex(cond.children[2] as Node), body: body(c[4] as Node) }];
    }
    if (kw === 'break') return [{ k: 'break' }];
    if (kw === 'return') {
      const e = nodes(s, 'Expr')[0];
      if (!e) return [{ k: 'return', es: [] }];
      if (!isNode(e.children[0]) && text(e.children[0]) === '[') return [{ k: 'return', es: e.children.filter(isNode).map(ex) }];
      return [{ k: 'return', es: [ex(e)] }];
    }
    if (kw === 'switch') {
      const on = ex(c[2] as Node);
      const cs = nodes(s, 'SwitchCase');
      const cases: { v: string; body: Stmt[] }[] = [];
      let els: Stmt[] = [];
      for (let i = 0; i < cs.length; i += 2) {
        const b = body(cs[i + 1].children[0] as Node);
        if (leaf(cs[i], 0) === 'default') els = b; else cases.push({ v: strLit(cs[i].children[1]), body: b });
      }
      return [{ k: 'switch', on, cases, else: els }];
    }
    if (isNode(c[0]) && c[0].rule === 'Block') fail(s, 'a bare block');
    const e = c[0] as Node;
    if (!isNode(e) || e.rule !== 'Expr') return fail(s, 'not an algo-TS statement');
    const ec = e.children;
    if (ec.length === 3 && !isNode(ec[1]) && text(ec[1]) === '=') {
      const lhs = ec[0] as Node, rhsN = ec[2] as Node;
      if (!isNode(lhs.children[0]) && text(lhs.children[0]) === '[') {
        const rhs = ex(rhsN);
        return [{ k: 'setCall', names: patNames(lhs), call: asCall(rhs, rhsN) }];
      }
      const rhs = ex(rhsN);
      if (lhs.children.length === 1) return [{ k: 'set', name: text(lhs), e: rhs }];
      if (lhs.children.length === 3 && text(lhs.children[0]) === 'this') return [{ k: 'setEng', f: text(lhs.children[2]), e: rhs } as unknown as Stmt];
      if (lhs.children.length === 3 && text(lhs.children[0]) === 'this') return [{ k: 'setEng', f: text(lhs.children[2]), e: rhs } as unknown as Stmt];
      if (text(lhs.children[1]) === '[') return [{ k: 'setAt', list: text(lhs.children[0]), i: ex(lhs.children[2] as Node), e: rhs }];
      if (text(lhs.children[1]) === '.') return [{ k: 'setField', name: text(lhs.children[0]), f: text(lhs.children[2]), e: rhs }];
      return fail(lhs, 'an assignment target is a local, l[i] or r.f');
    }
    if (isNode(ec[0]) && text(ec[1]) === '(') {
      const callee = text(ec[0]), as = args(e);
      if (/^\w+\.push$/.test(callee)) return [{ k: 'push', list: callee.slice(0, -5), e: ex(as[0]) }];
      if (callee === '$vPush') return [{ k: 'vPush', list: text(as[0]), e: ex(as[1]) }];
      if (callee === '$extend') return [{ k: 'extend', list: text(as[0]), from: ex(as[1]) }];
      if (callee === '$lexStep') {
        const st: Stmt = { k: 'lexStep', text: ex(as[0]), pos: text(as[1]), out: text(as[2]), err: text(as[3]), state: as[4].children.filter(isNode).map(text) };
        if (as[5]) st.total = true;
        return [st];
      }
      const call = ex(e);
      return [{ k: 'run', call: asCall(call, e) }];
    }
    return fail(s, 'not an algo-TS statement');
  };

  for (const d of decls) {
    if (!(d.fn as { macro?: boolean }).macro) continue;
    const r = d.body && nodes(d.body, 'Stmt');
    if (!r || r.length !== 1 || leaf(r[0], 0) !== 'return') fail(d.body ?? cst, 'a @macro body is one `return <expr>;`');
    macros.set(d.fn.name, { fn: d.fn, ret: nodes(r![0], 'Expr')[0] });
  }
  for (const d of decls) {
    if (macros.has(d.fn.name)) continue;
    env = new Map(d.fn.params.map((p) => [p.name, p.ty]));
    if (d.body) d.fn.body = blockWith(d.body);
  }
  function blockWith(b: Node): Stmt[] { return block(b); }
  return { fns: decls.filter((d) => !macros.has(d.fn.name)).map((d) => d.fn), records, fields };
}
