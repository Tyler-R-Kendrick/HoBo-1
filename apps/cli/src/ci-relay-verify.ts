import { clone, create } from "@bufbuild/protobuf";
import {
	type FreightId,
	type Outcome,
	PipelineRecordSchema,
	ReasonRecordSchema,
	SuiteCheckRecordSchema,
	type VerifyPort,
} from "@hobo/cd-core";
import type { HttpTransport, TransportResponse } from "@hobo/core";
import type { DeliveryModule } from "./cd-delivery-module.js";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";

export const RELAY_ADOPTED_DEPLOYMENT_SUITE = "vercel.git-deployment.ready";

export const RELAY_READYZ_STATES = Object.freeze([
	"not-configured",
	"config-service-denied",
	"config-service-unavailable",
	"start-failed",
] as const);
export type RelayReadyzState = (typeof RELAY_READYZ_STATES)[number];

const READINESS_PARTS = ["configService", "cache", "executionHost"] as const;

export const RELAY_VERIFY_REFUSAL = Object.freeze({
	commitMismatch: "HOBO_CI_DEPLOY_COMMIT_MISMATCH",

	relayNotConfigured: "HOBO_CI_DEPLOY_RELAY_NOT_CONFIGURED",

	relayNotReady: "HOBO_CI_DEPLOY_RELAY_NOT_READY",
} as const);

export const COMMIT_MISMATCH_STATUS = 412;

const ORIGIN = /^https:\/\/[^/?#\s@]+$/u;

export function relayOrigin(raw: string | undefined): string | undefined {
	const value = raw?.trim().replace(/\/+$/u, "") ?? "";
	return ORIGIN.test(value) && URL.canParse(value)
		? new URL(value).origin
		: undefined;
}

export function relayProductionOrigin(
	env: Readonly<Record<string, string | undefined>>,
	yardOrigin: string | undefined,
): Readonly<{ origin: string; from: string }> | undefined {
	const fromEnv = relayOrigin(env.HOBO_CI_RELAY_URL);
	if (fromEnv !== undefined)
		return { origin: fromEnv, from: "HOBO_CI_RELAY_URL" };
	const fromYard = relayOrigin(yardOrigin);
	if (fromYard !== undefined)
		return { origin: fromYard, from: "the Yard's productionOrigin" };
	return undefined;
}

export const RELAY_ADOPT_VERIFICATION = Object.freeze({
	windowMs: 30_000,
	requiredObservations: 3,
	intervalMs: 10_000,
	progressDeadlineMs: 90_000,
	previewProgressDeadlineMs: 25 * 60_000,
});

export const RELAY_PREVIEW_DEPLOYMENT_SUITE = "vercel.deployment.ready";

export class RelayDeploymentReadRefusal extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "RelayDeploymentReadRefusal";
		this.status = status;
	}
}

export function adoptedVerificationRecords(
	records: DeliveryModule,
	productionOrigin: string,
): DeliveryModule {
	return {
		...records,
		pipelines: records.pipelines.map((pipeline) => {
			const copy = clone(PipelineRecordSchema, pipeline);
			for (const node of copy.nodes) {
				const spec = node.verification;
				if (spec === undefined) continue;

				spec.windowMs = BigInt(RELAY_ADOPT_VERIFICATION.windowMs);
				spec.requiredObservations =
					RELAY_ADOPT_VERIFICATION.requiredObservations;
				spec.progressDeadlineMs = BigInt(
					node.name === "production"
						? RELAY_ADOPT_VERIFICATION.progressDeadlineMs
						: RELAY_ADOPT_VERIFICATION.previewProgressDeadlineMs,
				);
				if (node.name === "production")
					for (const probe of spec.probes) {
						const path = URL.canParse(probe.urlRef)
							? new URL(probe.urlRef).pathname
							: `/${probe.name}`;
						probe.urlRef = `${productionOrigin}${path}`;
						probe.intervalMs = BigInt(RELAY_ADOPT_VERIFICATION.intervalMs);
					}
				else {
					spec.probes = [];
					spec.suites = [
						create(SuiteCheckRecordSchema, {
							suite: RELAY_ADOPTED_DEPLOYMENT_SUITE,
						}),
					];
				}
			}
			return copy;
		}),
	};
}

export function recordVerifiedPreviewRecords(
	records: DeliveryModule,
): DeliveryModule {
	let updated = 0;
	const pipelines = records.pipelines.map((pipeline) => {
		const copy = clone(PipelineRecordSchema, pipeline);
		for (const node of copy.nodes) {
			if (node.name !== "preview") continue;
			if (node.verification === undefined)
				throw new Error(
					`pipeline ${pipeline.name} preview has no verification to qualify its deployment record`,
				);
			const spec = node.verification;
			spec.windowMs = BigInt(RELAY_ADOPT_VERIFICATION.windowMs);
			spec.requiredObservations = RELAY_ADOPT_VERIFICATION.requiredObservations;
			spec.progressDeadlineMs = BigInt(
				RELAY_ADOPT_VERIFICATION.previewProgressDeadlineMs,
			);
			spec.probes = [];
			spec.suites = [
				create(SuiteCheckRecordSchema, {
					suite: RELAY_PREVIEW_DEPLOYMENT_SUITE,
				}),
			];
			updated += 1;
		}
		return copy;
	});
	if (updated === 0)
		throw new Error(
			"no preview verification node was updated, so deployment-record qualification is refused",
		);
	return { ...records, pipelines };
}

export function deployedPreviewSuites(
	observe: Readonly<{
		intended():
			| Readonly<{
					deploymentId: string;
					commit: string;
					project: string;
					target: "preview" | "production";
			  }>
			| undefined;
		deployment(
			deploymentId: string,
		): Promise<Readonly<{ readyState?: string; raw: JsonValue }> | undefined>;
	}>,
): VerifyPort {
	const refuse = (code: string, message: string, remediation: string) =>
		({
			ok: false,
			reasons: [
				create(ReasonRecordSchema, {
					code,
					message,
					remediation,
					subject: RELAY_PREVIEW_DEPLOYMENT_SUITE,
				}),
			],
		}) satisfies Outcome<never>;
	return {
		async run(input: Readonly<{ suite: string; freightId: FreightId }>) {
			if (input.suite !== RELAY_PREVIEW_DEPLOYMENT_SUITE)
				return refuse(
					"verification-suite-unknown",
					`no suite ${input.suite} is composed for the deployed relay preview`,
					`Declare ${RELAY_PREVIEW_DEPLOYMENT_SUITE} or a probe.`,
				);
			const intended = observe.intended();
			if (intended === undefined)
				throw new Error(
					`the promotion has created no commit-bound deployment for ${input.freightId} yet`,
				);
			let deployment:
				| Readonly<{ readyState?: string; raw: JsonValue }>
				| undefined;
			try {
				deployment = await observe.deployment(intended.deploymentId);
			} catch (error) {
				if (error instanceof RelayDeploymentReadRefusal)
					return refuse(
						"verification-deployment-read-refused",
						`reading Vercel deployment ${intended.deploymentId} failed (HTTP ${error.status}): ${error.message}`,
						error.status === 404
							? "The deployment no longer exists under the deploy token's scope; deploy the Freight's commit again."
							: "The deploy token cannot read this deployment; check its scope and the team the deployment belongs to.",
					);
				throw error;
			}
			const state = deployment?.readyState ?? "UNKNOWN";
			if (state === "READY") {
				const record =
					deployment !== undefined && isJsonObject(deployment.raw)
						? deployment.raw
						: undefined;
				const meta =
					record !== undefined && isJsonObject(record.meta)
						? record.meta
						: undefined;
				const project =
					record !== undefined && isJsonObject(record.project)
						? record.project
						: undefined;
				const commit = isJsonString(meta?.githubCommitSha)
					? meta.githubCommitSha.toLowerCase()
					: isJsonString(meta?.hoboSha)
						? meta.hoboSha.toLowerCase()
						: undefined;
				const canonicalProjectId = isJsonString(record?.projectId)
					? record.projectId
					: project !== undefined && isJsonString(project.id)
						? project.id
						: undefined;
				const projectName = isJsonString(record?.name)
					? record.name
					: project !== undefined && isJsonString(project.name)
						? project.name
						: undefined;
				const target = isJsonString(record?.target) ? record.target : undefined;
				if (
					commit !== intended.commit.toLowerCase() ||
					(canonicalProjectId !== undefined
						? canonicalProjectId !== intended.project
						: projectName !== intended.project) ||
					target !== intended.target
				)
					return refuse(
						"verification-deployment-mismatch",
						`Vercel deployment ${intended.deploymentId} is READY but does not match Freight ${input.freightId}: expected commit ${intended.commit}, project ${intended.project}${canonicalProjectId !== undefined ? ` (the deployment's canonical project id is ${canonicalProjectId})` : ""}, target ${intended.target}`,
						"Inspect the Vercel deployment record and deploy the Freight's commit to the intended preview project again: a project binds by its canonical id, not by a display name another team's project can share.",
					);
				return {
					ok: true,
					value: {
						deploymentId: intended.deploymentId,
						readyState: state,
						commit: intended.commit,
						project: intended.project,
						target: intended.target,
					},
				};
			}
			return refuse(
				"verification-deployment-not-ready",
				`Vercel reports deployment ${intended.deploymentId} as ${state}, not READY`,
				state === "ERROR"
					? "Read the deployment's build log on Vercel; this run leaves it as it is."
					: "The deployment is still building or was superseded; the verification window retries, and a later state fails it.",
			);
		},
	};
}

export type RelayProbeFindings = Readonly<{
	servedCommit?: string | null;

	healthStatus?: number;

	readyzState?: RelayReadyzState;

	notReady?: readonly string[];

	readyStatus?: number;
	configGaps?: RelayConfigGaps;
}>;

export type RelayConfigGaps = Readonly<{
	missing: readonly string[];
	invalid: readonly string[];
}>;

const CONFIG_ENTRY_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;

function entryNames(value: JsonValue | undefined): readonly string[] {
	return isJsonArray(value)
		? value.filter(
				(name): name is string =>
					isJsonString(name) && CONFIG_ENTRY_NAME.test(name),
			)
		: [];
}

function configGapsOf(body: JsonObject): RelayConfigGaps | undefined {
	const missing = entryNames(body.missing);
	const invalid = entryNames(body.invalid);
	return missing.length + invalid.length > 0 ? { missing, invalid } : undefined;
}

function bodyOf(response: TransportResponse) {
	try {
		return parseJsonValue(response.body);
	} catch {
		return undefined;
	}
}

export type RelayCommitProbe = Readonly<{
	transport: HttpTransport;
	findings(): RelayProbeFindings;
}>;

function readyzStateOf(
	value: JsonValue | undefined,
): RelayReadyzState | undefined {
	return RELAY_READYZ_STATES.find((state) => state === value);
}

export function commitCheckingProbe(
	base: HttpTransport,
	expected: Readonly<{ origin: string; commit: string }>,
): RelayCommitProbe {
	let health: RelayProbeFindings = {};
	let ready: RelayProbeFindings = {};
	const transport: HttpTransport = async (request) => {
		const url = URL.canParse(request.url) ? new URL(request.url) : undefined;
		if (request.method !== "GET" || url?.origin !== expected.origin)
			return base(request);
		const response = await base(request);
		const body = bodyOf(response);
		if (url.pathname === "/healthz") {
			if (response.status !== 200) {
				health = { healthStatus: response.status };
				return response;
			}
			const served =
				isJsonObject(body) && isJsonString(body.commit)
					? body.commit.toLowerCase()
					: null;
			if (served === expected.commit) {
				health = {};
				return response;
			}
			health = { servedCommit: served };
			return { ...response, status: COMMIT_MISMATCH_STATUS };
		}
		if (url.pathname === "/readyz") {
			if (response.status === 200 || !isJsonObject(body)) {
				ready = response.status === 200 ? {} : { readyStatus: response.status };
				return response;
			}
			const state =
				body.started === false ? readyzStateOf(body.state) : undefined;
			const gaps = state === "not-configured" ? configGapsOf(body) : undefined;
			ready =
				state !== undefined
					? {
							readyStatus: response.status,
							readyzState: state,
							...(gaps !== undefined ? { configGaps: gaps } : undefined),
						}
					: body.ready === false
						? {
								readyStatus: response.status,
								notReady: [
									...READINESS_PARTS.filter((part) => body[part] === false),
									...(body.workers === "failing" ? ["workers"] : []),
								],
							}
						: { readyStatus: response.status };
		}
		return response;
	};
	return { transport, findings: () => ({ ...health, ...ready }) };
}

export function adoptedDeploymentSuites(
	observe: Readonly<{
		deploymentId: string;
		commit: string;
		readyState(deploymentId: string): Promise<string>;
	}>,
): VerifyPort {
	const refuse = (code: string, message: string, remediation: string) =>
		({
			ok: false,
			reasons: [
				create(ReasonRecordSchema, {
					code,
					message,
					remediation,
					subject: RELAY_ADOPTED_DEPLOYMENT_SUITE,
				}),
			],
		}) satisfies Outcome<never>;
	return {
		async run(input: Readonly<{ suite: string; freightId: FreightId }>) {
			if (input.suite !== RELAY_ADOPTED_DEPLOYMENT_SUITE)
				return refuse(
					"verification-suite-unknown",
					`no suite ${input.suite} is composed for the adopted relay`,
					`Declare ${RELAY_ADOPTED_DEPLOYMENT_SUITE} or a probe.`,
				);
			const state = await observe.readyState(observe.deploymentId);
			if (state === "READY")
				return {
					ok: true,
					value: {
						deploymentId: observe.deploymentId,
						commit: observe.commit,
						readyState: state,
					},
				};
			return refuse(
				"verification-deployment-not-ready",
				`GitHub's record of deployment ${observe.deploymentId} reads ${state}, not READY for commit ${observe.commit}`,
				state === "SUPERSEDED"
					? "A newer push replaced this deployment; its own run adopts the newer one."
					: "Check the deployment's build on Vercel; this run changes nothing there.",
			);
		},
	};
}

export type RelayVerifyFailure = Readonly<{
	code: string;
	reason: string;
	remediation: string;
}>;

export function relayVerifyFailure(
	origin: string,
	commit: string,
	findings: RelayProbeFindings,
): RelayVerifyFailure | undefined {
	if (findings.servedCommit !== undefined)
		return {
			code: RELAY_VERIFY_REFUSAL.commitMismatch,
			reason:
				findings.servedCommit === null
					? `${origin}/healthz names no commit, so it is not serving the adopted build of ${commit} (a build from before /healthz reported its commit, or another deployment)`
					: `${origin}/healthz names commit ${findings.servedCommit}, not ${commit}: the production domain serves another deployment`,
			remediation:
				"Check which deployment Vercel aliased to the production domain (a newer push, a manual promote or a rollback moves it); a newer push's own run adopts its deployment. If the origin is not this project's production domain, correct HOBO_CI_RELAY_URL or the Yard's productionOrigin.",
		};
	if (findings.readyzState === "not-configured")
		return {
			code: RELAY_VERIFY_REFUSAL.relayNotConfigured,
			reason: `${origin}/readyz says the relay is not configured: its config service holds no valid relay configuration yet${describeGaps(findings.configGaps)}`,
			remediation:
				"Put the relay's configuration in the relay folder of the owner's own secret store (apps/relay/CONFIG-SERVICE.md): the GitHub App's credentials go in with hobo ci app create --via-workflow, the owner's entries as its section What the folder holds lists. Re-run this workflow once they are there.",
		};
	if (findings.readyzState === "config-service-denied")
		return {
			code: RELAY_VERIFY_REFUSAL.relayNotReady,
			reason: `${origin}/readyz says the relay's config service refused its identity`,
			remediation:
				"The relay identity the owner's store binding names must trust this project's Vercel production OIDC tokens (OIDC Auth; apps/relay/CONFIG-SERVICE.md). hobo ci secret-store verify checks the deploy identity by name.",
		};
	if (findings.readyzState === "config-service-unavailable")
		return {
			code: RELAY_VERIFY_REFUSAL.relayNotReady,
			reason: `${origin}/readyz says the relay's config service did not answer`,
			remediation:
				"Check the store's status; the relay retries on every request, so re-run this workflow once it answers.",
		};
	if (findings.readyzState === "start-failed")
		return {
			code: RELAY_VERIFY_REFUSAL.relayNotReady,
			reason: `${origin}/readyz says the relay did not start`,
			remediation:
				"Read the deployment's runtime log (hobo_ci_relay_init_failed names the stage).",
		};
	if (findings.notReady !== undefined)
		return {
			code: RELAY_VERIFY_REFUSAL.relayNotReady,
			reason: `${origin}/readyz says the relay started but is not ready (${findings.notReady.length > 0 ? findings.notReady.join(", ") : "no part named"})`,
			remediation:
				"cache: the cache binding (deploy/yard.ts) is not reachable; executionHost: the Sandbox execution host is not configured; configService: the store stopped answering. apps/relay/README.md lists each.",
		};
	if (findings.healthStatus !== undefined)
		return {
			code: RELAY_VERIFY_REFUSAL.relayNotReady,
			reason: `${origin}/healthz answered ${findings.healthStatus}`,
			remediation:
				findings.healthStatus === 401 || findings.healthStatus === 403
					? "The production domain is behind protection: under Standard Deployment Protection it is public, so the origin named is not this project's production domain, or the project protects all deployments. Name the production domain, or set the project's protection to Standard."
					: "The production domain does not serve the relay; check the project's domains on Vercel.",
		};
	return undefined;
}

function describeGaps(gaps: RelayConfigGaps | undefined): string {
	if (gaps === undefined) return "";
	return [
		gaps.missing.length > 0 ? ` (missing: ${gaps.missing.join(", ")})` : "",
		gaps.invalid.length > 0 ? ` (refused: ${gaps.invalid.join(", ")})` : "",
	].join("");
}
