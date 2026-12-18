package runtime_effect_cluster

#FleetClusterTopologyRecord: {
	stage:                   =~"^[a-z0-9][-_a-z0-9]*$"
	target:                  "cloudflare-durable-object" | "docker" | "aws" | "gcp" | "kubernetes" | "fly" | "hetzner"
	shard_group:             =~"^[a-z0-9][a-z0-9-]{0,62}$"
	replicas:                int & >=1 & <=64
	database_url_config_key: =~"^[A-Z][A-Z0-9_]{1,63}$"
	entities:                [...string]
	singletons:              [...string]
	crons:                   [...string]
}
