// The configuration file of git (`.gitconfig`, `.git/config`, `.gitmodules`): the syntax of git-config(1), "CONFIGURATION
// FILE" (https://git-scm.com/docs/git-config#_configuration_file), and where the page is silent git's own reader decides
// (test/gitconfig-conformance.ts asks `git config --file`).
//
// `=` and the value after it are ONE token: everything after `=` is value text (`a = b = c` has the value `b = c`), so what
// may stand there depends on the `=` alone, and no other token is ever looked for in it.
import {
  token, rule, defineGrammar, many, opt, sameLine, adjacent, seq, oneOf, noneOf, range, star, plus, altPattern, optPattern,
  followedBy, notFollowedBy, notPrecededBy, precededBy, end,
} from './src/api.ts';

const letter = [range('a', 'z'), range('A', 'Z')], nameChar = [...letter, range('0', '9'), '-'];
// git's white space inside a line; a carriage return before a line feed is part of the line's end.
const blank = altPattern(oneOf(' ', '\t'), seq('\r', notFollowedBy('\n')));
const lineEnd = altPattern('\n', '\r\n');

// `#` or `;` starts a comment wherever a value has no open quote, in the middle of a word too (`a = b#c`).
const Comment = token(seq(altPattern('#', ';'), star(altPattern(noneOf('\n', '\r'), seq('\r', notFollowedBy('\n'))))), { skip: true, scope: 'comment.line' });

// ── [section], [section "subsection"], [section.subsection] ──
const Section = token(seq(plus(oneOf(...nameChar, '.')), followedBy(seq(star(blank), oneOf(']', '"')))), { scope: 'entity.name.section' });
// Any character but a line feed; a backslash takes the next character as it is.
const Subsection = token(seq(precededBy(oneOf(' ', '\t', '\r')), '"', star(altPattern(noneOf('"', '\\', '\n'), seq('\\', noneOf('\n')))), '"'), { string: true, scope: 'string.quoted.double' });

// ── name = value ──
// It follows a line's start, a header or git's white space (the engine skips more than that: a form feed, a no-break space).
// A name without `=` is a boolean, true: then nothing may follow it on its line, a comment neither.
const Key = token(seq(notPrecededBy(noneOf(' ', '\t', '\r', '\n', ']', '\ufeff')), oneOf(...letter), star(oneOf(...nameChar)), followedBy(seq(star(oneOf(' ', '\t')), altPattern('=', lineEnd, end())))), { scope: 'keyword.other.definition' });
// A value runs to the end of its line or to a comment. A backslash is `\"`, `\\`, `\n`, `\t`, `\b`, or joins the next line.
const escape = seq('\\', altPattern(oneOf('"', '\\', 'n', 't', 'b'), lineEnd));
const quoted = seq('"', star(altPattern(noneOf('"', '\\', '\n'), escape)), '"');
const Assign = token(seq('=', star(altPattern(noneOf('"', '\\', '\n', '\r', '#', ';'), seq('\r', notFollowedBy('\n')), escape, quoted)), optPattern('\\', end())), { scope: 'string.unquoted' });

const Header = rule(() => [
  ['[', adjacent, Section, adjacent, ']'],
  ['[', adjacent, Section, Subsection, adjacent, ']'],
  ['[', sameLine, Subsection, adjacent, ']'],
]);
const Entry = rule(() => [[Key, opt(sameLine, Assign)]]);
const Item = rule(() => [Header, Entry]);
const File = rule(() => [[many(Item)]]);

export default defineGrammar({
  name: 'gitconfig', displayName: 'Git Config', scopeName: 'source.gitconfig',
  tokens: { Comment, Section, Subsection, Key, Assign },
  rules: { Header, Entry, Item, File },
  entry: File,
  scopes: { 'punctuation.bracket.square': ['[', ']'] },
  manifest: {
    extensions: ['.gitconfig', '.gitmodules'],
    filenames: ['gitconfig'],
    filenamePatterns: ['**/.config/git/config', '**/.git/config', '**/.git/config.worktree', '**/.git/modules/**/config'],
  },
});
