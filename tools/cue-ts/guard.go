package main

import (
	"fmt"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"cuelang.org/go/cue/ast"
	"cuelang.org/go/cue/format"
	"cuelang.org/go/cue/literal"
	"cuelang.org/go/cue/token"
)

type Finding struct {
	Construct string `json:"construct"`
	At        string `json:"at"`
	Via       string `json:"via,omitempty"`
}

type conditional struct {
	Field    string
	Literal  string
	Required []string
}

type defFacts struct {
	findings []Finding
	refs     map[string]bool
	conds    []conditional
	embeds   []string
	bottoms  [][]string
}

type pkgSource struct {
	dir     string
	files   []*ast.File
	defs    map[string][]*ast.Field
	order   []string
	imports map[*ast.File]map[string]string
	pkgWide []Finding
	facts   map[string]*defFacts
}

var predeclared = map[string]bool{
	"_": true, "string": true, "int": true, "number": true, "bool": true, "null": true,
	"uint": true, "uint8": true, "uint16": true, "uint32": true, "uint64": true, "uint128": true,
	"int8": true, "int16": true, "int32": true, "int64": true, "int128": true, "rune": true,
}

var exactCalls = map[string]bool{
	"list.MinItems": true, "list.MaxItems": true, "list.UniqueItems": true,
	"strings.MinRunes": true, "strings.MaxRunes": true,
	"struct.MinFields": true, "struct.MaxFields": true, "math.MultipleOf": true,
}

func newPkgSource(dir string, files []*ast.File) *pkgSource {
	p := &pkgSource{dir: dir, files: files, defs: map[string][]*ast.Field{}, imports: map[*ast.File]map[string]string{}, facts: map[string]*defFacts{}}
	for _, f := range files {
		im := map[string]string{}
		for spec := range f.ImportSpecs() {
			path, _ := strconv.Unquote(spec.Path.Value)
			name := filepath.Base(strings.SplitN(path, "@", 2)[0])
			if i := strings.LastIndex(path, ":"); i >= 0 {
				name = path[i+1:]
			}
			if spec.Name != nil {
				name = spec.Name.Name
			}
			im[name] = path
		}
		p.imports[f] = im
		for _, d := range f.Decls {
			switch x := d.(type) {
			case *ast.Field:
				if id, ok := x.Label.(*ast.Ident); ok && (strings.HasPrefix(id.Name, "#") || strings.HasPrefix(id.Name, "_#")) {
					if _, seen := p.defs[id.Name]; !seen {
						p.order = append(p.order, id.Name)
					}
					p.defs[id.Name] = append(p.defs[id.Name], x)
				}
			case *ast.ImportDecl, *ast.Package, *ast.Attribute, *ast.CommentGroup:
			default:
				p.pkgWide = append(p.pkgWide, Finding{Construct: "package-level-" + nodeKind(d), At: p.pos(d)})
			}
		}
	}
	return p
}

func (p *pkgSource) pos(n ast.Node) string {
	pos := n.Pos().Position()
	return fmt.Sprintf("%s:%d:%d", filepath.Base(pos.Filename), pos.Line, pos.Column)
}

func nodeKind(n ast.Node) string {
	return strings.ToLower(strings.TrimPrefix(fmt.Sprintf("%T", n), "*ast."))
}

type walker struct {
	p     *pkgSource
	file  *ast.File
	facts *defFacts
}

func (w *walker) bad(construct string, n ast.Node) {
	w.facts.findings = append(w.facts.findings, Finding{Construct: construct, At: w.p.pos(n)})
}

func (p *pkgSource) fileOf(n ast.Node) *ast.File {
	name := n.Pos().Filename()
	for _, f := range p.files {
		if f.Filename == name {
			return f
		}
	}
	return p.files[0]
}

func (p *pkgSource) factsFor(name string) *defFacts {
	if f, ok := p.facts[name]; ok {
		return f
	}
	f := &defFacts{refs: map[string]bool{}}
	p.facts[name] = f
	for _, decl := range p.defs[name] {
		w := &walker{p: p, file: p.fileOf(decl), facts: f}
		if decl.Alias != nil {
			w.bad("alias", decl)
		}
		w.value(decl.Value, []string{}, true)
	}
	return f
}

func (w *walker) value(e ast.Expr, path []string, top bool) {
	switch x := e.(type) {
	case *ast.StructLit:
		w.structLit(x, path, top)
	case *ast.Ident:
		w.ident(x)
	case *ast.BasicLit:
		if x.Kind == token.STRING && strings.HasPrefix(strings.TrimLeft(x.Value, "#"), "'") {
			w.bad("bytes-literal", x)
		}
	case *ast.UnaryExpr:
		w.unary(x)
	case *ast.BinaryExpr:
		switch x.Op {
		case token.AND, token.OR:
			w.value(x.X, nil, false)
			w.value(x.Y, nil, false)
		default:
			w.bad("expression:"+x.Op.String(), x)
		}
	case *ast.ListLit:
		if x.Hash.IsValid() {
			w.bad("closed-list", x)
		}
		for _, el := range x.Elts {
			if el, ok := el.(*ast.Ellipsis); ok {
				if el.Type != nil {
					w.value(el.Type, nil, false)
				}
				continue
			}
			w.value(el, nil, false)
		}
	case *ast.ParenExpr:
		w.value(x.X, path, top)
	case *ast.CallExpr:
		w.call(x, path, top)
	case *ast.SelectorExpr:
		if id, ok := x.X.(*ast.Ident); ok {
			if imp, ok := w.p.imports[w.file][id.Name]; ok {
				if isBuiltin(imp) {
					w.bad("builtin:"+id.Name+"."+selName(x), x)
				} else {
					w.bad("import:"+imp, x)
				}
				return
			}
		}
		w.bad("selector", x)
	case *ast.BottomLit:
		w.bad("bottom", x)
	case *ast.Interpolation:
		w.bad("interpolation", x)
	default:
		w.bad("expression:"+nodeKind(e), e)
	}
}

func selName(x *ast.SelectorExpr) string {
	if id, ok := x.Sel.(*ast.Ident); ok {
		return id.Name
	}
	return "?"
}

func isBuiltin(path string) bool {
	return !strings.Contains(strings.SplitN(path, "/", 2)[0], ".")
}

func (w *walker) ident(x *ast.Ident) {
	switch {
	case predeclared[x.Name]:
	case x.Name == "float" || x.Name == "float32" || x.Name == "float64":
		w.bad("float-kind", x)
	case x.Name == "bytes":
		w.bad("bytes", x)
	case strings.HasPrefix(x.Name, "#") || strings.HasPrefix(x.Name, "_#"):
		w.facts.refs[x.Name] = true
	default:
		if _, ok := w.p.imports[w.file][x.Name]; ok {
			w.bad("import-value", x)
			return
		}
		w.bad("field-reference", x)
	}
}

func isNumberLit(e ast.Expr) bool {
	switch x := e.(type) {
	case *ast.BasicLit:
		return x.Kind == token.INT || x.Kind == token.FLOAT
	case *ast.UnaryExpr:
		return (x.Op == token.SUB || x.Op == token.ADD) && isNumberLit(x.X)
	case *ast.ParenExpr:
		return isNumberLit(x.X)
	}
	return false
}

func isScalarLit(e ast.Expr) bool {
	if isNumberLit(e) {
		return true
	}
	if b, ok := e.(*ast.BasicLit); ok {
		return b.Kind == token.STRING && !strings.HasPrefix(strings.TrimLeft(b.Value, "#"), "'") || b.Kind == token.TRUE || b.Kind == token.FALSE || b.Kind == token.NULL
	}
	return false
}

func (w *walker) unary(x *ast.UnaryExpr) {
	switch x.Op {
	case token.MAT, token.NMAT:
		lit, ok := x.X.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			w.bad("regex-nonliteral", x)
			return
		}
		s, err := literal.Unquote(lit.Value)
		if err != nil {
			w.bad("regex-nonliteral", x)
			return
		}
		if _, err := translateRegex(s); err != nil {
			w.bad("regex:"+err.Error(), x)
		}
	case token.NEQ:
		if !isScalarLit(x.X) {
			w.bad("bound-nonliteral", x)
		}
	case token.LSS, token.LEQ, token.GTR, token.GEQ:
		if !isNumberLit(x.X) {
			if b, ok := x.X.(*ast.BasicLit); ok && b.Kind == token.STRING {
				w.bad("string-bound", x)
				return
			}
			w.bad("bound-nonliteral", x)
		}
	case token.SUB, token.ADD:
		if !isNumberLit(x.X) {
			w.bad("expression:"+x.Op.String(), x)
		}
	case token.MUL:
		w.value(x.X, nil, false)
	default:
		w.bad("expression:"+x.Op.String(), x)
	}
}

func (w *walker) call(x *ast.CallExpr, path []string, top bool) {
	name := ""
	switch f := x.Fun.(type) {
	case *ast.Ident:
		name = f.Name
	case *ast.SelectorExpr:
		if id, ok := f.X.(*ast.Ident); ok {
			if imp, ok := w.p.imports[w.file][id.Name]; ok {
				if !isBuiltin(imp) {
					w.bad("import:"+imp, x)
					return
				}
				name = imp + "." + selName(f)
			}
		}
	}
	if name == "close" && len(x.Args) == 1 {
		w.value(x.Args[0], path, top)
		return
	}
	if !exactCalls[name] {
		if name == "" {
			name = "?"
		}
		w.bad("call:"+name, x)
		return
	}
	for _, a := range x.Args {
		if b, ok := a.(*ast.BasicLit); !ok || b.Kind != token.INT {
			w.bad("call-argument:"+name, a)
		}
	}
}

func labelName(l ast.Label) (string, bool) {
	switch x := l.(type) {
	case *ast.Ident:
		return x.Name, true
	case *ast.BasicLit:
		if x.Kind != token.STRING {
			return "", false
		}
		s, err := literal.Unquote(x.Value)
		return s, err == nil
	}
	return "", false
}

func extend(path []string, label string) []string {
	if path == nil {
		return nil
	}
	return append(append([]string{}, path...), label)
}

func (w *walker) structLit(s *ast.StructLit, path []string, top bool) {
	siblings := map[string]*ast.Field{}
	for _, el := range s.Elts {
		if f, ok := el.(*ast.Field); ok {
			if n, ok := labelName(f.Label); ok {
				siblings[n] = f
			}
		}
	}
	for _, el := range s.Elts {
		switch x := el.(type) {
		case *ast.Field:
			w.field(x, path)
		case *ast.EmbedDecl:
			switch e := x.Expr.(type) {
			case *ast.Comprehension:
				w.comprehension(e, siblings, top)
			case *ast.Ident:
				if strings.HasPrefix(e.Name, "#") || strings.HasPrefix(e.Name, "_#") {
					w.facts.refs[e.Name] = true
				} else {
					w.bad("embedding:ident", x)
				}
			case *ast.PostfixExpr:
				id, ok := e.X.(*ast.Ident)
				switch {
				case e.Op != token.ELLIPSIS || !ok || !(strings.HasPrefix(id.Name, "#") || strings.HasPrefix(id.Name, "_#")):
					w.bad("embedding:postfix", x)
				case !top:
					w.bad("embedding:open-nested", x)
				default:
					w.facts.refs[id.Name] = true
					w.facts.embeds = append(w.facts.embeds, id.Name)
				}
			default:
				w.bad("embedding:"+nodeKind(e), x)
			}
		case *ast.Comprehension:
			w.comprehension(x, siblings, top)
		case *ast.LetClause:
			w.bad("let", x)
		case *ast.Ellipsis:
			if x.Type != nil {
				w.bad("typed-ellipsis", x)
			}
		case *ast.Attribute, *ast.CommentGroup:
		default:
			w.bad("declaration:"+nodeKind(el), el)
		}
	}
}

func (w *walker) field(f *ast.Field, path []string) {
	if f.Alias != nil {
		w.bad("alias", f)
	}
	switch l := f.Label.(type) {
	case *ast.Ident:
		if strings.HasPrefix(l.Name, "_") && !strings.HasPrefix(l.Name, "_#") {
			w.bad("hidden-field", f)
			return
		}
		if strings.HasPrefix(l.Name, "#") || strings.HasPrefix(l.Name, "_#") {
			w.value(f.Value, nil, false)
			return
		}
	case *ast.BasicLit:
		if _, ok := labelName(l); !ok {
			w.bad("label:"+nodeKind(l), f)
			return
		}
	case *ast.ListLit:
		if len(l.Elts) != 1 {
			w.bad("pattern-label", f)
			return
		}
		switch p := l.Elts[0].(type) {
		case *ast.Ident:
			if p.Name != "string" && p.Name != "_" {
				w.bad("pattern-label", f)
				return
			}
		case *ast.UnaryExpr:
			if p.Op != token.MAT {
				w.bad("pattern-label", f)
				return
			}
			w.unary(p)
		default:
			w.bad("pattern-label", f)
			return
		}
		w.value(f.Value, nil, false)
		return
	case *ast.Alias:
		w.bad("alias", f)
		return
	default:
		w.bad("label:"+nodeKind(l), f)
		return
	}
	name, _ := labelName(f.Label)
	if _, ok := f.Value.(*ast.BottomLit); ok {
		if f.Constraint == token.OPTION && path != nil {
			w.facts.bottoms = append(w.facts.bottoms, extend(path, name))
			return
		}
		w.bad("bottom", f)
		return
	}
	w.value(f.Value, extend(path, name), false)
}

func sameExpr(a, b ast.Expr) bool {
	x, err1 := format.Node(a)
	y, err2 := format.Node(b)
	return err1 == nil && err2 == nil && string(x) == string(y)
}

func (w *walker) comprehension(c *ast.Comprehension, siblings map[string]*ast.Field, top bool) {
	if len(c.Clauses) != 1 || c.Fallback != nil {
		w.bad("comprehension:multi-clause", c)
		return
	}
	ic, ok := c.Clauses[0].(*ast.IfClause)
	if !ok {
		w.bad("for-comprehension", c)
		return
	}
	be, ok := ic.Condition.(*ast.BinaryExpr)
	if !ok || be.Op != token.EQL {
		w.bad("if-comprehension", c)
		return
	}
	id, ok1 := be.X.(*ast.Ident)
	lit, ok2 := be.Y.(*ast.BasicLit)
	if !ok1 || !ok2 || lit.Kind != token.STRING || !top {
		w.bad("if-comprehension", c)
		return
	}
	disc, ok := siblings[id.Name]
	if !ok || disc.Constraint == token.OPTION {
		w.bad("if-comprehension", c)
		return
	}
	s, err := literal.Unquote(lit.Value)
	if err != nil {
		w.bad("if-comprehension", c)
		return
	}
	body, ok := c.Value.(*ast.StructLit)
	if !ok {
		w.bad("if-comprehension", c)
		return
	}
	cond := conditional{Field: id.Name, Literal: s}
	for _, e := range body.Elts {
		f, ok := e.(*ast.Field)
		if !ok || f.Constraint != token.NOT {
			w.bad("if-comprehension", c)
			return
		}
		name, ok := labelName(f.Label)
		base, has := siblings[name]
		if !ok || !has || !sameExpr(base.Value, f.Value) {
			w.bad("if-comprehension", c)
			return
		}
		cond.Required = append(cond.Required, name)
	}
	w.facts.conds = append(w.facts.conds, cond)
}

type closure struct {
	findings []Finding
	defs     []string
}

func (p *pkgSource) closure(name string) closure {
	seen := map[string]bool{name: true}
	queue := []string{name}
	var out closure
	out.findings = append(out.findings, p.pkgWide...)
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		out.defs = append(out.defs, cur)
		f := p.factsFor(cur)
		for _, fd := range f.findings {
			if cur != name {
				fd.Via = cur
			}
			out.findings = append(out.findings, fd)
		}
		refs := make([]string, 0, len(f.refs))
		for r := range f.refs {
			refs = append(refs, r)
		}
		sort.Strings(refs)
		for _, r := range refs {
			if _, ok := p.defs[r]; !ok {
				continue
			}
			if !seen[r] {
				seen[r] = true
				queue = append(queue, r)
			}
		}
	}
	return out
}
