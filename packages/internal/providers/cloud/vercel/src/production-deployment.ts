import { createHash } from "node:crypto";
import {
	guardTransport,
	type HttpTransport,
	ResourceMutationNotSentError,
	type TransportResponse,
} from "@hobo/core";
import { isJsonString, type JsonObject, parseJsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject } from "@hobo/core/json-value";
import { parseSecretRef } from "@hobo/secrets-locators";
import {
	checkVercelProductionObservation,
	checkVercelProductionSelection,
	type ParsedVercelProductionObservation,
	type ParsedVercelProductionSelection,
} from "./_generated/cue/provider_vercel/parse.js";
import type { VercelProductionSelection } from "./_generated/cue/provider_vercel/types.js";
import type { VercelResolverOptions } from "./resolvers.js";

type Action = "promote" | "rollback";
type Refusal =
	| "BUILD_REQUIRED"
	| "WRONG_TARGET"
	| "CONFLICT"
	| "STALE_PLAN"
	| "RECOVERY_UNAVAILABLE"
	| "INSUFFICIENT_EVIDENCE"
	| "UNKNOWN_OUTCOME"
	| "APPROVAL_REQUIRED"
	| "SOURCE_PENDING";

export class VercelProductionError extends Error {
	constructor(
		readonly code: Refusal,
		message: string,
	) {
		super(message);
		this.name = "VercelProductionError";
	}
}

function fail(code: Refusal, message: string): never {
	throw new VercelProductionError(code, message);
}

function incomplete(): never {
	return fail(
		"INSUFFICIENT_EVIDENCE",
		"Vercel did not supply complete production evidence.",
	);
}

function checked(raw: VercelProductionSelection, team?: string) {
	const checked = checkVercelProductionSelection({
		...raw,
		domains: Array.isArray(raw?.domains) ? [...raw.domains].sort() : undefined,
	});
	if (!checked.ok || checked.value.teamId !== team)
		fail(
			"WRONG_TARGET",
			"Require immutable deployment, project and owner team identities.",
		);
	const input = checked.value;
	if (input.previousDeploymentId === input.deploymentId)
		fail(
			"WRONG_TARGET",
			"Review distinct current and selected deployment IDs.",
		);
	if (
		input.domains.length > 100 ||
		new Set(input.domains).size !== input.domains.length ||
		input.domains.some((name) => !name.includes(".") || name.includes(".."))
	)
		fail(
			"WRONG_TARGET",
			"Require a bounded set of distinct production domains.",
		);
	return input;
}

function decode(response: TransportResponse): JsonObject {
	if (response.status !== 200) incomplete();
	try {
		const record = parseJsonValue(response.body);
		if (isJsonObject(record)) return record;
	} catch {
		return incomplete();
	}
	return incomplete();
}

function verifyDeployment(
	record: JsonObject,
	scope: ParsedVercelProductionSelection,
	id: string,
) {
	if (
		record.id !== id ||
		record.projectId !== scope.projectId ||
		!isJsonObject(record.team) ||
		record.team.id !== scope.teamId
	)
		fail(
			"WRONG_TARGET",
			"Deployment ownership differs from the selected Vercel project.",
		);
	if (record.target !== "production" || record.customEnvironmentId)
		fail(
			"BUILD_REQUIRED",
			"Vercel previews and custom environments cannot be promoted without a rebuild.",
		);
	if (record.readyState !== "READY" || record.aliasError)
		fail(
			"SOURCE_PENDING",
			"The production deployment must be ready without alias errors.",
		);
	if (record.readySubstate !== "STAGED" && record.readySubstate !== "PROMOTED")
		fail(
			"CONFLICT",
			"Wait for the active rollout to finish before changing production.",
		);
	return record.readySubstate;
}

function conflict(): never {
	return fail(
		"CONFLICT",
		"Another Vercel transition is active. Wait for completion and review production again.",
	);
}

function projectJob(
	project: JsonObject,
	scope: ParsedVercelProductionSelection,
	action?: Action,
) {
	const job = project.lastAliasRequest;
	if (job === null) return undefined;
	if (!isJsonObject(job)) incomplete();
	const same =
		job.toDeploymentId === scope.deploymentId &&
		(job.fromDeploymentId ?? "none") === scope.previousDeploymentId &&
		(!action || job.type === action);
	if (!same) {
		if (
			job.jobStatus !== "failed" &&
			job.jobStatus !== "succeeded" &&
			job.jobStatus !== "skipped"
		)
			conflict();
		return undefined;
	}
	if (
		(job.type !== "promote" && job.type !== "rollback") ||
		!Number.isSafeInteger(job.requestedAt)
	)
		incomplete();
	return job;
}

export function vercelProductionCapabilities(
	evidence: ParsedVercelProductionObservation,
) {
	const canChange =
		evidence.status === "eligible" &&
		(evidence.readySubstate === "STAGED" ||
			evidence.selection.previousDeploymentId !== "none");
	const operations: ("inspect" | "promote" | "restore")[] = ["inspect"];
	if (canChange)
		operations.push(
			evidence.readySubstate === "STAGED" ? "promote" : "restore",
		);
	return operations.map(
		(operation) =>
			({
				operation,
				type: "staged",
				subject: "revision",
				mediaType: "application/vnd.vercel.deployment",
				os: "portable",
				arch: "universal",
				runtime: "vercel",
				approvalScope: "release.production",
				unit: "requests",
				percentages: [100],
				assurance: "provider-revision",
				recovery:
					evidence.selection.previousDeploymentId === "none"
						? "unavailable"
						: "restore",
			}) as const,
	);
}

export function createVercelProductionAdapter(
	options: VercelResolverOptions,
	transport: HttpTransport,
	credentialRef: string,
) {
	const dispatch = guardTransport(transport, {
		allowedHosts: ["api.vercel.com"],
		allowedPathPrefixes: [
			"/v9/projects/",
			"/v13/deployments/",
			"/v10/projects/",
			"/v1/projects/",
			"/v4/aliases/",
		],
		maxTimeoutMs: 15000,
		maxResponseBytes: 524288,
	});
	function select(raw: VercelProductionSelection) {
		return checked(raw, options.teamId);
	}
	async function send(
		scope: ParsedVercelProductionSelection,
		path: string,
		query: Record<string, string> = {},
		method: "GET" | "POST" = "GET",
		markAttempt?: () => void,
	) {
		const params = new URLSearchParams({ ...query, teamId: scope.teamId });
		let token: string;
		try {
			const locator = parseSecretRef(credentialRef);
			token = await options.resolveCredential(locator.ref);
			if (!token.trim() || /[\r\n]/.test(token)) incomplete();
		} catch {
			fail(
				"APPROVAL_REQUIRED",
				"A scoped Vercel owner connection is required.",
			);
		}
		try {
			markAttempt?.();
			return await dispatch({
				method,
				url: `https://api.vercel.com${path}?${params}`,
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
				},
				timeoutMs: 15000,
				maxResponseBytes: 524288,
			});
		} catch {
			if (method === "POST")
				fail(
					"UNKNOWN_OUTCOME",
					"Vercel did not confirm the transition. Inspect the same operation before proceeding.",
				);
			return incomplete();
		}
	}
	async function domainTargets(scope: ParsedVercelProductionSelection) {
		const domains = decode(
			await send(scope, `/v9/projects/${scope.projectId}/domains`, {
				production: "true",
				redirects: "false",
				verified: "true",
				limit: "100",
			}),
		);
		if (
			!isJsonArray(domains.domains) ||
			!isJsonObject(domains.pagination) ||
			domains.pagination.next !== null
		)
			incomplete();
		const names = new Set<string>();
		for (const row of domains.domains) {
			if (
				!isJsonObject(row) ||
				!isJsonString(row.name) ||
				row.verified !== true ||
				row.redirect ||
				names.has(row.name)
			)
				incomplete();
			names.add(row.name);
		}
		if (
			names.size !== scope.domains.length ||
			scope.domains.some((name) => !names.has(name))
		)
			fail("STALE_PLAN", "Review the changed production domain set.");
		const targets = new Set<string>();
		for (const domain of scope.domains) {
			const response = await send(
				scope,
				`/v4/aliases/${encodeURIComponent(domain)}`,
				{ projectId: scope.projectId },
			);
			if (response.status === 404 && scope.previousDeploymentId === "none") {
				targets.add("none");
				continue;
			}
			const alias = decode(response);
			if (
				alias.alias !== domain ||
				alias.projectId !== scope.projectId ||
				alias.redirect ||
				!isJsonString(alias.deploymentId) ||
				![scope.deploymentId, scope.previousDeploymentId].includes(
					alias.deploymentId,
				)
			)
				fail("STALE_PLAN", "An approved production domain has moved.");
			targets.add(alias.deploymentId);
		}
		return targets;
	}
	async function read(
		scope: ParsedVercelProductionSelection,
		action?: Action,
		submitted = false,
		requestedAt?: number,
	) {
		const { deploymentId, previousDeploymentId, projectId } = scope;
		const project = decode(
			await send(scope, `/v9/projects/${projectId}`, { rollbackInfo: "true" }),
		);
		if (project.id !== projectId || project.accountId !== scope.teamId)
			fail("WRONG_TARGET", "The project is outside the selected account.");
		if (project.autoAssignCustomDomains !== false || project.paused)
			fail(
				"CONFLICT",
				"Vercel production must be active and automatic domain assignment disabled.",
			);
		const job = projectJob(project, scope, action);
		if (requestedAt !== undefined && job?.requestedAt !== requestedAt)
			conflict();
		const inProgress =
			job?.jobStatus === "pending" || job?.jobStatus === "in-progress";
		if (!isJsonObject(project.targets)) incomplete();
		const target = project.targets.production;
		const current =
			target === undefined || target === null
				? "none"
				: isJsonObject(target)
					? target.id
					: undefined;
		if (current !== deploymentId && current !== previousDeploymentId)
			fail(
				"STALE_PLAN",
				"Production has moved beyond the approved predecessor.",
			);
		if (
			current === previousDeploymentId &&
			current !== "none" &&
			(!isJsonObject(target) || target.readyState !== "READY")
		)
			fail("RECOVERY_UNAVAILABLE", "Current production is not ready.");
		const candidate = await send(scope, `/v13/deployments/${deploymentId}`);
		if (candidate.status === 404)
			fail(
				action === "rollback" ? "RECOVERY_UNAVAILABLE" : "BUILD_REQUIRED",
				"The selected production deployment is unavailable.",
			);
		const substate = verifyDeployment(decode(candidate), scope, deploymentId);
		if (
			action === "rollback" &&
			(substate !== "PROMOTED" || previousDeploymentId === "none")
		)
			fail(
				"RECOVERY_UNAVAILABLE",
				"Restore requires a current and a former production revision.",
			);
		if (
			action === "promote" &&
			!submitted &&
			!inProgress &&
			current !== deploymentId &&
			substate !== "STAGED"
		)
			fail(
				"WRONG_TARGET",
				"Only an unpromoted production revision can be promoted.",
			);
		if (
			previousDeploymentId !== "none" &&
			previousDeploymentId !== deploymentId &&
			current === previousDeploymentId
		) {
			const previous = await send(
				scope,
				`/v13/deployments/${previousDeploymentId}`,
			);
			if (
				previous.status !== 200 ||
				verifyDeployment(decode(previous), scope, previousDeploymentId) !==
					"PROMOTED"
			)
				fail(
					"RECOVERY_UNAVAILABLE",
					"The approved predecessor is no longer recoverable.",
				);
		}
		const targets = await domainTargets(scope);
		const domainsConfirmed = targets.size === 1 && targets.has(deploymentId);
		if (
			!submitted &&
			!inProgress &&
			(targets.size !== 1 || !targets.has(current))
		)
			fail("STALE_PLAN", "Production aliases and project no longer agree.");
		const serving =
			current === deploymentId &&
			substate === "PROMOTED" &&
			domainsConfirmed &&
			isJsonObject(target) &&
			target.readyState === "READY";
		const terminalFailure =
			job?.jobStatus === "failed" || job?.jobStatus === "skipped";
		const status =
			terminalFailure || (!inProgress && !!job && !serving)
				? "uncertain"
				: inProgress
					? "pending"
					: serving
						? "serving"
						: submitted || current === deploymentId
							? "uncertain"
							: "eligible";
		const parsed = checkVercelProductionObservation({
			selection: scope,
			currentDeploymentId: current,
			readyState: "READY",
			readySubstate: substate,
			autoAssignCustomDomains: false,
			domainsConfirmed,
			status,
			jobStatus: job?.jobStatus ?? "none",
			...(job ? { requestedAt: job.requestedAt } : undefined),
		});
		if (!parsed.ok) incomplete();
		return parsed.value;
	}
	async function authorize(
		scope: ParsedVercelProductionSelection,
		operationId: string,
		action: Action | "inspect",
	) {
		const { teamId, projectId } = scope;
		if (
			!/^[a-zA-Z0-9._:-]{1,128}$/.test(operationId) ||
			!(await options
				.verifyProjectControl?.({
					teamId,
					projectId,
					operationId,
					action: action === "inspect" ? "observe" : "update",
					desired: { ...scope, domains: [...scope.domains], action },
				})
				.catch(() => false))
		)
			fail(
				"APPROVAL_REQUIRED",
				"Review the exact team, project, domain set, revision and predecessor.",
			);
	}
	async function change(
		raw: VercelProductionSelection,
		operationId: string,
		action: Action,
		observeOnly = false,
	) {
		const scope = select(raw);
		const { teamId, projectId, deploymentId, previousDeploymentId, domains } =
			scope;
		const { mutationJournal: journal, mutationScope: lock } = options;
		if (
			journal?.persistence !== "durable-cas" ||
			lock?.persistence !== "durable-cas"
		)
			fail(
				"APPROVAL_REQUIRED",
				"Production changes require durable operation and project guards.",
			);
		await authorize(scope, operationId, observeOnly ? "inspect" : action);
		const mutationId = JSON.stringify([
			"vercel.production",
			teamId,
			projectId,
			operationId,
		]);
		const requestDigest = `sha256:${createHash("sha256")
			.update(
				JSON.stringify([
					action,
					teamId,
					projectId,
					deploymentId,
					previousDeploymentId,
					domains,
				]),
			)
			.digest("hex")}`;
		const history = journal;
		async function confirmJob(observed: ParsedVercelProductionObservation) {
			if (observed.requestedAt === undefined) {
				if (observed.status === "serving") conflict();
				return;
			}
			const marker = {
				mutationId: JSON.stringify(["vercel.alias-job", mutationId]),
				requestDigest: `sha256:${createHash("sha256")
					.update(JSON.stringify([requestDigest, observed.requestedAt]))
					.digest("hex")}`,
			};
			const pin = await history.claim(marker).catch(conflict);
			if (pin.status !== "acknowledged")
				await history.acknowledge(marker.mutationId, marker.requestDigest);
		}
		async function poll(requestedAt?: number) {
			let observed = await read(scope, action, true, requestedAt);
			await confirmJob(observed);
			for (
				let i = 1;
				i < 3 &&
				observed.status !== "serving" &&
				observed.jobStatus !== "failed" &&
				observed.jobStatus !== "skipped";
				i++
			) {
				const priorTime = observed.requestedAt;
				observed = await read(scope, action, true, priorTime);
				if (priorTime === undefined) await confirmJob(observed);
			}
			return observed;
		}
		const key = { mutationId, requestDigest };
		const parent = {
			providerId: "vercel",
			providerAccountId: teamId,
			parentId: `project:${projectId}`,
			operation: key,
		};
		const prior = await journal.inspect?.(key).catch(conflict);
		if (observeOnly && (!prior || prior.status === "missing")) conflict();
		if (prior && prior.status !== "missing") {
			const observed = await poll();
			if (
				(prior.status === "acknowledged" && observed.status !== "serving") ||
				(observed.jobStatus === "succeeded" && observed.status === "uncertain")
			)
				fail(
					"STALE_PLAN",
					"Production has moved since this operation was confirmed.",
				);
			if (observed.status === "serving") {
				if (prior.status === "uncertain")
					await journal.acknowledge(mutationId, requestDigest);
				await lock.reconcile?.(parent);
			}
			return observed;
		}
		return lock.run(parent, async () => {
			let attempted = false;
			try {
				const before = await read(scope, action);
				const claim = await journal.claim(key).catch(conflict);
				if (claim.status === "acknowledged" && before.status !== "serving")
					fail(
						"STALE_PLAN",
						"A completed operation no longer matches live production.",
					);
				if (before.status === "serving") {
					await confirmJob(before);
					if (claim.status !== "acknowledged")
						await journal.acknowledge(mutationId, requestDigest);
					return before;
				}
				if (before.status === "eligible" && claim.status === "claimed") {
					await authorize(scope, operationId, action);
					const path =
						action === "promote"
							? `/v10/projects/${projectId}/promote/${deploymentId}`
							: `/v1/projects/${projectId}/rollback/${deploymentId}`;
					try {
						const response = await send(scope, path, {}, "POST", () => {
							attempted = true;
						});
						if (
							response.status >= 400 &&
							response.status < 500 &&
							response.status !== 408
						) {
							await journal.uncertain(mutationId, requestDigest);
							attempted = false;
							if (response.status === 409 || response.status === 429)
								conflict();
							fail(
								"WRONG_TARGET",
								"Vercel rejected the selected production transition.",
							);
						}
					} catch (error) {
						if (
							!(error instanceof VercelProductionError) ||
							error.code !== "UNKNOWN_OUTCOME"
						)
							throw error;
					}
				}
				const observed = await poll(before.requestedAt);
				if (observed.status === "serving")
					await journal.acknowledge(mutationId, requestDigest);
				else {
					await journal.uncertain(mutationId, requestDigest);
					if (attempted && observed.status === "uncertain")
						fail(
							"UNKNOWN_OUTCOME",
							"Check this operation and its production domains before attempting another transition.",
						);
				}
				return observed;
			} catch (error) {
				if (!attempted) throw new ResourceMutationNotSentError(error);
				throw error;
			}
		});
	}
	return {
		async inspect(raw: VercelProductionSelection, operationId = "inspect") {
			const scope = select(raw);
			await authorize(scope, operationId, "inspect");
			return read(scope);
		},
		reconcile: (
			raw: VercelProductionSelection,
			operationId: string,
			action: Action,
		) => change(raw, operationId, action, true),
		promote: (raw: VercelProductionSelection, operationId: string) =>
			change(raw, operationId, "promote"),
		restore: (raw: VercelProductionSelection, operationId: string) =>
			change(raw, operationId, "rollback"),
	};
}
