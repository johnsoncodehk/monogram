// Exercises the `adjacent` zero-width assertion (the next token begins where the previous one
// ended: no white space, no comment between). A dotted name `a.b.c` is one name only when its
// parts touch, as a template directive `@click.once` is one attribute and `@ click` two:
// `a.b;` keeps the dots, `a .b;` / `a. b;` / `a/**/.b;` do not (the `.` is then not the name's,
// and no statement takes it). The `let` arm puts a name after a token it is not adjacent to. The
// last arm, a statement glued to the one before (`a;.b;`), begins with the test: a top-level entry
// whose parse reads the gap BEFORE its first token, which incremental reuse must not adopt across
// an edit of that gap (`a; .b;` rejects; reuse-family.ts computeAlignCore).
import { token, rule, defineGrammar, seq, oneOf, range, star, many, noneOf, altPattern, adjacent } from '../../src/api.ts';

const Ident = token(seq(oneOf(range('a', 'z'), '_'), star(oneOf(range('a', 'z'), range('0', '9'), '_'))), { identifier: true, scope: 'variable' });
const BlockComment = token(seq('/*', star(altPattern(noneOf('*'), seq('*', noneOf('/')))), '*/'), { skip: true, scope: 'comment.block' });

const Name = rule(() => [[Ident, many(adjacent, '.', adjacent, Ident)]]);
const Stmt = rule(() => [['let', Name, '=', Name, ';'], [Name, ';'], [adjacent, '.', Ident, ';']]);
const Program = rule(() => [many(Stmt)]);

export default defineGrammar({
  name: 'adjjs',
  scopeName: 'source.adjjs',
  tokens: { Ident, BlockComment },
  rules: { Name, Stmt, Program },
});
