// Texts of git's configuration file. test/gitconfig-conformance.ts asks git itself about each: a row says only which side of
// the line it is meant to be on, and why it is here.
export const GITCONFIG_ACCEPTED: [text: string, why: string][] = [
  ['', 'an empty file'], ['# c\n;d\n', 'only comments'], ['\ufeff[a]\nb=1', 'a byte order mark'],
  ['[a]', 'a section without entries'], ['[a]b=c', 'an entry on the line of its header'], ['[a]b', 'a boolean on the line of its header'],
  ['[a][b]c=1', 'two headers on a line'], ['b=1', 'an entry before any section'], ['[-.1]c=1', 'a section of a hyphen, a dot and a digit'],
  ['[a.B]c=1', 'the old spelling of a subsection'], ['[A.B "x"]c=1', 'both spellings'], ['[ "x"]c=1', 'a subsection of no section'],
  ['[a\t \t"x"]c=1', 'white space before a subsection'],
  ['[a "x\\"y\\z"]c=1', 'a backslash in a subsection takes the next character'], ['[a "é]#"]c=é', '`]` and `#` in a subsection'],
  ['[a "x"] # y\nc=1', 'a comment after a header'], ['[a "x"]c=1 [d]e=2', 'a header inside a value is value'],
  ['[a]\nb\nc \t\n', 'booleans'], ['[a]\nb-c=1', 'a hyphen in a name'], ['[a]\nb =', 'an empty value'], ['[a]\nb = \nc=1', 'an empty value before an entry'],
  ['[a]\nb == c', '`=` in a value'], ['[a]\nb = x # y', 'a comment after a value'], ['[a]\nb = x#y', 'a comment in the middle of a word'],
  ['[a]\nb=;x', 'a comment in place of a value'], ['[a]\nb = "x # y; z" w', 'comment characters in quotes'],
  ['[a]\nb = x "y" z  ', 'quotes in the middle of a value'], ['[a]\nb="x"y"z"', 'quotes joined to a word'], ["[a]\nb = 'x", 'a single quote is a character'],
  ['[a]\nb = x\\\n y\nc=1', 'a value over two lines'], ['[a]\nb = "x\\\ny"\nc=1', 'quotes over two lines'], ['[a]\nb=\\\n\\\nc', 'two empty lines joined'],
  ['[a]\nb = x # y\\\nc=1', 'a comment is not continued'], ['[a]\nb = x\\', 'a backslash at the end of the file'],
  ['[a]\nb = x\\t\\n\\b\\\\\\"', 'the five escapes'], ['[a]b="\\"" # "\nc', 'an escaped quote in quotes'],
  ['[a]\r\nb = x\r\nc=1\r\n', 'CRLF'], ['[a]\nb = x\\\r\ny', 'a continued line in CRLF'], ['[a]\rb = x\ry', 'a lone carriage return is white space, in a value a character'],
];
export const GITCONFIG_REJECTED: [text: string, why: string][] = [
  ['[]', 'no name'], ['[ a]c=1', 'a blank before the name'], ['[a ]c=1', 'a blank after it'], ['[a"x"]c=1', 'no blank before a subsection'], ['["x"]c=1', 'the same without a section'],
  ['[a "x" ]c=1', 'a blank after a subsection'], ['[a "x\ny"]c=1', 'a line break in a subsection'], ['[a "x\\\n"]c=1', 'an escaped one'], ['[a\n"x"]c=1', 'one before a subsection'],
  ['[a', 'a header without its end'], ['[a "x"', 'the same after a subsection'], ['[a_b]c=1', 'an underscore in a section'], ['x[a]\nb=1', 'a word before a header'],
  ['[a]\n1b=c', 'a digit first in a name'], ['[a]\n-b=c', 'a hyphen first'], ['[a]\nb_c=1', 'an underscore in a name'], ['[a]\nb.c=1', 'a dot in a name'], ['[a]é=1', 'a letter beyond ASCII'],
  ['[a]\nb # x', 'a comment after a boolean'], ['[a]\nb c', 'a word after a boolean'], ['[a]\nb\n=1', '`=` on the next line'], ['[a]\nb\r=1', 'a carriage return before `=`'],
  ['[a]\nb = "x', 'an open quote'], ['[a]\nb = "x\ny"', 'a line break in quotes'], ['[a]\nb = x\\q', 'an escape git does not have'], ['[a]\nb = C:\\dir', 'a Windows path'],
  ['[a]\nb = x\\ y', 'a backslash before a blank'], ['[a]\n\x0bb=1', 'a vertical tab is no white space'], ['[a]\n\u00a0b=1', 'neither is a no-break space'], ['[a]\nb=1\n]', 'a lone `]`'],
];
// What git refuses and the grammar reads: the engine's white space holds more than git's.
export const GITCONFIG_DEVIATIONS: [text: string, why: string][] = [
  ['[a]\n\x0c[b]c=1', 'a form feed before a header'], ['[a]\n\u00a0[b]c=1', 'a no-break space before a header'],
];
