// Incremental reuse family: the row table of the reuse sites (parser-ir.ts SitePlan), authored once
// and printed for each target through its `Lowering`. Each target's engine and builder parse a site,
// shift adopted handles and build the new root; this family records, finds, copies and moves rows.

import { type ParserIR, hasSites, hasEntrySites, SITE_W } from './parser-ir.ts';
import { type Expr, type Fn, type Lowering, type Stmt, printFns } from './algo-ir.ts';

const v = (name: string): Expr => ({ k: 'var', name });
const n = (k: number): Expr => ({ k: 'int', v: k });
const bin = (op: (Expr & { k: 'bin' })['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const ret = (...es: Expr[]): Stmt => ({ k: 'return', es });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });

// ── REUSE SITES (parser-ir.ts SitePlan): the row table ──
// A row is SITE_W ints: the node's tokens [tokStart, tokEnd), ext (one past the furthest token its
// parse read), size (the rows of its subtree, itself included), the slot's span (off, end, headOff,
// headEnd), the site rule's row key, and flags: the slot's kind (0: the builder dropped the node, 1:
// one handle, 2: several) plus 4 x a stamp (siteAdopted: the first row of a block a parse adopted;
// other rows hold an earlier parse's stamp or none, read by no one). The handles are a parallel list each target keeps. Sub-rows exist only
// under a one-handle row: the builder's shift moves that subtree in place.
// Rows are in PRE-order: a row's slot is taken when its site opens and filled when it closes, its
// sub-rows are the size - 1 rows AFTER it, token START ascends with the row, so the outermost row that
// starts at a token is the first row with start >= the token: one search, no index. (An entry group
// without nested sites keeps its flat table: the front end below.)
// POSITIONS: a row that starts at or after the first token after the edit that made the table holds
// its positions relative to the text's end (tokens minus the token count, bytes minus the text length;
// its start is then negative, which is how a reader tells), every other row absolute. So the rows an
// edit takes from after it are copied as they are, and an edit moves no row: the next edit converts the
// rows between the two edit points only (siteZone) and reads the rows after it by adding its counts.
const T = { start: 0, end: 1, ext: 2, size: 3, off: 4, endOff: 5, headOff: 6, headEnd: 7, rid: 8, flags: 9 } as const;
const TOK_F: number[] = [T.start, T.end, T.ext];
const BYTE_F: number[] = [T.off, T.endOff, T.headOff, T.headEnd];
const W = n(SITE_W);
// A flags int's kind (the stamp above it dropped) and stamp.
const kindOf = (f: Expr): Expr => bin('sub', f, bin('shl', bin('shr', f, n(2)), n(2)));
const stampOf = (f: Expr): Expr => bin('shr', f, n(2));
// A row's first int: 10 r as two shifts (the algorithm IR has no multiplication).
const rowAt = (r: Expr): Expr => bin('add', bin('shl', r, n(3)), bin('shl', r, n(1)));
// The tables are the engine's (each target's own ints: a typed array, a slice, a Vec): `tb` the table
// of the parse running, `old` the document's before the edit. The family reads and writes them
// through these externs only. The edit, for the rows a parse makes: siteSuf the first token after
// the edit (no edit: past every token), siteSd / siteSb the new text's token count and length (what a
// row from siteSuf on holds its positions relative to). The blocks of old rows this edit shifted
// (siteShift): siteIvLen of them, block i the rows [siteIv(2 i), siteIv(2 i + 1)), in order (they nest in
// none: a block inside a shifted one is not shifted again), siteIvIns(i, lo, hi) inserting one as the i-th.
const SITE_EXTERNS: Fn[] = [
  { name: 'siteRoom', doc: '', params: [{ name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteNew', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteNewSet', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'x', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteOld', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteOldSet', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'x', ty: 'int' }], ret: [], body: [], extern: true, method: true },
];
const ZONE_EXTERNS: Fn[] = [
  ...['siteSuf', 'siteSd', 'siteSb', 'siteGa', 'siteGr', 'siteIvLen'].map((name): Fn => ({ name, doc: '', params: [], ret: ['int'], body: [], extern: true, method: true, reads: true })),
  { name: 'siteIv', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteIvIns', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'lo', ty: 'int' }, { name: 'hi', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  // (the adopted blocks: siteAdN of them, block k the ints siteAd(3 k ..): its first row, rows, adopted
  // count; siteBase: the stamp before this parse's first)
  ...['siteAdN', 'siteBase'].map((name): Fn => ({ name, doc: '', params: [], ret: ['int'], body: [], extern: true, method: true, reads: true })),
  { name: 'siteAd', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteAdSet', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'x', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteAdPush', doc: '', params: [{ name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }, { name: 'c', ty: 'int' }], ret: [], body: [], extern: true, method: true },
];
const TABLE = { tb: ['siteNew', 'siteNewSet'], old: ['siteOld', 'siteOldSet'] } as const;
const cell = (list: 'tb' | 'old', o: Expr, f: number): Expr => call(TABLE[list][0], f === 0 ? o : bin('add', o, n(f)));
const setCell = (list: 'tb' | 'old', o: Expr, f: number, e: Expr): Stmt => ({ k: 'run', call: call(TABLE[list][1], f === 0 ? o : bin('add', o, n(f)), e) });

// Row `at` of the table: a node a site made (positions absolute; stored relative from siteSuf on).
const ROW_ARGS = ['tokStart', 'tokEnd', 'ext', 'size', 'off', 'end', 'headOff', 'headEnd', 'rid', 'kind'];
const siteRowFn = (zoned: boolean): Fn => ({
  name: 'siteRow',
  doc: '',
  method: true,
  params: [{ name: 'at', ty: 'int' }, ...ROW_ARGS.map((name) => ({ name, ty: 'int' as const }))],
  ret: [],
  body: [
    { k: 'run', call: call('siteRoom', bin('add', v('at'), n(1))) },
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('at')) },
    ...(zoned ? [
      { k: 'let', name: 'dt', ty: 'int', init: n(0) } as Stmt,
      { k: 'let', name: 'db', ty: 'int', init: n(0) } as Stmt,
      { k: 'if', c: bin('ge', v('tokStart'), call('siteSuf')), then: [{ k: 'set', name: 'dt', e: call('siteSd') }, { k: 'set', name: 'db', e: call('siteSb') }] } as Stmt,
    ] : []),
    ...ROW_ARGS.map((name, f): Stmt => setCell('tb', v('o'), f, !zoned || f === T.size || f >= T.rid ? v(name) : bin('sub', v(name), v(TOK_F.includes(f) ? 'dt' : 'db')))),
  ],
});

// An old row about to be adopted after the edit, its handle to be moved by the edit's deltas:
// 1: shift its handle now (its block, the row and its sub-rows, is recorded); 0: it is moved already
// (its block was shifted before in this edit: its handle was replaced then; or it lies inside a block
// shifted before); -1: do not adopt it (a sub-row's block was shifted on its own, so shifting this one
// would move that node twice; or a several-handle row inside a shifted block, whose leaf handles the
// shift may have replaced). The recorded blocks are searched (they are in order), no row is marked.
const siteShift: Fn = {
  name: 'siteShift',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('r')) },
    { k: 'let', name: 'hi', ty: 'int', init: call('siteIvLen') },
    { k: 'let', name: 'lo', ty: 'int', init: n(0) },
    // (lo: the first block that starts after r)
    { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
      { k: 'let', name: 'mid', ty: 'int', init: bin('shr', bin('add', v('lo'), v('hi')), n(1)) },
      { k: 'if', c: bin('le', call('siteIv', bin('shl', v('mid'), n(1))), v('r')), then: [{ k: 'set', name: 'lo', e: bin('add', v('mid'), n(1)) }], else: [{ k: 'set', name: 'hi', e: v('mid') }] },
    ] },
    { k: 'if', c: bin('and', bin('gt', v('lo'), n(0)), bin('lt', v('r'), call('siteIv', bin('sub', bin('shl', v('lo'), n(1)), n(1))))), then: [
      { k: 'if', c: bin('eq', call('siteIv', bin('shl', bin('sub', v('lo'), n(1)), n(1))), v('r')), then: [ret(n(0))] },
      { k: 'if', c: bin('eq', kindOf(cell('old', v('o'), T.flags)), n(2)), then: [ret(n(-1))] },
      ret(n(0)),
    ] },
    { k: 'let', name: 'end', ty: 'int', init: bin('add', v('r'), cell('old', v('o'), T.size)) },
    { k: 'if', c: bin('and', bin('lt', v('lo'), call('siteIvLen')), bin('lt', call('siteIv', bin('shl', v('lo'), n(1))), v('end'))), then: [ret(n(-1))] },
    { k: 'run', call: call('siteIvIns', v('lo'), v('r'), v('end')) },
    ret(n(1)),
  ],
};

// The old row a site at token `pos` may adopt for row key `rid`, or -1. Before the edit (pos < prefix)
// the old row at the same token, when its parse read only unchanged tokens (ext <= prefix: a node's
// end can be decided by tokens after it, so its own tokens are not enough), searched among rows
// [0, siteGa) (siteZone: the rows that start before the edit, absolute); after it (pos >= sufStart) the
// old row at the token the edit moved here, among rows [siteGr, rows) (the rows that start after it,
// relative to the end: the token is pos - siteSd, the new token count). The row found by a search on
// token start (the first row that starts at or after the token: of the rows that start at it, the
// outermost). The parse moves forward, so the search starts at `hint` (the row after the last block
// adopted): the rows from there are probed 1, 2, 4, ... ahead until one starts at or after the token,
// and the binary search runs inside the last step; a token before the hint (the parse went back)
// searches the rows before it.
const siteSeek: Fn = {
  name: 'siteSeek',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'pos', ty: 'int' }, { name: 'rid', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'sufStart', ty: 'int' }, { name: 'hint', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'i', ty: 'int', init: v('pos') },
    { k: 'let', name: 'z0', ty: 'int', init: n(0) },
    { k: 'let', name: 'z1', ty: 'int', init: call('siteGa') },
    { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [
      { k: 'if', c: bin('lt', v('pos'), v('sufStart')), then: [ret(n(-1))] },
      { k: 'set', name: 'i', e: bin('sub', v('pos'), call('siteSd')) },
      { k: 'set', name: 'z0', e: call('siteGr') },
      { k: 'set', name: 'z1', e: v('rows') },
    ] },
    { k: 'let', name: 'h', ty: 'int', init: v('hint') },
    { k: 'if', c: bin('lt', v('h'), v('z0')), then: [{ k: 'set', name: 'h', e: v('z0') }] },
    { k: 'if', c: bin('gt', v('h'), v('z1')), then: [{ k: 'set', name: 'h', e: v('z1') }] },
    { k: 'let', name: 'lo', ty: 'int', init: v('z0') },
    { k: 'let', name: 'hi', ty: 'int', init: v('z1') },
    { k: 'if', c: bin('and', bin('gt', v('h'), v('z0')), bin('ge', cell('old', rowAt(bin('sub', v('h'), n(1))), T.start), v('i'))), then: [
      { k: 'set', name: 'hi', e: v('h') },
    ], else: [
      { k: 'set', name: 'lo', e: v('h') },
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
    { k: 'if', c: bin('ge', v('lo'), v('z1')), then: [ret(n(-1))] },
    { k: 'let', name: 'o', ty: 'int', init: rowAt(v('lo')) },
    { k: 'if', c: bin('or', bin('ne', cell('old', v('o'), T.start), v('i')), bin('ne', cell('old', v('o'), T.rid), v('rid'))), then: [ret(n(-1))] },
    { k: 'if', c: bin('and', bin('lt', v('pos'), v('prefix')), bin('gt', cell('old', v('o'), T.ext), v('prefix'))), then: [ret(n(-1))] },
    ret(v('lo')),
  ],
};
// The first of the old table's `rows` rows whose start is at or after token `tok` (`n`: the old token
// count, which a row relative to the end adds to its start).
const siteAt: Fn = {
  name: 'siteAt',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'tok', ty: 'int' }, { name: 'n', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'lo', ty: 'int', init: n(0) },
    { k: 'let', name: 'hi', ty: 'int', init: v('rows') },
    { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
      { k: 'let', name: 'mid', ty: 'int', init: bin('shr', bin('add', v('lo'), v('hi')), n(1)) },
      { k: 'let', name: 's', ty: 'int', init: cell('old', rowAt(v('mid')), T.start) },
      { k: 'if', c: bin('lt', v('s'), n(0)), then: [{ k: 'set', name: 's', e: bin('add', v('s'), v('n')) }] },
      { k: 'if', c: bin('lt', v('s'), v('tok')), then: [{ k: 'set', name: 'lo', e: bin('add', v('mid'), n(1)) }], else: [{ k: 'set', name: 'hi', e: v('mid') }] },
    ] },
    ret(v('lo')),
  ],
};
// Old rows [from, to): their positions moved by dt tokens and db bytes.
const siteConv: Fn = {
  name: 'siteConv',
  doc: '',
  method: true,
  params: [{ name: 'from', ty: 'int' }, { name: 'to', ty: 'int' }, { name: 'dt', ty: 'int' }, { name: 'db', ty: 'int' }],
  ret: [],
  body: [
    { k: 'let', name: 'b', ty: 'int', init: rowAt(v('from')) },
    { k: 'for', v: '_k', from: v('from'), to: v('to'), body: [
      ...TOK_F.map((f): Stmt => setCell('old', v('b'), f, bin('add', cell('old', v('b'), f), v('dt')))),
      ...BYTE_F.map((f): Stmt => setCell('old', v('b'), f, bin('add', cell('old', v('b'), f), v('db')))),
      { k: 'set', name: 'b', e: bin('add', v('b'), W) },
    ] },
  ],
};
// Before an edit's parse: the old table's rows (`rows`; `n` tokens and `len` bytes of the old text)
// that start before the edit (before token `prefix`) made absolute, and those that start after it (at
// or after old token `oldSuf`) made relative to the end; only the rows between this edit and the one
// that made the table change (typing at one place: none). A table keeps the absolute rows before the
// relative ones (both ascend with their start), so the first relative row is found by a search.
const siteZone: Fn = {
  name: 'siteZone',
  doc: '',
  method: true,
  params: [{ name: 'rows', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'oldSuf', ty: 'int' }, { name: 'n', ty: 'int' }, { name: 'len', ty: 'int' }],
  ret: [],
  body: [
    { k: 'let', name: 'lo', ty: 'int', init: n(0) },
    { k: 'let', name: 'hi', ty: 'int', init: v('rows') },
    { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
      { k: 'let', name: 'mid', ty: 'int', init: bin('shr', bin('add', v('lo'), v('hi')), n(1)) },
      { k: 'if', c: bin('ge', cell('old', rowAt(v('mid')), T.start), n(0)), then: [{ k: 'set', name: 'lo', e: bin('add', v('mid'), n(1)) }], else: [{ k: 'set', name: 'hi', e: v('mid') }] },
    ] },
    { k: 'let', name: 'ga', ty: 'int', init: call('siteAt', v('rows'), v('prefix'), v('n')) },
    { k: 'let', name: 'gr', ty: 'int', init: call('siteAt', v('rows'), v('oldSuf'), v('n')) },
    { k: 'if', c: bin('lt', v('lo'), v('ga')), then: [{ k: 'run', call: call('siteConv', v('lo'), v('ga'), v('n'), v('len')) }] },
    { k: 'if', c: bin('lt', v('gr'), v('lo')), then: [{ k: 'run', call: call('siteConv', v('gr'), v('lo'), bin('sub', n(0), v('n')), bin('sub', n(0), v('len'))) }] },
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

// ── The entry group's front end (parser-ir.ts SitePlan.entry) ──
// Its rows are the iterations of the entry repetition (and plan B's head before them): none nests,
// they partition the tokens in order, so both a row's start and its end ascend with the row.
// MULTI-SLOT rows (EntryGroup.multi: plan B, an iteration that left k != 1 slots): the iteration is
// a HEAD row (kind 3: its tokens, ext, size k + 1, row id) after k SLOT rows (row id 0, adoptable by
// no site alone: each its slot's first token, the head's token end and ext, its slot's span, kind and
// handle). A slot row ends where its head ends, so token ends still ascend; post-order and "size - 1
// rows before it" hold. A grammar whose iterations leave one slot each prints the functions below
// without the slot-row steps (`multi` false): the same algorithm with nothing to step over.
// The old row a site at token `pos` may adopt, or -1: the same tests as siteSeek (before the edit: the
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
// Old rows r.. (`rows` of them: one row with its sub-rows, or a run of such blocks) become rows at.. of
// the new table as they are: one block. Nothing in a row is rewritten: its positions are absolute
// before the edit and relative to the end after it (siteZone).
const siteTakeRows: Fn = {
  name: 'siteTakeRows',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }],
  ret: [],
  body: [
    { k: 'run', call: call('siteRoom', bin('add', v('at'), v('rows'))) },
    { k: 'run', call: call('siteTake', v('r'), v('at'), v('rows')) },
  ],
};
// ADOPTED COUNT (Align.Reused): an undo drops rows (a failed site, a longest match's loser, a reset to a
// mark), so a block adopted may not stay. Each block adopted is listed (siteAdopted: its first row, rows
// and count) and its first row stamped with the list index + 1 + siteBase (stamps rise across a
// document's parses). At the end (siteReused) a listed block counts when it lies inside the table and
// its first row still holds its stamp: a row the table keeps was written after the last undo below it
// (a slot filled, a block taken, a move), and every write puts its own stamp, an earlier parse's, or
// none, so a block an undo dropped has lost it. O(1) per block, nothing per row.
const siteAdopted: Fn = {
  name: 'siteAdopted',
  doc: '',
  method: true,
  params: [{ name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }, { name: 'c', ty: 'int' }],
  ret: [],
  body: [
    // (a parse that adopted 2^28 blocks past its base, beyond what a parse does: the rest go uncounted
    // rather than overflow a row's flags; siteBegin restarts the stamps of a document past 2^28)
    { k: 'if', c: bin('ge', bin('add', call('siteBase'), call('siteAdN')), n(1 << 29)), then: [ret()] },
    { k: 'let', name: 'o', ty: 'int', init: bin('add', rowAt(v('at')), n(T.flags)) },
    { k: 'run', call: call('siteNewSet', v('o'), bin('add', kindOf(call('siteNew', v('o'))), bin('shl', bin('add', bin('add', call('siteBase'), call('siteAdN')), n(1)), n(2)))) },
    { k: 'run', call: call('siteAdPush', v('at'), v('rows'), v('c')) },
  ],
};
const siteReused: Fn = {
  name: 'siteReused',
  doc: '',
  method: true,
  params: [{ name: 'tn', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'sum', ty: 'int', init: n(0) },
    { k: 'for', v: 'k', from: n(0), to: call('siteAdN'), body: [
      { k: 'let', name: 'q', ty: 'int', init: bin('add', bin('shl', v('k'), n(1)), v('k')) },
      { k: 'let', name: 'at', ty: 'int', init: call('siteAd', v('q')) },
      { k: 'if', c: bin('and', bin('le', bin('add', v('at'), call('siteAd', bin('add', v('q'), n(1)))), v('tn')),
        bin('eq', stampOf(cell('tb', rowAt(v('at')), T.flags)), bin('add', bin('add', call('siteBase'), v('k')), n(1)))), then: [
        { k: 'set', name: 'sum', e: bin('add', v('sum'), call('siteAd', bin('add', v('q'), n(2)))) },
      ] },
    ] },
    ret(v('sum')),
  ],
};
// The listed blocks after siteMove(lo, mid, hi): a block from mid on moves down by mid - lo with its
// rows. The blocks the table keeps are listed in row order (a block listed after another starts where
// the table had grown past it), so the list is walked back to the first that starts before lo; a block
// dropped (from lo to mid, or by an earlier undo) is moved or left as it is: its stamp is gone.
const siteAdDown: Fn = {
  name: 'siteAdDown',
  doc: '',
  method: true,
  params: [{ name: 'lo', ty: 'int' }, { name: 'mid', ty: 'int' }],
  ret: [],
  body: [
    { k: 'let', name: 'k', ty: 'int', init: call('siteAdN') },
    { k: 'while', c: bin('gt', v('k'), n(0)), body: [
      { k: 'set', name: 'k', e: bin('sub', v('k'), n(1)) },
      { k: 'let', name: 'q', ty: 'int', init: bin('add', bin('shl', v('k'), n(1)), v('k')) },
      { k: 'let', name: 'at', ty: 'int', init: call('siteAd', v('q')) },
      { k: 'if', c: bin('lt', v('at'), v('lo')), then: [{ k: 'break' }] },
      { k: 'if', c: bin('ge', v('at'), v('mid')), then: [{ k: 'run', call: call('siteAdSet', v('q'), bin('sub', v('at'), bin('sub', v('mid'), v('lo')))) }] },
    ] },
  ],
};
/** The nested tables' functions (rows in pre-order). */
export const SITE_FNS: Fn[] = [...SITE_EXTERNS, ...ZONE_EXTERNS, SITE_TAKE, siteRowFn(true), siteSeek, siteAt, siteConv, siteZone, siteShift, siteTakeRows, siteMove, siteAdopted, siteReused, siteAdDown];
// An entry group's rows are never moved by a longest match (the entry rule has one alternative), have no
// index, and need no marks (siteShift's, siteTakeRows'): a row is adopted at most once in an edit and
// never dropped again, the entry repetition never going back over an iteration, so the engine
// counts the rows it adopts. `siteTake`: old rows from.. (`rows` of them) copied to rows at.. of the
// new table as one block (room made before).
export const entrySiteFns = (multi: boolean): Fn[] => [...SITE_EXTERNS, SITE_TAKE, siteRowFn(false), seekFn(multi), runFn(multi), siteTakeRun];

// The row-table functions of a grammar with reuse sites (nested ones, or an entry group: one or the
// other), as methods of the engine `lowering` names (the engine prints the five externs).
export function siteFamilyFns(ir: ParserIR): Fn[] {
  if (hasSites(ir)) return SITE_FNS;
  if (!hasEntrySites(ir)) throw new Error(`reuse sites: grammar ${ir.grammarName} has none`);
  return entrySiteFns(ir.sites!.entry!.multi);
}
// omit: functions the engine never calls (a target whose library is printed by need: Go's siteMove
// without a recording longest match).
export function emitSiteFamily(ir: ParserIR, lowering: Lowering, omit: string[] = []): string {
  return printFns(lowering, siteFamilyFns(ir).filter((f) => !omit.includes(f.name)), [], []);
}
