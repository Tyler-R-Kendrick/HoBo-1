package data_models

#WasmSqliteProvider: {
	provider_id:      "sqlite-wasm"
	contract_version: "hobo.core.sqlite-provider/v1"
	sqlite_version:   =~"^3\\.[0-9]+\\.[0-9]+$"
	storage:          "opfs" | "memory"
	vfs?:             string & !=""
}

#WasmSqliteBenchmark: {
	provider_id: string & !=""
	storage:     "opfs" | "memory" | "filesystem"
	workload:    "journal-append" | "journal-read" | "cas-commit" | "point-select" | "bulk-insert"
	per_second:  int & >0
}
