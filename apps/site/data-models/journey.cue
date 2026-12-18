package data_models

#JourneySafety: {
	owned:            int & >=0 & <=4294967295
	removed:          int & >=0 & <=4294967295
	unexpectedCharge: bool
	exposed:          bool
}

#PilotAttempt: {
	newcomer:    int & >=0 & <=4294967295
	unaided:     bool
	coldStartMs: int & >=0 & <=4294967295
	decisions:   int & >=0 & <=4294967295
	safety:      #JourneySafety
}

#JourneyReview: {
	journey:     "publish" | "assess" | "preview" | "domain" | "rollback" | "restore" | "cost" | "export"
	revision:    string & =~"^[a-f0-9]{40}$"
	date:        string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"
	environment: "live" | "isolated" | "fixture"
	proof:       string & =~"^https://github[.]com/Hobo-Labs/HoBo/blob/[a-f0-9]{40}/docs/[a-z0-9-]+/[a-z0-9-]+[.]md$"
	observed:    "passed" | "failed" | "unknown"
	negative:    "blocked" | "unsafe" | "untested"
	run:         #JourneySafety
	pilot!:      [...#PilotAttempt]
}
