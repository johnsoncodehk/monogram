// Incremental reuse family: the row table of the reuse sites (parser-ir.ts SitePlan), authored once
// and printed for each target through its `Lowering`. Each target's engine and builder parse a site,
// shift adopted handles and build the new root; this family records, finds, copies and moves rows.

import { type ParserIR, hasSites, hasEntrySites, SITE_W, SPAN_ROW_W } from './parser-ir.ts';
import { type Expr, type Fn, type Lowering, type Stmt, printFns } from './algo-ir.ts';

const v = (name: string): Expr => ({ k: 'var', name });
const n = (k: number): Expr => ({ k: 'int', v: k });
const bin = (op: (Expr & { k: 'bin' })['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const ret = (...es: Expr[]): Stmt => ({ k: 'return', es });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });

// ── REUSE SITES (parser-ir.ts SitePlan): the row table ──
// A row is SITE_W ints: the node's tokens [tokStart, tokEnd), ext (one past the furthest token its
// parse read), size (the rows of its subtree, itself included), the site rule's row key, and flags: the slot's kind (0: the builder dropped the node, 1:
// one handle, 2: several; bits 0-1), the levels its call reached (the nesting limit, parser-ir.ts
// DepthPlan: a bound in DEPTH_QUANT steps, bits 2-6: an adoption needs that many levels left). (A nested table's parse
// writes slots, not rows: siteTakeRows.) The handles are a parallel list each target keeps.
// A target that pushes an adopted node with its span (Lowering.rowSpans: SPAN_ROW_W ints) has the slot's after them: off, end, headOff, headEnd. Sub-rows
// exist only under a one-handle row: the builder's shift moves that subtree in place.
// Rows are in PRE-order: a row's slot is taken when its site opens and filled when it closes, its
// sub-rows are the size - 1 rows AFTER it, token START ascends with the row, so the outermost row that
// starts at a token is the first row with start >= the token: one search, no index. (An entry group
// without nested sites keeps its flat table: the front end below.)
// POSITIONS: a row that starts at or after the first token after the edit that made the table holds
// its positions relative to the text's end (tokens minus the token count, bytes minus the text length;
// its start is then negative, which is how a reader tells), every other row absolute, and the absolute
// rows come before the relative ones (siteZone keeps it; the validators check it). So the rows an
// edit takes from before and after it stay as they are: the next edit converts the
// rows between the two edit points only (siteZone) and reads the rows after it by adding its counts.
const T = { start: 0, end: 1, ext: 2, size: 3, rid: 4, flags: 5, off: 6, endOff: 7, headOff: 8, headEnd: 9 } as const;
const TOK_F: number[] = [T.start, T.end, T.ext];
// A flags int's kind.
const kindOf = (f: Expr): Expr => bin('sub', f, bin('shl', bin('shr', f, n(2)), n(2)));
// The first bit above a flags int's kind and reach: set in a slot that is a run of old rows (siteTakeRows).
const FLAG_RUN = 7;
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
  ...['siteSuf', 'siteSd', 'siteSb', 'siteIvLen'].map((name): Fn => ({ name, doc: '', params: [], ret: ['int'], body: [], extern: true, method: true, reads: true })),
  { name: 'siteIv', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true, method: true, reads: true },
  { name: 'siteIvIns', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'lo', ty: 'int' }, { name: 'hi', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  // siteIvCut(n): the list cut to its first n blocks.
  { name: 'siteIvCut', doc: '', params: [{ name: 'n', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  // The document's table changed in place (siteCommit), rows with their handles: siteOldRoom(rows) makes room for that many
  // (all of it, before a row is written), siteOldMove(from, to, rows) moves a block (the two places may overlap),
  // siteKeep(i, at, n) writes n slots of the parse's table from slot i as its rows from `at`, siteOldEnd(rows) cuts it to its rows.
  { name: 'siteOldRoom', doc: '', params: [{ name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteOldMove', doc: '', params: [{ name: 'from', ty: 'int' }, { name: 'to', ty: 'int' }, { name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteKeep', doc: '', params: [{ name: 'i', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'n', ty: 'int' }], ret: [], body: [], extern: true, method: true },
  { name: 'siteOldEnd', doc: '', params: [{ name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true },
];
const TABLE = { tb: ['siteNew', 'siteNewSet'], old: ['siteOld', 'siteOldSet'] } as const;
const cell = (list: 'tb' | 'old', o: Expr, f: number): Expr => call(TABLE[list][0], f === 0 ? o : bin('add', o, n(f)));
const setCell = (list: 'tb' | 'old', o: Expr, f: number, e: Expr): Stmt => ({ k: 'run', call: call(TABLE[list][1], f === 0 ? o : bin('add', o, n(f)), e) });

// The functions, for rows with the nodes' spans in them or without (Lowering.rowSpans).
const siteFns = (spans: boolean) => {
  const W = n(spans ? SPAN_ROW_W : SITE_W);
  // A row's first int: 10 r or 6 r as two shifts (the algorithm IR has no multiplication).
  const rowAt = (r: Expr): Expr => bin('add', bin('shl', r, n(spans ? 3 : 2)), bin('shl', r, n(1)));
  const BYTE_F: number[] = spans ? [T.off, T.endOff, T.headOff, T.headEnd] : [];
  const byteParam = (name: string): Fn['params'] => (spans ? [{ name, ty: 'int' }] : []);

  // Row `at` of the table: a node a site made (positions absolute; stored relative from siteSuf on).
  const ROW_ARGS: [string, number][] = [
    ['tokStart', T.start], ['tokEnd', T.end], ['ext', T.ext], ['size', T.size],
    ...(spans ? [['off', T.off], ['end', T.endOff], ['headOff', T.headOff], ['headEnd', T.headEnd]] as [string, number][] : []),
    ['rid', T.rid], ['kind', T.flags],
  ];
  const siteRowFn = (zoned: boolean): Fn => ({
    name: 'siteRow',
    doc: '',
    method: true,
    params: [{ name: 'at', ty: 'int' }, ...ROW_ARGS.map(([name]) => ({ name, ty: 'int' as const }))],
    ret: [],
    body: [
      { k: 'run', call: call('siteRoom', bin('add', v('at'), n(1))) },
      { k: 'let', name: 'o', ty: 'int', init: rowAt(v('at')) },
      ...(zoned ? [
        { k: 'let', name: 'dt', ty: 'int', init: n(0) } as Stmt,
        ...(spans ? [{ k: 'let', name: 'db', ty: 'int', init: n(0) } as Stmt] : []),
        { k: 'if', c: bin('ge', v('tokStart'), call('siteSuf')), then: [{ k: 'set', name: 'dt', e: call('siteSd') }, ...(spans ? [{ k: 'set', name: 'db', e: call('siteSb') } as Stmt] : [])] } as Stmt,
      ] : []),
      ...ROW_ARGS.map(([name, f]): Stmt => setCell('tb', v('o'), f, !zoned || f === T.size || f === T.rid || f === T.flags ? v(name) : bin('sub', v(name), v(TOK_F.includes(f) ? 'dt' : 'db')))),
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
  // end can be decided by tokens after it, so its own tokens are not enough); after it (pos >= sufStart)
  // the old row at the token the edit moved here, which a row there holds relative to the end (the
  // token pos - siteSd, the new token count). The row found by a search on the start as the row holds
  // it, read UNSIGNED: an absolute start is >= 0 and a relative one < 0, and the absolute rows come
  // before the relative ones, each ascending, so read unsigned the starts ascend over the whole table
  // (a start, absolute or relative, is found among the rows holding it that way; the rows between the
  // zones hold starts inside the edit, which no search asks for). The first row that starts at or after
  // the token: of the rows that start at it, the outermost. The parse moves forward, so the search
  // starts at `hint` (the row after the last block adopted): the rows from there are probed 1, 2, 4, ...
  // ahead until one starts at or after the token, and the binary search runs inside the last step; a
  // token before the hint (the parse went back) searches the rows before it.
  const siteSeek: Fn = {
    name: 'siteSeek',
    doc: '',
    method: true,
    params: [{ name: 'rows', ty: 'int' }, { name: 'pos', ty: 'int' }, { name: 'rid', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'sufStart', ty: 'int' }, { name: 'hint', ty: 'int' }],
    ret: ['int'],
    body: [
      { k: 'let', name: 'i', ty: 'int', init: v('pos') },
      { k: 'if', c: bin('ge', v('pos'), v('prefix')), then: [
        { k: 'if', c: bin('lt', v('pos'), v('sufStart')), then: [ret(n(-1))] },
        { k: 'set', name: 'i', e: bin('sub', v('pos'), call('siteSd')) },
        // (the end of the text, i 0: no row starts there; a relative start is < 0)
        { k: 'if', c: bin('ge', v('i'), n(0)), then: [ret(n(-1))] },
      ] },
      { k: 'let', name: 'lo', ty: 'int', init: n(0) },
      { k: 'let', name: 'hi', ty: 'int', init: v('rows') },
      { k: 'if', c: bin('and', bin('gt', v('hint'), n(0)), { k: 'not', e: bin('ult', cell('old', rowAt(bin('sub', v('hint'), n(1))), T.start), v('i')) }), then: [
        { k: 'set', name: 'hi', e: v('hint') },
      ], else: [
        { k: 'set', name: 'lo', e: v('hint') },
        { k: 'let', name: 'step', ty: 'int', init: n(1) },
        { k: 'while', c: bin('lt', v('lo'), v('hi')), body: [
          { k: 'let', name: 'q', ty: 'int', init: bin('sub', bin('add', v('lo'), v('step')), n(1)) },
          { k: 'if', c: bin('ge', v('q'), v('hi')), then: [{ k: 'break' }] },
          { k: 'if', c: bin('ult', cell('old', rowAt(v('q')), T.start), v('i')), then: [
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
        { k: 'if', c: bin('ult', cell('old', rowAt(v('mid')), T.start), v('i')), then: [{ k: 'set', name: 'lo', e: bin('add', v('mid'), n(1)) }], else: [{ k: 'set', name: 'hi', e: v('mid') }] },
      ] },
      { k: 'if', c: bin('ge', v('lo'), v('rows')), then: [ret(n(-1))] },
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
    params: [{ name: 'from', ty: 'int' }, { name: 'to', ty: 'int' }, { name: 'dt', ty: 'int' }, ...byteParam('db')],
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
  // Before an edit's parse: the old table's rows (`rows`; `n` tokens and, with spans, `len` bytes of the old text)
  // that start before the edit (before token `prefix`) made absolute, and those that start after it (at
  // or after old token `oldSuf`) made relative to the end; only the rows between this edit and the one
  // that made the table change (typing at one place: none). A table keeps the absolute rows before the
  // relative ones (both ascend with their start), so the first relative row is found by a search.
  const siteZone: Fn = {
    name: 'siteZone',
    doc: '',
    method: true,
    params: [{ name: 'rows', ty: 'int' }, { name: 'prefix', ty: 'int' }, { name: 'oldSuf', ty: 'int' }, { name: 'n', ty: 'int' }, ...byteParam('len')],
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
      { k: 'if', c: bin('lt', v('lo'), v('ga')), then: [{ k: 'run', call: call('siteConv', v('lo'), v('ga'), v('n'), ...(spans ? [v('len')] : [])) }] },
      { k: 'if', c: bin('lt', v('gr'), v('lo')), then: [{ k: 'run', call: call('siteConv', v('gr'), v('lo'), bin('sub', n(0), v('n')), ...(spans ? [bin('sub', n(0), v('len'))] : [])) }] },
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
    params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'count', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, ...byteParam('byteDelta')],
    ret: [],
    body: [
      { k: 'run', call: call('siteRoom', bin('add', v('at'), v('count'))) },
      { k: 'run', call: call('siteTake', v('r'), v('at'), v('count')) },
      { k: 'if', c: spans ? bin('or', bin('ne', v('tokDelta'), n(0)), bin('ne', v('byteDelta'), n(0))) : bin('ne', v('tokDelta'), n(0)), then: [
        { k: 'let', name: 'b', ty: 'int', init: rowAt(v('at')) },
        { k: 'for', v: '_k', from: n(0), to: v('count'), body: [
          ...[T.start, T.end, T.ext].map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('tb', v('b'), f), v('tokDelta')))),
          ...BYTE_F.map((f): Stmt => setCell('tb', v('b'), f, bin('add', cell('tb', v('b'), f), v('byteDelta')))),
          { k: 'set', name: 'b', e: bin('add', v('b'), W) },
        ] },
      ] },
    ],
  };

  const SITE_TAKE: Fn = { name: 'siteTake', doc: '', params: [{ name: 'from', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }], ret: [], body: [], extern: true, method: true };
  // ── What a parse adopts, and the table after it ──
  // A parse's table holds SLOTS: a row the parse made (its size counts slots), or a RUN of old rows it adopted (one row
  // with its sub-rows, or such blocks one after the other), in one slot whatever its length: its first row's start (a site
  // asks whether the slot before it starts at its token), the first old row, their number, and in the flags' place
  // 1 << FLAG_RUN, which no made row has. An undo cuts the table back to a length it had, so a run already in it is never
  // made longer: it may outlive what was adopted after it. No row is copied and the old table is not written, whatever is
  // tried and undone.
  // A row holds at least one token (a site makes none for a node without: `pos > s0`), so a parse that adopted a run stands
  // behind the start of each of its rows and can neither adopt one of them again nor, later, one before them: siteCommit's order rests on that.
  const RUN = { next: T.start, from: T.end, at: T.ext, rows: T.size, up: T.rid, tail: T.flags } as const;
  const siteTakeRows: Fn = {
    name: 'siteTakeRows',
    doc: '',
    method: true,
    params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'rows', ty: 'int' }],
    ret: [],
    body: [
      { k: 'run', call: call('siteRoom', bin('add', v('at'), n(1))) },
      { k: 'let', name: 'o', ty: 'int', init: rowAt(v('at')) },
      setCell('tb', v('o'), T.start, cell('old', rowAt(v('r')), T.start)),
      setCell('tb', v('o'), RUN.from, v('r')),
      setCell('tb', v('o'), RUN.rows, v('rows')),
      setCell('tb', v('o'), T.flags, n(1 << FLAG_RUN)),
    ],
  };
  // An ACCEPTED parse's table (`tn` slots) becomes the document's: the old table is changed in place. A run that stays
  // where it was costs nothing, whatever its length; one that moves is moved as one block, and so are the made rows between two. Runs
  // stand in the order of their old rows and share none, so: first the runs that move up, the last one first, then,
  // from the front, the runs that move down and the made rows; no block is written over one still to be moved.
  // Returns the old rows that stayed (Align.Reused); 0: none did, and nothing is changed (the parse's own table is the document's: its slots are rows).
  // The first walk turns a made row's size from slots to rows (the open rows and their last slots lie on top of the
  // shifted-blocks list), gives each run its new place, joins to it the runs that go on
  // where it ends (RUN.tail: the slot after them; no undo comes any more) and links the runs, first to last (RUN.next)
  // and those that move up, last to first (RUN.up: slot + 1).
  const isRun = (o: Expr): Expr => bin('ge', cell('tb', o, T.flags), n(1 << FLAG_RUN));
  const top = (back: number): Expr => call('siteIv', bin('sub', bin('shl', v('d'), n(1)), n(back)));
  const close: Stmt[] = [
    { k: 'let', name: 'q', ty: 'int', init: rowAt(top(2)) },
    setCell('tb', v('q'), T.size, bin('sub', v('at'), cell('tb', v('q'), T.size))),
    { k: 'set', name: 'd', e: bin('sub', v('d'), n(1)) },
    { k: 'run', call: call('siteIvCut', v('d')) },
  ];
  const siteCommit: Fn = {
    name: 'siteCommit',
    doc: '',
    method: true,
    params: [{ name: 'tn', ty: 'int' }],
    ret: ['int'],
    body: [
      { k: 'let', name: 'base', ty: 'int', init: call('siteIvLen') },
      { k: 'let', name: 'd', ty: 'int', init: v('base') },
      { k: 'let', name: 'at', ty: 'int', init: n(0) },
      { k: 'let', name: 'kept', ty: 'int', init: n(0) },
      { k: 'let', name: 'up', ty: 'int', init: n(0) },
      { k: 'let', name: 'first', ty: 'int', init: n(0) },
      { k: 'let', name: 'last', ty: 'int', init: n(0) },
      { k: 'let', name: 'tail', ty: 'int', init: bin('sub', n(0), n(1)) },
      { k: 'for', v: 'i', from: n(0), to: v('tn'), body: [
        { k: 'while', c: bin('and', bin('gt', v('d'), v('base')), bin('le', top(1), v('i'))), body: close },
        { k: 'let', name: 'o', ty: 'int', init: rowAt(v('i')) },
        { k: 'let', name: 'c', ty: 'int', init: cell('tb', v('o'), T.size) },
        { k: 'if', c: isRun(v('o')), then: [
          { k: 'let', name: 'l', ty: 'int', init: rowAt(v('last')) },
          { k: 'if', c: bin('and', bin('eq', v('i'), v('tail')), bin('eq', bin('add', cell('tb', v('l'), RUN.from), cell('tb', v('l'), RUN.rows)), cell('tb', v('o'), RUN.from))), then: [
            setCell('tb', v('l'), RUN.rows, bin('add', cell('tb', v('l'), RUN.rows), v('c'))),
          ], else: [
            { k: 'if', c: bin('eq', v('kept'), n(0)), then: [{ k: 'set', name: 'first', e: v('i') }], else: [setCell('tb', v('l'), RUN.next, v('i')), setCell('tb', v('l'), RUN.tail, v('tail'))] },
            { k: 'set', name: 'last', e: v('i') },
            setCell('tb', v('o'), RUN.at, v('at')),
            { k: 'if', c: bin('gt', v('at'), cell('tb', v('o'), RUN.from)), then: [
              setCell('tb', v('o'), RUN.up, v('up')),
              { k: 'set', name: 'up', e: bin('add', v('i'), n(1)) },
            ] },
          ] },
          { k: 'set', name: 'tail', e: bin('add', v('i'), n(1)) },
          { k: 'set', name: 'kept', e: bin('add', v('kept'), v('c')) },
          { k: 'set', name: 'at', e: bin('add', v('at'), v('c')) },
        ], else: [
          { k: 'if', c: bin('gt', v('c'), n(1)), then: [
            { k: 'run', call: call('siteIvIns', v('d'), v('i'), bin('add', v('i'), v('c'))) },
            { k: 'set', name: 'd', e: bin('add', v('d'), n(1)) },
            setCell('tb', v('o'), T.size, v('at')),
          ] },
          { k: 'set', name: 'at', e: bin('add', v('at'), n(1)) },
        ] },
      ] },
      { k: 'while', c: bin('gt', v('d'), v('base')), body: close },
      { k: 'if', c: bin('eq', v('kept'), n(0)), then: [ret(n(0))] },
      setCell('tb', rowAt(v('last')), RUN.next, v('tn')),
      setCell('tb', rowAt(v('last')), RUN.tail, v('tail')),
      { k: 'run', call: call('siteOldRoom', v('at')) },
      { k: 'while', c: bin('gt', v('up'), n(0)), body: [
        { k: 'let', name: 'u', ty: 'int', init: rowAt(bin('sub', v('up'), n(1))) },
        { k: 'run', call: call('siteOldMove', cell('tb', v('u'), RUN.from), cell('tb', v('u'), RUN.at), cell('tb', v('u'), RUN.rows)) },
        { k: 'set', name: 'up', e: cell('tb', v('u'), RUN.up) },
      ] },
      { k: 'if', c: bin('gt', v('first'), n(0)), then: [{ k: 'run', call: call('siteKeep', n(0), n(0), v('first')) }] },
      { k: 'while', c: bin('lt', v('first'), v('tn')), body: [
        { k: 'let', name: 'w', ty: 'int', init: rowAt(v('first')) },
        { k: 'let', name: 'to', ty: 'int', init: cell('tb', v('w'), RUN.at) },
        { k: 'let', name: 'rows', ty: 'int', init: cell('tb', v('w'), RUN.rows) },
        { k: 'let', name: 'i1', ty: 'int', init: cell('tb', v('w'), RUN.tail) },
        { k: 'if', c: bin('lt', v('to'), cell('tb', v('w'), RUN.from)), then: [{ k: 'run', call: call('siteOldMove', cell('tb', v('w'), RUN.from), v('to'), v('rows')) }] },
        { k: 'set', name: 'first', e: cell('tb', v('w'), RUN.next) },
        { k: 'if', c: bin('gt', v('first'), v('i1')), then: [{ k: 'run', call: call('siteKeep', v('i1'), bin('add', v('to'), v('rows')), bin('sub', v('first'), v('i1'))) }] },
      ] },
      { k: 'run', call: call('siteOldEnd', v('at')) },
      ret(v('kept')),
    ],
  };
  // The nested tables' functions (rows in pre-order).
  const nested: Fn[] = [...SITE_EXTERNS, ...ZONE_EXTERNS.filter((f) => spans || f.name !== 'siteSb'), siteRowFn(true), siteSeek, siteAt, siteConv, siteZone, siteShift, siteTakeRows, siteMove, siteCommit];
  // An entry group's rows are never moved by a longest match (the entry rule has one alternative), have no
  // index, and need no marks (siteShift's, siteTakeRows'): a row is adopted at most once in an edit and
  // never dropped again, the entry repetition never going back over an iteration, so the engine
  // counts the rows it adopts. `siteTake`: old rows from.. (`rows` of them) copied to rows at.. of the
  // new table as one block (room made before).
  const entry = (multi: boolean): Fn[] => [...SITE_EXTERNS, SITE_TAKE, siteRowFn(false), seekFn(multi), runFn(multi), siteTakeRun];
  return { nested, entry };
};

// The row-table functions of a grammar with reuse sites (nested ones, or an entry group: one or the
// other), as methods of the engine `lowering` names (the engine prints the five externs).
export function siteFamilyFns(ir: ParserIR, spans: boolean): Fn[] {
  const { nested, entry } = siteFns(spans);
  if (hasSites(ir)) return nested;
  if (!hasEntrySites(ir)) throw new Error(`reuse sites: grammar ${ir.grammarName} has none`);
  return entry(ir.sites!.entry!.multi);
}
// omit: functions the engine never calls (a target whose library is printed by need: Go's siteMove
// without a recording longest match).
export function emitSiteFamily(ir: ParserIR, lowering: Lowering, omit: string[] = []): string {
  return printFns(lowering, siteFamilyFns(ir, lowering.rowSpans === true).filter((f) => !omit.includes(f.name)), [], []);
}
