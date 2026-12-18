package yard

#CatalogIdentity: {
	contract:   "hobo.topology-objects/v1"
	name:       string & !=""
	providerId: "cloudflare"
	regions:    [...(string & !="")]
}
