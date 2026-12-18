import {
	CI_FABRIC_SCHEMA,
	type CiFabricContract,
	CiFabricContractError,
	REQUIRED_PR_CHECKS,
} from "./contract.js";
import { LANE_FILE_PREFIX, type WorkflowFile } from "./workflows.js";

const FORBIDDEN_CLOUD_ACTION_PREFIXES = [
	"iam:",
	"billing:",
	"secrets:",
	"resources:admin",
] as const;
const SECRET_REFERENCE_PATTERN = /\$\{\{[^}]*(?<![\w.-])secrets(?![\w-])/i;
const SECRET_ENV_KEY_PATTERN = /secret/i;
const JOB_HEADER_PATTERN = /^ {2}([A-Za-z_][\w-]*):\s*(?:#.*)?$/u;

export interface ContractViolation {
	readonly code: string;
	readonly message: string;
}

export interface ValidationReport {
	readonly passed: boolean;
	readonly coverage: readonly string[];
	readonly violations: readonly ContractViolation[];
}

const REQUIRED_COVERAGE = [
	"pr.full-suite-blocking",
	"e2e.oidc-secretless",
	"e2e.hello-bindle-live-url",
	"e2e.teardown-and-sweeper",
	"e2e.cost-gated",
	"e2e.quarantine-nonblocking",
	"cache.wasm-oci-artifacts",
] as const;

export function validateCiFabricContract(
	contract: CiFabricContract,
	workflows: readonly WorkflowFile[] | null,
): ValidationReport {
	const violations: ContractViolation[] = [];

	if (contract.schema !== CI_FABRIC_SCHEMA) {
		violations.push({
			code: "schema.unsupported",
			message: `expected schema ${CI_FABRIC_SCHEMA}`,
		});
	}

	validateDeclaredContract(contract, violations);
	if (workflows !== null) {
		validateWorkflowFiles(contract, workflows, violations);
	}

	return {
		passed: violations.length === 0,
		coverage: violations.length === 0 ? [...REQUIRED_COVERAGE] : [],
		violations,
	};
}

export function assertCiFabricContract(
	contract: CiFabricContract,
	workflows: readonly WorkflowFile[],
): ValidationReport {
	const report = validateCiFabricContract(contract, workflows);
	if (!report.passed) {
		throw new CiFabricContractError(
			"ci-fabric-contract-failed",
			report.violations
				.map((violation) => `${violation.code}: ${violation.message}`)
				.join("; "),
			{ violations: report.violations },
		);
	}
	return report;
}

function validateDeclaredContract(
	contract: CiFabricContract,
	violations: ContractViolation[],
): void {
	const pullRequestGate = contract.workflow.pullRequestGate;
	if (pullRequestGate.blocksPullRequest !== true) {
		violations.push({
			code: "pr-gate.not-blocking",
			message: "pull request gate must block on failure",
		});
	}

	const checks = new Set(pullRequestGate.requiredChecks);
	const missingChecks = REQUIRED_PR_CHECKS.filter(
		(check) => !checks.has(check),
	);
	if (missingChecks.length > 0) {
		violations.push({
			code: "pr-gate.missing-checks",
			message: `PR gate is missing required checks: ${missingChecks.join(", ")}`,
		});
	}

	const cacheKinds = new Set(
		contract.workflow.artifactCache.entries.map((entry) => entry.kind),
	);
	if (!cacheKinds.has("wasm")) {
		violations.push({
			code: "cache.wasm.missing",
			message: "CI cache must include wasm build artifacts",
		});
	}
	if (!cacheKinds.has("oci")) {
		violations.push({
			code: "cache.oci.missing",
			message: "CI cache must include OCI build artifacts",
		});
	}

	validateE2eContract(
		contract.e2e,
		contract.workflow.triggers.schedule,
		violations,
	);
}

function validateE2eContract(
	e2e: CiFabricContract["e2e"],
	scheduleCron: string,
	violations: ContractViolation[],
): void {
	const gatedBy = e2e.gatedBy;
	const hasLabelGate = gatedBy.some(
		(gate) => gate.kind === "pull-request-label" && gate.label,
	);
	const hasScheduleGate = gatedBy.some(
		(gate) => gate.kind === "schedule" && gate.cron,
	);
	const hasManualGate = gatedBy.some((gate) => gate.kind === "manual");

	if (
		!hasLabelGate ||
		!hasScheduleGate ||
		!hasManualGate ||
		scheduleCron !== "17 3 * * 1"
	) {
		violations.push({
			code: "e2e.cost-gate.missing",
			message:
				"hello-bindle E2E must be gated by PR label, schedule, and manual dispatch",
		});
	}

	if (
		e2e.permissions["id-token"] !== "write" ||
		e2e.auth.mode !== "oidc-federation"
	) {
		violations.push({
			code: "oidc.missing",
			message:
				"E2E job must request a GitHub OIDC token for sandbox federation",
		});
	}

	if (e2e.auth.forbidsStoredSecrets !== true) {
		violations.push({
			code: "oidc.secretless-required",
			message: "E2E auth must forbid stored cloud secrets",
		});
	}

	const secretEnvKeys = Object.entries(e2e.env)
		.filter(
			([key, value]) =>
				SECRET_ENV_KEY_PATTERN.test(key) ||
				SECRET_REFERENCE_PATTERN.test(String(value)),
		)
		.map(([key]) => key)
		.sort();
	if (secretEnvKeys.length > 0) {
		violations.push({
			code: "oidc.stored-secret",
			message: `E2E environment references stored secrets: ${secretEnvKeys.join(", ")}`,
		});
	}

	const actions = e2e.auth.cloudRole.allowedActions;
	const overbroadActions = actions.filter(isOverbroadCloudAction);
	if (overbroadActions.length > 0) {
		violations.push({
			code: "oidc.role.overbroad",
			message: `sandbox role grants forbidden or wildcard actions: ${overbroadActions.join(", ")}`,
		});
	}

	const asserts = new Set(e2e.deploy.asserts);
	if (
		e2e.fixture !== "examples/hello-bindle" ||
		!e2e.deploy.command.includes("hello-bindle")
	) {
		violations.push({
			code: "e2e.fixture.missing",
			message: "E2E job must deploy examples/hello-bindle",
		});
	}
	if (!asserts.has("live-url.https") || !asserts.has("live-url.http-2xx")) {
		violations.push({
			code: "e2e.live-url-assertion.missing",
			message: "E2E job must assert an HTTPS live URL returning HTTP 2xx",
		});
	}

	if (e2e.teardown.always !== true) {
		violations.push({
			code: "e2e.teardown.not-always",
			message: "hello-bindle teardown must run with if: always() semantics",
		});
	}
	if (e2e.teardown.orphanSweeper.enabled !== true) {
		violations.push({
			code: "e2e.orphan-sweeper.missing",
			message:
				"hello-bindle E2E must include an orphan sweeper for failed runs",
		});
	}

	if (
		e2e.quarantine.continueOnError !== true ||
		e2e.quarantine.blocksPullRequest !== false
	) {
		violations.push({
			code: "e2e.quarantine.blocks",
			message: "quarantine E2E lane must not block PR merges",
		});
	}
}

function validateWorkflowFiles(
	contract: CiFabricContract,
	workflows: readonly WorkflowFile[],
	violations: ContractViolation[],
): void {
	const hoboCi = findWorkflow(workflows, "hobo-ci.yml");
	const examplesE2e = findWorkflow(workflows, "examples-e2e.yml");

	if (!hoboCi) {
		violations.push({
			code: "workflow.hobo-ci.missing",
			message: "missing .github/workflows/hobo-ci.yml",
		});
	}
	if (!examplesE2e) {
		violations.push({
			code: "workflow.examples-e2e.missing",
			message: "missing .github/workflows/examples-e2e.yml",
		});
	}

	if (hoboCi) {
		validateHoboCiWorkflow(
			hoboCi.content,
			workflows,
			workflows.filter((file) => file.name.startsWith(LANE_FILE_PREFIX)),
			violations,
		);
	}
	if (examplesE2e) {
		validateExamplesE2eWorkflow(examplesE2e.content, contract, violations);
	}
}

function laneFile(
	lanes: readonly WorkflowFile[],
	file: string,
): string | undefined {
	return lanes.find((entry) => entry.name === `${LANE_FILE_PREFIX}${file}`)
		?.content;
}

function laneEvents(lanes: readonly WorkflowFile[], id: string): string[] {
	const text = laneFile(lanes, `${id}.json`);
	if (text === undefined) return [];
	try {
		const events: unknown = JSON.parse(text).events;
		return Array.isArray(events) ? events.map(String) : [];
	} catch {
		return [];
	}
}

function pullRequestLane(
	lanes: readonly WorkflowFile[],
	id: string,
): string | undefined {
	if (!laneEvents(lanes, id).includes("pull_request")) return undefined;
	return laneFile(lanes, `${id}.sh`);
}

function pullRequestLaneScripts(lanes: readonly WorkflowFile[]): string[] {
	return lanes
		.filter((entry) => entry.name.endsWith(".json"))
		.map((entry) =>
			pullRequestLane(
				lanes,
				entry.name.slice(LANE_FILE_PREFIX.length, -".json".length),
			),
		)
		.filter((script): script is string => script !== undefined);
}

function runsAffectedChecks(script: string): boolean {
	const commands = script.replace(/\\\r?\n/gu, " ").split("\n");
	const defaults = commands.some((line) =>
		/^checks=\(lint test:unit\)$/u.test(line.trim()),
	);
	return commands.some((command) => {
		const run = /^(?:- run:\s*)?(?:pnpm exec )?turbo run (.+)$/u.exec(
			command.trim(),
		);
		if (!run || command.includes("--dry")) return false;
		const args = run[1]?.split(/\s+/u) ?? [];
		const lint =
			args.includes("lint") ||
			(defaults &&
				args.includes('"${checks[@]}"') &&
				script.includes("scripts/ci/affected-lanes.mts --remaining-checks"));
		const filtered =
			args.includes("--affected") ||
			args.some(
				(arg) =>
					arg.includes("{packages/*}[origin") ||
					arg.startsWith("--filter=./packages/"),
			) ||
			(args.includes('"${FILTERS[@]}"') &&
				script.includes("scripts/ci/affected-lanes.mts --base="));
		return (
			args.includes("build") && args.includes("typecheck") && lint && filtered
		);
	});
}

function workflowSection(workflow: string, name: string): string | undefined {
	const heading = new RegExp(`^${name}:[ \\t]*$`, "mu").exec(workflow);
	if (!heading) return undefined;
	const rest = workflow.slice(heading.index + heading[0].length);
	const next = /^[A-Za-z0-9_-]+:/mu.exec(rest);
	return next ? rest.slice(0, next.index) : rest;
}

function workflowJob(workflow: string, name: string): string | undefined {
	const jobs = workflowSection(workflow, "jobs");
	if (jobs === undefined) return undefined;
	const heading = new RegExp(`^  ${name}:[ \\t]*$`, "mu").exec(jobs);
	if (!heading) return undefined;
	const rest = jobs.slice(heading.index + heading[0].length);
	const next = /^ {2}[A-Za-z0-9_-]+:[ \t]*$/mu.exec(rest);
	return next ? rest.slice(0, next.index) : rest;
}

function validateHoboCiWorkflow(
	workflow: string,
	workflows: readonly WorkflowFile[],
	lanes: readonly WorkflowFile[],
	violations: ContractViolation[],
): void {
	if (!/pr-gate:|validate:/u.test(workflow)) {
		violations.push({
			code: "workflow.pr-gate.missing",
			message: "hobo-ci.yml must define pr-gate job",
		});
	}
	const releaseWorkflow =
		findWorkflow(workflows, "release-hobo.yml")?.content ?? "";
	const qualification = workflowJob(releaseWorkflow, "release-qualify") ?? "";
	const verifiesScheduledMain =
		/^ {2}schedule:\s*$/mu.test(workflowSection(releaseWorkflow, "on") ?? "") &&
		qualification.includes("ref: ${{ github.sha }}") &&
		qualification.includes('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"') &&
		qualification.includes("scripts/ci/betterleaks-main-scan.mts --range") &&
		qualification.includes("run: pnpm run test:unit");
	if (
		!verifiesScheduledMain &&
		!/main-gate:|pnpm run (?:verify:full|test:unit)/u.test(workflow)
	) {
		violations.push({
			code: "workflow.main-gate.missing",
			message:
				"require main validation in Fabric or the scheduled production qualification",
		});
	}
	const laneJob = workflowJob(workflow, "lanes") ?? "";
	const runner =
		/^[ \t]*(?:-[ \t]*)?run:[ \t]*node(?:[ \t]+--[\w-]+(?:=[^\s]+)?)*[ \t]+scripts\/ci\/ci-lanes\.mts[ \t]+run\b/mu;
	const gate = workflowJob(workflow, "validate") ?? "";
	const miseGate =
		/^ {8}run: mise run(?: --[\w-]+(?: [\w-]+)?)* ci:verify[ \t]*$/mu;
	const inline =
		miseGate.test(gate) ||
		runner.test(laneJob) ||
		(gate.includes("scripts/ci/ci-lanes.mts plan") &&
			gate.includes("scripts/ci/ci-lanes.mts run"));
	const calledName =
		/^ {4}uses:[ \t]*\.\/\.github\/workflows\/([\w.-]+\.ya?ml)[ \t]*$/mu.exec(
			laneJob,
		)?.[1];
	const called =
		calledName === undefined
			? undefined
			: findWorkflow(workflows, calledName)?.content;
	const calledJobs =
		called === undefined ? undefined : workflowSection(called, "jobs");
	const calledEvents =
		called === undefined ? undefined : workflowSection(called, "on");
	const reusable =
		calledEvents !== undefined &&
		/^ {2}workflow_call:[ \t]*$/mu.test(calledEvents) &&
		calledJobs !== undefined &&
		runner.test(calledJobs);
	if (!inline && !reusable) {
		violations.push({
			code: "workflow.lanes.missing",
			message:
				"hobo-ci.yml must run pull request lanes directly or through a callable local workflow",
		});
	}
	if (
		!laneEvents(lanes, "ci-guard").includes("workflow_dispatch") ||
		laneEvents(lanes, "ci-guard").some(
			(event) => event !== "workflow_dispatch",
		) ||
		!laneFile(lanes, "ci-guard.sh")?.includes(
			"tools/ci-guard/bin/assert-ci-contract.ts",
		)
	) {
		violations.push({
			code: "workflow.ci-guard.missing",
			message:
				"scripts/ci/lanes must define a dispatch-only ci-guard lane that asserts the CI fabric contract",
		});
	}
	if (
		!pullRequestLane(lanes, "secret-scan")?.includes(
			"scripts/ci/betterleaks-main-scan.mts",
		)
	) {
		violations.push({
			code: "workflow.secret-scan.missing",
			message:
				"scripts/ci/lanes must define a pull request secret-scan lane that scans the pull request range",
		});
	}
	const scripts = [workflow, ...pullRequestLaneScripts(lanes)];
	const content = scripts.join("\n");
	if (!/pnpm agent:check/u.test(content)) {
		violations.push({
			code: "workflow.pr-gate.agent-check",
			message: "pr-gate must run pnpm agent:check with base ref",
		});
	}
	if (!scripts.some(runsAffectedChecks)) {
		violations.push({
			code: "workflow.pr-gate.affected",
			message:
				"pr-gate must run turbo affected lanes (or production git-range impact filter)",
		});
	}
	// Jobs may be skipped for a signed local run only while the pr-gate still
	// decides: the route job must verify the signature, and the gate must see
	// that the route job itself succeeded before it accepts a skipped job.
	if (/outputs\.attested/u.test(workflow)) {
		if (!workflow.includes("scripts/ci/verify-attestation.mts")) {
			violations.push({
				code: "workflow.pr-gate.attestation-unverified",
				message:
					"jobs are skipped for a signed local run, but the route job does not check out scripts/ci/verify-attestation.mts to verify it",
			});
		}
		if (!workflow.includes("ROUTE_RESULT: ${{ needs.route.result }}")) {
			violations.push({
				code: "workflow.pr-gate.attestation-route-result",
				message:
					"pr-gate accepts jobs skipped for a signed local run without reading the route job's result",
			});
		}
	}
	for (const check of REQUIRED_PR_CHECKS) {
		if (check === "conformance") {
			if (!/test:contract:consumer/u.test(content)) {
				violations.push({
					code: "workflow.pr-gate.missing-check",
					message: `pr-gate missing conformance lane (test:contract:consumer)`,
				});
			}
		} else if (!content.includes(check)) {
			violations.push({
				code: "workflow.pr-gate.missing-check",
				message: `pr-gate missing required check task: ${check}`,
			});
		}
	}
}

function validateExamplesE2eWorkflow(
	content: string,
	contract: CiFabricContract,
	violations: ContractViolation[],
): void {
	const cloudJobs = extractJobBlocks(content, [
		"hello-bindle-fixture",
		"hello-bindle-fixture-quarantine",
	]);
	const relays = extractJobBlocks(content, [
		"relay-hello-bindle-fixture",
		"relay-hello-bindle-fixture-quarantine",
	]);

	if (!cloudJobs.has("hello-bindle-fixture")) {
		violations.push({
			code: "workflow.e2e.job.missing",
			message: "examples-e2e.yml must define hello-bindle-fixture job",
		});
	}
	if (!cloudJobs.has("hello-bindle-fixture-quarantine")) {
		violations.push({
			code: "workflow.e2e.quarantine.missing",
			message:
				"examples-e2e.yml must define hello-bindle-fixture-quarantine job",
		});
	}

	for (const [jobName, jobContent] of cloudJobs) {
		const gateContent = `${relays.get(`relay-${jobName}`) ?? ""}\n${jobContent}`;
		if (!/id-token:\s*write/u.test(jobContent)) {
			violations.push({
				code: "oidc.missing",
				message: `${jobName} must request id-token: write`,
			});
		}

		if (SECRET_REFERENCE_PATTERN.test(jobContent)) {
			violations.push({
				code: "oidc.stored-secret",
				message: `${jobName} references stored secrets via \${{ secrets.* }}`,
			});
		}

		if (jobName === "hello-bindle-fixture") {
			if (
				!/'hobo\/e2e'/u.test(gateContent) &&
				!/"hobo\/e2e"/u.test(gateContent)
			) {
				violations.push({
					code: "e2e.cost-gate.missing",
					message: "hello-bindle-fixture must gate on hobo/e2e label",
				});
			}
			if (!/if:\s*always\(\)/u.test(jobContent)) {
				violations.push({
					code: "e2e.teardown.not-always",
					message:
						"hello-bindle-fixture teardown/sweep steps must use if: always()",
				});
			}
		}

		if (jobName === "hello-bindle-fixture-quarantine") {
			if (!/continue-on-error:\s*true/u.test(jobContent)) {
				violations.push({
					code: "e2e.quarantine.blocks",
					message:
						"hello-bindle-fixture-quarantine must set continue-on-error: true",
				});
			}
			if (!gateContent.includes(contract.e2e.quarantine.label)) {
				violations.push({
					code: "e2e.quarantine.label",
					message: `quarantine job must gate on ${contract.e2e.quarantine.label}`,
				});
			}
		}
	}

	if (!/sweep-orphans/u.test(content)) {
		violations.push({
			code: "e2e.orphan-sweeper.missing",
			message: "examples-e2e.yml must include sweep-orphans phase",
		});
	}
}

function findWorkflow(
	workflows: readonly WorkflowFile[],
	name: string,
): WorkflowFile | undefined {
	return workflows.find((file) => file.name === name);
}

function extractJobBlocks(
	content: string,
	jobNames: readonly string[],
): Map<string, string> {
	const lines = content.split("\n");
	const blocks = new Map<string, string>();

	const jobIds = lines.map((line) => JOB_HEADER_PATTERN.exec(line)?.[1]);

	for (const jobName of jobNames) {
		const start = jobIds.indexOf(jobName);
		if (start === -1) {
			continue;
		}

		const next = jobIds.findIndex(
			(id, index) => index > start && id !== undefined,
		);
		const end = next === -1 ? lines.length : next;

		blocks.set(jobName, lines.slice(start, end).join("\n"));
	}

	return blocks;
}

function isOverbroadCloudAction(action: string): boolean {
	const normalized = action.trim().toLowerCase();
	return (
		normalized.includes("*") ||
		FORBIDDEN_CLOUD_ACTION_PREFIXES.some((prefix) =>
			normalized.startsWith(prefix),
		)
	);
}

export function shouldRunHelloBindleE2e(
	contract: CiFabricContract,
	{
		eventName,
		labels = [],
	}: { eventName?: string; labels?: readonly string[] } = {},
): boolean {
	const gatedBy = contract.e2e.gatedBy;
	const labelSet = new Set(labels);

	return gatedBy.some((gate) => {
		if (gate.kind === "schedule") {
			return eventName === "schedule";
		}
		if (gate.kind === "manual") {
			return eventName === "workflow_dispatch";
		}
		if (gate.kind === "pull-request-label" && gate.label) {
			return eventName === "pull_request" && labelSet.has(gate.label);
		}
		return false;
	});
}

export interface SimulationEvent {
	readonly type: string;
	readonly audience?: string;
	readonly subject?: string;
	readonly role?: string;
	readonly scopes?: readonly string[];
	readonly fixture?: string;
	readonly runId?: string;
	readonly liveUrl?: string;
	readonly ok?: boolean;
	readonly selector?: string;
	readonly maxAgeMinutes?: number;
}

export interface HelloBindleSimulation {
	readonly status: "passed" | "failed";
	readonly failure?: { readonly code: string; readonly message: string };
	readonly token: {
		readonly issuer: string;
		readonly audience: string;
		readonly subject: string;
		readonly scopes: readonly string[];
		readonly expiresInSeconds: number;
	};
	readonly deployment: {
		readonly fixture: string;
		readonly runId: string;
		readonly liveUrl: string;
	};
	readonly cleanup: {
		readonly teardownAttempted: boolean;
		readonly orphanSweeperRan: boolean;
	};
	readonly events: readonly SimulationEvent[];
}

export function simulateHelloBindleE2e(
	contract: CiFabricContract,
	{
		githubRunId,
		liveUrl,
		failAt,
	}: { githubRunId?: string; liveUrl?: string; failAt?: string } = {},
): HelloBindleSimulation {
	const report = validateCiFabricContract(contract, null);
	if (!report.passed) {
		throw new CiFabricContractError(
			"ci-fabric-contract-failed",
			report.violations.map((v) => v.message).join("; "),
			{ violations: report.violations },
		);
	}

	const runId = githubRunId ?? "local-run";
	const e2e = contract.e2e;
	const events: SimulationEvent[] = [];
	const token = {
		issuer: e2e.auth.tokenBroker,
		audience: e2e.auth.audience,
		subject: e2e.auth.allowedTrustDomain,
		scopes: [...e2e.auth.cloudRole.allowedActions],
		expiresInSeconds: 900,
	};
	const deployment = {
		fixture: e2e.fixture,
		runId,
		liveUrl: liveUrl ?? `https://hello-bindle.${runId}.sandbox.hobo.dev`,
	};

	events.push({
		type: "oidc.TokenRequested",
		audience: token.audience,
		subject: token.subject,
	});
	events.push({
		type: "sandbox.TokenGranted",
		role: e2e.auth.cloudRole.name,
		scopes: [...token.scopes],
	});
	events.push({ type: "hobo.UpStarted", fixture: deployment.fixture, runId });
	events.push({
		type: "hobo.LiveUrlAsserted",
		liveUrl: deployment.liveUrl,
		ok: failAt !== "assert-live-url",
	});

	let failure: { code: string; message: string } | undefined;
	if (failAt === "assert-live-url") {
		failure = {
			code: "live-url-unreachable",
			message: `${deployment.liveUrl} did not return HTTP 2xx`,
		};
	}

	events.push({ type: "hobo.DownStarted", fixture: deployment.fixture, runId });
	events.push({
		type: "hobo.OrphanSweepCompleted",
		selector: e2e.teardown.orphanSweeper.selector,
		maxAgeMinutes: e2e.teardown.orphanSweeper.maxAgeMinutes,
	});

	const cleanup = { teardownAttempted: true, orphanSweeperRan: true };
	if (failure !== undefined) {
		return {
			status: "failed",
			failure,
			token,
			deployment,
			cleanup,
			events,
		};
	}
	return {
		status: "passed",
		token,
		deployment,
		cleanup,
		events,
	};
}
