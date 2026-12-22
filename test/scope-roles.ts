// scope-roles.ts — the names of the ROLES a parser gives a token (test/oracle.ts for TypeScript and
// JavaScript, test/yaml-oracle.ts for YAML), and the coarse families of them that TextMate and
// tree-sitter can both be graded by (test/tree-sitter-bench.ts, test/scope-coverage.ts). Which TextMate
// scopes state a role, and whether a token is drawn right, is test/style-roles.ts and test/style-grade.ts.

// Canonical role names. The oracle assigns these; the bench never invents others.
export const R = {
  funcDecl: 'function.decl',
  parameter: 'parameter',
  propDecl: 'property.decl',
  propAccess: 'property.access',
  typeDecl: 'type.decl',
  typeRef: 'type.ref',
  typeBuiltin: 'type.builtin',
  typeParam: 'type.param',
  enumMember: 'enum.member',
  namespace: 'namespace',
  varDecl: 'variable.decl',
  label: 'label',
  constBuiltin: 'constant.builtin',
  thisSuper: 'this.super',
  litString: 'lit.string',
  litNumber: 'lit.number',
  litRegex: 'lit.regex',
  litBigint: 'lit.bigint',
  litTemplate: 'lit.template',
  comment: 'comment',
  kwControl: 'kw.control',
  kwOperator: 'kw.operator',
  kwStorage: 'kw.storage',
  kwOther: 'kw.other',
  // lenient
  methodCall: 'method.call',
  classRef: 'class.ref',
  valueRef: 'value.ref',
  importBinding: 'import.binding',
  // the ambiguity fork — graded (NOT lexical floor): < > / when used as operators
  opCompare: 'op.compare',
  // markup (JSX tags; YAML keys take tag.name too)
  tagName: 'tag.name',
  attrName: 'attr.name',
  // YAML structural roles the coarse key/value/comment oracle used to miss (issue #12):
  // anchors (&a), aliases (*a), document markers (--- / ...), string escapes (\n).
  anchor: 'anchor',
  alias: 'alias',
  docMarker: 'doc.marker',
  escape: 'escape',
  // YAML scopes the coarse key/value/comment oracle never emitted a token for, so ANY grammar
  // scope silently passed: block-scalar indicator (|/>), node tags (!!str), directives (%YAML),
  // flow punctuation ([ ] { } ,). Emitting these makes those blind spots graded.
  blockIndicator: 'block.indicator',
  tagType: 'tag.type',
  directive: 'directive',
  flowPunct: 'flow.punct',
  // lexical floor
  op: 'op',
  punct: 'punct',
} as const;

export type RoleName = (typeof R)[keyof typeof R];

/** A token of a source text with the role its parser gives it. */
export interface GoldToken { start: number; end: number; text: string; role: RoleName }

const LANG_SUFFIX = /\.(tsx?|typescript|jsx?|javascript|js)$/;

/** Normalise a raw innermost TextMate scope: drop the trailing language id. */
export function normScope(scope: string): string {
  let s = scope;
  // strip a trailing language segment, possibly more than one (e.g. `.ts.ts`)
  while (LANG_SUFFIX.test(s)) s = s.replace(LANG_SUFFIX, '');
  if (/^source\.\w+/.test(s)) s = s.replace(/^source\.\w+/, 'source');
  return s;
}

// ─── token FAMILIES — the coarse, cross-ecosystem-fair grading axis ─────────────
// TextMate and tree-sitter classify at different granularities, so the
// multi-grammar README chart grades at the FAMILY level: the bucket where the
// *meaningful* highlighting errors live (value-painted-as-type, regex-as-operator,
// keyword-vs-identifier). A coarse-by-design engine (one that calls a function decl
// just `variableName`) is NOT penalised — both are the `value` family. Contested
// roles accept MULTIPLE families so neither reading is wrongly marked.
export type Family = 'type' | 'value' | 'property' | 'keyword' | 'literal' | 'comment' | 'punct';

/** The single family an oracle role belongs to (used to map engine output too). */
export function roleFamily(role: RoleName): Family {
  switch (role) {
    case R.typeRef: case R.typeDecl: case R.typeBuiltin: case R.typeParam: return 'type';
    case R.propAccess: case R.propDecl: case R.methodCall: return 'property';
    case R.litString: case R.litNumber: case R.litRegex: case R.litBigint: case R.litTemplate: case R.escape: return 'literal';
    case R.comment: return 'comment';
    case R.docMarker: case R.blockIndicator: case R.directive: return 'keyword';
    case R.tagType: return 'type';
    case R.flowPunct: return 'punct';
    case R.kwControl: case R.kwOperator: case R.kwStorage: case R.kwOther: case R.constBuiltin: case R.thisSuper: return 'keyword';
    case R.op: case R.punct: return 'punct';
    default: return 'value'; // funcDecl, parameter, varDecl, valueRef, classRef, namespace, enumMember, importBinding
  }
}

/** Families an engine may use for a role and still be "correct" — wider for the
 *  genuinely contested roles (a `new X` target is type OR value; a called `.m` is
 *  function OR property; `this` is keyword OR value). */
export function acceptableFamilies(role: RoleName): Set<Family> {
  switch (role) {
    case R.classRef: return new Set<Family>(['type', 'value']);     // new X / decorator — class is both
    case R.methodCall: return new Set<Family>(['value', 'property']); // called member — fn or prop
    case R.funcDecl: return new Set<Family>(['value', 'property']);   // a METHOD name is defensibly either
    case R.typeBuiltin: return new Set<Family>(['type', 'keyword']);  // `string`/`void`/… are type-keywords
    case R.importBinding: return new Set<Family>(['value', 'type']);  // import name — value or type
    case R.thisSuper: return new Set<Family>(['keyword', 'value']);   // this/super — either convention
    case R.constBuiltin: return new Set<Family>(['keyword', 'literal']); // true/false/null
    default: return new Set<Family>([roleFamily(role)]);
  }
}
