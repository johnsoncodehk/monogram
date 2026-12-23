// Prints the tree of a text, depth first: a node's rule, a leaf's kind and its text.
package main

import (
	"fmt"
	"os"

	"example/parser" // the generated file, in a package of its own
)

func main() {
	for _, path := range os.Args[1:] {
		text, err := os.ReadFile(path)
		if err != nil {
			panic(err)
		}
		src, b := string(text), &parser.CstBuilder{}
		root, err := parser.ParseWith(src, b)
		if err != nil {
			fmt.Println(err)
			continue
		}
		// (a list, not a recursion: the tree of `a + b + c + …` is as deep as the sum is long)
		type item struct {
			at    int32
			depth int
		}
		for todo := []item{{root, 0}}; len(todo) > 0; {
			it := todo[len(todo)-1]
			todo = todo[:len(todo)-1]
			if kind, leaf := b.LeafType(it.at); leaf {
				off, end := b.SpanOf(it.at, b.Toks)
				fmt.Printf("%*s%s %q\n", it.depth, "", kind, src[off:end])
				continue
			}
			nd := b.Nodes[it.at]
			fmt.Printf("%*s%s\n", it.depth, "", parser.RULE_NAMES[nd.RuleId])
			kids := b.Kids[nd.KidStart : nd.KidStart+nd.KidCount]
			for i := len(kids) - 1; i >= 0; i-- {
				todo = append(todo, item{kids[i], it.depth + 1})
			}
		}
	}
}
