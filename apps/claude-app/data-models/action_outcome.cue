package claude_app

import "strings"

#ActionOutcome: {
	actionId: =~"^[a-z0-9][a-z0-9-]{0,63}$"
	tool:     string & strings.MinRunes(1) & strings.MaxRunes(64)
	server?:  string & strings.MinRunes(1) & strings.MaxRunes(128)
	state:    "done" | "failed" | "declined" | "unavailable"
	code?:    string & strings.MinRunes(1) & strings.MaxRunes(64)
	text:     string & strings.MaxRunes(2000)
}

#CallFailure: {
	code:       string & strings.MinRunes(1) & strings.MaxRunes(64)
	message?:   string
	retryable?: bool
	...
}
