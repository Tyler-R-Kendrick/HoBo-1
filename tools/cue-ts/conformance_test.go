package main

import (
	"bufio"
	"encoding/json"
	"io"
	"math"
	"math/big"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"regexp/syntax"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"

	"cuelang.org/go/cue"
	"cuelang.org/go/cue/cuecontext"
	"cuelang.org/go/cue/load"
	cuejson "cuelang.org/go/encoding/json"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Dir(filepath.Dir(wd))
}

type jsVerdict struct {
	Ok        bool            `json:"ok"`
	Violation json.RawMessage `json:"violation"`
}

type harness struct {
	mu  sync.Mutex
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Scanner
}

var (
	sharedHarness *harness
	harnessOnce   sync.Once
	harnessErr    error
)

func jsHarness(t *testing.T) *harness {
	t.Helper()
	harnessOnce.Do(func() {
		root := repoRoot(t)
		cmd := exec.Command("node", "--import", filepath.Join(root, "scripts", "lib", "ts-loader.mts"), filepath.Join(root, "tools", "cue-ts", "verdicts.mts"))
		cmd.Dir = filepath.Join(root, "tools", "schema-tools")
		cmd.Stderr = os.Stderr
		in, err := cmd.StdinPipe()
		if err != nil {
			harnessErr = err
			return
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			harnessErr = err
			return
		}
		if err := cmd.Start(); err != nil {
			harnessErr = err
			return
		}
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 1<<20), 1<<28)
		sharedHarness = &harness{cmd: cmd, in: in, out: sc}
	})
	if harnessErr != nil {
		t.Fatalf("node harness: %v", harnessErr)
	}
	return sharedHarness
}

func (h *harness) verdicts(t *testing.T, name string, schema map[string]any, docs []string) []jsVerdict {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	line, err := json.Marshal(map[string]any{"name": name, "schema": schema, "docs": docs})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.in.Write(append(line, '\n')); err != nil {
		t.Fatal(err)
	}
	if !h.out.Scan() {
		t.Fatalf("node harness closed: %v", h.out.Err())
	}
	var out []jsVerdict
	if err := json.Unmarshal(h.out.Bytes(), &out); err != nil {
		t.Fatalf("node harness output: %v: %s", err, h.out.Text())
	}
	return out
}

func cueVerdict(ctx *cue.Context, def cue.Value, doc string) (bool, string) {
	expr, err := cuejson.Extract("doc.json", []byte(doc))
	if err != nil {
		return false, "parse: " + err.Error()
	}
	if err := def.Unify(ctx.BuildExpr(expr)).Validate(cue.Concrete(true)); err != nil {
		return false, firstLine(err.Error())
	}
	return true, ""
}

type loadedPackage struct {
	ctx  *cue.Context
	root cue.Value
}

func loadPackage(t *testing.T, dir, name string) loadedPackage {
	t.Helper()
	pkgs, err := packagesIn(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range pkgs {
		if p.name != name {
			continue
		}
		ctx := cuecontext.New()
		inst := load.Instances(p.files, &load.Config{Dir: dir})[0]
		if inst.Err != nil {
			t.Fatal(inst.Err)
		}
		return loadedPackage{ctx: ctx, root: ctx.BuildInstance(inst)}
	}
	t.Fatalf("package %s not found in %s", name, dir)
	return loadedPackage{}
}

func compare(t *testing.T, label string, lp loadedPackage, def Definition, docs []string) (accepted, rejected int) {
	t.Helper()
	if len(docs) == 0 {
		return 0, 0
	}
	v := lp.root.LookupPath(cue.MakePath(cue.Def("#" + def.Name)))
	js := jsHarness(t).verdicts(t, def.Name, def.Schema, docs)
	if len(js) != len(docs) {
		t.Fatalf("%s: %d verdicts for %d docs", label, len(js), len(docs))
	}
	for i, doc := range docs {
		ok, why := cueVerdict(lp.ctx, v, doc)
		if ok != js[i].Ok {
			t.Errorf("%s #%s disagrees on %s: cue=%v (%s) generated=%v %s", label, def.Name, doc, ok, why, js[i].Ok, js[i].Violation)
			continue
		}
		if ok {
			accepted++
		} else {
			rejected++
		}
	}
	return accepted, rejected
}

func TestZooClassification(t *testing.T) {
	res, err := generateDir("testdata/zoo")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range res.Definitions {
		want := !strings.HasPrefix(d.Name, "Unsupported")
		if d.Supported != want {
			t.Errorf("#%s supported=%v, want %v (%v)", d.Name, d.Supported, want, d.Unsupported)
		}
		if !d.Supported && len(d.Unsupported) == 0 {
			t.Errorf("#%s is unsupported without a reason", d.Name)
		}
		for _, f := range d.Unsupported {
			if !strings.Contains(f.At, "zoo.cue:") {
				t.Errorf("#%s reason %q has no source position", d.Name, f.Construct)
			}
		}
	}
}

func TestZooDifferential(t *testing.T) {
	res, err := generateDir("testdata/zoo")
	if err != nil {
		t.Fatal(err)
	}
	lp := loadPackage(t, "testdata/zoo", "zoo")
	for _, d := range res.Definitions {
		if !d.Supported {
			continue
		}
		rnd := rand.New(rand.NewPCG(1, uint64(len(d.Name))))
		docs := sampleDocs(d.Schema, rnd, 400)
		acc, rej := compare(t, "zoo", lp, d, docs)
		if acc == 0 || rej == 0 {
			t.Errorf("#%s: the generated corpus must exercise both verdicts (accepted %d, rejected %d)", d.Name, acc, rej)
		}
	}
}

func repoDataModels(t *testing.T) []string {
	t.Helper()
	dirs, err := discoverDataModels(repoRoot(t))
	if err != nil {
		t.Fatal(err)
	}
	return dirs
}

func fixtureDocs(dir string) []string {
	var docs []string
	filepath.WalkDir(filepath.Join(dir, "fixtures"), func(p string, e os.DirEntry, err error) error {
		if err != nil || e.IsDir() || !strings.HasSuffix(p, ".json") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err == nil && json.Valid(b) {
			docs = append(docs, string(b))
		}
		return nil
	})
	sort.Strings(docs)
	return docs
}

func TestRepoFixtures(t *testing.T) {
	total := 0
	for _, dir := range repoDataModels(t) {
		docs := fixtureDocs(dir)
		if len(docs) == 0 {
			continue
		}
		res, err := generateDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		loaded := map[string]loadedPackage{}
		for _, d := range res.Definitions {
			if !d.Supported {
				continue
			}
			lp, ok := loaded[d.Package]
			if !ok {
				lp = loadPackage(t, dir, d.Package)
				loaded[d.Package] = lp
			}
			a, r := compare(t, dir, lp, d, docs)
			total += a + r
		}
	}
	if total == 0 {
		t.Fatal("no fixture was compared")
	}
	t.Logf("compared %d fixture verdicts", total)
}

func TestRepoDifferential(t *testing.T) {
	perDef := 24
	if testing.Short() {
		perDef = 6
	}
	total, defs := 0, 0
	for _, dir := range repoDataModels(t) {
		res, err := generateDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		loaded := map[string]loadedPackage{}
		fixtures := fixtureDocs(dir)
		for _, d := range res.Definitions {
			if !d.Supported {
				continue
			}
			lp, ok := loaded[d.Package]
			if !ok {
				lp = loadPackage(t, dir, d.Package)
				loaded[d.Package] = lp
			}
			rnd := rand.New(rand.NewPCG(7, uint64(len(dir)*31+len(d.Name))))
			docs := sampleDocs(d.Schema, rnd, perDef)
			for _, f := range fixtures {
				var v any
				if json.Unmarshal([]byte(f), &v) == nil {
					docs = append(docs, encode(mutate(v, rnd, d.Schema)))
				}
			}
			a, r := compare(t, dir, lp, d, docs)
			total += a + r
			defs++
		}
	}
	t.Logf("compared %d generated verdicts over %d definitions", total, defs)
}

func TestRegexTranslation(t *testing.T) {
	var patterns []string
	seen := map[string]bool{}
	lit := regexp.MustCompile(`[=!]~\s*"((?:[^"\\]|\\.)*)"`)
	for _, dir := range append(repoDataModels(t), "testdata/zoo") {
		files, _ := filepath.Glob(filepath.Join(dir, "*.cue"))
		for _, f := range files {
			b, _ := os.ReadFile(f)
			for _, m := range lit.FindAllStringSubmatch(string(b), -1) {
				s, err := strconv.Unquote(`"` + m[1] + `"`)
				if err != nil || seen[s] {
					continue
				}
				if _, err := translateRegex(s); err != nil {
					continue
				}
				seen[s] = true
				patterns = append(patterns, s)
			}
		}
	}
	if len(patterns) < 20 {
		t.Fatalf("found only %d regexes", len(patterns))
	}
	rnd := rand.New(rand.NewPCG(3, 5))
	for _, p := range patterns {
		re := regexp.MustCompile(p)
		tr, _ := translateRegex(p)
		var corpus []string
		for i := 0; i < 40; i++ {
			corpus = append(corpus, sampleRegex(p, rnd), randomString(rnd))
		}
		corpus = append(corpus, stringPool...)
		docs := make([]string, len(corpus))
		for i, s := range corpus {
			docs[i] = encode(s)
		}
		js := jsHarness(t).verdicts(t, "Regex", map[string]any{"type": "string", "pattern": tr}, docs)
		for i, s := range corpus {
			if re.MatchString(s) != js[i].Ok {
				t.Errorf("regex %q (as %q) disagrees on %q: go=%v js=%v", p, tr, s, re.MatchString(s), js[i].Ok)
			}
		}
	}
}

var stringPool = []string{
	"", " ", "\t", "\n", "\r", "a\nb", "\r\n", "\u00a0", "\u2028", "\u2029", "\ufeff", "\u3000", "\u200b",
	"a", "A", "z", "abc", "ABC", "x", "x-1", "x-", "kelvin", "KELVIN", "\u212aelvin", "\u017f", "\u00e9", "\u00c9", "\U0001f600", "\u65e5\u672c",
	"0", "1", "-1", "1.5", "true", "null", "word", "a word here", "wordy", "ab", "abab", "ababab", "abababab",
	"b", "a\nb\nc", "abc\n", "a.c", "a\nc", "_", "-", "/", "a/b", ".", "..", "@", "sha256:" + strings.Repeat("a", 64),
	"sha256:" + strings.Repeat("0", 63), "exact", "compatible", "compatible-or-generate", "github", "hobo", "HOBO",
	"localhost", "example.com", "*.example.com", "https://example.com/x", "2026-01-01T00:00:00Z", "v1.2.3", "1.2.3",
	"A1", "Z_9", "a b", "  a  ", strings.Repeat("x", 300),
}

func exactNumbers(v any) any {
	switch x := v.(type) {
	case float64:
		if x == math.Trunc(x) && math.Abs(x) >= 1<<53 {
			i, _ := new(big.Float).SetFloat64(x).Int(nil)
			return json.Number(i.String())
		}
		return x
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = exactNumbers(e)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = exactNumbers(e)
		}
		return out
	}
	return v
}

func encode(v any) string {
	b, err := json.Marshal(exactNumbers(v))
	if err != nil {
		panic(err)
	}
	return strings.ReplaceAll(string(b), "\ufeff", `\ufeff`)
}

func randomString(rnd *rand.Rand) string {
	n := rnd.IntN(8)
	var b strings.Builder
	for i := 0; i < n; i++ {
		switch rnd.IntN(6) {
		case 0:
			b.WriteRune(rune(0x20 + rnd.IntN(0x5f)))
		case 1:
			b.WriteRune([]rune(" \t\n\u00a0\u2028\ufeff\u3000\u1680")[rnd.IntN(8)])
		case 2:
			b.WriteRune(rune(0xa0 + rnd.IntN(0x2000)))
		case 3:
			b.WriteRune(rune(0x10000 + rnd.IntN(0x2000)))
		default:
			b.WriteRune(rune('a' + rnd.IntN(26)))
		}
	}
	return b.String()
}

func sampleRegex(p string, rnd *rand.Rand) string {
	tree, err := syntax.Parse(p, syntax.Perl)
	if err != nil {
		return ""
	}
	var b strings.Builder
	sampleNode(&b, tree.Simplify(), rnd, 0)
	return b.String()
}

func sampleNode(b *strings.Builder, r *syntax.Regexp, rnd *rand.Rand, depth int) {
	if depth > 30 {
		return
	}
	switch r.Op {
	case syntax.OpLiteral:
		for _, c := range r.Rune {
			if r.Flags&syntax.FoldCase != 0 && rnd.IntN(2) == 0 {
				c = unicodeFold(c)
			}
			b.WriteRune(c)
		}
	case syntax.OpCharClass:
		if len(r.Rune) == 0 {
			return
		}
		i := rnd.IntN(len(r.Rune)/2) * 2
		lo, hi := r.Rune[i], r.Rune[i+1]
		if hi > lo+0x400 {
			hi = lo + 0x400
		}
		b.WriteRune(lo + rune(rnd.IntN(int(hi-lo)+1)))
	case syntax.OpAnyCharNotNL, syntax.OpAnyChar:
		b.WriteRune(rune('a' + rnd.IntN(26)))
	case syntax.OpBeginLine, syntax.OpEndLine:
		if rnd.IntN(3) == 0 {
			b.WriteByte('\n')
		}
	case syntax.OpCapture:
		sampleNode(b, r.Sub[0], rnd, depth+1)
	case syntax.OpStar, syntax.OpPlus, syntax.OpQuest, syntax.OpRepeat:
		min, max := 0, 3
		switch r.Op {
		case syntax.OpPlus:
			min = 1
		case syntax.OpQuest:
			max = 1
		case syntax.OpRepeat:
			min, max = r.Min, r.Max
			if max < 0 {
				max = min + 3
			}
		}
		if max > min+4 {
			max = min + 4
		}
		n := min + rnd.IntN(max-min+1)
		for i := 0; i < n; i++ {
			sampleNode(b, r.Sub[0], rnd, depth+1)
		}
	case syntax.OpConcat:
		for _, s := range r.Sub {
			sampleNode(b, s, rnd, depth+1)
		}
	case syntax.OpAlternate:
		sampleNode(b, r.Sub[rnd.IntN(len(r.Sub))], rnd, depth+1)
	}
}

func unicodeFold(c rune) rune {
	f := []rune{}
	for x := c; ; {
		f = append(f, x)
		x = foldNext(x)
		if x == c {
			break
		}
	}
	return f[len(f)-1]
}

func foldNext(c rune) rune {
	r := foldRanges(c)
	if len(r) >= 4 {
		return r[2]
	}
	return c
}

type sampler struct {
	root     map[string]any
	rnd      *rand.Rand
	literals []any
}

func sampleDocs(schema map[string]any, rnd *rand.Rand, n int) []string {
	s := &sampler{root: schema, rnd: rnd}
	collectLiterals(schema, &s.literals)
	var docs []string
	for i := 0; i < n; i++ {
		v := s.gen(schema, 0)
		if i%2 == 1 {
			v = mutate(v, rnd, schema)
		}
		docs = append(docs, encode(v))
	}
	return docs
}

func collectLiterals(n any, out *[]any) {
	switch x := n.(type) {
	case map[string]any:
		for k, v := range x {
			switch k {
			case "const":
				*out = append(*out, v)
			case "enum":
				if l, ok := v.([]any); ok {
					*out = append(*out, l...)
				}
			default:
				collectLiterals(v, out)
			}
		}
	case []any:
		for _, v := range x {
			collectLiterals(v, out)
		}
	}
}

func (s *sampler) resolve(n any) any {
	for i := 0; i < 20; i++ {
		m, ok := n.(map[string]any)
		if !ok {
			return n
		}
		ref, ok := m["$ref"].(string)
		if !ok {
			return n
		}
		defs, _ := s.root["$defs"].(map[string]any)
		n = defs[strings.TrimPrefix(ref, "#/$defs/")]
	}
	return n
}

func (s *sampler) merged(n any, depth int) map[string]any {
	m, _ := s.resolve(n).(map[string]any)
	if m == nil || depth > 8 {
		return map[string]any{}
	}
	out := map[string]any{}
	for k, v := range m {
		out[k] = v
	}
	if all, ok := m["allOf"].([]any); ok {
		props := map[string]any{}
		if p, ok := out["properties"].(map[string]any); ok {
			for k, v := range p {
				props[k] = v
			}
		}
		req, _ := out["required"].([]any)
		for _, a := range all {
			sub := s.merged(a, depth+1)
			if p, ok := sub["properties"].(map[string]any); ok {
				for k, v := range p {
					props[k] = v
				}
			}
			if r, ok := sub["required"].([]any); ok {
				req = append(req, r...)
			}
			if t, ok := sub["type"]; ok && out["type"] == nil {
				out["type"] = t
			}
			for _, k := range []string{"pattern", "not", "const", "enum", "items", "minLength", "maxLength", "minimum", "maximum"} {
				if v, ok := sub[k]; ok && out[k] == nil {
					out[k] = v
				}
			}
			if then, ok := a.(map[string]any)["then"].(map[string]any); ok {
				if r, ok := then["required"].([]any); ok && s.rnd.IntN(2) == 0 {
					req = append(req, r...)
				}
			}
		}
		out["properties"] = props
		out["required"] = req
	}
	return out
}

func (s *sampler) gen(n any, depth int) any {
	if b, ok := n.(bool); ok {
		if b {
			return s.scalar()
		}
		return nil
	}
	m := s.merged(n, 0)
	if depth > 6 {
		return s.scalar()
	}
	if c, ok := m["const"]; ok {
		return c
	}
	if e, ok := m["enum"].([]any); ok && len(e) > 0 {
		return e[s.rnd.IntN(len(e))]
	}
	if a, ok := m["anyOf"].([]any); ok && len(a) > 0 {
		return s.gen(a[s.rnd.IntN(len(a))], depth+1)
	}
	t := m["type"]
	if l, ok := t.([]any); ok && len(l) > 0 {
		t = l[s.rnd.IntN(len(l))]
	}
	switch t {
	case "object":
		return s.object(m, depth)
	case "array":
		return s.array(m, depth)
	case "string":
		return s.str(m)
	case "integer", "number":
		return s.number(m, t == "integer")
	case "boolean":
		return s.rnd.IntN(2) == 0
	case "null":
		return nil
	}
	if _, ok := m["properties"]; ok {
		return s.object(m, depth)
	}
	return s.scalar()
}

func (s *sampler) object(m map[string]any, depth int) any {
	out := map[string]any{}
	props, _ := m["properties"].(map[string]any)
	req := stringSet(m["required"])
	keys := make([]string, 0, len(props))
	for k := range props {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if req[k] || s.rnd.IntN(10) < 6 {
			if b, ok := props[k].(bool); ok && !b {
				continue
			}
			out[k] = s.gen(props[k], depth+1)
		}
	}
	if pp, ok := m["patternProperties"].(map[string]any); ok {
		for p, v := range pp {
			if orig, ok := translatedFrom[p]; ok && s.rnd.IntN(2) == 0 {
				out[sampleRegex(orig, s.rnd)] = s.gen(v, depth+1)
			}
		}
	}
	if ap, ok := m["additionalProperties"].(map[string]any); ok && s.rnd.IntN(2) == 0 {
		out[randomString(s.rnd)+"k"] = s.gen(ap, depth+1)
	}
	return out
}

func (s *sampler) array(m map[string]any, depth int) any {
	min, max := intOf(m["minItems"], 0), intOf(m["maxItems"], 4)
	if max > min+4 {
		max = min + 4
	}
	n := min
	if max > min {
		n += s.rnd.IntN(max - min + 1)
	}
	prefix, _ := m["prefixItems"].([]any)
	out := []any{}
	for i := 0; i < n; i++ {
		if i < len(prefix) {
			out = append(out, s.gen(prefix[i], depth+1))
		} else if it, ok := m["items"]; ok {
			out = append(out, s.gen(it, depth+1))
		} else {
			out = append(out, s.scalar())
		}
	}
	return out
}

func intOf(v any, d int) int {
	if n, ok := v.(json.Number); ok {
		i, err := n.Int64()
		if err == nil {
			return int(i)
		}
	}
	if f, ok := v.(float64); ok {
		return int(f)
	}
	return d
}

func floatOf(v any) (float64, bool) {
	switch n := v.(type) {
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case float64:
		return n, true
	}
	return 0, false
}

func (s *sampler) str(m map[string]any) any {
	if p, ok := m["pattern"].(string); ok && s.rnd.IntN(3) > 0 {
		if orig, ok := translatedFrom[p]; ok {
			return sampleRegex(orig, s.rnd)
		}
	}
	if s.rnd.IntN(3) == 0 && len(s.literals) > 0 {
		if l, ok := s.literals[s.rnd.IntN(len(s.literals))].(string); ok {
			return l
		}
	}
	str := stringPool[s.rnd.IntN(len(stringPool))]
	if s.rnd.IntN(2) == 0 {
		str = randomString(s.rnd) + "a"
	}
	return str
}

func (s *sampler) number(m map[string]any, integer bool) any {
	lo, hasLo := floatOf(m["minimum"])
	hi, hasHi := floatOf(m["maximum"])
	if !hasLo {
		lo = -1000
	}
	if !hasHi {
		hi = 1000
	}
	if hi-lo > 2000 {
		if hasLo {
			hi = lo + 2000
		} else {
			lo = hi - 2000
		}
	}
	switch s.rnd.IntN(5) {
	case 0:
		return lo
	case 1:
		return hi
	}
	v := lo + s.rnd.Float64()*(hi-lo)
	if integer || s.rnd.IntN(2) == 0 {
		v = math.Round(v)
	}
	return v
}

func (s *sampler) scalar() any {
	switch s.rnd.IntN(6) {
	case 0:
		return nil
	case 1:
		return s.rnd.IntN(2) == 0
	case 2:
		return float64(s.rnd.IntN(20) - 5)
	case 3:
		return []any{}
	case 4:
		return map[string]any{}
	}
	return stringPool[s.rnd.IntN(len(stringPool))]
}

func mutate(v any, rnd *rand.Rand, schema map[string]any) any {
	s := &sampler{root: schema, rnd: rnd}
	collectLiterals(schema, &s.literals)
	return s.mutateAt(v, rnd.IntN(4))
}

func (s *sampler) mutateAt(v any, depth int) any {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := map[string]any{}
		for k, e := range x {
			out[k] = e
		}
		if len(keys) == 0 || depth == 0 {
			switch s.rnd.IntN(3) {
			case 0:
				out["zz_extra"] = s.scalar()
			case 1:
				if len(keys) > 0 {
					delete(out, keys[s.rnd.IntN(len(keys))])
				}
			default:
				if len(keys) > 0 {
					out[keys[s.rnd.IntN(len(keys))]] = s.scalar()
				}
			}
			return out
		}
		k := keys[s.rnd.IntN(len(keys))]
		out[k] = s.mutateAt(x[k], depth-1)
		return out
	case []any:
		out := append([]any{}, x...)
		if len(out) == 0 || depth == 0 {
			switch s.rnd.IntN(3) {
			case 0:
				return []any{}
			case 1:
				if len(out) > 0 {
					return append(out, out[0])
				}
				return append(out, s.scalar())
			default:
				return append(out, s.scalar())
			}
		}
		i := s.rnd.IntN(len(out))
		out[i] = s.mutateAt(out[i], depth-1)
		return out
	case string:
		if s.rnd.IntN(2) == 0 && len(s.literals) > 0 {
			return s.literals[s.rnd.IntN(len(s.literals))]
		}
		return stringPool[s.rnd.IntN(len(stringPool))]
	case float64:
		switch s.rnd.IntN(4) {
		case 0:
			return x + 1
		case 1:
			return x - 1
		case 2:
			return x + 0.5
		}
		return -x
	}
	return s.scalar()
}

func TestMain(m *testing.M) {
	code := m.Run()
	if sharedHarness != nil {
		sharedHarness.in.Close()
		sharedHarness.cmd.Wait()
	}
	os.Exit(code)
}
