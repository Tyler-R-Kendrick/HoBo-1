package yard

#CatalogIdentity: {
	contract:   "hobo.topology-objects/v1"
	name:       string & !=""
	providerId: "aws"
	regions:    [...(string & !="")]
}
