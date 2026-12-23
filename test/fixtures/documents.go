// A document that is edited, and total parsing. `parser`: emitParser(grammar, goTarget, { recovery: true }) of a
// grammar with `let x = 1;` statements (test/fixtures/calc.ts), in a package of its own. Offsets count bytes.
package main

import (
	"fmt"

	"consumer/parser"
)

func main() {
	doc := parser.NewDoc("let a = 1;")
	// An edit replaces [Start, End) with Text. The edits of one call apply in order, each to the text the one before left.
	doc.Edit([]parser.Edit{{Start: 8, End: 9, Text: "2 + b"}, {Start: 4, End: 5, Text: "sum"}})
	fmt.Println(doc.Text())        // let sum = 2 + b;
	fmt.Println(doc.Root() >= 0)   // true (the tree as JSON: doc.CstJSON())

	doc.Edit([]parser.Edit{{Start: 0, End: 0, Text: ")"}}) // now the text does not parse: no tree
	fmt.Println(doc.Root(), doc.LexError())                 // -1 <nil> (ParseWith gives the parser's error)

	b := &parser.CstBuilder{}
	root, ok, errs, strict := parser.ParseTotal("let a = ;", b)
	// strict: the error ParseWith gives for this text; nil when it parses
	fmt.Println(root >= 0, ok, len(errs), errs[0].Offset, strict != nil) // true true 1 8 true
}
