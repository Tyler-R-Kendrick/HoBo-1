import type { RegionJurisdictionCatalog } from "@hobo/core";

export const GCP_REGION_JURISDICTIONS = Object.freeze({
	"us-central1": ["us"],
	"us-east1": ["us"],
	"europe-west1": ["eu", "eea"],
} as const satisfies RegionJurisdictionCatalog);
