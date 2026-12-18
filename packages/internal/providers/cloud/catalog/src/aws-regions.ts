import type { RegionJurisdictionCatalog } from "@hobo/core";

export const AWS_REGION_JURISDICTIONS = Object.freeze({
	"us-east-1": ["us"],
	"us-west-2": ["us"],
	"eu-west-1": ["eu", "eea"],
	"eu-central-1": ["eu", "eea"],
	"us-gov-west-1": ["us", "us-gov"],
} as const satisfies RegionJurisdictionCatalog);
