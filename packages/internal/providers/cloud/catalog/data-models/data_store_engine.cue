package cloud_catalog

#DataStoreEngineQuery: {
	provider: string & !=""
}

#DataStoreEngineResult: {
	engine: "sqlite" | "postgres" | "sqlserver" | "mysql" | "mongodb" | "other"
}
