// Incremental reuse family: the Doc's top-level entry reuse, authored once and printed for each
// target through its `Lowering`. An edit keeps the old top-level entries before it (the prefix)
// and adopts, shifted, the old entries after it (the suffix) once the re-parse of the middle
// reaches one of them.
//
// Entries partition the token stream in order (`EntryMeta`: an entry's tokens [tokStart, tokEnd),
// the tokens its parse read, ext, and its text span). So tokStart ascends, and an old suffix entry
// can be adopted at a new position exactly when the new stream has as many tokens left as the old
// one had from the entry's start: `oldN - tokStart == newN - pos` (tokens left, read in place; no
// per-edit array, 25f7e51).
//
// TRANSITION: this top-level mechanism (EntryMeta, REUSE_FNS, each target's tryReuseW) serves the
// grammars with a ReusePlan; a grammar without one uses reuse sites (SITE_FNS below). Exit: landing
// 4, `land/tree-reuse-unify`, expresses the plans as sites and deletes it (parser-ir.ts SitePlan).
//
// Boundary: the parse of one entry, the shifting of adopted handles and the building of the new
// root are each target's engine and builder; this family decides which entries are kept, where
// the re-parse starts, and when an entry is adopted or none can be any more.

import { type ParserIR, hasAdjacentSteps, hasSites, SITE_W } from './parser-ir.ts';
import { type Expr, type Fn, type Lowering, type MetaFlag, type RecordDecl, type Stmt, printFns } from './algo-ir.ts';
import { relexMode } from './relex-family.ts';

export const ENTRY_META: RecordDecl = {
  name: 'EntryMeta',
  fields: ['tokStart', 'tokEnd', 'ext', 'off', 'end', 'kidCount'].map((name) => ({ name, ty: 'pos' as const })),
};
const ENTRIES = 'recs_EntryMeta' as const;
const v = (name: string): Expr => ({ k: 'var', name });
const n = (k: number): Expr => ({ k: 'int', v: k });
const bin = (op: (Expr & { k: 'bin' })['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const len = (e: Expr): Expr => ({ k: 'len', e });
const fld = (list: string, i: Expr, f: string): Expr => ({ k: 'field', e: { k: 'at', list: v(list), i }, f });
const ret = (...es: Expr[]): Stmt => ({ k: 'return', es });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });

// The entries kept before the edit, [0, prefixLen): those whose parse read only the unchanged
// prefix tokens (ext <= prefix); and where the suffix candidates start, [suffixStart, len): the
// trailing entries (after the prefix) that start in the unchanged suffix tokens. With them the
// prefix's root kids: an entry's kids follow the ones before it (EntryMeta records only its
// kidCount), summed over the entries the edit keeps.
const reuseBounds: Fn = {
  name: 'reuseBounds',
  doc: '',
  params: [{ name: 'entries', ty: ENTRIES }, { name: 'prefix', ty: 'idx' }, { name: 'oldN', ty: 'idx' }, { name: 'suffix', ty: 'idx' }],
  ret: ['idx', 'idx', 'idx'],
  body: [
    { k: 'let', name: 'prefixLen', ty: 'idx', init: n(0) },
    { k: 'let', name: 'prefixKids', ty: 'idx', init: n(0) },
    { k: 'while', c: bin('and', bin('lt', v('prefixLen'), len(v('entries'))), bin('le', fld('entries', v('prefixLen'), 'ext'), v('prefix'))), body: [
      { k: 'set', name: 'prefixKids', e: bin('add', v('prefixKids'), fld('entries', v('prefixLen'), 'kidCount')) },
      { k: 'set', name: 'prefixLen', e: bin('add', v('prefixLen'), n(1)) },
    ] },
    { k: 'let', name: 'suffixStart', ty: 'idx', init: len(v('entries')) },
    { k: 'while', c: bin('and', bin('gt', v('suffixStart'), v('prefixLen')), bin('ge', fld('entries', bin('sub', v('suffixStart'), n(1)), 'tokStart'), bin('sub', v('oldN'), v('suffix')))), body: [
      { k: 'set', name: 'suffixStart', e: bin('sub', v('suffixStart'), n(1)) },
    ] },
    ret(v('prefixLen'), v('suffixStart'), v('prefixKids')),
  ],
};

// The hit test: with `left` tokens of the new stream left, the suffix candidate to adopt from (its
// index in suffixMeta), or -1. Only the unchanged suffix tokens can be adopted (left <= suffix);
// with no candidate, the end of the stream adopts nothing (index 0).
const reuseAdoptAt: Fn = {
  name: 'reuseAdoptAt',
  doc: '',
  params: [{ name: 'suffixMeta', ty: ENTRIES }, { name: 'oldN', ty: 'idx' }, { name: 'suffix', ty: 'idx' }, { name: 'left', ty: 'idx' }],
  ret: ['int'],
  body: [
    { k: 'if', c: bin('gt', v('left'), v('suffix')), then: [ret(n(-1))] },
    { k: 'if', c: bin('and', bin('eq', len(v('suffixMeta')), n(0)), bin('eq', v('left'), n(0))), then: [ret(n(0))] },
    { k: 'for', v: 'i', from: n(0), to: len(v('suffixMeta')), body: [
      { k: 'if', c: bin('eq', bin('sub', v('oldN'), fld('suffixMeta', v('i'), 'tokStart')), v('left')), then: [ret(v('i'))] },
    ] },
    ret(n(-1)),
  ],
};

// Whether no candidate can be adopted any more: fewer tokens are left than from the last
// candidate's start to the old end (candidates ascend, so the fewest of any), and the re-parse
// only consumes tokens.
const reuseGaveUp: Fn = {
  name: 'reuseGaveUp',
  doc: '',
  params: [{ name: 'suffixMeta', ty: ENTRIES }, { name: 'oldN', ty: 'idx' }, { name: 'left', ty: 'idx' }],
  ret: ['bool'],
  body: [
    { k: 'let', name: 'c', ty: 'idx', init: len(v('suffixMeta')) },
    ret(bin('and', bin('gt', v('c'), n(0)), bin('lt', v('left'), bin('sub', v('oldN'), fld('suffixMeta', bin('sub', v('c'), n(1)), 'tokStart'))))),
  ],
};

const ENTRY = 'rec_EntryMeta' as const;
const recField = (e: Expr, f: string): Expr => ({ k: 'field', e, f });

// An adopted entry moved by the edit: its tokens by tokDelta, its text by byteDelta.
const shiftEntryMeta: Fn = {
  name: 'shiftEntryMeta',
  doc: '',
  params: [{ name: 'm', ty: ENTRY, ref: true }, { name: 'byteDelta', ty: 'int' }, { name: 'tokDelta', ty: 'int' }],
  ret: [],
  body: [
    ...['tokStart', 'tokEnd', 'ext'].map((f): Stmt => ({ k: 'setField', name: 'm', f, e: bin('add', recField(v('m'), f), v('tokDelta')) })),
    ...['off', 'end'].map((f): Stmt => ({ k: 'setField', name: 'm', f, e: bin('add', recField(v('m'), f), v('byteDelta')) })),
  ],
};

// The new root's entries: the kept prefix, the re-parsed middle, and the adopted suffix from
// adoptFrom, moved by the edit; and the adopted entries' root kids, counted as they are moved.
const reuseEntries: Fn = {
  name: 'reuseEntries',
  doc: '',
  params: [{ name: 'prefixMeta', ty: ENTRIES }, { name: 'midMeta', ty: ENTRIES }, { name: 'suffixMeta', ty: ENTRIES }, { name: 'adoptFrom', ty: 'idx' }, { name: 'byteDelta', ty: 'int' }, { name: 'tokDelta', ty: 'int' }],
  ret: [ENTRIES, 'idx'],
  body: [
    { k: 'let', name: 'out', ty: ENTRIES, init: { k: 'newList', ty: ENTRIES, cap: bin('sub', bin('add', bin('add', len(v('prefixMeta')), len(v('midMeta'))), len(v('suffixMeta'))), v('adoptFrom')) } },
    { k: 'extend', list: 'out', from: v('prefixMeta') },
    { k: 'extend', list: 'out', from: v('midMeta') },
    { k: 'let', name: 'kids', ty: 'idx', init: n(0) },
    { k: 'for', v: 'i', from: v('adoptFrom'), to: len(v('suffixMeta')), body: [
      { k: 'let', name: 'em', ty: ENTRY, init: { k: 'at', list: v('suffixMeta'), i: v('i') } },
      { k: 'run', call: call('shiftEntryMeta', v('em'), v('byteDelta'), v('tokDelta')) },
      { k: 'push', list: 'out', e: v('em') },
      { k: 'set', name: 'kids', e: bin('add', v('kids'), recField(v('em'), 'kidCount')) },
    ] },
    ret(v('out'), v('kids')),
  ],
};

// The old root kid of entry `at`, given the prefix's prefixLen entries and their prefixKids kids:
// summed over the edited middle [prefixLen, at) only.
const reuseKids: Fn = {
  name: 'reuseKids',
  doc: '',
  params: [{ name: 'entries', ty: ENTRIES }, { name: 'prefixLen', ty: 'idx' }, { name: 'prefixKids', ty: 'idx' }, { name: 'at', ty: 'idx' }],
  ret: ['idx'],
  body: [
    { k: 'let', name: 'k', ty: 'idx', init: v('prefixKids') },
    { k: 'for', v: 'i', from: v('prefixLen'), to: v('at'), body: [
      { k: 'set', name: 'k', e: bin('add', v('k'), fld('entries', v('i'), 'kidCount')) },
    ] },
    ret(v('k')),
  ],
};

// The root's span over its entries: the first one's start, the last one's end (all zero without
// entries).
const reuseSpan: Fn = {
  name: 'reuseSpan',
  doc: '',
  params: [{ name: 'entries', ty: ENTRIES }],
  ret: ['pos', 'pos', 'pos', 'pos'],
  body: [
    { k: 'let', name: 'c', ty: 'idx', init: len(v('entries')) },
    { k: 'if', c: bin('eq', v('c'), n(0)), then: [ret(n(0), n(0), n(0), n(0))] },
    ret(fld('entries', n(0), 'off'), fld('entries', bin('sub', v('c'), n(1)), 'end'), fld('entries', n(0), 'tokStart'), fld('entries', bin('sub', v('c'), n(1)), 'tokEnd')),
  ],
};

// The edit's alignment of the old and new token streams: the tokens equal at the start (same kind,
// span, flags and text) and at the end (same kind, flags and text, the span moved by the text's
// length change), never overlapping. The flags are every flag the parser reads of a token: the
// newline flag, and an indent grammar's comment / multi-line-flow flags (`tokFl`: its sameLine
// steps read them; a comment that replaces white space of its length changes only a flag).
const mi = (m: string, f: 'kid' | 'off' | 'end'): Expr => ({ k: 'metaInt', m: v(m), f });
const mfl = (m: string, f: MetaFlag): Expr => ({ k: 'metaFlag', m: v(m), f });
const flagsNe = (tokFl: boolean): Expr => or(...(tokFl ? ['nl', 'cmt', 'flw'] as const : ['nl'] as const).map((f) => bin('ne', mfl('o', f), mfl('m', f))));
const text = (t: string, m: string): Expr => ({ k: 'metaText', text: v(t), m: v(m) });
const or = (...es: Expr[]): Expr => es.reduce((a, b) => bin('or', a, b));
const brk = (c: Expr): Stmt => ({ k: 'if', c, then: [{ k: 'break' }] });
// Whether token i of a stream begins where token i - 1 ends (an `adjacent` step's test): with such a
// step the parse of a token reads the gap before it, so an unchanged suffix token keeps its gap too.
const glued = (toks: string, i: string, t: string): Expr => bin('and', bin('gt', v(i), n(0)), bin('eq', mi(t, 'off'), { k: 'metaInt', m: { k: 'at', list: v(toks), i: bin('sub', v(i), n(1)) }, f: 'end' }));
const computeAlignCore = (tokFl: boolean, adj: boolean): Fn => ({
  name: 'computeAlignCore',
  doc: '',
  params: [{ name: 'oldText', ty: 'str' }, { name: 'oldToks', ty: 'metas' }, { name: 'newText', ty: 'str' }, { name: 'newToks', ty: 'metas' }],
  ret: ['idx', 'idx', 'idx', 'idx'],
  body: [
    { k: 'let', name: 'oldN', ty: 'idx', init: len(v('oldToks')) },
    { k: 'let', name: 'newN', ty: 'idx', init: len(v('newToks')) },
    { k: 'let', name: 'prefix', ty: 'idx', init: n(0) },
    { k: 'while', c: bin('and', bin('lt', v('prefix'), v('oldN')), bin('lt', v('prefix'), v('newN'))), body: [
      { k: 'let', name: 'o', ty: 'meta', init: { k: 'at', list: v('oldToks'), i: v('prefix') } },
      { k: 'let', name: 'm', ty: 'meta', init: { k: 'at', list: v('newToks'), i: v('prefix') } },
      brk(or(bin('ne', mi('o', 'kid'), mi('m', 'kid')), bin('ne', mi('o', 'off'), mi('m', 'off')), bin('ne', mi('o', 'end'), mi('m', 'end')), flagsNe(tokFl))),
      brk(bin('ne', text('oldText', 'o'), text('newText', 'm'))),
      { k: 'set', name: 'prefix', e: bin('add', v('prefix'), n(1)) },
    ] },
    // The length change is signed: both lengths are taken as int before the subtraction.
    { k: 'let', name: 'newLen', ty: 'int', init: len(v('newText')) },
    { k: 'let', name: 'delta', ty: 'int', init: bin('sub', v('newLen'), len(v('oldText'))) },
    { k: 'let', name: 'minN', ty: 'idx', init: v('oldN') },
    { k: 'if', c: bin('lt', v('newN'), v('minN')), then: [{ k: 'set', name: 'minN', e: v('newN') }] },
    { k: 'let', name: 'suffix', ty: 'idx', init: n(0) },
    { k: 'while', c: bin('lt', bin('add', v('prefix'), v('suffix')), v('minN')), body: [
      { k: 'let', name: 'o', ty: 'meta', init: { k: 'at', list: v('oldToks'), i: bin('sub', bin('sub', v('oldN'), n(1)), v('suffix')) } },
      { k: 'let', name: 'm', ty: 'meta', init: { k: 'at', list: v('newToks'), i: bin('sub', bin('sub', v('newN'), n(1)), v('suffix')) } },
      brk(or(bin('ne', mi('o', 'kid'), mi('m', 'kid')), flagsNe(tokFl))),
      ...(adj ? [
        { k: 'let', name: 'oi', ty: 'idx', init: bin('sub', bin('sub', v('oldN'), n(1)), v('suffix')) },
        { k: 'let', name: 'ni', ty: 'idx', init: bin('sub', bin('sub', v('newN'), n(1)), v('suffix')) },
        brk(bin('ne', glued('oldToks', 'oi', 'o'), glued('newToks', 'ni', 'm'))),
      ] as Stmt[] : []),
      brk(or(bin('ne', mi('m', 'off'), bin('add', mi('o', 'off'), v('delta'))), bin('ne', mi('m', 'end'), bin('add', mi('o', 'end'), v('delta'))))),
      brk(bin('ne', text('oldText', 'o'), text('newText', 'm'))),
      { k: 'set', name: 'suffix', e: bin('add', v('suffix'), n(1)) },
    ] },
    ret(v('oldN'), v('newN'), v('prefix'), v('suffix')),
  ],
});

// ── REUSE SITES (parser-ir.ts SitePlan): the row table ──
// A row is SITE_W ints: the node's tokens [tokStart, tokEnd), ext (one past the furthest token its
// parse read), size (the rows of its subtree, itself included: rows are post-order, so they are the
// size - 1 rows before it), the slot's span (off, end, headOff, headEnd), the site rule's row id,
// and flags: the slot's kind (0: the builder dropped the node, 1: one handle, 2: several) plus
// 4 x the edit mark of an OLD row (1: this edit shifted its handle, 2: an ancestor's shift moved
// it) plus 16 on a NEW row an edit adopted. The handles are a parallel list each target keeps.
// Sub-rows exist only under a one-handle row: the builder's shift moves that subtree in place.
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
const siteShift: Fn = {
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
    { k: 'let', name: 'from', ty: 'int', init: bin('add', bin('sub', v('r'), cell('old', v('o'), T.size)), n(1)) },
    { k: 'for', v: 'q', from: v('from'), to: v('r'), body: [
      { k: 'if', c: bin('eq', bin('shr', cell('old', rowAt(v('q')), T.flags), n(2)), n(1)), then: [ret(n(-1))] },
    ] },
    { k: 'for', v: 'q', from: v('from'), to: v('r'), body: [
      { k: 'let', name: 'fo', ty: 'int', init: bin('add', rowAt(v('q')), n(T.flags)) },
      { k: 'if', c: bin('lt', call('siteOld', v('fo')), n(4)), then: [{ k: 'run', call: call('siteOldSet', v('fo'), bin('add', call('siteOld', v('fo')), n(8))) }] },
    ] },
    setCell('old', v('o'), T.flags, bin('add', v('f'), n(4))),
    ret(n(1)),
  ],
};

// Old row r and its sub-rows become rows at.. of the new table, moved by the edit's deltas (0 before
// the edit) and marked adopted; the rows copied.
const siteCopy: Fn = {
  name: 'siteCopy',
  doc: '',
  method: true,
  params: [{ name: 'r', ty: 'int' }, { name: 'at', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, { name: 'byteDelta', ty: 'int' }],
  ret: ['int'],
  body: [
    { k: 'let', name: 'size', ty: 'int', init: cell('old', rowAt(v('r')), T.size) },
    { k: 'run', call: call('siteRoom', bin('add', v('at'), v('size'))) },
    { k: 'let', name: 'a', ty: 'int', init: rowAt(bin('add', bin('sub', v('r'), v('size')), n(1))) },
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
    { k: 'let', name: 'idx', ty: 'ints', init: { k: 'newList', ty: 'ints', cap: bin('add', v('toks'), n(1)) } },
    { k: 'for', v: '_i', from: n(0), to: bin('add', v('toks'), n(1)), body: [{ k: 'push', list: 'idx', e: n(0) }] },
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

export const SITE_FNS: Fn[] = [...SITE_EXTERNS, siteRow, siteFind, siteShift, siteCopy, siteMove, siteIndex];

export const REUSE_FNS: Fn[] = [reuseBounds, reuseAdoptAt, reuseGaveUp, shiftEntryMeta, reuseEntries, reuseKids, reuseSpan];

// The functions a grammar's Doc uses: every Doc aligns the streams (computeAlignCore); the reuse
// functions only with a reuse plan.
export function reuseFamilyFns(ir: ParserIR): Fn[] {
  const align = computeAlignCore(relexMode(ir).tokFl, hasAdjacentSteps(ir));
  return ir.reuse ? [align, ...REUSE_FNS] : [align];
}

export function emitReuseFamily(ir: ParserIR, lowering: Lowering): string {
  return printFns(lowering, reuseFamilyFns(ir), [], [ENTRY_META]);
}

// The row-table functions of a grammar with reuse sites, as methods of the engine `lowering` names
// (the engine prints the five externs).
export function emitSiteFamily(ir: ParserIR, lowering: Lowering): string {
  if (!hasSites(ir)) throw new Error(`reuse sites: grammar ${ir.grammarName} has none`);
  return printFns(lowering, SITE_FNS, [], []);
}
