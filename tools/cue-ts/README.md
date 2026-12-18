# cue-ts

`cue-ts` turns CUE definitions into JSON Schema (2020-12) that
`@hobo/schema-tools` compiles into TypeScript types, standalone validators and
branded parsers. CUE stays the single source of truth: the generated code is
the only TypeScript that states a CUE rule.

It is a Go module because it links `cuelang.org/go` (pinned to the same CUE
release as `mise.toml`). `hobo-codegen` builds it with the Go toolchain from
`mise.toml`; you only run it by hand to inspect coverage.

## Commands

```sh
cd tools/cue-ts
go run . schemas ../../packages/internal/economics/broker/data-models   # JSON per definition
go run . coverage ../..                                         # repo-wide report
go test ./...                                                   # conformance suite
```

`schemas` prints, for each CUE package in the directory, every definition with
either its lowered schema or the constructs that block it (each with
`file:line`, and `via` when the blocker sits in a referenced definition).
`coverage` walks every `data-models/` directory under `packages`, `apps` and
`tools` and ranks blocking constructs by how many definitions each one alone
blocks (`unlocks`). Use that ranking to pick the next lowering to add.

## What is supported

A definition is supported only when every definition it reaches passes a
strict allow-list. Anything else is reported, never approximated.

- Types `string`, `int`, `number`, `bool`, `null`, `uint*`/`int*` aliases,
  literals, enums, defaults, `!=` scalar literals, numeric bounds with literal
  operands, `=~`/`!~` with literal patterns.
- Structs (closed by definitions), optional `?` and required `!` fields,
  open lists with a typed ellipsis, `list.MinItems/MaxItems/UniqueItems`,
  `strings.MinRunes/MaxRunes`, `struct.MinFields/MaxFields`,
  `math.MultipleOf` with an integer literal, `close()`.
- References to definitions, conjunctions, and disjunctions whose branches are
  mutually exclusive (different kinds, or objects where each branch requires a
  field the other forbids or a disjoint literal).
- Embedding `#X` (strict in CUE 0.18) and `#X...` (opens `#X`); `{f?: _|_}`.
- `if field == "literal" { other!: T }` where `other?: T` is declared beside
  it.
- Regular expressions are re-parsed with Go's RE2 syntax and re-emitted as
  ECMAScript `u`-mode patterns.

Validators judge JavaScript values. Bounds that a float64 cannot represent are
rounded outward, so a validator can accept a JSON number text that CUE rejects
only when JavaScript parses both to the same double. Non-integer `multipleOf`,
inexact constants, `float`, `bytes` and `time.Time` are unsupported. The
runtime (`@hobo/core/cue`) refuses lone surrogates, non-finite numbers and
non-plain objects before the validator runs.

## Conformance

`go test` is the only place generated code is compared with CUE:

- the zoo in `testdata/zoo` pins which constructs are supported, and checks
  each supported definition against CUE on generated documents;
- every fixture under `data-models/*/fixtures` is judged by both;
- every supported repo definition is sampled from its schema and mutated, and
  CUE (`Unify` + `Validate(Concrete(true))`) must agree with the generated
  validator;
- every regex literal in the repo is compared with Go's `regexp` on sampled
  strings.

The suite runs the generated validators in Node (`verdicts.mts`), so it needs
the repo's `node_modules`. `go test -short` samples fewer documents.
