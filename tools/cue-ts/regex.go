package main

import (
	"fmt"
	"regexp/syntax"
	"strings"
	"unicode"
)

func translateRegex(re string) (string, error) {
	tree, err := syntax.Parse(re, syntax.Perl)
	if err != nil {
		return "", fmt.Errorf("parse")
	}
	var b strings.Builder
	if err := emitRegex(&b, tree); err != nil {
		return "", err
	}
	return b.String(), nil
}

func emitRegex(b *strings.Builder, r *syntax.Regexp) error {
	switch r.Op {
	case syntax.OpNoMatch:
		b.WriteString(`[^\s\S]`)
	case syntax.OpEmptyMatch:
		b.WriteString(`(?:)`)
	case syntax.OpLiteral:
		for _, c := range r.Rune {
			if r.Flags&syntax.FoldCase != 0 {
				emitClass(b, foldRanges(c))
			} else {
				emitRune(b, c, false)
			}
		}
	case syntax.OpCharClass:
		emitClass(b, r.Rune)
	case syntax.OpAnyCharNotNL:
		b.WriteString(`[^\n]`)
	case syntax.OpAnyChar:
		b.WriteString(`[\s\S]`)
	case syntax.OpBeginLine:
		b.WriteString(`(?<![^\n])`)
	case syntax.OpEndLine:
		b.WriteString(`(?![^\n])`)
	case syntax.OpBeginText:
		b.WriteString(`^`)
	case syntax.OpEndText:
		b.WriteString(`$`)
	case syntax.OpWordBoundary:
		b.WriteString(`\b`)
	case syntax.OpNoWordBoundary:
		b.WriteString(`\B`)
	case syntax.OpCapture:
		b.WriteString(`(?:`)
		if err := emitRegex(b, r.Sub[0]); err != nil {
			return err
		}
		b.WriteString(`)`)
	case syntax.OpStar, syntax.OpPlus, syntax.OpQuest, syntax.OpRepeat:
		b.WriteString(`(?:`)
		if err := emitRegex(b, r.Sub[0]); err != nil {
			return err
		}
		b.WriteString(`)`)
		switch r.Op {
		case syntax.OpStar:
			b.WriteString(`*`)
		case syntax.OpPlus:
			b.WriteString(`+`)
		case syntax.OpQuest:
			b.WriteString(`?`)
		default:
			if r.Max == -1 {
				fmt.Fprintf(b, "{%d,}", r.Min)
			} else if r.Max == r.Min {
				fmt.Fprintf(b, "{%d}", r.Min)
			} else {
				fmt.Fprintf(b, "{%d,%d}", r.Min, r.Max)
			}
		}
	case syntax.OpConcat:
		for _, s := range r.Sub {
			if err := emitRegex(b, s); err != nil {
				return err
			}
		}
	case syntax.OpAlternate:
		b.WriteString(`(?:`)
		for i, s := range r.Sub {
			if i > 0 {
				b.WriteString(`|`)
			}
			if err := emitRegex(b, s); err != nil {
				return err
			}
		}
		b.WriteString(`)`)
	default:
		return fmt.Errorf("op-%d", r.Op)
	}
	return nil
}

func foldRanges(c rune) []rune {
	var rs []rune
	f := c
	for {
		rs = append(rs, f, f)
		f = unicode.SimpleFold(f)
		if f == c {
			break
		}
	}
	return rs
}

func emitClass(b *strings.Builder, ranges []rune) {
	if len(ranges) == 0 {
		b.WriteString(`[^\s\S]`)
		return
	}
	b.WriteString(`[`)
	for i := 0; i+1 < len(ranges); i += 2 {
		lo, hi := ranges[i], ranges[i+1]
		emitRune(b, lo, true)
		if hi != lo {
			b.WriteString(`-`)
			emitRune(b, hi, true)
		}
	}
	b.WriteString(`]`)
}

func emitRune(b *strings.Builder, c rune, inClass bool) {
	if c >= 0x20 && c < 0x7f && (c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || strings.ContainsRune(" _@#%&'\",;:<>=!~`", c) || !inClass && c == '-') {
		b.WriteRune(c)
		return
	}
	if c < 0x80 && (strings.ContainsRune(`\^$.|?*+()[]{}/`, c) || inClass && c == '-') {
		b.WriteRune('\\')
		b.WriteRune(c)
		return
	}
	fmt.Fprintf(b, `\u{%X}`, c)
}
