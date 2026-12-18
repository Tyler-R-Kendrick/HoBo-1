package data_models

#CampTopology: {
	id:                   string & !=""
	env:                  string & !=""
	env_type:             string & =~#"[^[:space:]\p{Z}\x{FEFF}]"#
	derived_provider_id?: string & !=""
	enclosing_yard_id?:   string & !=""
	require?:             [...string]
	prefer?:              [...string]
	labels?: [string]: string
	runtime_requirements?: [...string]
	logical_id?:           string & !=""
}
