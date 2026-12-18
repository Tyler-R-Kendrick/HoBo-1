package data_planetscale

#PlanetscalePostgresStackSpecRecord: {
	database_id:     string & !=""
	database_name?:  string & !=""
	branch_id:       string & !=""
	stage:           =~"^[a-z0-9][-_a-z0-9]*$"
	cluster_size?:   string & !=""
	arch?:           "x86" | "arm"
	replicas?:       int & >=0
	migrations_dir?: string & !=""
}
