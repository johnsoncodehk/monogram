// `monogram/interpreter`: a grammar run in memory (docs/PARSER.md), for a program that parses with it. What it loads runs where
// there is no `process` and no module of Node's: a bundle for a browser takes it as it is (test/parser-entry.ts).
export { createParser, getText, type CstChild, type CstLeaf, type CstNode, type ParseError, type ParseOptions, type TooDeepError } from './interpreter/interpreter.ts';
export type { Token } from './interpreter/lexer.ts';
