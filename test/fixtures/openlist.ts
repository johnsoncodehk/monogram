// An indentation language still being written: `indent` names the brackets of a list, and no rule has the closing one yet. Go
// refuses a variable that is set and never read, the one that keeps a line break inside brackets.
import { token, rule, defineGrammar, many, never, opt, plus, range } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
const Name = token(plus(range('a', 'z')), { identifier: true });

const Line = rule(() => [[Name, opt('['), opt(Indent, Lines, Dedent)]]);
const Lines = rule(() => [[Line, many(Newline, Line)]]);
const File = rule(() => [[opt(Lines)]]);

export default defineGrammar({
  name: 'openlist', scopeName: 'source.openlist',
  tokens: { Indent, Dedent, Newline, Name },
  rules: { Line, Lines, File }, entry: File,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['['], flowClose: [']'], comment: '#' },
});
