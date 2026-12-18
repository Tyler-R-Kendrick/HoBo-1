import { collectStream, manifestHostingPolicy } from "@hobo/control-plane";
import {
	createFixtureSession,
	createYardClient,
	DELIVERY_REFUSAL,
	loadSession,
	type ProgressEvent,
	type YardRuntime,
	type YardSession,
} from "@hobo/deployment-client";
import { deploymentIdFor, loadProjectManifest } from "../cloud/manifest.js";
import { stubResult } from "../cloud/stub.js";
import { downWhatIf } from "../cloud/what-if.js";
import type { CommandModule } from "../shell/registry.js";

export interface DownCommandDeps {
	readonly runtime?: YardRuntime;
	readonly session?: YardSession;
}

function progressLine(step: ProgressEvent): string {
	return step.resourceId
		? `${step.type} ${step.resourceId}: ${step.detail}`
		: `${step.type}: ${step.detail}`;
}
export function createDownCommand(deps: DownCommandDeps = {}): CommandModule {
	return {
		implemented: Boolean(deps.runtime),
		run: async ({ context, flags, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return stubResult("down");
			}

			const projectDir = context.projectDir ?? context.cwd;
			const bindle = await loadProjectManifest(projectDir);
			if (!bindle) {
				return stubResult("down");
			}

			await runtime.registry.refresh?.();

			const session =
				deps.session ??
				(await loadSession(projectDir)) ??
				createFixtureSession();
			const deploymentId = deploymentIdFor(projectDir);
			if (flags.whatIf) {
				const history = await collectStream(
					runtime.store,
					`deployment:${deploymentId}`,
				);
				let wouldDestroy: string[];
				try {
					wouldDestroy = await downWhatIf(
						runtime.store,
						deploymentId,
						runtime.hostingBudgetRequired ||
							manifestHostingPolicy(bindle).required ||
							history.some((event) => event.type === "hosting.BudgetReserved")
							? undefined
							: runtime.deployment.kind === "cd"
								? runtime.deployment
								: undefined,
					);
				} catch (error) {
					return {
						ok: false,
						status: "unavailable",
						code: "HOBO_PREVIEW_UNAVAILABLE",
						message: `hobo down --what-if: ${error instanceof Error ? error.message : String(error)}`,
						remediation: [
							"Wait for the current deployment to converge, then retry the preview.",
						],
						data: { command: "down", deploymentId },
					};
				}
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo down --what-if would destroy ${wouldDestroy.length} resources${wouldDestroy.length > 0 ? ` (${wouldDestroy.join(", ")})` : ""}`,
					data: {
						command: "down",
						deploymentId,
						whatIf: true,
						wouldDestroy,
					},
				};
			}
			const yard = createYardClient(runtime);
			const { result, receipt } = await yard.teardown(bindle, {
				deploymentId,
				session,
				onProgress: (step) => emitProgress(progressLine(step)),
			});

			if (!receipt)
				for (const step of result.progress)
					if (step.type.startsWith("resource."))
						emitProgress(progressLine(step));

			const destroyed = result.status === "destroyed";
			const unverified =
				receipt?.refusal === DELIVERY_REFUSAL.teardownUnverified;
			const handoff = destroyed
				? undefined
				: {
						owner: "deployment-operator",
						limitation: "Teardown completion is unverified.",
						evidenceGap: unverified
							? "The provisioning Yard still needs to confirm the affected resources are absent."
							: "A terminal teardown result has not been recorded.",
						nextAction: unverified
							? "Inspect these resources in the Yard that provisioned them. Confirm their destruction there or reconcile their physical inventory with the Camp before retrying."
							: "Inspect the Camp with `hobo deploy status` and the progress above, fix the cause, then rerun `hobo down`.",
					};

			return {
				ok: destroyed,
				status: result.status,
				code: destroyed
					? "HOBO_OK"
					: unverified
						? DELIVERY_REFUSAL.teardownUnverified
						: "HOBO_DOWN_INCOMPLETE",
				message: destroyed
					? `hobo down destroyed ${result.destroyed.length} resources (${result.destroyed.join(", ")})`
					: unverified
						? `Teardown could not be verified for ${result.unverifiedResources?.join(", ")}.`
						: `hobo down needs attention (status ${result.status})`,
				remediation: handoff ? [handoff.nextAction] : [],
				data: {
					command: "down",
					deploymentId,
					destroyed: result.destroyed,
					unverifiedResources: result.unverifiedResources,
					progress: result.progress,
					identity: session.principal.id,
					delivery: receipt,
					...(handoff === undefined ? undefined : { handoff }),
				},
			};
		},
	};
}
