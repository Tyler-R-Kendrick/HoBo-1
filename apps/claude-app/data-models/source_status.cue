package claude_app

import "strings"

#SourceStatus: {
	widgetId:    string & strings.MinRunes(1) & strings.MaxRunes(64)
	source:      string & strings.MinRunes(1) & strings.MaxRunes(64)
	server?:     string & strings.MinRunes(1) & strings.MaxRunes(128)
	state:       "connecting" | "live" | "stale" | "denied" | "unavailable" | "invalid"
	reason?:     string & strings.MaxRunes(64)
	storedAtMs?: int & >=0 & <=9007199254740991
}
