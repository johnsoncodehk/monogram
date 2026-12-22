// A TAG-NAME DIALECT: an element language whose tag names are what JSX's are not, each written as ordinary rules
// (src/editor/region-view.ts TagHead): a name after a sigil (`<@then>`, `<:head.row>`), a word of the rules with a scope
// of its own (`<slot>`), a name that is one token (`<$ref>`), and a comment right after a name.
import { token, rule, defineGrammar, seq, oneOf, range, star, plus, opt, many, noneOf } from '../../src/api.ts';

const letter = [range('a', 'z'), range('A', 'Z'), '_'];
const Ident = token(seq(oneOf(...letter), star(oneOf(...letter, range('0', '9')))), { identifier: true, scope: 'variable' });
const Ref = token(seq('$', plus(range('a', 'z'))), { scope: 'variable.other.constant' });
const Str = token(seq('"', star(noneOf('"', '\n')), '"'), { string: true, scope: 'string.quoted.double' });
const Comment = token(seq('/*', star(noneOf('*')), '*/'), { skip: true, scope: 'comment.block' });
const Text = token(plus(noneOf('<', '{', '}')));
const CloseTag = token(seq('<', '/'));
const SelfClose = token(seq('/', '>'));

const Expr = rule(() => [Str, Ident, Element]);
const Hole = rule(() => [['{', Expr, '}']]);
const TagName = rule(() => [['@', Ident], [':', Ident, many('.', Ident)], ['slot'], Ref, [Ident, many('-', Ident)]]);
const Attr = rule(() => [[Ident, opt('=', Str)], Hole]);
const Child = rule(() => [Element, Hole, Text]);
const Element = rule(() => [
  ['<', TagName, many(Attr), SelfClose],
  ['<', TagName, many(Attr), '>', many(Child), CloseTag, TagName, '>'],
]);
const Statement = rule(() => [['const', Ident, '=', Expr, ';']]);
const Program = rule(() => [many(Statement)]);

export default defineGrammar({
  name: 'tagdialect',
  scopeName: 'source.tagdialect',
  tokens: { Ident, Ref, Str, Comment, Text, CloseTag, SelfClose },
  elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', text: 'Text', closeTag: 'CloseTag', selfClose: 'SelfClose', hole: { open: '{', close: '}' } },
  scopes: { 'storage.type': ['const'], 'keyword.other.slot': ['slot'] },
  contextualScopes: [{ literal: '@', within: TagName, scope: 'punctuation.definition.tag.section' }, { token: Ref, within: TagName, scope: 'support.class.ref' }],
  rules: { Expr, Hole, TagName, Attr, Child, Element, Statement, Program },
});
