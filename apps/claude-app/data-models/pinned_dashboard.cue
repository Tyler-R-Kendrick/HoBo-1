package claude_app

import "strings"

#PinnedDashboard: {
	id:         string & =~"^[a-z0-9][a-z0-9-]{0,63}$"
	title:      string & strings.MinRunes(1) & strings.MaxRunes(80)
	request:    string & strings.MaxRunes(500)
	program:    string & strings.MinRunes(1) & strings.MaxRunes(16000)
	pinnedAtMs: int & >=0 & <=9007199254740991
}
