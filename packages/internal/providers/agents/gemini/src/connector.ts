import {
	type AcpConnectorBinding,
	type AcpConnectorManifestEntry,
	acpConnector,
	lowerAcpConnector,
} from "@hobo/agents-acp";

// public-contract: the connector target name apps declare.
export const SWE_GEMINI_CONNECTOR = "swe-gemini";

export function sweGeminiConnector(): AcpConnectorBinding {
	return acpConnector(SWE_GEMINI_CONNECTOR, {
		operations: {
			"workspace.read": "workspace:read",
			"workspace.write": "workspace:write",
			"tasks.run": "tasks:run",
			"reports.read": "reports:read",
		},
	});
}

export function lowerSweGeminiUsage(
	observedOperations: readonly string[],
): AcpConnectorManifestEntry {
	return lowerAcpConnector(sweGeminiConnector(), observedOperations);
}
