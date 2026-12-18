package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"cuelang.org/go/cue"
	"cuelang.org/go/cue/ast"
	"cuelang.org/go/cue/cuecontext"
	"cuelang.org/go/cue/load"
	"cuelang.org/go/cue/parser"
	"cuelang.org/go/encoding/jsonschema"
)

type Definition struct {
	Name        string         `json:"name"`
	Package     string         `json:"package"`
	File        string         `json:"file"`
	Line        int            `json:"line"`
	Supported   bool           `json:"supported"`
	Unsupported []Finding      `json:"unsupported,omitempty"`
	Schema      map[string]any `json:"schema,omitempty"`
}

type DirResult struct {
	Dir         string       `json:"dir"`
	Definitions []Definition `json:"definitions"`
}

type cuePackage struct {
	name  string
	files []string
}

func packagesIn(dir string) ([]cuePackage, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	byName := map[string][]string{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".cue") {
			continue
		}
		f, err := parser.ParseFile(filepath.Join(dir, e.Name()), nil, parser.PackageClauseOnly)
		if err != nil {
			return nil, err
		}
		byName[f.PackageName()] = append(byName[f.PackageName()], e.Name())
	}
	names := make([]string, 0, len(byName))
	for n := range byName {
		names = append(names, n)
	}
	sort.Strings(names)
	out := make([]cuePackage, 0, len(names))
	for _, n := range names {
		sort.Strings(byName[n])
		out = append(out, cuePackage{name: n, files: byName[n]})
	}
	return out, nil
}

func generateDir(dir string) (DirResult, error) {
	res := DirResult{Dir: dir}
	pkgs, err := packagesIn(dir)
	if err != nil {
		return res, err
	}
	for _, pkg := range pkgs {
		defs, err := generatePackage(dir, pkg)
		if err != nil {
			return res, fmt.Errorf("%s (package %s): %w", dir, pkg.name, err)
		}
		res.Definitions = append(res.Definitions, defs...)
	}
	return res, nil
}

func generatePackage(dir string, pkg cuePackage) ([]Definition, error) {
	ctx := cuecontext.New()
	insts := load.Instances(pkg.files, &load.Config{Dir: dir})
	inst := insts[0]
	if inst.Err != nil {
		return nil, inst.Err
	}
	var files []*ast.File
	for _, name := range pkg.files {
		f, err := parser.ParseFile(filepath.Join(dir, name), nil, parser.ParseComments)
		if err != nil {
			return nil, err
		}
		files = append(files, f)
	}
	src := newPkgSource(dir, files)
	root := ctx.BuildInstance(inst)
	var out []Definition
	for _, name := range src.order {
		if strings.HasPrefix(name, "_") {
			continue
		}
		decl := src.defs[name][0]
		pos := decl.Pos().Position()
		d := Definition{Name: strings.TrimPrefix(name, "#"), Package: pkg.name, File: filepath.Base(pos.Filename), Line: pos.Line}
		cl := src.closure(name)
		if len(cl.findings) == 0 {
			schema, findings := lowerDefinition(root, src, name, cl)
			if len(findings) == 0 {
				d.Schema = schema
			}
			cl.findings = append(cl.findings, findings...)
		}
		d.Unsupported = dedupe(cl.findings)
		d.Supported = len(d.Unsupported) == 0
		out = append(out, d)
	}
	return out, nil
}

func dedupe(fs []Finding) []Finding {
	seen := map[Finding]bool{}
	var out []Finding
	for _, f := range fs {
		if !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	return out
}

func refName(path cue.Path) string {
	var parts []string
	for _, s := range path.Selectors() {
		parts = append(parts, strings.TrimPrefix(strings.TrimPrefix(s.String(), "_"), "#"))
	}
	return strings.Join(parts, ".")
}

func lowerDefinition(root cue.Value, src *pkgSource, name string, cl closure) (map[string]any, []Finding) {
	fail := func(construct string) (map[string]any, []Finding) {
		return nil, []Finding{{Construct: construct, At: src.pos(src.defs[name][0])}}
	}
	v := root.LookupPath(cue.MakePath(cue.Def(name)))
	if strings.HasPrefix(name, "_#") {
		v = root.LookupPath(cue.MakePath(cue.Hid(name, "_")))
	}
	if !v.Exists() {
		return fail("evaluation:missing")
	}
	expr, err := jsonschema.Generate(v, &jsonschema.GenerateConfig{NamesFunc: func(refs []*jsonschema.CUERef) {
		for _, r := range refs {
			r.Name = refName(r.Path)
		}
	}})
	if err != nil {
		return fail("generate:" + firstLine(err.Error()))
	}
	raw, err := v.Context().BuildExpr(expr).MarshalJSON()
	if err != nil {
		return fail("generate:" + firstLine(err.Error()))
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var schema map[string]any
	if err := dec.Decode(&schema); err != nil {
		return fail("generate:" + err.Error())
	}
	l := &lowering{src: src, root: schema, target: strings.TrimPrefix(name, "#")}
	for _, def := range cl.defs {
		l.apply(def)
	}
	if len(l.findings) > 0 {
		return nil, l.findings
	}
	l.walkSchema(schema)
	if len(l.findings) > 0 {
		return nil, l.findings
	}
	l.checkDisjunctions(schema)
	if len(l.findings) > 0 {
		return nil, l.findings
	}
	splitRefSiblings(schema)
	delete(schema, "$schema")
	schema["$schema"] = "https://json-schema.org/draft/2020-12/schema"
	schema["$id"] = "urn:hobo:cue:" + strings.TrimPrefix(name, "#")
	schema["title"] = strings.TrimPrefix(name, "#")
	return schema, nil
}

func firstLine(s string) string {
	return strings.TrimSpace(strings.SplitN(s, "\n", 2)[0])
}

var translatedFrom = map[string]string{}

type lowering struct {
	src      *pkgSource
	root     map[string]any
	target   string
	findings []Finding
}

func (l *lowering) bad(def, construct string) {
	l.findings = append(l.findings, Finding{Construct: construct, At: l.src.pos(l.src.defs[def][0]), Via: viaName(def, l.target)})
}

func viaName(def, target string) string {
	if strings.TrimPrefix(def, "#") == target {
		return ""
	}
	return def
}

func (l *lowering) schemaOf(def string) map[string]any {
	key := strings.TrimPrefix(strings.TrimPrefix(def, "_"), "#")
	if key == l.target {
		return l.root
	}
	defs, _ := l.root["$defs"].(map[string]any)
	s, _ := defs[key].(map[string]any)
	return s
}

func (l *lowering) apply(def string) {
	f := l.src.factsFor(def)
	if len(f.conds) == 0 && len(f.embeds) == 0 && len(f.bottoms) == 0 {
		return
	}
	s := l.schemaOf(def)
	if s == nil && len(f.conds) == 0 && len(f.bottoms) == 0 {
		return
	}
	if s == nil {
		l.bad(def, "lowering:inlined")
		return
	}
	for _, path := range f.bottoms {
		cur := s
		for i, p := range path {
			props, _ := cur["properties"].(map[string]any)
			if props == nil {
				l.bad(def, "bottom:unmapped")
				return
			}
			if i == len(path)-1 {
				props[p] = false
				break
			}
			next, _ := props[p].(map[string]any)
			if next == nil {
				l.bad(def, "bottom:unmapped")
				return
			}
			cur = next
		}
	}
	if len(f.embeds) > 0 {
		l.embed(def, s, f.embeds)
	}
	for _, c := range f.conds {
		all, _ := s["allOf"].([]any)
		s["allOf"] = append(all, map[string]any{
			"if": map[string]any{
				"properties": map[string]any{c.Field: map[string]any{"const": c.Literal}},
				"required":   []any{c.Field},
			},
			"then": map[string]any{"required": toAny(c.Required)},
		})
	}
}

func (l *lowering) embed(def string, s map[string]any, embeds []string) {
	var refs []any
	if r, ok := s["$ref"]; ok {
		refs = append(refs, map[string]any{"$ref": r})
		delete(s, "$ref")
	}
	if all, ok := s["allOf"].([]any); ok {
		var rest []any
		for _, a := range all {
			if m, ok := a.(map[string]any); ok && len(m) == 1 && m["$ref"] != nil {
				refs = append(refs, m)
			} else {
				rest = append(rest, a)
			}
		}
		if len(rest) == 0 {
			delete(s, "allOf")
		} else {
			s["allOf"] = rest
		}
	}
	if len(refs) == 0 {
		return
	}
	if len(refs) != len(embeds) {
		l.bad(def, "embedding:unrecognized")
		return
	}
	defs, _ := l.root["$defs"].(map[string]any)
	var opened []any
	for _, r := range refs {
		ref := r.(map[string]any)["$ref"].(string)
		key := strings.TrimPrefix(ref, "#/$defs/")
		target, ok := defs[key].(map[string]any)
		if !ok || key == ref {
			l.bad(def, "embedding:unrecognized")
			return
		}
		if ap, has := target["additionalProperties"]; has && ap != false {
			l.bad(def, "embedding:pattern")
			return
		}
		openKey := key + ".open"
		if _, done := defs[openKey]; !done {
			o := map[string]any{}
			for k, v := range target {
				if k != "additionalProperties" && k != "unevaluatedProperties" {
					o[k] = v
				}
			}
			o["title"] = strings.ReplaceAll(key, ".", "") + "Open"
			defs[openKey] = o
		}
		opened = append(opened, map[string]any{"$ref": "#/$defs/" + openKey})
	}
	all, _ := s["allOf"].([]any)
	s["allOf"] = append(opened, all...)
	switch ap := s["additionalProperties"]; ap {
	case false:
		delete(s, "additionalProperties")
		s["unevaluatedProperties"] = false
	case nil, true:
		delete(s, "additionalProperties")
	default:
		l.bad(def, "embedding:pattern")
	}
	if _, has := s["patternProperties"]; has {
		l.bad(def, "embedding:pattern")
	}
}

func toAny(s []string) []any {
	out := make([]any, len(s))
	for i, v := range s {
		out[i] = v
	}
	return out
}

var schemaKeywords = map[string]string{
	"$schema": "", "$id": "", "$ref": "", "title": "", "description": "", "$comment": "",
	"type": "", "const": "", "enum": "",
	"properties": "map", "patternProperties": "map", "$defs": "map",
	"additionalProperties": "schema", "unevaluatedProperties": "schema", "items": "schema", "not": "schema",
	"if": "schema", "then": "schema",
	"prefixItems": "list", "allOf": "list", "anyOf": "list",
	"required": "", "minItems": "", "maxItems": "", "uniqueItems": "", "minLength": "", "maxLength": "",
	"pattern": "", "minimum": "bound", "maximum": "bound", "exclusiveMinimum": "bound", "exclusiveMaximum": "bound",
	"multipleOf": "", "minProperties": "", "maxProperties": "",
}

func hasRef(s map[string]any) bool {
	if _, ok := s["$ref"]; ok {
		return true
	}
	all, _ := s["allOf"].([]any)
	for _, a := range all {
		if m, ok := a.(map[string]any); ok && m["$ref"] != nil {
			return true
		}
	}
	return false
}

func (l *lowering) walkSchema(n any) {
	s, ok := n.(map[string]any)
	if !ok {
		return
	}
	if ap, ok := s["additionalProperties"].(bool); ok && !ap && hasRef(s) {
		delete(s, "additionalProperties")
		s["unevaluatedProperties"] = false
	}
	keys := make([]string, 0, len(s))
	for k := range s {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := s[k]
		kind, known := schemaKeywords[k]
		if !known {
			l.bad("#"+l.target, "jsonschema-keyword:"+k)
			continue
		}
		switch kind {
		case "map":
			m, _ := v.(map[string]any)
			if k == "patternProperties" {
				fixed := map[string]any{}
				for pk, pv := range m {
					t, err := translateRegex(pk)
					if err != nil {
						l.bad("#"+l.target, "regex:"+err.Error())
						continue
					}
					translatedFrom[t] = pk
					l.walkSchema(pv)
					fixed[t] = pv
				}
				s[k] = fixed
				continue
			}
			for _, pv := range m {
				l.walkSchema(pv)
			}
		case "schema":
			l.walkSchema(v)
		case "list":
			lst, _ := v.([]any)
			for _, e := range lst {
				l.walkSchema(e)
			}
		case "bound":
			l.bound(s, k)
		default:
			if k == "pattern" {
				p, _ := v.(string)
				t, err := translateRegex(p)
				if err != nil {
					l.bad("#"+l.target, "regex:"+err.Error())
					continue
				}
				translatedFrom[t] = p
				s[k] = t
				continue
			}
			if k == "multipleOf" {
				if num, ok := v.(json.Number); !ok || strings.ContainsAny(num.String(), ".eE") {
					l.bad("#"+l.target, "multipleOf:non-integer")
				}
			}
			if k == "const" || k == "enum" {
				if inexact(v) {
					l.bad("#"+l.target, "inexact-number")
				}
			}
		}
	}
}

func inexact(v any) bool {
	switch x := v.(type) {
	case json.Number:
		r, ok := new(big.Rat).SetString(x.String())
		if !ok {
			return true
		}
		f, _ := r.Float64()
		back := new(big.Rat)
		back.SetFloat64(f)
		return back.Cmp(r) != 0
	case []any:
		for _, e := range x {
			if inexact(e) {
				return true
			}
		}
	case map[string]any:
		for _, e := range x {
			if inexact(e) {
				return true
			}
		}
	}
	return false
}

func (l *lowering) bound(s map[string]any, k string) {
	num, ok := s[k].(json.Number)
	if !ok {
		l.bad("#"+l.target, "bound:non-number")
		return
	}
	r, ok := new(big.Rat).SetString(num.String())
	if !ok {
		l.bad("#"+l.target, "bound:non-number")
		return
	}
	if !inexact(num) {
		return
	}
	bf := new(big.Float).SetPrec(53)
	switch k {
	case "maximum", "exclusiveMaximum":
		bf.SetMode(big.ToNegativeInf)
	default:
		bf.SetMode(big.ToPositiveInf)
	}
	bf.SetRat(r)
	f, _ := bf.Float64()
	delete(s, k)
	nk := map[string]string{"maximum": "maximum", "exclusiveMaximum": "maximum", "minimum": "minimum", "exclusiveMinimum": "minimum"}[k]
	if prev, ok := s[nk].(json.Number); ok {
		pf, _ := prev.Float64()
		if nk == "maximum" && pf < f || nk == "minimum" && pf > f {
			return
		}
	}
	s[nk] = json.Number(big.NewFloat(f).Text('g', -1))
}

type typeSet map[string]bool

var allTypes = []string{"null", "boolean", "object", "array", "number", "string"}

func (l *lowering) resolve(n any, depth int) map[string]any {
	s, _ := n.(map[string]any)
	if s == nil || depth > 16 {
		return s
	}
	if ref, ok := s["$ref"].(string); ok && len(s) == 1 {
		defs, _ := l.root["$defs"].(map[string]any)
		return l.resolve(defs[strings.TrimPrefix(ref, "#/$defs/")], depth+1)
	}
	return s
}

func (l *lowering) types(n any) typeSet {
	ts := typeSet{}
	s := l.resolve(n, 0)
	if s == nil {
		if b, ok := n.(bool); ok && !b {
			return ts
		}
		for _, t := range allTypes {
			ts[t] = true
		}
		return ts
	}
	if c, ok := s["const"]; ok {
		ts[jsonType(c)] = true
		return ts
	}
	if e, ok := s["enum"].([]any); ok {
		for _, v := range e {
			ts[jsonType(v)] = true
		}
		return ts
	}
	switch t := s["type"].(type) {
	case string:
		ts[normType(t)] = true
		return ts
	case []any:
		for _, x := range t {
			if str, ok := x.(string); ok {
				ts[normType(str)] = true
			}
		}
		return ts
	}
	if any, ok := s["anyOf"].([]any); ok {
		for _, b := range any {
			for t := range l.types(b) {
				ts[t] = true
			}
		}
		return ts
	}
	for _, t := range allTypes {
		ts[t] = true
	}
	return ts
}

func normType(t string) string {
	if t == "integer" {
		return "number"
	}
	return t
}

func jsonType(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case json.Number:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	}
	return "object"
}

func (l *lowering) forbids(s map[string]any, name string) bool {
	props, _ := s["properties"].(map[string]any)
	if p, ok := props[name]; ok {
		return p == false
	}
	if _, has := s["patternProperties"]; has {
		return false
	}
	if s["additionalProperties"] == false {
		return true
	}
	return s["unevaluatedProperties"] == false && !hasRef(s) && s["allOf"] == nil
}

func (l *lowering) excludes(a, b map[string]any) bool {
	for name := range stringSet(a["required"]) {
		if l.forbids(b, name) {
			return true
		}
	}
	return false
}

func (l *lowering) discriminated(a, b any) bool {
	sa, sb := l.resolve(a, 0), l.resolve(b, 0)
	if sa == nil || sb == nil {
		return false
	}
	if l.excludes(sa, sb) && l.excludes(sb, sa) {
		return true
	}
	pa, _ := sa["properties"].(map[string]any)
	pb, _ := sb["properties"].(map[string]any)
	ra := stringSet(sa["required"])
	rb := stringSet(sb["required"])
	for name := range pa {
		if !ra[name] || !rb[name] {
			continue
		}
		va, oka := literals(l.resolve(pa[name], 0))
		vb, okb := literals(l.resolve(pb[name], 0))
		if !oka || !okb {
			continue
		}
		disjoint := true
		for x := range va {
			if vb[x] {
				disjoint = false
			}
		}
		if disjoint {
			return true
		}
	}
	return false
}

func stringSet(v any) map[string]bool {
	out := map[string]bool{}
	lst, _ := v.([]any)
	for _, x := range lst {
		if s, ok := x.(string); ok {
			out[s] = true
		}
	}
	return out
}

func literals(s map[string]any) (map[string]bool, bool) {
	if s == nil {
		return nil, false
	}
	out := map[string]bool{}
	if c, ok := s["const"]; ok {
		b, _ := json.Marshal(c)
		out[string(b)] = true
		return out, true
	}
	if e, ok := s["enum"].([]any); ok {
		for _, v := range e {
			b, _ := json.Marshal(v)
			out[string(b)] = true
		}
		return out, true
	}
	return nil, false
}

func (l *lowering) checkDisjunctions(n any) {
	switch x := n.(type) {
	case map[string]any:
		if branches, ok := x["anyOf"].([]any); ok {
			for i := range branches {
				for j := i + 1; j < len(branches); j++ {
					ti, tj := l.types(branches[i]), l.types(branches[j])
					for _, shared := range []string{"object", "array"} {
						if ti[shared] && tj[shared] && !(shared == "object" && l.discriminated(branches[i], branches[j])) {
							l.bad("#"+l.target, shared+"-disjunction")
						}
					}
				}
			}
		}
		for k, v := range x {
			if k == "const" || k == "enum" {
				continue
			}
			l.checkDisjunctions(v)
		}
	case []any:
		for _, v := range x {
			l.checkDisjunctions(v)
		}
	}
}

func splitRefSiblings(n any) {
	switch x := n.(type) {
	case map[string]any:
		for k, v := range x {
			if k == "const" || k == "enum" {
				continue
			}
			splitRefSiblings(v)
		}
		if ref, ok := x["$ref"]; ok && len(x) > 1 {
			rest := map[string]any{}
			for k, v := range x {
				if k != "$ref" && k != "description" && k != "title" && k != "$defs" && k != "$schema" && k != "$id" && k != "unevaluatedProperties" {
					rest[k] = v
					delete(x, k)
				}
			}
			if len(rest) == 0 {
				return
			}
			delete(x, "$ref")
			x["allOf"] = []any{map[string]any{"$ref": ref}, rest}
		}
	case []any:
		for _, v := range x {
			splitRefSiblings(v)
		}
	}
}
