// The documents of the exhaustive one-character relex edits, shared by the portable Doc's gate
// (test/portable-targets.ts) and the interpreter's lexer's (test/incremental-grammars.ts): every
// edit's relexed stream and parse ≡ a fresh one.

export const HOLE_EDIT_DOCS = [
  'f(a, `x${b + c}`);',
  'let q = 1;\nf(`x${(b)}y${c}`);',
  'g(`a${`b${c}d`}e`, 1);',
  'h(`${ {a: "}"}.a }${\'`\'}`);',
  'k(`${a // c\n}`);',
  // A `/` whose kind (regex or division) is decided by text after it: a regex attempt that
  // fails falls back to division, so an edit later on can change it.
  'let m = f() < / 2;',
  'x = y / z / w;',
  'if (f() < /re/.test(s)) g();',
  // Whether `/` after `)` is a regex or a division depends on the keyword before the matching `(`:
  // an edit to the keyword changes how text to its right lexes.
  'if (q) /r/.test(s);',
  'ifx (q) / r / 2;',
  'while (a) /re/;',
];
// Documents whose tokens are decided by reading past their end + 1, each with the texts inserted
// at every offset (and every character deleted): a number that tried a longer form and backed
// up (`1._x`), a run of such tries (`1._1_1_x`), an insertion right after the last unit such a
// read cannot pass (`x = 1.` + `_5`, `a = 0` + `xF`), an identifier escape, a block comment left
// open (its attempt reads to the end of the source and falls back to `/`).
export const LOOK_EDIT_DOCS: { doc: string; ins: string[] }[] = [
  { doc: 'x = 1._x;', ins: ['5', '_', 'x', '.'] },
  { doc: 'x = 1._1_1_x;', ins: ['5', '_'] },
  // `1._` backs up to `1` (its fraction tried `._`); inserting a digit after `_` makes one number.
  { doc: 'x = 1._ ;', ins: ['5', '1'] },
  { doc: 'x = 1._1_ ;', ins: ['5'] },
  { doc: 'x = 1.', ins: ['_5', '_', '5', 'e'] },
  // A `.` with no digit after it was read with the one unit after it: a digit typed there (or the unit before one deleted) makes a number.
  { doc: 'x = a.b.1..c;', ins: ['5', '.', '_'] },
  // ... and a `.` with a digit after it, which does not make one yet (`.1e`), was read up to the unit after the `e`.
  { doc: 'x = a.b.1e;', ins: ['5', '_'] },
  { doc: 'a = 0', ins: ['xF', 'x', 'F', 'n'] },
  { doc: 'a = 1', ins: ['e+5', 'e5', 'e+'] },
  { doc: 'x = a\\u0041;', ins: ['b', '{', '}', '\\', 'u'] },
  // `?` decided by the failed `?.` before a digit (it read the digit, its end + 1): deleting or
  // replacing the digit makes `?.` one token again, inserting one after `?.` splits it.
  { doc: 'x = a ?.5 : b;', ins: ['5', 'b', '.', '?'] },
  { doc: 'x = a?.b;', ins: ['5', '.'] },
  { doc: 'x = y /* c', ins: ['*/', '*', '/'] },
  { doc: 'x = y / 2; /* c\nz', ins: ['*/', '/'] },
  // A parenthesis typed or deleted changes what the lexer keeps of every token after it (the depth, and whether the last `)` closed an
  // `if (`), and the kind of a `/` only where that `)` stands before it: at once, after a `!`, or several parentheses further on.
  { doc: 'f(a) / b; if (c) /d/; g(h)! / 2;', ins: ['(', ')', 'if (', '!'] },
  { doc: 'f(g(a) / 2, (b)) /c/ 1; h()! / 3', ins: ['(', ')', 'if (', '++'] },
  // JSX: a `)` too many after what may be a type-parameter head, with a `(` open before it and without
  { doc: '(b)()=<T>())>', ins: ['(', ')'] },
  { doc: '(b)()=<T>())=>1</T>', ins: ['(', ')', '((', '<'] },
  { doc: 'a=<T>(b))=>c', ins: ['(', ')'] },
  // A document that does not lex (an unterminated template): a Doc exists for it all the same,
  // and an edit that closes the template (or deletes its opener) makes it parse.
  { doc: 'x = `a;', ins: ['`', '$'] },
];
