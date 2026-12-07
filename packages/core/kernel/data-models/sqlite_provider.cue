package data_models

#SqliteOpenRequest: {
	location:       string & !=""
	read_only?:     bool
	timeout_ms?:    int & >=0 & <=2147483647
	read_big_ints?: bool
}

#SqliteWriteOutcome: {
	changes:           int & >=0
	last_insert_rowid: int
}

#SqliteProviderDescriptor: {
	contract_version: "hobo.core.sqlite-provider/v1"
	provider_id:      =~"^[a-z0-9][a-z0-9.:-]*$"
}
