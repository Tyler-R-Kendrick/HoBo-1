package data_models

#NodeSqliteProvider: {
	provider_id:      "node:sqlite"
	contract_version: "hobo.core.sqlite-provider/v1"
	sqlite_version:   =~"^3\\.[0-9]+\\.[0-9]+$"
}

#SqliteConformanceResult: {
	provider_id: string & !=""
	case_name:   string & !=""
	passed:      bool
}
