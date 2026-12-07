import type { CommandModule, YardRuntime } from "@hobo/commands";
import { deploymentIdFor } from "@hobo/commands";
import {
	collectStream,
	credentialAuditProjection,
	foldErasedSubjects,
} from "@hobo/control-plane";

import { credentialAuditToOcsf } from "./ocsf-export.js";

export interface AttestCommandDeps {
	readonly runtime?: YardRuntime;
}

export function createAttestCommand(
	deps: AttestCommandDeps = {},
): CommandModule {
	return {
		run: async ({ context, flags }) => {
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo attest has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "attest" },
				};
			}

			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const deploymentId = deploymentIdFor(projectDir);
			const stream = `deployment:${deploymentId}`;
			const snapshot = await credentialAuditProjection.rebuildFromZero(
				runtime.store,
				stream,
			);
			const rows = credentialAuditProjection.query(snapshot);

			const erasedSubjects = foldErasedSubjects(
				await collectStream(runtime.store, stream),
			);

			if (rows.length === 0) {
				return {
					ok: true,
					status: "no_audit_facts",
					code: "HOBO_OK",
					message: `hobo attest: no credential-audit facts for "${deploymentId}" — run \`hobo up\` first.`,
					data: { command: "attest", deploymentId, records: 0 },
				};
			}

			const batches = rows.map((row) =>
				credentialAuditToOcsf(row, { erasedSubjects }),
			);
			const recordCount = batches.reduce((n, b) => n + b.records.length, 0);
			const unordered = batches.filter((b) => b.ordering.mode === "unordered");

			return {
				ok: true,
				status: "attested",
				code: "HOBO_OK",
				message: `hobo attest: exported ${recordCount} OCSF record(s) across ${batches.length} correlation(s)${unordered.length > 0 ? ` (${unordered.length} unordered)` : ""}`,
				data: {
					command: "attest",
					deploymentId,
					format: "ocsf-1.x",
					records: recordCount,
					batches,
				},
			};
		},
	};
}
