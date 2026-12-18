// CUE constraints for every protobuf type in data-models/connect_ui.proto.
// The connect page's loopback boundary: closed action names, string params,
// closed step and directive kinds, and store references that are references.
package connect_ui

#ConnectActionName: "connect.submit" | "connect.chooseStore" | "connect.start" | "connect.cancel"
#StoreId:           string & =~"^[a-z0-9][a-z0-9.-]{0,95}$"
#Provider:          string & =~"^[a-z0-9][a-z0-9.-]{0,95}$"

#ConnectActionRequest: {
	action: #ConnectActionName
	params: {[string]: string}
}

#BrowserDirectiveRecord: {
	kind:    "none" | "navigate" | "post"
	url?:    =~"^https://"
	fields?: {[string]: string}
}

#ConnectViewRecord: {
	step:     "configure" | "choose-secret-store" | "provider-consent" | "depositing" | "connected" | "failed"
	terminal: bool
	view: {
		title:   string & !=""
		fields:  [...{name: string & !="", label: string & !="", kind: "text" | "url" | "secret" | "choice", ...}]
		actions: [...{action: #ConnectActionName, label: string & !="", ...}]
		...
	}
	directive: #BrowserDirectiveRecord
}

#ConnectedReferences: {
	provider: #Provider
	store:    #StoreId
	// A reference names where a value lives; it never is the value.
	references: [...=~"^[a-z][a-z0-9+.-]*://[^/@?#[:space:]]+(/[^[:space:]]*)?$"]
}
