package data_models

#BrowserCheck: {
	checked:  string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"
	revision: string & =~"^[a-f0-9]{40}$"
	digest:   string & =~"^sha256:[a-f0-9]{64}$"
	app:      string & =~"^[a-z0-9]+(-[a-z0-9]+)*$"
	target!:  "browser-wasm"
	started:  bool
	firstUse: bool
	cleared:  bool
}

#FirstRun: {
	firstTask: string & =~"^[^<>]{1,300}$"
	details?:  [...{
		title: string & =~"^[^<>]{1,64}$"
		text:  string & =~"^[^<>]{1,400}$"
	}]
}

#AppListing: {
	id:           string & =~"^[a-z0-9]+(-[a-z0-9]+)*$"
	title:        string & =~"^[^<>]{1,64}$"
	outcome:      string & =~"^[^<>]{1,200}$"
	job:          string & =~"^[^<>]{1,50}$"
	custody:      string & =~"^[^<>]{1,250}$"
	persistent:   bool
	prerequisite: string & =~"^[^<>]{1,250}$"
	mode:         "browser" | "self-host"
	firstRun?:    #FirstRun
	steps!:       [...string & =~"^[^<>]{1,250}$"]
	repository:   string & =~"^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$"
	revision:     string & =~"^[a-f0-9]{40}$"
	recipes!:     [...string]
	check?:       #BrowserCheck
}

#AppDirectory: {
	schemaVersion!: "hobo.app-directory/v1"
	apps!:          [...#AppListing]
}
