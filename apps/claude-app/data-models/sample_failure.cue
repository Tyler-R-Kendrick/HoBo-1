package claude_app

import "strings"

#SampleFailure: {
	code:     string & strings.MinRunes(1) & strings.MaxRunes(64)
	message?: string
	text?:    string
	reason?:  string
	...
}
