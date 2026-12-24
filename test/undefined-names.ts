// Gate: a TypeScript parser uses no name it does not declare. Such a name does not stop the module from loading: the call throws a
// ReferenceError when a text reaches it (an open document of a small language with regular expressions did, at a character no token begins with).
// Go's and Rust's compilers refuse such a module; a TypeScript one tells its reader's compiler to check nothing in it, and test/emit-standalone.ts
// type-checks a few grammars.
//
// Every grammar of test/portable-cases.ts is emitted plain, with total parsing and in the checked form; each has its documents.
//
//   node test/undefined-names.ts [--grammars=a,b]
//
// undefinedNames(source) is the check of one emitted module, for another run to ask.
import { stripTypeScriptTypes } from 'node:module';
import { parse, type Node } from 'acorn';
import { relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import type { Grammar } from '../src/grammar/types.ts';
import { split } from '../src/targets/js-unreferenced.ts';
import { emitParser, type EmitOptions } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { ROOT } from './gate-deps.ts';
import { CASES } from './portable-cases.ts';

type N = Node & Record<string, any>;
/** What a statement standing alone declares at its top level, and the names it uses without declaring them where they are used. */
function namesOf(text: string): { declares: string[]; uses: string[] } {
  const declares = new Set<string>(), uses = new Set<string>();
  const ast = parse(stripTypeScriptTypes(text), { ecmaVersion: 'latest', sourceType: 'module', allowUndeclaredExports: true } as any) as N;
  type Scope = { names: Set<string>; fn: boolean; up: Scope | null };
  const top: Scope = { names: declares, fn: true, up: null };
  const use = (name: string, s: Scope | null): void => { for (; s; s = s.up) if (s.names.has(name)) return; uses.add(name); };
  // the names of a binding pattern
  const bind = (p: N | null, to: Set<string>): void => {
    if (!p) return;
    if (p.type === 'Identifier') to.add(p.name);
    else if (p.type === 'ObjectPattern') for (const q of p.properties) bind(q.type === 'RestElement' ? q.argument : q.value, to);
    else if (p.type === 'ArrayPattern') for (const q of p.elements) bind(q, to);
    else if (p.type === 'AssignmentPattern') bind(p.left, to);
    else if (p.type === 'RestElement') bind(p.argument, to);
  };
  const kids = (n: N, f: (c: N) => void): void => { for (const k in n) { const v = n[k]; if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') f(c); } else if (v && typeof v.type === 'string') f(v); } };
  // what is declared in a scope is known before its text is walked: a `let` in its block, a `var` in its function
  const hoist = (n: N, s: Scope, own: boolean): void => {
    if (n.type === 'VariableDeclaration') { if (own || n.kind === 'var') for (const d of n.declarations) bind(d.id, s.names); }
    else if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') { if (own && n.id) s.names.add(n.id.name); return; }
    else if (n.type === 'ExportNamedDeclaration' || n.type === 'ExportDefaultDeclaration') { if (n.declaration) hoist(n.declaration, s, own); return; }
    if (/^(?:Function|ArrowFunction|Class|MethodDefinition)/.test(n.type)) return;
    kids(n, (c) => hoist(c, s, false));
  };
  const scope = (nodes: N[], s: Scope): void => { for (const c of nodes) hoist(c, s, true); };
  const walk = (n: N, s: Scope): void => {
    switch (n.type) {
      case 'Identifier': use(n.name, s); return;
      case 'MemberExpression': walk(n.object, s); if (n.computed) walk(n.property, s); return;
      case 'Property': case 'PropertyDefinition': case 'MethodDefinition': if (n.computed) walk(n.key, s); if (n.value) walk(n.value, s); return;
      case 'LabeledStatement': walk(n.body, s); return;
      case 'BreakStatement': case 'ContinueStatement': return;
      case 'ExportNamedDeclaration': if (n.declaration) walk(n.declaration, s); else for (const x of n.specifiers) walk(x.local, s); return;
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
        const f: Scope = { names: new Set(n.type === 'ArrowFunctionExpression' ? [] : ['arguments', ...(n.id ? [n.id.name] : [])]), fn: true, up: s };
        for (const p of n.params) bind(p, f.names);
        if (n.body.type === 'BlockStatement') scope(n.body.body, f);
        for (const p of n.params) walk(p, f);
        if (n.body.type === 'BlockStatement') for (const c of n.body.body) walk(c, f); else walk(n.body, f);
        return;
      }
      case 'BlockStatement': case 'StaticBlock': { const b: Scope = { names: new Set(), fn: false, up: s }; scope(n.body, b); for (const c of n.body) walk(c, b); return; }
      case 'SwitchStatement': { walk(n.discriminant, s); const b: Scope = { names: new Set(), fn: false, up: s }; for (const c of n.cases) scope(c.consequent, b); for (const c of n.cases) kids(c, (x) => walk(x, b)); return; }
      case 'ForStatement': case 'ForOfStatement': case 'ForInStatement': { const b: Scope = { names: new Set(), fn: false, up: s }; for (const h of [n.init, n.left]) if (h) hoist(h, b, true); kids(n, (c) => walk(c, b)); return; }
      case 'CatchClause': { const b: Scope = { names: new Set(), fn: false, up: s }; bind(n.param, b.names); if (n.param) walk(n.param, b); walk(n.body, b); return; }
      default: kids(n, (c) => walk(c, s));
    }
  };
  scope(ast.body, top);
  for (const c of ast.body) walk(c, top);
  return { declares: [...declares], uses: [...uses] };
}
// What the language itself defines: a fresh context has nothing of Node's.
const LANGUAGE = new Set(runInNewContext('Object.getOwnPropertyNames(globalThis)') as string[]);
// Most of a module's statements are another module's, word for word: each is read once.
const read = new Map<string, ReturnType<typeof namesOf>>();
/** The names an emitted TypeScript module uses and neither declares nor finds in JavaScript: a use of one throws when it is reached. */
export function undefinedNames(src: string): string[] {
  const all = split(src).map(({ text }) => { let r = read.get(text); if (r === undefined) read.set(text, r = namesOf(text)); return r; });
  const known = new Set(all.flatMap((r) => r.declares));
  return [...new Set(all.flatMap((r) => r.uses))].filter((n) => !known.has(n) && !LANGUAGE.has(n));
}

const FORMS: [string, EmitOptions][] = [['plain', {}], ['total parsing', { recovery: true }], ['checked', { recovery: 'verify' }]];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const only = process.argv.find((a) => a.startsWith('--grammars='))?.slice(11).split(',');
  let failed = 0, modules = 0, ms = 0;
  const ask = (name: string, form: string, src: string): void => {
    const t = performance.now(), bad = undefinedNames(src);
    ms += performance.now() - t; modules++;
    if (bad.length) { failed++; console.log(`  ✗ ${name}, ${form}: the TypeScript parser uses ${bad.join(', ')} and does not define ${bad.length > 1 ? 'them' : 'it'}`); }
  };
  for (const c of CASES.filter((c, i) => (!only || only.includes(c.grammar)) && CASES.findIndex((d) => d.grammar === c.grammar) === i)) {
    const m = await import(c.path), g: Grammar = c.parts ? m.textDialect(c.parts) : m.default;
    for (const [form, opts] of FORMS) {
      if (g.assignTargets && opts.recovery) continue;   // (no total parsing yet: emitParser refuses it)
      ask(c.grammar, form, cachedEmit(relative(ROOT, fileURLToPath(new URL(c.path, import.meta.url))), tsTarget.name, opts, () => emitParser(g, tsTarget, opts), c.parts ?? null));
    }
  }
  console.log(`${failed ? '✗' : '✓'} undefined-names: ${modules} TypeScript parsers, ${failed} with a name they do not define (read in ${(ms / 1000).toFixed(1)} s)`);
  if (failed) process.exit(1);
}
