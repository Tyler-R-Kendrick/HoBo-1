import type { CommandModule, YardRuntime } from "@hobo/commands";
import { DEFAULT_TENANT, deploymentIdFor } from "@hobo/commands";
import {
	collectStream,
	currentFenceToken,
	deploymentViewProjection,
	foldErasedSubjects,
	subjectErasureRequested,
} from "@hobo/control-plane";
import type { PrincipalRef } from "@hobo-labs/core";
import { must } from "@hobo-labs/core/total-access";

export interface EraseCommandDeps {
	readonly runtime?: YardRuntime;
}

const ERASE_ACTOR: PrincipalRef = { kind: "system", id: "yard/erasure" };

export function createEraseCommand(deps: EraseCommandDeps = {}): CommandModule {
	return {
		run: async ({ context, flags, args, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo erase has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "erase" },
				};
			}

			const subject = args[0] ?? flags.target;
			if (!subject) {
				return {
					ok: false,
					status: "usage",
					code: "HOBO_ERASE_NO_SUBJECT",
					message:
						"hobo erase needs a data subject: `hobo erase <subject>` (or `--target <subject>`).",
					remediation: ["Pass the subject id to crypto-shred."],
					data: { command: "erase" },
				};
			}

			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const deploymentId = deploymentIdFor(projectDir);
			const stream = `deployment:${deploymentId}`;

			const events = await collectStream(runtime.store, stream);
			const alreadyErased = foldErasedSubjects(events);
			if (alreadyErased.has(subject)) {
				return {
					ok: true,
					status: "already_erased",
					code: "HOBO_OK",
					message: `hobo erase: subject "${subject}" is already crypto-shred erased.`,
					data: { command: "erase", deploymentId, subject },
				};
			}

			const lastSeq =
				events.length > 0 ? must(events[events.length - 1]).seq : 0;
			const fenceToken = currentFenceToken(runtime.store, stream);
			await runtime.store.append(
				stream,
				[
					subjectErasureRequested({
						subject,
						reason: "operator-requested erasure",
					}),
				],
				{
					expectedSeq: lastSeq,
					actor: ERASE_ACTOR,
					tenant: DEFAULT_TENANT,
					...(fenceToken !== undefined ? { fenceToken } : undefined),
				},
			);
			emitProgress(`erasure requested: ${subject}`);

			const view = deploymentViewProjection.get(
				await deploymentViewProjection.rebuildFromZero(runtime.store, stream),
				deploymentId,
			);

			return {
				ok: true,
				status: "erasure_requested",
				code: "HOBO_OK",
				message: `hobo erase: crypto-shred erasure requested for "${subject}" — projections will redact it on rebuild (no history rewritten).`,
				data: {
					command: "erase",
					deploymentId,
					subject,
					deploymentStatus: view?.status ?? "unknown",
					historyPreserved: true,
				},
			};
		},
	};
}
