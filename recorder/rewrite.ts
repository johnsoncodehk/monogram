// rewrite.ts: an emitted TypeScript parser with every read of its inputs recorded.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const W = process.env.WT ?? new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const ts = createRequire(W + '/package.json')('tsc-oracle') as typeof import('typescript');
export type Defect = 'none' | 'fresh' | 'extent' | 'word-code' | 'word-decl';

// The functions of the stores themselves and of the token lists' translation: what they read is their key or their bookkeeping, not an input of a run.
const STORE = /^(cfm|kp|lg|so[LAPS]|site|_site$|_adopt$|_memo$|_pick|riMo(?!Run$)|relex|lookMap$|_fresh$|_door$|_enter|_idle$|assert|bm(Put|Open|None)|_ivIns|_rowsDown|rowsAbs|shift|runW$|toksNew$|settle$|undo$|won$|ended$|rbmNew|scanMeta|enMo|enRun$|enAdopt|enRowsDown$|tkOff$|slLen$|slAt$|slashIn$|slashSeek$|bm(At|Scan)$|findTokAtOffKind$|tok_text$|rbLed$|tok_eq$|windowRelex|lexAll$|lexFrom$|lexP$|lexTotal|check|_keep$|_spread$|_kids$|_slot$|_put$|_count$|demand$)/;

// The functions that lex the text again behind a slash: the source they read is recorded too.
const SOURCE = /^(relexWin|kpLex|rxNone|capCut|_capCut|mendToks)$/;

/** One replacement that must be there: a changed emission is told, not passed over. */
const patch = (s: string, a: string | RegExp, b: string, from = ''): string => {
  const at = from === '' ? 0 : s.indexOf(from);
  if (at < 0) throw new Error(`no ${from}`);
  const tail = s.slice(at), i = typeof a === 'string' ? tail.indexOf(a) : tail.search(a);
  if (i < 0) throw new Error(`no ${a} after ${from}`);
  return s.slice(0, at) + tail.slice(0, i) + tail.slice(i).replace(a, () => b);
};
const has = (s: string, f: string): boolean => new RegExp(`^function ${f}\\b`, 'm').test(s);

export function rewrite(file: string, defect: Defect): string {
  let s = readFileSync(file, 'utf8');
  if (defect === 'fresh') s = patch(s, 'catch (e) { _fresh(); throw e; }', 'catch (e) { throw e; }', 'function _door').replace(/^function _fresh\(\): void \{\n.*\n\}/m, 'function _fresh(): void { }');
  // (every holder of an extent goes through lookMap: failure memo, rows, outcomes, native answers)
  if (defect === 'extent') s = patch(s, 'number {\n', 'number {\n  if (m >= 0) return e;\n', 'function lookMap(');
  if (defect === 'word-code') s = patch(s, ' && cfmRGet(r, 2) === c', '', 'function cfmHit(');
  // The indices over the token list (brackets, slashes): an answer is told as the tokens it is about. The re-bind's own memo is off.
  if (has(s, 'bmAt')) s = patch(s, /function bmAt\([^\n]*\n/, 'function bmAt(i: number): number { const v = i < _bm.length ? _bm[i]! : 0; if (v > 0) __range(i, v); else if (v === -1 && toks.length <= _bmNone) __range(i, toks.length); return v; }\n');
  if (has(s, 'bmScan')) s = patch(patch(s, 'if (top === pos) return i;', 'if (top === pos) { __range(pos, i + 1); return i; }', 'function bmScan('), 'return lim;', '__range(pos, lim); return lim;', 'function bmScan(');
  if (has(s, 'slashIn')) s = patch(s, '{\n', '{\n  __range(a, b);\n', 'function slashIn(');
  if (has(s, 'rbLedIn')) s = s.replace('const memo: boolean = rbmCap === 0;', 'const memo: boolean = false;');
  const stores: string[] = [];
  if (has(s, 'cfmIn')) {
    stores.push('failmemo');
    s = patch(s, '  maxLook = 0;\n  return ml;', "  maxLook = 0;\n  __B('failmemo', 'maxLook');\n  return ml;", 'function cfmIn(');
    s = patch(s, '{\n', "{\n  __E('failmemo');\n", 'function cfmEnd(');
    if (has(s, 'cfmEndCut')) s = patch(s, '{\n', "{\n  __E('failmemo');\n", 'function cfmEndCut(');
    s = patch(s, '  if (s >= cfmHi) cfmHi = s + 1;', "  if (s >= cfmHi) cfmHi = s + 1;\n  __K('failmemo', r, s, e, b);", 'function cfmNo(');
    // (1: the state it is served in; 2: the tokens, after the entry's own demands are made again)
    s = has(s, 'cfmRedo') ? patch(patch(s, 'if (same && cfmRGet(r, 8) !== cfmRGet(r, 7)) {', "if (same) __S('failmemo', r, s, 1);\n      if (same && cfmRGet(r, 8) !== cfmRGet(r, 7)) {", 'function cfmHit('), 'peekEnd = cfmRGet(r, 4);', "peekEnd = cfmRGet(r, 4); __S('failmemo', r, s, 2);", 'function cfmHit(') : patch(s, 'peekEnd = cfmRGet(r, 4);', "peekEnd = cfmRGet(r, 4); __S('failmemo', r, s);", 'function cfmHit(');
  }
  if (has(s, '_site')) {
    stores.push('rows');
    s = patch(s, '\n  lookReset();\n', "\n  lookReset();\n  __B('rows', 'maxLook', 'peekEnd');\n", 'function _site(');
    s = patch(s, 'const ext = Math.max(pos, lookEnd());', "const ext = Math.max(pos, lookEnd()); __E('rows');", 'function _site(');
    s = patch(s, /_th\[(tn0?)\] = _hs\[n0\];/, (/function _site\([\s\S]*?(_th\[tn0?\] = _hs\[n0\];)/.exec(s)?.[1] ?? '') + " __K('rows', _hs[n0], s0, ext, hq << 5);", 'function _site(');
    s = patch(s, 'hs[n++] = h;', `hs[n++] = h; __S('rows', h, tb[q]!${/^function _adopt\([\s\S]*?^\}/m.exec(s)![0].includes('const dt =') ? ' + dt' : ''});`, 'function _adopt(');
  }
  if (has(s, 'riMemo')) {
    stores.push('outcomes');
    s = patch(s, /const ok = riMoRun\(([^)]*)\);|const ok = riRuleFr\(([^)]*)\);/, "const ok = (__B('outcomes', 'maxLook', 'peekEnd', '_rm[1]', '_rm[9]', '_rm[10]'), __RUN);", 'function riMemo(');
    const call = /function riMemo\([\s\S]*?\n\}/.exec(readFileSync(file, 'utf8'))![0].match(/const ok = (ri\w+\([^)]*\));/)![1]!;
    s = s.replace('__RUN);', `${call});\n  __E('outcomes');`);
    s = patch(s, /\n {2}enMoSet\(hc \+ 1, e\);/, "\n  enMoSet(hc + 1, e); __K('outcomes', e, p, lk, -1);", 'function riMoKeep(');
    s = patch(s, '{\n', "{\n  __S('outcomes', e, pos);\n", 'function riMoReplay(');
  }
  if (/^function riNat\([\s\S]*?^\}/m.exec(s)?.[0].includes('_rm[h + 7] = e;')) {
    stores.push('native');
    s = patch(s, '  let ok = false;\n', "  let ok = false;\n  __B('native', 'maxLook', 'peekEnd');\n", 'function riNat(');
    s = patch(s, '  const x = lookEnd();\n', "  const x = lookEnd();\n  __E('native');\n", 'function riNat(');
    s = patch(s, '_rm[h + 7] = e;', "_rm[h + 7] = e; __K('native', h, start, x, lv);", 'function riNat(');
    s = patch(s, 'return _rm[h + 7];', "__S('native', h, start); return _rm[h + 7];", 'function riNat(');
  }
  if (has(s, '_memo')) {
    stores.push('picks');
    s = patch(s, '  const ok = run();\n', "  __B('picks', 'maxLook'); const s0 = pos;\n  const ok = run();\n  __E('picks');\n", 'function _memo(');
    s = patch(s, '_mm[at + 3] = peekEnd;', "_mm[at + 3] = peekEnd; __K('picks', at, s0, Math.max(maxLook, peekEnd), -1);", 'function _memo(');
    s = patch(s, 'peekEnd = _mm[at + 3]!;', "peekEnd = _mm[at + 3]!; __S('picks', at, pos);", 'function _memo(');
  }
  const DECL = 'declare function __B(s: string, ...own: string[]): void; declare function __E(s: string): void; declare function __range(a: number, b: number): void; declare function __K(s: string, k: unknown, at: number, ext: number, lv: number): void; declare function __S(s: string, k: unknown, at: number, part?: number): void;\n';
  // The type checker: which identifier is a variable of the module, and which property is a token's.
  const name = '/m.ts', host = ts.createCompilerHost({}), own = host.getSourceFile.bind(host), full = DECL + s;
  host.getSourceFile = (f, v) => (f === name ? ts.createSourceFile(f, full, v, true) : own(f, v)); host.fileExists = (f) => f === name || ts.sys.fileExists(f); host.readFile = (f) => (f === name ? full : ts.sys.readFile(f)); host.writeFile = () => {};
  const prog = ts.createProgram([name], { target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts'], noEmit: true, types: [] }, host), checker = prog.getTypeChecker(), sf = prog.getSourceFile(name)!;
  const vars = new Map<object, number>(), names: string[] = [], first: string[] = [], touched = new Set<string>();
  const roots = new Map<string, string>();
  const root = (e: import('typescript').Expression): string => { let x: import('typescript').Node = e; while (ts.isElementAccessExpression(x) || ts.isNonNullExpression(x) || ts.isParenthesizedExpression(x)) x = x.expression; return ts.isIdentifier(x) ? x.text : ''; };
  const spot = (n: import('typescript').Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(push|pop|set|fill|clear|splice|delete)$/.test(n.expression.name.text)) touched.add(root(n.expression.expression));
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) { if (ts.isElementAccessExpression(n.left)) touched.add(root(n.left)); if (ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'length') touched.add(root(n.left.expression)); }
    ts.forEachChild(n, spot);
  };
  spot(sf);
  for (const st of sf.statements) if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) {
    const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
    if (isConst && !touched.has(d.name.text)) continue;
    if (/^(LX_|_tab_|_slOf$)|_r\d+$|^_?ck[A-Z]/.test(d.name.text)) continue;
    vars.set(checker.getSymbolAtLocation(d.name)!, names.length); names.push(d.name.text); first.push(d.initializer?.getText(sf) ?? 'undefined');
  }
  const TOK = 1, MASK: Record<string, number> = { kid: 1, lid: 2, nl: 4, off: 8, end: 16 };
  const isTok = (e: import('typescript').Expression): boolean => { const t = checker.getNonNullableType(checker.getTypeAtLocation(e)); return t.aliasSymbol?.name === 'Tok' || (!!t.getProperty('kid') && !!t.getProperty('lid') && !!t.getProperty('off')); };
  const reset = new Set<string>();
  const f = ts.factory, idx = (n: import('typescript').Node): number => { if (!ts.isIdentifier(n)) return -1; let y = checker.getSymbolAtLocation(n); if (ts.isShorthandPropertyAssignment(n.parent)) y = checker.getShorthandAssignmentValueSymbol(n.parent); return y ? vars.get(y) ?? -1 : -1; };
  const call = (fn: string, ...a: import('typescript').Expression[]): import('typescript').Expression => f.createCallExpression(f.createIdentifier(fn), undefined, a), num = (n: number) => f.createNumericLiteral(n);
  const fns: string[] = [];
  const out = ts.transform(sf, [(cx) => (file) => {
    let fn = '', traced = false, fnId = 0;
    const read = (i: number, e: import('typescript').Expression) => call(traced ? '__R' : '__r', num(i), e, num(fnId));
    const mut = (e: import('typescript').Expression): number => { let x: import('typescript').Node = e; while (ts.isElementAccessExpression(x) || ts.isNonNullExpression(x) || ts.isParenthesizedExpression(x)) x = x.expression; return idx(x); };
    // `const x = V` whose only use is `V = x` puts a register back: not a read of it.
    const saves = (name: import('typescript').Node, from: import('typescript').Expression | undefined): boolean => {
      if (!from || !ts.isIdentifier(name) || idx(name) >= 0 || idx(from) < 0) return false;
      const me = checker.getSymbolAtLocation(name), v = idx(from); let ok = true, seen = 0;
      const walk = (x: import('typescript').Node): void => {
        if (ts.isIdentifier(x) && checker.getSymbolAtLocation(x) === me && !(ts.isVariableDeclaration(x.parent) && x.parent.name === x)) {
          const b = x.parent, eq = ts.isBinaryExpression(b) && b.operatorToken.kind === ts.SyntaxKind.EqualsToken;
          if (eq && b.right === x && idx(b.left) === v) seen++; else if (!(eq && b.left === x && idx(b.right) === v)) ok = false;
        }
        ts.forEachChild(x, walk);
      };
      let f: import('typescript').Node = name; while (!ts.isFunctionDeclaration(f) && f.parent) f = f.parent; walk(f); return ok && seen > 0;
    };
    const go = (n: import('typescript').Node): import('typescript').Node => {
      if (ts.isTypeNode(n)) return n;
      if (traced && (ts.isVariableDeclaration(n) && saves(n.name, n.initializer) || ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && saves(n.left, n.right))) return n;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const i = idx(n.left), op = n.operatorToken.kind, v = ts.visitNode(n.right, go) as import('typescript').Expression;
        if (i >= 0) {
          if (fn === '_fresh') reset.add(names[i]!);
          if (op === ts.SyntaxKind.EqualsToken) return f.createAssignment(n.left, call('__W', num(i), v));
          const plain = ts.tokenToString(op)!.slice(0, -1), t = [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.LessThanLessThanToken].find((k) => ts.tokenToString(k) === plain);
          if (t === undefined) throw new Error(`operator ${plain}`);
          return f.createParenthesizedExpression(f.createAssignment(n.left, call('__W', num(i), f.createBinaryExpression(read(i, n.left), t, f.createParenthesizedExpression(v)))));
        }
        if (ts.isArrayLiteralExpression(n.left)) { const is = n.left.elements.map(idx).filter((x) => x >= 0); if (is.length) return call('__M', f.createAssignment(n.left, v), ...is.map(num)); }
        if (ts.isElementAccessExpression(n.left) && ts.isIdentifier(n.left.expression) && n.left.expression.text === '_rm' && idx(n.left.expression) >= 0 && op === ts.SyntaxKind.EqualsToken) return call('__wc', ts.visitNode(n.left.argumentExpression, go) as import('typescript').Expression, v);
        const m = ts.isElementAccessExpression(n.left) || (ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'length') ? mut((n.left as import('typescript').ElementAccessExpression).expression) : -1;
        if (m >= 0) { if (fn === '_fresh') reset.add(names[m]!); return f.createParenthesizedExpression(f.createComma(call('__C', num(m)), f.updateBinaryExpression(n, ts.visitNode(n.left, go) as import('typescript').Expression, n.operatorToken, v))); }
      }
      if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) {
        const i = idx(n.operand), up = n.operator === ts.SyntaxKind.PlusPlusToken;
        if (i >= 0) {
          const set = f.createParenthesizedExpression(f.createAssignment(n.operand, call('__W', num(i), f.createBinaryExpression(read(i, n.operand), up ? ts.SyntaxKind.PlusToken : ts.SyntaxKind.MinusToken, num(1)))));
          const r = ts.isPrefixUnaryExpression(n) ? set : f.createParenthesizedExpression(f.createBinaryExpression(set, up ? ts.SyntaxKind.MinusToken : ts.SyntaxKind.PlusToken, num(1)));
          return names[i] === '_bud' && ts.isPrefixUnaryExpression(n) !== up ? f.createParenthesizedExpression(f.createComma(call('__D', num(up ? 0 : 1)), r)) : r;
        }
      }
      if (ts.isShorthandPropertyAssignment(n)) { const i = idx(n.name); return i >= 0 ? f.createPropertyAssignment(n.name.text, read(i, f.createIdentifier(n.name.text))) : n; }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(push|pop|set|fill|clear|splice|delete)$/.test(n.expression.name.text)) {
        const m = mut(n.expression.expression);
        if (m >= 0) { if (fn === '_fresh') reset.add(names[m]!); return f.createParenthesizedExpression(f.createComma(call('__C', num(m)), ts.visitEachChild(n, go, cx) as import('typescript').Expression)); }
      }
      const cell = ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === '_rm' && idx(n.expression) >= 0;
      if (cell) return traced ? call('__c', ts.visitNode((n as import('typescript').ElementAccessExpression).argumentExpression, go) as import('typescript').Expression, num(fnId)) : ts.visitEachChild(n, go, cx);
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'length' && ts.isIdentifier(n.expression) && n.expression.text === '_rm') return n;
      if (ts.isPropertyAccessExpression(n) && traced && MASK[n.name.text] !== undefined && isTok(n.expression)) return f.updatePropertyAccessExpression(n, call('__T', ts.visitNode(n.expression, go) as import('typescript').Expression, num(MASK[n.name.text]!), num(fnId)), n.name);
      if (ts.isIdentifier(n)) {
        const i = idx(n);
        if (i < 0 || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n) || ts.isTypeQueryNode(n.parent)) return n;
        return names[i] === '_src' && (traced || SOURCE.test(fn)) ? call('__src', num(fnId)) : read(i, n);
      }
      return ts.visitEachChild(n, go, cx);
    };
    return ts.visitEachChild(file, (st) => {
      if (ts.isVariableStatement(st) && !st.declarationList.declarations.some((d) => d.initializer && (ts.isArrowFunction(d.initializer) || ts.isObjectLiteralExpression(d.initializer)))) return st;
      if (!ts.isFunctionDeclaration(st) && !ts.isVariableStatement(st)) return st;
      fn = ts.isFunctionDeclaration(st) ? st.name?.text ?? '' : 'const'; traced = !STORE.test(fn) && fn !== 'const'; fnId = fns.push(fn) - 1;
      return ts.visitEachChild(st, go, cx);
    }, cx);
  }]).transformed[0]!;
  void TOK;
  const text = ts.createPrinter({ removeComments: true }).printFile(out).replace(/^declare function __.*$/gm, '');
  const values = names.map((n) => `() => ${n}`).join(', ');
  const runtime = readFileSync(new URL('./runtime.ts', import.meta.url), 'utf8').replace(/^\/\/ @ts-nocheck\n/, '');
  void roots;
  return `// @ts-nocheck\n${text}\nconst __N = ${JSON.stringify(names)}, __F = ${JSON.stringify(fns)}, __RESET = new Set(${JSON.stringify([...reset])}), __STORES = ${JSON.stringify(stores)};\nconst __V = [${values}], __I = [${first.map((x) => `() => (${x})`).join(', ')}];\n${runtime}`;
}
if (process.argv[1]?.endsWith('rewrite.ts')) {
  const { writeFileSync } = await import('node:fs');
  const [, , from, to, d] = process.argv; const t0 = process.cpuUsage();
  writeFileSync(to!, rewrite(from!, (d ?? 'none') as Defect)); console.log(`${from} ${d ?? 'none'}: ${Math.round(process.cpuUsage(t0).user / 1000)} ms`);
}
