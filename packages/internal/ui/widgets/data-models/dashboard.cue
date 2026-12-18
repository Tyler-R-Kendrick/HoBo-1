package dashboard_widgets

import (
	"list"
	"strings"
	"struct"
)

#WidgetKind: "status" | "count" | "timeseries" | "table" | "log"
#ToolName:   string & =~"^[a-z][a-z0-9]*(-[a-z0-9]+)*$" & strings.MaxRunes(64)

#Widget: {
	id:     string & =~"^[a-z0-9][a-z0-9-]{0,63}$"
	kind:   #WidgetKind
	title:  string & strings.MinRunes(1) & strings.MaxRunes(80)
	source: #ToolName
	span?:  1 | 2 | 3 | 4
}

#ActionInputValue: (string & strings.MaxRunes(200)) | number | bool

#ActionInput: {[string]: #ActionInputValue} & struct.MaxFields(16)

#Action: {
	id:      string & =~"^[a-z0-9][a-z0-9-]{0,63}$"
	tool:    #ToolName
	title:   string & strings.MinRunes(1) & strings.MaxRunes(60)
	summary: string & strings.MinRunes(1) & strings.MaxRunes(200)
	input?:  #ActionInput
}

#Dashboard: {
	title:    string & strings.MinRunes(1) & strings.MaxRunes(80)
	widgets:  [...#Widget] & list.MinItems(1) & list.MaxItems(24)
	actions?: [...#Action] & list.MaxItems(8)
}

#WidgetItem: {
	label:   string & strings.MinRunes(1) & strings.MaxRunes(120)
	detail?: string & strings.MaxRunes(240)
	tone?:   "ok" | "warn" | "error" | "neutral"
}

#WidgetView: {
	observedAtMs: int & >=0 & <=9007199254740991
	tone?:        "ok" | "warn" | "error" | "neutral"
	headline?:    string & strings.MaxRunes(80)
	value?:       number
	unit?:        "1" | "s" | "ms" | "requests" | "bytes"
	points?:      [...number] & list.MaxItems(120)
	items?:       [...#WidgetItem] & list.MaxItems(50)
}
