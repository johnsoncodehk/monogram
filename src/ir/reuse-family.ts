// Incremental reuse family: the row table of the reuse sites (parser-ir.ts SitePlan), authored once
// and printed for each target through its `Lowering`. Each target's engine and builder parse a site,
// shift adopted handles and build the new root; this family records, finds, copies and moves rows.

import { type ParserIR, hasSites, hasEntrySites, SITE_W } from './parser-ir.ts';
import { type Expr, type Fn, type Lowering, type Stmt, printFns } from './algo-ir.ts';

const v = (name: string): Expr => ({ k: 'var', name });
const n = (k: number): Expr => ({ k: 'int', v: k });
const bin = (op: (Expr & { k: 'bin' })['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const len = (e: Expr): Expr => ({ k: 'len', e });
const ret = (...es: Expr[]): Stmt => ({ k: 'return', es });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });

// ── REUSE SITES (parser-ir.ts SitePlan): the row table ──
// A row is SITE_W ints: the node's tokens [tokStart, tokEnd), ext (one past the furthest token its
// parse read), size (the rows of its subtree, itself included: rows are post-order, so they are the
// size - 1 rows before it), the slot's span (off, end, headOff, headEnd), the site rule's row id,
// and flags: the slot's kind (0: the builder dropped the node, 1: one handle, 2: several) plus
// 4 x the edit mark of an OLD row (1: this edit shifted its handle, 2: an ancestor's shift moved
// it) plus 16 on a NEW row an edit adopted where it may still be dropped (pre-order: a site below the
// entry group's; siteCount clears it). The handles are a parallel list each target keeps.
// Sub-rows exist only under a one-handle row: the builder's shift moves that subtree in place.
// TWO ROW ORDERS (TRANSITION, land/tree-reuse-nested-stmt; SitePlan.pre). POST-order (the Rust engine's
// nested tables): a row is written when its site closes, its sub-rows are the size - 1 rows
// BEFORE it, token end ascends with the row, and the outermost row that starts at a token is found
// through a per-token index (siteIndex). PRE-order (the TypeScript and Go engines'
// nested tables): a row's
// slot is taken when its site opens and filled when it closes, its sub-rows are the size - 1 rows
// AFTER it, token START ascends with the row, so the outermost row that starts at a token is the
// first row with start >= the token: one binary search, no index. Exit: every engine in pre-order
// (an entry group's flat table is in both already); then the post-order functions, the index and
// this note go, and the flat front end below reads the same table by start.
const T = { start: 0, end: 1, ext: 2, size: 3, off: 4, endOff: 5, headOff: 6, headEnd: 7, rid: 8, flags: 9 } as const;
const W = n(SITE_W);
// A row's first int: 10 r as two shifts (the algorithm IR has no multiplication).
const rowAt = (r: Expr): Expr => bin('add', bin('shl', r, n(3)), bin('shl', r, n(1)));
// The tables are the engine's (each target's own ints: a typed array, a slice, a Vec): `tb` the table
// of the parse running, `old` the document's before the edit. The family reads and writes them
// through these externs only.
const SITE_EXTERNS: Fn[] = [
  { name: 'siteRoom', doc: '', params: [{ name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteNew', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteNewSet', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'x', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteOld', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteOldSet', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'x', ty: 'int' }], ret: [], body: [], extern: true, method: true },
];
const TABLE = { tb: ['siteNew', 'siteNewSet'], old: ['siteOld', 'siteOldSet'] } as const;
const cell = (list: 'tb' | 'old', o: Expr, f: number): Expr => call(TABLE[list][0], f === 0 ? o : bin('add', o, n(f)));
const setCell = (list: 'tb' | 'old', o: Expr, f: number, e: Expr): Stmt => ({ k: 'run', call: call(TABLE[list][1], f === 0 ? o : bin('add', o, n(f)), e) });

// Row `at` of the table: a node a site made.
const siteRow: Fn = {
  name: 'siteRow',
  doc: '',
  method: true,
  params: [{ name: 'at', ty: 'int' }, ...['tokStart', 'tokEnd', 'ext', 'size', 'off', 'end', 'headOff', 'headEnd', 'rid', 'kind'].map((name) => ({ name, ty: 'int' as const }))],
  ret: [],
  body: [
    { k: 'run', call: call('siteRoom', bin('add', v('at'), n(1))) },
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('at')) },
    ...['tokStart', 'tokEnd', 'ext', 'size', 'off', 'end', 'headOff', 'headEnd', 'rid', 'kind'].map((name, f): Stmt => setCell('tb', v('o'), f, v(name))),
  ],
};

// The old row a site at token `pos` may adopt for rule `rid`, or -1. Before the edit (pos < prefix)
// the old row at the same token, when its parse read only unchanged tokens (ext <= prefix: a node's
// end can be decided by tokens after it, so its own tokens are not enough); after it
// (pos >= sufStart) the old row at the token the edit moved here. `idx` (siteIndex) gives the
// outermost row that starts at an old token.
const siteFind: Fn = {
  name: 'siteFind',
  doc: '',
  method: true,
  params: [{ name: 'idx', ty: 'ints' }, { name: 'pos', ty: 'int' }, { name: 'rid', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'sufStart', ty: 'int' }, { name: 'tokDelta', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'i', ty: 'int', init: v('pos') },
    { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [
      { k: 'if', c: bin('lt', v('pos'), v('sufStart')), then: [ret(n(-1))] },
      { k: 'set', name: 'i', e: bin('sub', v('pos'), v('tokDelta')) },
    ] },
    { k: 'if', c: bin('or', bin('lt', v('i'), n(0)), bin('ge', v('i'), len(v('idx')))), then: [ret(n(-1))] },
    { k: 'let', name: 'r', ty: 'int', init: bin('sub', { k: 'at', list: v('idx'), i: v('i') }, n(1)) },
    { k: 'if', c: bin('lt', v('r'), n(0)), then: [ret(n(-1))] },
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('r')) },
    { k: 'if', c: bin('ne', cell('old', v('o'), T.rid), v('rid')), then: [ret(n(-1))] },
    { k: 'if', c: bin('and', bin('lt', v('pos'), v('prefix')), bin('gt', cell('old', v('o'), T.ext), v('prefix'))), then: [ret(n(-1))] },
    ret(v('r')),
  ],
};

// An old row about to be adopted after the edit, its handle to be moved by the edit's deltas:
// 1: shift its handle now (it and its sub-rows are marked); 0: it is moved already (shifted before
// in this edit: its handle was replaced then; or inside a subtree shifted before); -1: do not adopt
// it (a sub-row was shifted on its own, so shifting this one would move that node twice; or a
// several-handle row inside a shifted subtree, whose leaf handles the shift may have replaced).
const siteShiftOf = (pre: boolean): Fn => ({
  name: 'siteShift',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('r')) },
    { k: 'let', name: 'f', ty: 'int', init: cell('old', v('o'), T.flags) },
    { k: 'let', name: 'mark', ty: 'int', init: bin('shr', v('f'), n(2)) },
    { k: 'if', c: bin('eq', v('mark'), n(1)), then: [ret(n(0))] },
    { k: 'if', c: bin('eq', v('mark'), n(2)), then: [{ k: 'if', c: bin('eq', v('f'), n(10)), then: [ret(n(-1))] }, ret(n(0))] },
    // (its sub-rows: the rows before it, or in pre-order after it)
    { k: 'let', name: 'from', ty: 'int', init: pre ? bin('add', v('r'), n(1)) : bin('add', bin('sub', v('r'), cell('old', v('o'), T.size)), n(1)) },
    ...(pre ? [{ k: 'let', name: 'to', ty: 'int', init: bin('add', v('r'), cell('old', v('o'), T.size)) } as Stmt] : []),
    { k: 'for', v: 'q', from: v('from'), to: v(pre ? 'to' : 'r'), body: [
      { k: 'if', c: bin('eq', bin('shr', cell('old', rowAt(v('q')), T.flags), n(2)), n(1)), then: [ret(n(-1))] },
    ] },
    { k: 'for', v: 'q', from: v('from'), to: v(pre ? 'to' : 'r'), body: [
      { k: 'let', name: 'fo', ty: 'int', init: bin('add', rowAt(v('q')), n(T.flags)) },
      { k: 'if', c: bin('lt', call('siteOld', v('fo')), n(4)), then: [{ k: 'run', call: call('siteOldSet', v('fo'), bin('add', call('siteOld', v('fo')), n(8))) }] },
    ] },
    setCell('old', v('o'), T.flags, bin('add', v('f'), n(4))),
    ret(n(1)),
  ],
});

// Old row r and its sub-rows become rows at.. of the new table, moved by the edit's deltas (0 before
// the edit) and marked adopted; the rows copied.
const siteCopyOf = (pre: boolean): Fn => ({
  name: 'siteCopy',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, { name: 'byteDelta', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'size', ty: 'int', init: cell('old', rowAt(v('r')), T.size) },
    { k: 'run', call: call('siteRoom', bin('add', v('at'), v('size'))) },
    { k: 'let', name: 'a', ty: 'int', init: rowAt(pre ? v('r') : bin('add', bin('sub', v('r'), v('size')), n(1))) },
    { k: 'let', name: 'b', ty: 'int', init: rowAt(v('at')) },
    { k: 'for', v: '_k', from: n(0), to: v('size'), body: [
      ...[T.start, T.end, T.ext].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('old', v('a'), f), v('tokDelta')))),
      setCell('tb', v('b'), T.size, cell('old', v('a'), T.size)),
      ...[T.off, T.endOff, T.headOff, T.headEnd].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('old', v('a'), f), v('byteDelta')))),
      setCell('tb', v('b'), T.rid, cell('old', v('a'), T.rid)),
      { k: 'let', name: 'f', ty: 'int', init: cell('old', v('a'), T.flags) },
      setCell('tb', v('b'), T.flags, bin('add', bin('sub', v('f'), bin('shl', bin('shr', v('f'), n(2)), n(2))), n(16))),
      { k: 'set', name: 'a', e: bin('add', v('a'), W) },
      { k: 'set', name: 'b', e: bin('add', v('b'), W) },
    ] },
    ret(v('size')),
  ],
});
// PRE-order: the old row a site at token `pos` may adopt for row key `rid`, or -1: siteFind's tests,
// the row found by a search on token start over the `rows` old rows (the first row that starts at or
// after the token: of the rows that start at it, the outermost). The parse moves forward, so the search
// starts at `hint` (the row after the last block adopted): the rows from there are probed 1, 2, 4, ...
// ahead until one starts at or after the token, and the binary search runs inside the last step; a
// token before the hint (the parse went back) searches the rows before it.
const siteSeekPre: Fn = {
  name: 'siteSeek',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'pos', ty: 'int' }, { name: 'rid', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'sufStart', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, { name: 'hint', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'i', ty: 'int', init: v('pos') },
    { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [
      { k: 'if', c: bin('lt', v('pos'), v('sufStart')), then: [ret(n(-1))] },
      { k: 'set', name: 'i', e: bin('sub', v('pos'), v('tokDelta')) },
    ] },
    { k: 'let', name: 'lo', ty: 'int', init: n(0) },
    { k: 'let', name: 'hi', ty: 'int', init: v('rows') },
    { k: 'if', c: bin('and', bin('gt', v('hint'), n(0)), bin('ge', cell('old', rowAt(bin('sub', v('hint'), n(1))), T.start), v('i'))), then: [
      { k: 'set', name: 'hi', e: v('hint') },
    ], else: [
      { k: 'set', name: 'lo', e: v('hint') },
      { k: 'let', name: 'step', ty: 'int', init: n(1) },
      { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
        { k: 'let', name: 'q', ty: 'int', init: bin('sub', bin('add', v('lo'), v('step')), n(1)) },
        { k: 'if', c: bin('ge', v('q'), v('hi')), then: [{ k: 'break' }] },
        { k: 'if', c: bin('lt', cell('old', rowAt(v('q')), T.start), v('i')), then: [
          { k: 'set', name: 'lo', e: bin('add', v('q'), n(1)) },
          { k: 'set', name: 'step', e: bin('shl', v('step'), n(1)) },
        ], else: [
          { k: 'set', name: 'hi', e: v('q') },
          { k: 'break' },
        ] },
      ] },
    ] },
    { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
      { k: 'let', name: 'mid', ty: 'int', init: bin('shr', bin('add', v('lo'), v('hi')), n(1)) },
      { k: 'if', c: bin('lt', cell('old', rowAt(v('mid')), T.start), v('i')), then: [{ k: 'set', name: 'lo', e: bin('add', v('mid'), n(1)) }], else: [{ k: 'set', name: 'hi', e: v('mid') }] },
    ] },
    { k: 'if', c: bin('ge', v('lo'), v('rows')), then: [ret(n(-1))] },
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('lo')) },
    { k: 'if', c: bin('or', bin('ne', cell('old', v('o'), T.start), v('i')), bin('ne', cell('old', v('o'), T.rid), v('rid'))), then: [ret(n(-1))] },
    { k: 'if', c: bin('and', bin('lt', v('pos'), v('prefix')), bin('gt', cell('old', v('o'), T.ext), v('prefix'))), then: [ret(n(-1))] },
    ret(v('lo')),
  ],
};
// PRE-order: how many of rows from..to-1 an edit adopted one by one (flag 16: a site below the entry
// group's), the marks cleared. Rows become final there (rows the engine counts as it takes them carry
// no mark): the engine counts each final stretch once.
const siteCount: Fn = {
  name: 'siteCount',
  doc: '',
  method: true,
  params: [{ name: 'from', ty: 'int' }, { name: 'to', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'adopted', ty: 'int', init: n(0) },
    { k: 'let', name: 'o', ty: 'int', init: bin('add', rowAt(v('from')), n(T.flags)) },
    { k: 'for', v: '_r', from: v('from'), to: v('to'), body: [
      { k: 'let', name: 'f', ty: 'int', init: call('siteNew', v('o')) },
      { k: 'if', c: bin('ge', v('f'), n(16)), then: [
        { k: 'run', call: call('siteNewSet', v('o'), bin('sub', v('f'), n(16))) },
        { k: 'set', name: 'adopted', e: bin('add', v('adopted'), n(1)) },
      ] },
      { k: 'set', name: 'o', e: bin('add', v('o'), W) },
    ] },
    ret(v('adopted')),
  ],
};

// Rows [mid, hi) move down to lo: a longest-match winner's rows over the rows of the candidate it
// beat (the child stack's slots move the same way).
const siteMove: Fn = {
  name: 'siteMove',
  doc: '',
  method: true,
  params: [{ name: 'lo', ty: 'int' }, { name: 'mid', ty: 'int' }, { name: 'hi', ty: 'int' }],
  ret: [],
  body: [
    { k: 'let', name: 'd', ty: 'int', init: rowAt(bin('sub', v('mid'), v('lo'))) },
    { k: 'for', v: 'i', from: rowAt(v('mid')), to: rowAt(v('hi')), body: [
      { k: 'run', call: call('siteNewSet', bin('sub', v('i'), v('d')), call('siteNew', v('i'))) },
    ] },
  ],
};

// An accepted parse's table becomes the document's: for each token the outermost live row that
// starts there (its index + 1; rows are post-order, so the last one), the adopted marks cleared;
// with it how many rows the edit adopted.
const siteIndex: Fn = {
  name: 'siteIndex',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'toks', ty: 'int' }],
  ret: ['ints', 'int'],
  body: [
    { k: 'let', name: 'idx', ty: 'ints', init: { k: 'zeros', n: bin('add', v('toks'), n(1)) } },
    { k: 'let', name: 'adopted', ty: 'int', init: n(0) },
    { k: 'let', name: 'o', ty: 'int', init: n(0) },
    { k: 'for', v: 'r', from: n(0), to: v('rows'), body: [
      { k: 'setAt', list: 'idx', i: cell('tb', v('o'), T.start), e: bin('add', v('r'), n(1)) },
      { k: 'let', name: 'f', ty: 'int', init: cell('tb', v('o'), T.flags) },
      { k: 'if', c: bin('ge', v('f'), n(16)), then: [
        setCell('tb', v('o'), T.flags, bin('sub', v('f'), n(16))),
        { k: 'set', name: 'adopted', e: bin('add', v('adopted'), n(1)) },
      ] },
      { k: 'set', name: 'o', e: bin('add', v('o'), W) },
    ] },
    ret(v('idx'), v('adopted')),
  ],
};

// ── The entry group's front end (parser-ir.ts SitePlan.entry) ──
// Its rows are the iterations of the entry repetition (and plan B's head before them): none nests,
// they partition the tokens in order, so both a row's start and its end ascend with the row.
// MULTI-SLOT rows (EntryGroup.multi: plan B, an iteration that left k != 1 slots): the iteration is
// a HEAD row (kind 3: its tokens, ext, size k + 1, row id) after k SLOT rows (row id 0, adoptable by
// no site alone: each its slot's first token, the head's token end and ext, its slot's span, kind and
// handle). A slot row ends where its head ends, so token ends still ascend; post-order and "size - 1
// rows before it" hold. A grammar whose iterations leave one slot each prints the functions below
// without the slot-row steps (`multi` false): the same algorithm with nothing to step over.
// The old row a site at token `pos` may adopt, or -1: the same tests as siteFind (before the edit: the
// row at the same token whose parse read only unchanged tokens; after it: the row at the token the
// edit moved here), the row found by a binary search on token end over the `rows` old rows (the first
// row that ends past the token holds it) instead of a per-token index; with slot rows, the tests are
// the head's and the result is the iteration's first row.
const seekFn = (multi: boolean): Fn => ({
  name: 'siteSeek',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'pos', ty: 'int' }, { name: 'rid', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'sufStart', ty: 'int' }, { name: 'tokDelta', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'i', ty: 'int', init: v('pos') },
    { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [
      { k: 'if', c: bin('lt', v('pos'), v('sufStart')), then: [ret(n(-1))] },
      { k: 'set', name: 'i', e: bin('sub', v('pos'), v('tokDelta')) },
    ] },
    { k: 'let', name: 'lo', ty: 'int', init: n(0) },
    { k: 'let', name: 'hi', ty: 'int', init: v('rows') },
    { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
      { k: 'let', name: 'mid', ty: 'int', init: bin('shr', bin('add', v('lo'), v('hi')), n(1)) },
      { k: 'if', c: bin('gt', cell('old', rowAt(v('mid')), T.end), v('i')), then: [{ k: 'set', name: 'hi', e: v('mid') }], else: [{ k: 'set', name: 'lo', e: bin('add', v('mid'), n(1)) }] },
    ] },
    { k: 'if', c: bin('ge', v('lo'), v('rows')), then: [ret(n(-1))] },
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('lo')) },
    // (a slot row found: its iteration's head follows its slot rows; the table ends with a head)
    ...(multi ? [{ k: 'while', c: bin('eq', cell('old', v('o'), T.rid), n(0)), body: [{ k: 'set', name: 'o', e: bin('add', v('o'), W) }] } as Stmt] : []),
    { k: 'if', c: bin('or', bin('ne', cell('old', v('o'), T.start), v('i')), bin('ne', cell('old', v('o'), T.rid), v('rid'))), then: [ret(n(-1))] },
    { k: 'if', c: bin('and', bin('lt', v('pos'), v('prefix')), bin('gt', cell('old', v('o'), T.ext), v('prefix'))), then: [ret(n(-1))] },
    ret(v('lo')),
  ],
});

// The run of old rows adopted from row r (siteSeek found it for a site at token `pos`): how many.
// Before the edit, r's iteration and the ones after it for as long as each one's parse read only
// unchanged tokens (they follow one another in the text, and the iteration after an adopted one
// starts where the next row starts). After the edit, every row from r on: the new tokens from here
// are the old ones from row r, and an iteration's parse depends on nothing before its first token,
// so the rest of the parse repeats the old one (the old parse was accepted, so its last row ends at
// the old text's last token and the run at the new one's). A run ends after a head: the tests are
// each iteration's head's (its slot rows are taken with it).
const runFn = (multi: boolean): Fn => ({
  name: 'siteRun',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'r', ty: 'int' }, { name: 'pos', ty: 'int' }, { name: 'rid', ty: 'int' }, { name: 'prefix', ty: 'int' }],
  ret: ['int'],
  body: multi ? [
    { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [ret(bin('sub', v('rows'), v('r')))] },
    { k: 'let', name: 'q', ty: 'int', init: v('r') },
    { k: 'let', name: 'h', ty: 'int', init: v('r') },
    { k: 'while', c: bin('eq', cell('old', rowAt(v('h')), T.rid), n(0)), body: [{ k: 'set', name: 'h', e: bin('add', v('h'), n(1)) }] },
    { k: 'while', c: bin('lt', v('h'), v('rows')), body: [
      { k: 'let', name: 'o', ty: 'int', init: rowAt(v('h')) },
      { k: 'if', c: bin('or', bin('gt', cell('old', v('o'), T.ext), v('prefix')), bin('ne', cell('old', v('o'), T.rid), v('rid'))), then: [{ k: 'break' }] },
      { k: 'set', name: 'q', e: bin('add', v('h'), n(1)) },
      { k: 'set', name: 'h', e: v('q') },
      { k: 'while', c: bin('and', bin('lt', v('h'), v('rows')), bin('eq', cell('old', rowAt(v('h')), T.rid), n(0))), body: [{ k: 'set', name: 'h', e: bin('add', v('h'), n(1)) }] },
    ] },
    ret(bin('sub', v('q'), v('r'))),
  ] : [
    { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [ret(bin('sub', v('rows'), v('r')))] },
    { k: 'let', name: 'q', ty: 'int', init: bin('add', v('r'), n(1)) },
    { k: 'let', name: 'o', ty: 'int', init: bin('add', rowAt(v('r')), W) },
    { k: 'while', c: bin('and', bin('lt', v('q'), v('rows')), bin('and', bin('le', cell('old', v('o'), T.ext), v('prefix')), bin('eq', cell('old', v('o'), T.rid), v('rid')))), body: [
      { k: 'set', name: 'q', e: bin('add', v('q'), n(1)) },
      { k: 'set', name: 'o', e: bin('add', v('o'), W) },
    ] },
    ret(bin('sub', v('q'), v('r'))),
  ],
});

// Old rows r.. (`count` of them: a run) become rows at.. of the new table: one block (siteTake),
// then, after the edit, one pass that moves them by its deltas.
const siteTakeRun: Fn = {
  name: 'siteTakeRun',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'count', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, { name: 'byteDelta', ty: 'int' }],
  ret: [],
  body: [
    { k: 'run', call: call('siteRoom', bin('add', v('at'), v('count'))) },
    { k: 'run', call: call('siteTake', v('r'), v('at'), v('count')) },
    { k: 'if', c: bin('or', bin('ne', v('tokDelta'), n(0)), bin('ne', v('byteDelta'), n(0))), then: [
      { k: 'let', name: 'b', ty: 'int', init: rowAt(v('at')) },
      { k: 'for', v: '_k', from: n(0), to: v('count'), body: [
        ...[T.start, T.end, T.ext].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('tb', v('b'), f), v('tokDelta')))),
        ...[T.off, T.endOff, T.headOff, T.headEnd].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('tb', v('b'), f), v('byteDelta')))),
        { k: 'set', name: 'b', e: bin('add', v('b'), W) },
      ] },
    ] },
  ],
};

const SITE_TAKE: Fn = { name: 'siteTake', doc: '', params: [{ name: 'from', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true };
// PRE-order: old rows r.. (`rows` of them: one row with its sub-rows, or a run of such blocks) become
// rows at.. of the new table: one block (siteTake), then, when there is anything to write, one pass
// that drops the edit marks they carry, adds `mark` (16: adopted by a site below the entry group's,
// counted by siteCount; 0: the engine counted them) and, after the edit, moves them by its deltas.
// clean: no row of the block was shifted in this edit (only a shifted row carries an edit mark: siteShift
// marks it and its sub-rows): with no mark to add the flags are left as they are (an entry run taken
// before the edit, or the rest of the table after it: the delta pass, if any, is all).
const siteTakeRows: Fn = {
  name: 'siteTakeRows',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, { name: 'byteDelta', ty: 'int' }, { name: 'mark', ty: 'int' }, { name: 'clean', ty: 'bool' }],
  ret: [],
  body: [
    { k: 'run', call: call('siteRoom', bin('add', v('at'), v('rows'))) },
    { k: 'run', call: call('siteTake', v('r'), v('at'), v('rows')) },
    { k: 'let', name: 'moved', ty: 'bool', init: bin('or', bin('ne', v('tokDelta'), n(0)), bin('ne', v('byteDelta'), n(0))) },
    { k: 'let', name: 'flags', ty: 'bool', init: bin('or', bin('ne', v('mark'), n(0)), { k: 'not', e: v('clean') }) },
    { k: 'if', c: bin('and', { k: 'not', e: v('flags') }, { k: 'not', e: v('moved') }), then: [{ k: 'return', es: [] }] },
    { k: 'let', name: 'b', ty: 'int', init: rowAt(v('at')) },
    { k: 'for', v: '_k', from: n(0), to: v('rows'), body: [
      { k: 'if', c: v('flags'), then: [
        { k: 'let', name: 'f', ty: 'int', init: cell('tb', v('b'), T.flags) },
        setCell('tb', v('b'), T.flags, bin('add', bin('sub', v('f'), bin('shl', bin('shr', v('f'), n(2)), n(2))), v('mark'))),
      ] },
      { k: 'if', c: v('moved'), then: [
        ...[T.start, T.end, T.ext].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('tb', v('b'), f), v('tokDelta')))),
        ...[T.off, T.endOff, T.headOff, T.headEnd].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('tb', v('b'), f), v('byteDelta')))),
      ] },
      { k: 'set', name: 'b', e: bin('add', v('b'), W) },
    ] },
  ],
};
export const SITE_FNS: Fn[] = [...SITE_EXTERNS, siteRow, siteFind, siteShiftOf(false), siteCopyOf(false), siteMove, siteIndex];
/** The nested tables' functions in PRE-order (SitePlan.pre). */
export const SITE_FNS_PRE: Fn[] = [...SITE_EXTERNS, SITE_TAKE, siteRow, siteSeekPre, siteShiftOf(true), siteTakeRows, siteMove, siteCount];
// An entry group's rows are never moved by a longest match (the entry rule has one alternative), have no
// index, and need no marks (siteShift's, siteCopy's): a row is adopted at most once in an edit and
// never dropped again, the entry repetition never going back over an iteration, so the engine
// counts the rows it adopts. `siteTake`: old rows from.. (`rows` of them) copied to rows at.. of the
// new table as one block (room made before).
export const entrySiteFns = (multi: boolean): Fn[] => [...SITE_EXTERNS, SITE_TAKE, siteRow, seekFn(multi), runFn(multi), siteTakeRun];

// The row-table functions of a grammar with reuse sites (nested ones, or an entry group: one or the
// other), as methods of the engine `lowering` names (the engine prints the five externs).
export function siteFamilyFns(ir: ParserIR): Fn[] {
  if (hasSites(ir)) return ir.sites!.pre ? SITE_FNS_PRE : SITE_FNS;
  if (!hasEntrySites(ir)) throw new Error(`reuse sites: grammar ${ir.grammarName} has none`);
  return entrySiteFns(ir.sites!.entry!.multi);
}
// omit: functions the engine never calls (a target whose library is printed by need: Go's siteMove
// without a recording longest match).
export function emitSiteFamily(ir: ParserIR, lowering: Lowering, omit: string[] = []): string {
  return printFns(lowering, siteFamilyFns(ir).filter((f) => !omit.includes(f.name)), [], []);
}
