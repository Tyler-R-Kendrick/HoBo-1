package zoo

import (
	"list"
	"strings"
	"struct"
	"math"
	"time"
)

#Int:              {a: int}
#Uint:             {a: uint}
#Uint64:           {a: uint64}
#Int64:            {a: int64}
#Rune:             {a: rune}
#Number:           {a: number & >=0 & <10.5}
#Bounds:           {a: >=1 & <=10 & int}
#NotZero:          {a: int & !=0}
#NonEmpty:         {a: string & !=""}
#Literal:          {a: "x", b: 3, c: true, d: null}
#Enum:             {a: "x" | "y" | "z"}
#Nullable:         {a: null | string}
#Optional:         {a?: string}
#Required:         {a!: string}
#Open:             {a: string, ...}
#Close:            close({a?: string})
#Top:              {a: _}
#Default:          {a: *"x" | "y"}
#DefaultNum:       {a: int | *3}
#MinItems:         {a: [...string] & list.MinItems(1)}
#MaxItems:         {a: [...string] & list.MaxItems(2)}
#Unique:           {a: [...int] & list.UniqueItems()}
#MinRunes:         {a: string & strings.MinRunes(2)}
#MaxRunes:         {a: string & strings.MaxRunes(3)}
#MinFields:        {a: {[string]: string} & struct.MinFields(1)}
#MaxFields:        {a: {[string]: int} & struct.MaxFields(1)}
#MultipleOf:       {a: int & math.MultipleOf(5)}
#Pattern:          {[string]: int}
#PatternRe:        {[=~"^x-"]: int, b?: string}
#ListTyped:        {a: [string, int]}
#ListOpen:         {a: [string, ...int]}
#EmptyList:        {a: [...string]}
#StructDefault:    {s: {x?: int}}
#Nested:           {s: {x: int, y?: string}}
#Regex:            {a: =~"^[a-z]+$"}
#RegexNeg:         {a: string & !~"^x"}
#RegexFold:        {a: =~"(?i)^kelvin$"}
#RegexClass:       {a: =~"^[\\p{Lu}][\\d_]*$"}
#RegexAnchors:     {a: =~"(?m)^b$"}
#RegexDot:         {a: =~"^a.c$"}
#RegexWord:        {a: =~"\\bword\\b"}
#RegexRepeat:      {a: =~"^(ab){2,3}$"}
#RegexHex:         {a: =~"^[\\x{0009}-\\x{000D}\\x{0020}\\x{00A0}\\x{FEFF}]*$"}
#RegexEscapes:     {a: =~"^[\\-./+*?()\\[\\]{}|^$]+$"}
#Ref:              {a: #Int}
#RefList:          {a: [...#Int]}
#Embed:            {#Int, b?: string}
#EmbedOpen:        {#Int, ...}
#EmbedNested:      {s: {#Int, b?: string}}
#EmbedSpread:      {#Int..., b?: string}
#EmbedSpreadOpen:  {#Int..., ...}
#EmbedSpreadTwice: {#EmbedSpread..., c?: int}
#Conjunct:         #Int & {b?: string}
#Bottom:           {a?: _|_, b: int}
#BottomNested:     {s: {a?: _|_, b?: int}}
#IfEq:             {m: "a" | "b", x?: string, if m == "a" {x!: string}}
#IfEqRef:          {m: "a" | "b", x?: #Int, if m == "a" {x!: #Int}}
#IfEqTwo: {
	m:  "a" | "b" | "c"
	x?: string
	y?: int
	if m == "a" {x!: string}
	if m == "b" {
		x!: string
		y!: int
	}
}
#IfHolder:         {i: #IfEq}
#Discriminated:    {kind: "a", a: string} | {kind: "b", b: int}
#DiscriminatedRef: {v: #Int | #Bottom}
#ScalarDisj:       {a: string | int | null}

#UnsupportedFloat:               {a: float}
#UnsupportedBytes:               {a: bytes}
#UnsupportedTime:                {a: time.Time}
#UnsupportedLet:                 {let X = "k", a: X}
#UnsupportedFieldRef:            {a: string, b: a}
#UnsupportedHidden:              {a: int, _c: a > 0 & true}
#UnsupportedFor:                 {a: [...string], m: {for k in a {(k): true}}}
#UnsupportedIfNe:                {m?: string, y?: string, if m != _|_ {y!: string}}
#UnsupportedIfOptional:          {m?: "a" | "b", x?: string, if m == "a" {x!: string}}
#UnsupportedIfConstraint:        {m: "a" | "b", x?: int, if m == "a" {x!: >5}}
#UnsupportedSum:                 {a: [...int], t: list.Sum(a)}
#UnsupportedSorted:              {a: [...string] & list.IsSortedStrings()}
#UnsupportedPrefix:              {a: string & strings.HasPrefix("x")}
#UnsupportedStringBound:         {a: string & >"b"}
#UnsupportedInterpolation:       {a: string, b: "\(a)!"}
#UnsupportedStructDisjunction:   {a: {x?: int} | {y?: int}}
#UnsupportedOptionalBranch:      {a: bool} | {b: {c: [...string]}}
#UnsupportedEmbedNested:         {s: {#Int..., b?: string}}
#UnsupportedBottomInDisjunction: {a: {x?: _|_, y: int} | {kind: "z"}}
#UnsupportedVia:                 {a: #UnsupportedFloat}
