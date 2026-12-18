import type {
	PactRequest,
	PactResponse,
	ProviderStub,
} from "@hobo/testing-contract-harness";
import { isJsonObject } from "../../../src/json.js";

export const coreContractSurfaceStub: ProviderStub = {
	name: "CoreContractSurface",
	handle(request: PactRequest): PactResponse {
		const schemaVersion = isJsonObject(request.body)
			? request.body.schemaVersion
			: undefined;

		if (schemaVersion === "hobo.core/v0") {
			return {
				status: 400,
				body: {
					error: {
						code: "HOBO_CORE_UNSUPPORTED_SCHEMA",
						message: "unsupported schemaVersion",
					},
				},
			};
		}

		return {
			status: 200,
			body: {
				schemaVersion: "hobo.core/v1",
				eventMappings: { cloudEventSpecversion: "1.0" },
				publicSurface: { ok: true },
				surfaceHash: "static-reference",
			},
		};
	},
};
