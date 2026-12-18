import { createHash } from "node:crypto";
import {
	createVercelClient,
	type VercelClient,
	type VercelFetch,
} from "@hobo/cloud-vercel/deployment-client";
import type { YardRuntime } from "@hobo/commands";
import type { IacOutputs, IacProgram, IacProvider } from "@hobo/control-plane";
import type { DurableEventStore } from "@hobo-labs/core";
import {
	checkCdVercelRevision,
	type ParsedCdVercelRevision,
} from "./_generated/cue/hobo/parse.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { isJsonObject } from "./json.js";

export type CdPrebuiltDelivery = Readonly<{
	token: string;
	teamId: string;
	project: string;
	revision: ParsedCdVercelRevision;
	bindingDigest: string;
	store: YardRuntime["store"];
	emit: (message: string) => void;
}>;

export type CdPrebuiltDeps = Readonly<{ fetch?: VercelFetch }>;

export class CdPrebuiltRefusal extends Error {
	readonly code: string;
	readonly requiresReconciliation: boolean;
	readonly executionOutcome: "unknown" | "not-started";
	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.requiresReconciliation = code === "UNKNOWN_OUTCOME";
		this.executionOutcome = this.requiresReconciliation
			? "unknown"
			: "not-started";
		this.name = "CdPrebuiltRefusal";
		this.code = code;
	}
}

function refuse(code: string, reason: string): never {
	throw new CdPrebuiltRefusal(code, reason);
}

function durable(store: YardRuntime["store"]): store is DurableEventStore {
	return "commit" in store && "readAll" in store;
}

function unavailable(): never {
	refuse(
		"BUILD_REQUIRED",
		"Supply an existing, ready, staged production deployment built upstream. CD cannot build or promote a preview.",
	);
}

async function inspect(client: VercelClient, delivery: CdPrebuiltDelivery) {
	const { revision, project, bindingDigest } = delivery;
	const deployment = await client.getDeployment(revision.deploymentId);
	if (!deployment) unavailable();
	const raw = deployment.raw;
	if (
		deployment.id !== revision.deploymentId ||
		!isJsonObject(raw) ||
		raw.projectId !== revision.projectId ||
		!isJsonObject(raw.team) ||
		raw.team.id !== revision.teamId
	)
		refuse(
			"WRONG_TARGET",
			"The deployment is outside the approved team or project.",
		);
	if (raw.target !== "production" || raw.customEnvironmentId) unavailable();
	if (deployment.readyState !== "READY")
		refuse(
			"SOURCE_PENDING",
			"The selected production deployment is not ready.",
		);
	if (
		!isJsonObject(raw.meta) ||
		raw.meta.hoboSha !== revision.sha ||
		raw.meta.hoboFreight !== `hobo-cd-${revision.sha}` ||
		raw.meta.hoboCdBindingSha256 !== bindingDigest
	)
		refuse(
			"INTEGRITY_MISMATCH",
			"The staged build identity or store binding differs from this selection.",
		);
	const url = new URL(deployment.url);
	if (
		url.protocol !== "https:" ||
		!url.hostname.endsWith(".vercel.app") ||
		url.username ||
		url.password ||
		url.port ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	)
		refuse(
			"WRONG_TARGET",
			"The selected deployment URL is not a Vercel deployment origin.",
		);
	const observed = await client.readProject(project);
	if (observed.id !== revision.projectId)
		refuse(
			"WRONG_TARGET",
			"The Yard project no longer resolves to the approved project.",
		);
	return { live: observed.productionDeploymentId, url: url.origin };
}

export function createCdPrebuiltProvider(
	delivery: CdPrebuiltDelivery,
	deps: CdPrebuiltDeps = {},
	createClient: typeof createVercelClient = createVercelClient,
): IacProvider {
	const { project, teamId, store } = delivery;
	const parsed = checkCdVercelRevision(delivery.revision);
	if (!parsed.ok) unavailable();
	const revision = parsed.value;
	const { deploymentId, projectId, sha, previousDeploymentId } = revision;
	if (!delivery.token || teamId !== revision.teamId || !delivery.bindingDigest)
		refuse(
			"WRONG_TARGET",
			"The owner session does not match the selected Vercel team.",
		);
	if (!durable(store))
		refuse(
			"RECOVERY_UNAVAILABLE",
			"Staged delivery requires a durable mutation journal.",
		);
	const client = createClient({
		token: delivery.token,
		teamId,
		...(deps.fetch ? { fetch: deps.fetch } : undefined),
	});
	const journal = createDurableHostingMutationJournal({
		store,
		tenantId: teamId,
		actor: { kind: "service", id: "hobo-cd" },
		fenceToken: 1n,
	});
	const read = async () => {
		try {
			return await inspect(client, delivery);
		} catch (error) {
			if (error instanceof CdPrebuiltRefusal) throw error;
			refuse(
				"INSUFFICIENT_EVIDENCE",
				"Could not verify the staged deployment and production pointer.",
			);
		}
	};
	const apply = async (program: IacProgram): Promise<IacOutputs> => {
		const before = await read();
		const previous =
			previousDeploymentId === "none" ? undefined : previousDeploymentId;
		if (before.live !== deploymentId && before.live !== previous)
			refuse(
				"STALE_PLAN",
				"The current production deployment differs from the reviewed predecessor.",
			);
		const digest = createHash("sha256")
			.update(
				JSON.stringify([
					teamId,
					projectId,
					previousDeploymentId,
					deploymentId,
					sha,
					delivery.bindingDigest,
				]),
			)
			.digest("hex");
		const requestDigest = `sha256:${digest}`;
		const mutationId = JSON.stringify([
			"cd.vercel.promote",
			teamId,
			projectId,
			program.deploymentId,
			program.operationGeneration ?? requestDigest,
		]);
		const claim = await journal.claim({ mutationId, requestDigest });
		if (before.live !== deploymentId && claim.status === "claimed") {
			delivery.emit(`Promoting ${deploymentId} to production.`);
			try {
				await client.promoteDeployment(projectId, deploymentId);
			} catch {
				delivery.emit("Confirming production after an unconfirmed promotion.");
			}
		}
		const observed = await read().catch(() => undefined);
		if (!observed || observed.live !== deploymentId) {
			if (claim.status === "acknowledged")
				refuse(
					"STALE_PLAN",
					"Production has moved since this operation succeeded.",
				);
			await journal.uncertain(mutationId, requestDigest);
			refuse(
				"UNKNOWN_OUTCOME",
				"Production has not confirmed the selected revision. Reconcile the original operation without resending.",
			);
		}
		await journal.acknowledge(mutationId, requestDigest);
		const outputs: IacOutputs = {
			url: observed.url,
			deploymentId,
			provider: "vercel",
			target: "production",
			build: "prebuilt",
			projectCreated: "false",
			scope: teamId,
			gitSha: sha,
		};
		if (
			previous !== undefined &&
			before.live === previous &&
			previous !== deploymentId
		)
			outputs.promotedFrom = previous;
		return outputs;
	};
	return {
		id: `vercel-prebuilt:${project}`,
		preview: async () => ({
			summary: `Promote staged production deployment ${deploymentId} on ${project} at ${sha} (no project variables)`,
			changes: 1,
		}),
		apply,
		async destroy() {
			refuse(
				"RECOVERY_UNAVAILABLE",
				"The staged deployment belongs to its publisher. Review a pinned predecessor to recover.",
			);
		},
		async refresh() {
			const state = await read();
			return {
				drift: state.live !== deploymentId,
				observed: {
					deploymentId: state.live ?? "none",
					contentVerified: "false",
				},
			};
		},
	};
}
