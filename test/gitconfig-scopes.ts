// The TextMate grammar of gitconfig.ts, and another one beside it, graded by the parser (test/parser-scopes.ts):
//   node test/gitconfig-scopes.ts [--official <ini.tmLanguage.json>] [--list <n>] <file or directory>...
// Without files: test/gitconfig-cases.ts's accepted texts, the gate. The tree itself is git's (test/gitconfig-conformance.ts).
// An unquoted value may be coloured as a string or left plain: VS Code's grammar does the second, and neither is wrong.
import grammar from '../gitconfig.ts';
import type { CstNode } from '../src/interpreter/interpreter.ts';
import { gradeScopes, type Role } from './parser-scopes.ts';
import { GITCONFIG_ACCEPTED } from './gitconfig-cases.ts';

const styled: [RegExp, string][] = [[/^comment/, 'comment'], [/^constant\.character\.escape/, 'escape'], [/^string/, 'string'], [/^entity\.name\.section/, 'section'], [/^keyword/, 'name'], [/^invalid/, 'invalid']];
function roles(root: CstNode, src: string): Role[] {
  const out: Role[] = [], add = (a: number, b: number, role: string, ...ok: string[]) => { out.push([a, b, role, ok]); };
  // comments are trivia: what no token covers and is not white space
  for (let i = 0; i < src.length; i++) out.push([i, i + 1, 'comment', ['comment']]);
  const walk = (n: CstNode): void => {
    for (const k of n.children) {
      if ('children' in k) { walk(k); continue; }
      const { offset: a, end: b, tokenType: t } = k;
      if (t === 'Section') add(a, b, 'section', 'section'); else if (t === 'Subsection') add(a, b, 'subsection', 'string', 'section', 'escape');
      else if (t === 'Key') add(a, b, 'name', 'name');
      else if (t === 'Assign') {
        add(a, a + 1, '`=`', 'plain'); add(a + 1, b, 'value', 'string', 'plain');
        for (const m of src.slice(a, b).matchAll(/"(?:[^"\\]|\\[^])*"|\\(?:[^]|$)/g)) {
          const x = a + m.index;
          if (m[0][0] === '"') { add(x, x + m[0].length, 'quoted value', 'string'); for (const e of m[0].matchAll(/\\[^]/g)) add(x + e.index, x + e.index + 2, 'escape', 'escape'); }
          else add(x, x + 2, 'escape', 'escape');
        }
      } else add(a, b, 'bracket', 'plain', 'section');
    }
  };
  walk(root);
  return out;
}

await gradeScopes({
  name: 'gitconfig', scopeName: 'source.gitconfig', officialScope: 'source.ini', grammar, styled, roles,
  decode: (file) => file.toString('utf8'), rows: GITCONFIG_ACCEPTED.map(([s]) => s),
});
