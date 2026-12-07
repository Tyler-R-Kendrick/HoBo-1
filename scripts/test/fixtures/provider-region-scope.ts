import { aroundEach } from "vitest";
import { withRegionJurisdictions } from "../../../packages/core/kernel/dist/index.js";
import { AWS_REGION_JURISDICTIONS } from "../../../packages/providers/cloud/catalog/src/aws-regions.js";
import { GCP_REGION_JURISDICTIONS } from "../../../packages/providers/cloud/catalog/src/gcp-regions.js";

export function useProviderRegions(): void {
	aroundEach((run) =>
		withRegionJurisdictions(
			{
				...AWS_REGION_JURISDICTIONS,
				...GCP_REGION_JURISDICTIONS,
			},
			run,
		),
	);
}
