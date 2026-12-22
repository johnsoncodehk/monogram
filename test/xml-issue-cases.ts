// REAL bugs filed against the XML grammar VS Code ships (atom/language-xml, archived; textmate/xml.tmbundle before it), as
// DATA, like html-issue-cases.ts: each snippet with the span a grammar must get right. Read by test/issue-table.ts.
import type { HtmlCase } from './html-issue-cases.ts';

const isTag = (s: string) => s.includes('entity.name.tag');
const isAttr = (s: string) => s.includes('entity.other.attribute-name');
const isString = (s: string) => s.includes('string.quoted');
const isKeyword = (s: string) => /\bkeyword\b/.test(s);
const isComment = (s: string) => s.includes('comment.block');

export const cases: HtmlCase[] = [
  { id: 'vscode#58076', title: 'a comment that ends in `--->` ends there', src: '<a>\n<!-- x --->\n<b/>\n</a>', at: 'b', want: (s) => isTag(s) && !isComment(s) },
  { id: 'atom#91', title: 'a `--` in a comment does not run it to the end of the file', src: '<a>\n<!-- x -- y -->\n<b/>\n</a>', at: 'b', want: (s) => isTag(s) && !isComment(s) },
  { id: 'atom#84', title: 'the text after a `--` in a comment is still comment', src: '<a><!-- x -- yy --></a>', at: 'yy', want: isComment },
  { id: 'atom#58', title: 'an attribute at the start of a line', src: '<a b="1"\nccc="2"/>', at: 'ccc', want: isAttr },
  { id: 'atom#81', title: 'white space around `=`', src: '<a bbb = "ccc"/>', at: 'ccc', want: (s) => isString(s) && !isAttr(s) },
  { id: 'atom#81', title: 'an attribute name before ` =`', src: '<a bbb = "ccc"/>', at: 'bbb', want: isAttr },
  { id: 'atom#89', title: '`<!ELEMENT` is highlighted', src: '<!DOCTYPE a [\n<!ELEMENT a (#PCDATA)>\n]>\n<a/>', at: 'ELEMENT', want: (s) => isKeyword(s) || isTag(s) },
  { id: 'atom#89', title: '`<!ATTLIST` is highlighted', src: '<!DOCTYPE a [\n<!ATTLIST a b CDATA #IMPLIED>\n]>\n<a/>', at: 'ATTLIST', want: (s) => isKeyword(s) || isTag(s) },
  { id: 'atom#79', title: 'a CDATA section over lines', src: '<a><![CDATA[\n<b>\n]]></a>', at: 'b', want: (s) => s.includes('cdata') && !isTag(s) },
  { id: 'textmate/xml.tmbundle#1', title: 'digits in an attribute name after a prefix', src: '<a x:b2c="1"/>', at: '2c', want: isAttr },
];
