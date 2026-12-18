package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: cue-ts schemas <data-models-dir>... | cue-ts coverage <repo-root>")
		os.Exit(2)
	}
	var out any
	var err error
	switch os.Args[1] {
	case "schemas":
		out, err = schemas(os.Args[2:])
	case "coverage":
		out, err = coverage(os.Args[2])
	default:
		err = fmt.Errorf("unknown command %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "cue-ts:", err)
		os.Exit(1)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, "cue-ts:", err)
		os.Exit(1)
	}
}

func schemas(dirs []string) ([]DirResult, error) {
	var out []DirResult
	for _, d := range dirs {
		r, err := generateDir(d)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

func discoverDataModels(root string) ([]string, error) {
	var dirs []string
	for _, top := range []string{"packages", "apps", "tools"} {
		base := filepath.Join(root, top)
		if _, err := os.Stat(base); err != nil {
			continue
		}
		err := filepath.WalkDir(base, func(p string, e fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !e.IsDir() {
				return nil
			}
			switch e.Name() {
			case "node_modules", "fixtures", "test", "dist", ".git":
				return filepath.SkipDir
			case "data-models":
				dirs = append(dirs, p)
				return filepath.SkipDir
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	sort.Strings(dirs)
	return dirs, nil
}

type constructCount struct {
	Construct   string `json:"construct"`
	Definitions int    `json:"definitions"`
	Unlocks     int    `json:"unlocks"`
	Dirs        int    `json:"dirs"`
}

type dirCoverage struct {
	Dir         string       `json:"dir"`
	Supported   int          `json:"supported"`
	Total       int          `json:"total"`
	Definitions []Definition `json:"definitions"`
}

type coverageReport struct {
	Definitions         int              `json:"definitions"`
	Supported           int              `json:"supported"`
	Dirs                int              `json:"dirs"`
	DirsFullySupported  int              `json:"dirsFullySupported"`
	DirsPartlySupported int              `json:"dirsPartlySupported"`
	DirsWithDefinitions int              `json:"dirsWithDefinitions"`
	Constructs          []constructCount `json:"constructs"`
	PerDir              []dirCoverage    `json:"perDir"`
}

func constructKey(c string) string {
	if i := strings.Index(c, ":"); i >= 0 && !strings.HasPrefix(c, "call:") && !strings.HasPrefix(c, "builtin:") && !strings.HasPrefix(c, "expression:") {
		return c[:i]
	}
	return c
}

func coverage(root string) (coverageReport, error) {
	var rep coverageReport
	dirs, err := discoverDataModels(root)
	if err != nil {
		return rep, err
	}
	defsBy := map[string]map[string]bool{}
	dirsBy := map[string]map[string]bool{}
	unlocks := map[string]int{}
	for _, d := range dirs {
		r, err := generateDir(d)
		if err != nil {
			return rep, err
		}
		rel, _ := filepath.Rel(root, d)
		dc := dirCoverage{Dir: rel}
		for _, def := range r.Definitions {
			def.Schema = nil
			dc.Total++
			if def.Supported {
				dc.Supported++
			}
			keys := map[string]bool{}
			for _, f := range def.Unsupported {
				keys[constructKey(f.Construct)] = true
			}
			for k := range keys {
				if defsBy[k] == nil {
					defsBy[k], dirsBy[k] = map[string]bool{}, map[string]bool{}
				}
				defsBy[k][rel+"#"+def.Name] = true
				dirsBy[k][rel] = true
				if len(keys) == 1 {
					unlocks[k]++
				}
			}
			dc.Definitions = append(dc.Definitions, def)
		}
		rep.Dirs++
		rep.Definitions += dc.Total
		rep.Supported += dc.Supported
		if dc.Total > 0 {
			rep.DirsWithDefinitions++
			if dc.Supported == dc.Total {
				rep.DirsFullySupported++
			} else if dc.Supported > 0 {
				rep.DirsPartlySupported++
			}
		}
		rep.PerDir = append(rep.PerDir, dc)
	}
	for k, defs := range defsBy {
		rep.Constructs = append(rep.Constructs, constructCount{Construct: k, Definitions: len(defs), Unlocks: unlocks[k], Dirs: len(dirsBy[k])})
	}
	sort.Slice(rep.Constructs, func(i, j int) bool {
		a, b := rep.Constructs[i], rep.Constructs[j]
		if a.Unlocks != b.Unlocks {
			return a.Unlocks > b.Unlocks
		}
		if a.Definitions != b.Definitions {
			return a.Definitions > b.Definitions
		}
		return a.Construct < b.Construct
	})
	return rep, nil
}
