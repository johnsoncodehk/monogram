// REAL bugs filed against the grammar VS Code colours git's configuration files with (textmate/ini.tmbundle, for every
// "properties" file), as DATA, like xml-issue-cases.ts: each report's case written as git configuration. Read by
// test/issue-table.ts. Two reports are no rows: tmbundle#2 and #12 ask that `;` and `#` in the middle of a line start no
// comment, which is true of their ini dialects and false of git.
import type { HtmlCase } from './html-issue-cases.ts';

const isName = (s: string) => s.includes('keyword.other.definition') && !s.includes('string');
const isComment = (s: string) => s.includes('comment.line') && !s.includes('string');

export const cases: HtmlCase[] = [
  { id: 'tmbundle#3', title: "an apostrophe in a value does not open a string: the next entry", src: "[a]\n\tb = Mark's Keyboard\n\tcc = 1", at: 'cc', want: isName },
  { id: 'tmbundle#3', title: 'an apostrophe in a value: the next section', src: "[a]\n\tb = Pepper's Ghost\n[ccc]\n\td = 1", at: 'ccc', want: (s) => s.includes('entity.name.section') && !s.includes('string') },
  { id: 'tmbundle#4', title: 'an apostrophe in a value: the comment below', src: "[a]\n\tb = there's no data\n# title\n", at: 'title', want: isComment },
  { id: 'tmbundle#5', title: 'an escaped quote does not end a string: the next entry', src: '[a]\n\tb = "expected \\" double quote"\n\tcc = toto', at: 'cc', want: isName },
  { id: 'tmbundle#5', title: 'an escaped quote does not end a string: the text after it', src: '[a]\n\tb = "expected \\" double quote"', at: 'double', want: (s) => s.includes('string') },
];
