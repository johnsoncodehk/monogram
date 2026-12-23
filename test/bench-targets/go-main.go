package main

// go-main <fresh|reuse|check|count> <file>: the Go target's ParseWith timed as test/bench-rust-oxc's
// bench-tail.rs times the Rust one: 3 warm-up parses, then parses until at least 1 s and 5 parses
// have run; prints "<ms per parse> <parses>". fresh = a new CstBuilder per parse; reuse = one kept
// (ParseWith empties and reuses its buffers). The collector runs as it would in a program: its cost
// is part of the parse's. check = one parse, prints ACCEPT or REJECT.
// edit (a markup grammar's input) = the incremental document (NewDoc): one character typed into a
// text run and deleted again, ms per edit; edit-counts = that edit once, validated: its counts
// (time.ts states the rule that picks the text run, and the fields).
//
// count: one parse under Callgrind (test/bench-rust-profile/run.sh), the second parse into the
// builder of a first, collection toggled on and off around it by a client request (vg_amd64.s).
// ParseWith of a *CstBuilder runs the direct engine (engine); count-builder measures the same way
// a parse into a kept *SlimBuilder, which runs the builder engine (parserW) through the Builder
// interface: the engine every custom builder and every DocWith edit uses.
// Prints ACCEPT or REJECT. Deterministic only in the build and environment run.sh gives it:
// `-tags faketime` (the runtime's clock stands still, so sysmon never preempts the parse: a
// preemption runs the scheduler inside the measured region, as often as wall time allows) and
// GOGC=off GOMAXPROCS=1 GODEBUG=asyncpreemptoff=1 (no collector cycles, no preemption signals). The
// map runtime's instructions still vary with the per-process hash seed; go-ir.ts counts them apart.
// A first parse into a new builder is not measured this way: its page allocator's search
// (runtime.(*pageAlloc).find) varied by up to 0.14% between runs of one binary, also without
// address randomization; a fresh parse's allocations are pinned by the alloc-work gate instead.
import (
	"fmt"
	"os"
	"regexp"
	"time"

	"consumer/parser"
)

var sink any

// toggleCollect is CALLGRIND_TOGGLE_COLLECT (callgrind.h: VG_USERREQ_TOOL_BASE('C','T') + 2).
func toggleCollect() { vgRequest(&[6]uint64{0x43540002}) }

// accepted reads ParseWith's second result: an error, or (until the landing after 2026-12's `error`
// one is measured: a base built before it) a bool.
func accepted(r any) bool {
	if ok, old := r.(bool); old {
		return ok
	}
	return r == nil
}

//go:noinline
func measured(src string, b parser.Builder) bool {
	toggleCollect()
	_, r := parser.ParseWith(src, b)
	toggleCollect()
	return accepted(r)
}

func verdict(ok bool) {
	if ok {
		fmt.Println("ACCEPT")
	} else {
		fmt.Println("REJECT")
	}
}

// editDoc is time.ts's editDoc: the document, the edit that types the character and the one that deletes it.
func editDoc(src string, validate bool) (*parser.Doc, []parser.Edit, []parser.Edit) {
	toks, err := parser.Tokenize(src)
	if err != nil {
		panic(err)
	}
	lead := regexp.MustCompile(`^[ \t\r\n]*\w\w\w`)
	for _, t := range toks {
		if t.Off >= (len(src)+1)/2 && t.Kind == "Text" && lead.MatchString(t.Text) {
			p := t.Off + regexp.MustCompile(`\w`).FindStringIndex(t.Text)[0] + 1
			d := parser.NewDoc(src)
			d.SetValidate(validate)
			return d, []parser.Edit{{Start: p, End: p, Text: "x"}}, []parser.Edit{{Start: p, End: p + 1, Text: ""}}
		}
	}
	panic("edit: no Text token that starts with three word characters at or after the middle of the file")
}

func main() {
	mode, path := os.Args[1], os.Args[2]
	b, err := os.ReadFile(path)
	if err != nil {
		panic(err)
	}
	src := string(b)
	kept := &parser.CstBuilder{}
	if mode == "edit-counts" {
		d, ins, _ := editDoc(src, true)
		d.Edit(ins)
		a := d.Align()
		fmt.Printf("tokens=%d relexed=%d reused=%d streamEq=%v treeEq=%v\n", a.NewN, a.Relexed, a.Reused, *a.StreamEq, *a.TreeEq)
		return
	}
	if mode == "edit" {
		d, ins, del := editDoc(src, false)
		round := func() { // two edits
			if d.Edit(ins) < 0 {
				panic("edit: the edited text does not parse")
			}
			d.Edit(del)
		}
		for i := 0; i < 3; i++ {
			round()
		}
		n := 0
		start := time.Now()
		for {
			round()
			n++
			if n >= 5 && time.Since(start) >= time.Second {
				break
			}
		}
		fmt.Printf("%.3f %d\n", float64(time.Since(start).Microseconds())/1000/float64(2*n), n)
		return
	}
	if mode == "count" || mode == "count-builder" {
		var kb parser.Builder = kept
		if mode == "count-builder" {
			kb = &parser.SlimBuilder{}
		}
		parser.ParseWith(src, kb)
		verdict(measured(src, kb))
		sink = kb
		return
	}
	once := func() bool {
		bb := kept
		if mode == "fresh" {
			bb = &parser.CstBuilder{}
		}
		_, r := parser.ParseWith(src, bb)
		sink = bb
		return accepted(r)
	}
	if mode == "check" {
		verdict(once())
		return
	}
	for i := 0; i < 3; i++ {
		once()
	}
	n := 0
	start := time.Now()
	for {
		once()
		n++
		if n >= 5 && time.Since(start) >= time.Second {
			break
		}
	}
	fmt.Printf("%.3f %d\n", float64(time.Since(start).Microseconds())/1000/float64(n), n)
}
