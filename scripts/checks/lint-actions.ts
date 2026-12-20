#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
	asList,
	asObject,
	asText,
	COVERED_JOBS,
	type JsonObject,
	type JsonValue,
	parseJson,
} from "../ci/attestation.mts";
import { evaluateExpression, loadPlan } from "../ci/attested-jobs.mts";
import {
	type NeedsGraph,
	needsGraph,
	needsGraphFromDocument,
	optsOutOfPropagation,
	skippableJobs,
} from "../ci/job-results.mts";
import { syncProviderPaths } from "../ci/provider-paths.mts";
import { verifyPinnedActionSha } from "../lib/verify-action-pins.mts";

const lintActionsRepoRoot = join(import.meta.dirname, "..", "..");
const requireFromRepo = createRequire(import.meta.url);
const yamlModulePath = requireFromRepo.resolve("yaml", {
	paths: [
		join(lintActionsRepoRoot, "packages/internal/providers/ci/gh-actions"),
	],
});
const yamlMod = await import(yamlModulePath);
const { parseDocument, isScalar, isMap, isSeq, isPair, isNode } = yamlMod;
if (parseDocument === undefined) {
	throw new Error("yaml package missing parseDocument");
}
type YamlAstNode = Readonly<{
	range?: readonly [number, number, number] | null;
	value?: unknown;
}>;

function isYamlStringKey(key: YamlAstNode | string): key is string {
	const coerced = `${key}`;
	return coerced === key;
}

export type LintActionsResult = Readonly<{
	exitCode: number;
	stdout: string;
	stderr: string;
}>;

const acceptanceFile = "hobo-ci-acceptance.yml";
/**
 * The CI health monitor (docs/ci/health-monitor.md): one GitHub-hosted job,
 * `ci-health`, that runs the monitor and nothing on the fleet it watches.
 */
const healthFile = "ci-health.yml";
const supersessionFile = "pr-supersession.yml";
const queueReaperFile = "merge-queue-reaper.yml";
/** A manually dispatched, read-only identity observation on a hosted runner. */
const hostingEvidenceFile = "hosting-evidence.yml";
/** A manually dispatched, scoped Vercel credential observation. */
const vercelEvidenceFile = "vercel-credential-evidence.yml";
const appCredentialsFile = "app-credentials.yml";
/**
 * GitHub-hosted `gh actions-lock --verify` of .github/workflows/actions.lock;
 * it reads public action repositories only and runs no repository code.
 */
const actionsLockFile = "actions-lock.yml";
const providerLedgerFile = "provider-ledger.yml";
const allowedEnabled = new Set([
	acceptanceFile,
	providerLedgerFile,
	appCredentialsFile,
	actionsLockFile,
	healthFile,
	supersessionFile,
	queueReaperFile,
	hostingEvidenceFile,
	vercelEvidenceFile,
	"hobo-ci.yml",
	"verification.yml",
	"lane-bucket.yml",
	"ci-deps-publish.yml",
	"examples-e2e.yml",
	"dev-env-smoke.yml",
	"fuzz-nightly.yml",
	"aws-emulator.yml",
	"cloudflare-workerd.yml",
	"cloudflare-container.yml",
	"pricing-ci.yml",
	"relay-deploy.yml",
	"release-hobo.yml",
	"cd-site.yml",
	"release-hobo-pr.yml",
	"release-ts-autocode.yml",
	"fleet-integration.yml",
	"fleet-enrollment.yml",
	"runner-cache-prewarm.yml",
]);

const PROVIDER_LEDGER_RUN =
	"run: node --no-warnings scripts/ci/provider-ledger.mts";
function lintProviderLedgerWorkflow(errors: string[], text: string): void {
	const lines = text.split("\n");
	const jobsIndex = lines.indexOf("jobs:");
	const starts = lines.flatMap((line, index) =>
		index > jobsIndex && /^ {2}[A-Za-z0-9_-]+:$/.test(line) ? [index] : [],
	);
	if (!/^permissions: \{\}$/m.test(text))
		errors.push(`${providerLedgerFile}: the workflow must hold no permissions`);
	const names = starts.map((start) => lines[start]);
	if (names.join(",") !== "  relay-ledger:,  ledger:")
		errors.push(
			`${providerLedgerFile}: the workflow runs exactly a relay-ledger and a ledger job`,
		);
	for (const [position, start] of starts.entries()) {
		const block = lines.slice(start, starts[position + 1] ?? lines.length);
		const trimmed = block.map((line) => line.trim());
		const runsOn = block
			.map((line) => line.match(/^\s*runs-on:\s*(.*?)\s*$/)?.[1])
			.find((value) => value !== undefined);
		const runs = trimmed.flatMap((line) => {
			const run = /^-?\s*run:\s*(.*)$/.exec(line)?.[1];
			return run === undefined ? [] : [run];
		});
		if (lines[start] === "  relay-ledger:") continue;
		if (lines[start] === "  ledger:") {
			const from = block.indexOf("    permissions:") + 1;
			const permissions = block
				.slice(from)
				.slice(
					0,
					Math.max(
						0,
						block.slice(from).findIndex((line) => !line.startsWith("      ")),
					),
				)
				.map((line) => line.trim());
			if (
				runsOn !== relayRunsOn("relay-ledger") ||
				!trimmed.includes(PROVIDER_LEDGER_RUN) ||
				runs.length !== 1 ||
				permissions.join(",") !== "actions: read,contents: write"
			)
				errors.push(
					`${providerLedgerFile}:${start + 1}: the ledger job runs only scripts/ci/provider-ledger.mts on its RelayRunner relay with actions: read and contents: write`,
				);
		}
	}
}

/**
 * No repository variable reaches a workflow, an action or a template as
 * `vars.HOBO_CI_*`, and no input, output or environment variable carries a
 * routing name (rule R2 and the routing list of ADR-0181).
 * Routing travels as the relay's routing slip, and routing policy is
 * `runnerRouting` in `.hobo/ci.json`.
 */
const ROUTING_VARIABLE = /vars\.HOBO_CI_/;
export const ROUTING_NAMES: readonly string[] = [
	"HOBO_CI_ROUTE",
	"HOBO_CI_ROUTE_MAX_WAIT_SECONDS",
	"HOBO_CI_ROUTE_MAX_QUEUED",
	"HOBO_CI_TRUNK_RUNNER",
	"HOBO_CI_INCLUDE_OWN_RUN",
	"HOBO_CI_ATTESTED",
	"HOBO_CI_FLEET_[A-Z0-9_]+",
	"HOBO_CI_LOCAL_[A-Z0-9_]+",
	"HOBO_CI_(?:NATS|MESH)_[A-Z0-9_]+",
	"HOBO_CI_NODE_CPU_PERCENT",
	"HOBO_CI_TRUNK_HEADROOM_FLEET_DEFER_MS",
	"HOBO_CI_WORKER_SLOTS",
	"HOBO_CI_WORKER_TRUNK_SLOTS",
	"HOBO_CI_WORKER_TRUNK_LEND",
	"HOBO_CI_WORKER_PR_CAP_WITH_TRUNK",
	"HOBO_CI_WORKER_MERGE_GROUP_LEASES",
	"HOBO_CI_JOB_ADMISSION",
	"MAIN_WORKSPACE_PARALLEL_CAP",
	"HOBO_CI_BOX_RUNNER",
	"HOBO_CI_MAIN_REUSE_MERGE_QUEUE",
];
const ROUTING_NAME = new RegExp(`\\b(${ROUTING_NAMES.join("|")})\\b`);
/** Inputs and outputs that once carried those values, or fleet state. */
const ROUTING_KEY =
	/^\s*-?\s*(fleet-(state|capacity|routes)|local-runner|trunk-runner|max-wait-seconds|max-queued|reuse-merge-queue|box-runner)[\w-]*\s*:/;
/**
 * The one `vars.HOBO_CI_*` a template may hold: onboarding replaces the relay
 * origin placeholder with a literal before the workflow is installed, and it
 * names a relay, not a route (ADR-0181).
 */
const TEMPLATE_PLACEHOLDER = "${{ vars.HOBO_CI_RELAY_URL }}";

function lintRouting(
	errors: string[],
	file: string,
	text: string,
	allowPlaceholder = false,
): void {
	for (const [index, line] of text.split("\n").entries()) {
		const checked = allowPlaceholder
			? line.replace(TEMPLATE_PLACEHOLDER, "")
			: line;
		if (ROUTING_VARIABLE.test(checked))
			errors.push(
				`${file}:${index + 1}: no repository variable reaches a workflow as vars.HOBO_CI_*; routing is the relay's routing slip and runnerRouting in .hobo/ci.json (ADR-0181)`,
			);
		const name = ROUTING_NAME.exec(checked)?.[1];
		if (name)
			errors.push(
				`${file}:${index + 1}: ${name} is routing and must not reach a workflow as an input, output or environment variable (ADR-0181)`,
			);
		if (ROUTING_KEY.test(checked))
			errors.push(
				`${file}:${index + 1}: routing must not reach a workflow through an input or output; the route job reads the routing slip and runnerRouting (ADR-0181)`,
			);
	}
}

/** The installable templates: no routing variable, as in the workflows. */
function lintTemplates(errors: string[], repoRoot: string): void {
	const templates = join(
		repoRoot,
		"packages/internal/providers/ci/gh-actions/templates",
	);
	if (!existsSync(templates)) return;
	for (const name of readdirSync(templates).sort()) {
		if (!/\.ya?ml$/.test(name)) continue;
		const text = readFileSync(join(templates, name), "utf8").replaceAll(
			"\r\n",
			"\n",
		);
		lintRouting(
			errors,
			`packages/internal/providers/ci/gh-actions/templates/${name}`,
			text,
			true,
		);
	}
}

function needsJob(block: readonly string[], job: string): boolean {
	const header = block.slice(
		0,
		block.findIndex((line) => line === "    steps:"),
	);
	const at = header.findIndex((line) => line.startsWith("    needs:"));
	if (at === -1) return false;
	const list = header
		.slice(at)
		.filter((line, index) => index === 0 || line.startsWith("      - "))
		.join(" ")
		.replace(/^\s*needs:/, "");
	return list
		.split(/[\s[\],]+/)
		.filter((entry) => entry !== "" && entry !== "-")
		.includes(job);
}

export const DEPS_LAYER_ACTION_USES = "$/.github/actions/deps-layer";

function lintDepsLayerSteps(
	errors: string[],
	file: string,
	jobLine: string,
	block: readonly string[],
	line: number,
): void {
	const jobId = /^ {2}([A-Za-z0-9_-]+):$/.exec(jobLine)?.[1] ?? "";
	if (DEPS_LAYER_INLINE_JOBS.has(`${file}:${jobId}`)) return;
	for (const [index, entry] of block.entries())
		if (entry.includes("scripts/ci/deps-layer.mts link"))
			errors.push(
				`${file}:${line + index}: deps-layer-steps: link the runner's deps layer with uses: ${DEPS_LAYER_ACTION_USES}, not inline steps`,
			);
}

function needsRoute(block: readonly string[]): boolean {
	return needsJob(block, "route");
}

/** What the route job must check out to verify a signed local run. */
const ATTESTATION_VERIFIER_FILES = [
	"scripts/ci/attestation.mts",
	"scripts/ci/verify-attestation.mts",
];

/** How a gate reads the route job's answer: its own result first, then what it reported. */
const ATTESTED_GATE_ENV = [
	"ROUTE_RESULT: ${{ needs.route.result }}",
	"ATTESTED: ${{ needs.route.outputs.attested }}",
	"ATTESTED_JOBS: ${{ needs.route.outputs.attested-jobs }}",
];

/**
 * The one shell helper a gate decides with. A skipped job counts only when the
 * route job succeeded, said exactly `true`, and listed that job's quoted id.
 */
const ATTESTED_HELPER = [
	"attested() {",
	'[ "${ROUTE_RESULT:-}" = "success" ] || return 1',
	'[ "${ATTESTED:-}" = "true" ] || return 1',
	'case "${ATTESTED_JOBS:-}" in',
	'*"\\"$1\\""*) return 0 ;;',
	"esac",
	"return 1",
	"}",
];

/** The one condition that skips a job for a signed local run: by that job's own id. */
function skipWhenAttested(jobId: string): string {
	return `!(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${jobId}"'))`;
}
function attestationSkipPattern(jobId: string, file: string): string {
	if (jobId === "release-contract" && file.endsWith("release-hobo.yml"))
		return `!( needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${jobId}"'))`;
	return skipWhenAttested(jobId);
}

/**
 * A signed local run (scripts/ci/local-attest.mts) may stand in for a covered
 * job and for nothing else. The route job verifies the signature, so a job
 * skipped for one must need the route job and name only itself, and the route
 * job must check the verifier out. A gate that accepts a skipped job must read
 * the route job's own result, so a route job that failed vouches for nothing.
 */
function lintAttestedSkips(
	errors: string[],
	file: string,
	jobLine: string,
	block: readonly string[],
	line: number,
	relayBlock: readonly string[] = [],
): void {
	const jobId = /^ {2}([A-Za-z0-9_-]+):$/.exec(jobLine)?.[1] ?? "";
	const stepsAt = block.findIndex((entry) => entry === "    steps:");
	const header = block.slice(0, stepsAt === -1 ? block.length : stepsAt);
	const body = stepsAt === -1 ? [] : block.slice(stepsAt);
	if (jobId === "route") {
		const declares = header.some((entry) =>
			/^ {6}attested(-jobs)?:/.test(entry),
		);
		if (!declares) return;
		for (const needed of ATTESTATION_VERIFIER_FILES)
			if (!body.some((entry) => entry.trim() === needed))
				errors.push(
					`${file}:${line}: a route job that reports an attestation must sparse-checkout ${needed}`,
				);
		return;
	}
	const ifAt = header.findIndex((entry) => entry.startsWith("    if:"));
	const condition =
		ifAt === -1
			? ""
			: header
					.slice(ifAt)
					.filter((entry, index) => index === 0 || entry.startsWith("      "))
					.join(" ");
	const subject = jobId.startsWith("relay-")
		? jobId.slice("relay-".length)
		: jobId;
	if (condition.includes("attested")) {
		// SAFETY: widening the covered ids to plain strings to look one up.
		const covered = (COVERED_JOBS as readonly string[]).includes(subject);
		if (!covered)
			errors.push(
				`${file}:${line}: ${jobId} is not a job a signed local run covers (scripts/ci/attestation.mts), so it must not be skipped for one`,
			);
		else {
			const skipPattern = attestationSkipPattern(subject, file);
			const fold = (value: string) => value.replaceAll(/\s+/g, " ").trim();
			if (
				!fold(condition).includes(fold(skipPattern)) ||
				condition.split("attested-jobs").length !== 2 ||
				condition.split("needs.route.outputs.attested ").length !== 2
			)
				errors.push(
					`${file}:${line}: ${jobId} must be skipped for a signed local run by exactly: ${skipPattern}`,
				);
		}
		if (!needsRoute(block))
			errors.push(
				`${file}:${line}: a job skipped for a signed local run must need the route job`,
			);
	}
	// A gate adds up other jobs' results. One that waits on a covered job will
	// see it skipped for a signed local run, so it must decide with the one
	// shared helper: the route job succeeded, said `true`, and named the job.
	const needed = header
		.slice(
			Math.max(
				0,
				header.findIndex((entry) => entry.startsWith("    needs:")),
			),
		)
		.filter((entry, index) => index === 0 || entry.startsWith("      - "))
		.join(" ");
	// A gate, as elsewhere in this file: it always runs and runs no action.
	const relayCondition = relayBlock
		.filter(
			(entry) => entry.startsWith("    if:") || entry.startsWith("      "),
		)
		.join(" ");
	const isGate =
		!jobId.startsWith("relay-") &&
		/\balways\(\)/.test(`${condition} ${relayCondition}`) &&
		!body.some((entry) => /^\s*-?\s*uses:/.test(entry));
	const waitsOnCovered =
		isGate &&
		header.some((entry) => entry.startsWith("    needs:")) &&
		COVERED_JOBS.some((covered) =>
			new RegExp(`(^|[\\s\\[,-])${covered}([\\s\\],]|$)`).test(
				needed.replace(/^\s*needs:/, ""),
			),
		);
	const readsAttestation = body.some((entry) =>
		entry.includes("needs.route.outputs.attested"),
	);
	if (waitsOnCovered && !readsAttestation)
		errors.push(
			`${file}:${line}: a gate that waits on a job a signed local run covers must decide a skipped job with the attested() helper`,
		);
	if (readsAttestation) {
		if (!needsRoute(block))
			errors.push(
				`${file}:${line}: a job that reads the attestation must need the route job`,
			);
		const trimmed = body.map((entry) => entry.trim());
		for (const needed of ATTESTED_GATE_ENV)
			if (!trimmed.includes(needed))
				errors.push(
					`${file}:${line}: a job that accepts an attestation must read it as: ${needed}`,
				);
		const at = trimmed.indexOf(ATTESTED_HELPER[0] ?? "");
		if (
			at === -1 ||
			ATTESTED_HELPER.some((text, index) => trimmed[at + index] !== text)
		)
			errors.push(
				`${file}:${line}: a job that accepts an attestation must decide with the shared attested() helper, unchanged`,
			);
	}
}

const acceptanceDigest =
	"3118e7d910aefc102bc87fd156efa3cfa2c2f5f1d01d773af898bc0e2e919dcf";
const hostingEvidenceDigest =
	"0a73f3a41264302db8cc259fdb139a2962e8d313f00fae739313c11364c8e4a8";
const vercelEvidenceDigest =
	"641cb6bd90e80f1c8b1df976819200f12f30ce45046b977369e0734e768a1356";

function collectPinnedActionRefs(text: string): Map<string, Set<string>> {
	const byRepo = new Map<string, Set<string>>();
	for (const line of text.split(/\r?\n/)) {
		const match = line.match(/^\s*-?\s*uses:\s*([^@\s]+)@([0-9a-f]{40})\s*$/);
		if (!match) continue;
		const action = match[1];
		const sha = match[2];
		if (!action || !sha || /^[.$]\//.test(action)) continue;
		const segments = action.split("/");
		const repo =
			segments.length >= 2
				? `${segments[0]}/${segments[1]}`
				: `actions/${action}`;
		const shas = byRepo.get(repo) ?? new Set<string>();
		shas.add(sha);
		byRepo.set(repo, shas);
	}
	return byRepo;
}

async function verifyPinnedActionShasExist(
	errors: string[],
	file: string,
	text: string,
	seen: Set<string>,
): Promise<void> {
	for (const [repo, shas] of collectPinnedActionRefs(text)) {
		for (const sha of shas) {
			const key = `${repo}@${sha}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const message = await verifyPinnedActionSha(repo, sha, file, process.env);
			if (message) errors.push(message);
		}
	}
}

function lintPinnedActionRefs(
	errors: string[],
	file: string,
	text: string,
): void {
	const lines = text.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		const match = line.match(/^\s*-?\s*uses:\s*([^@\s]+)@(\S+)\s*$/);
		if (!match) continue;
		const action = match[1];
		const ref = match[2];
		if (!action || !ref) continue;
		if (/^[.$]\//.test(ref)) continue;
		if (!/^[0-9a-f]{40}$/.test(ref)) {
			errors.push(
				`${file}:${index + 1}: ${action} must pin a full commit SHA, not @${ref}`,
			);
		}
	}
}

function lintWorkflowYamlStrict(
	errors: string[],
	file: string,
	doc: ReturnType<typeof parseDocument>,
): void {
	for (const error of doc.errors) {
		errors.push(`${file}: invalid workflow YAML: ${error.message.trim()}`);
	}
}

export const REQUIRED_PULL_REQUEST_TYPES = [
	"opened",
	"synchronize",
	"reopened",
	"ready_for_review",
	"converted_to_draft",
] as const;

export const ALLOWLISTED_EXTRA_PULL_REQUEST_TYPES = new Map<
	string,
	readonly string[]
>([["examples-e2e.yml", ["labeled"]]]);

export const CANONICAL_ENTRY_JOB_DRAFT_IF =
	"github.event_name != 'pull_request' || github.event.pull_request.draft == false";

export const REQUIRED_JOB_DRAFT_IF_MESSAGE = `job-level if must be ${CANONICAL_ENTRY_JOB_DRAFT_IF}`;

const ALLOWLISTED_ENTRY_JOB_DRAFT_IF = new Map<string, string>([
	[
		"hobo-ci.yml:required-checks",
		"always() && (needs.validate.result != 'success' || needs.validate.outputs.reported != 'true') && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && !cancelled() && github.event.pull_request.draft == false && (needs.stack-top.result != 'success' || needs.stack-top.outputs.below != 'true')))",
	],
	[
		"hobo-ci.yml:stack-top",
		"github.event_name == 'pull_request' && github.event.pull_request.draft == false && github.event.pull_request.base.ref != 'main'",
	],
	[
		"hobo-ci.yml:lint-cache-seed",
		"github.event_name == 'push' && github.ref == 'refs/heads/main'",
	],
	[
		"examples-e2e.yml:hello-bindle-fixture-quarantine",
		"github.event_name == 'pull_request' && (github.event.pull_request.draft == false) && contains(github.event.pull_request.labels.*.name, 'hobo/e2e-quarantine')",
	],
	[
		"examples-e2e.yml:hello-bindle-fixture",
		"(github.event_name != 'pull_request' || github.event.pull_request.draft == false) && (github.event_name == 'workflow_dispatch' || github.event_name == 'schedule' || contains(github.event.pull_request.labels.*.name, 'hobo/e2e'))",
	],
	...[
		"hobo-ci.yml:pr-gate",

		"release-hobo-pr.yml:release-integration-gate",
		"release-hobo.yml:release-pr-gate",
	].map((key): [string, string] => [
		key,
		"always() && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.draft == false))",
	]),
]);

export function normalizeDraftIfExpression(expression: string): string {
	return expression
		.replaceAll('"pull_request"', "'pull_request'")
		.replaceAll('"false"', "'false'")
		.replaceAll(/\s+/g, " ")
		.trim();
}

function expectedEntryJobDraftIf(file: string, jobId: string): string {
	if (file === "hobo-ci.yml" && jobId === "relay-validate")
		return `github.run_attempt == '1' && (${CANONICAL_ENTRY_JOB_DRAFT_IF})`;
	const allowlisted = ALLOWLISTED_ENTRY_JOB_DRAFT_IF.get(
		`${file}:${jobId.replace(/^relay-/, "")}`,
	);
	return allowlisted ?? CANONICAL_ENTRY_JOB_DRAFT_IF;
}

function pullRequestOnNode(doc: ReturnType<typeof parseDocument>) {
	const on = doc.get("on");
	if (!on) return undefined;
	if (on.has?.("pull_request")) return on.get("pull_request");
	if (Array.isArray(on.items)) {
		for (const entry of on.items) {
			if (entry?.has?.("pull_request")) return entry.get("pull_request");
		}
	}
	return undefined;
}

function workflowHasPullRequestTrigger(
	doc: ReturnType<typeof parseDocument>,
	text: string,
): boolean {
	const on = doc.get("on");
	if (on === null || on === undefined) {
		return /^\s*pull_request:/m.test(text);
	}
	if (on.value === "pull_request") return true;
	if (on.has?.("pull_request")) return true;
	if (Array.isArray(on.items)) {
		for (const entry of on.items) {
			if (entry?.value === "pull_request") return true;
			if (entry?.has?.("pull_request")) return true;
		}
	}
	return /^\s*pull_request:/m.test(text);
}

function pullRequestTypesFromNode(
	pr: ReturnType<typeof pullRequestOnNode>,
): string[] {
	if (pr === undefined || pr === null) return [];
	const typesNode = pr.get("types");
	if (!typesNode?.items) return [];
	return typesNode.items.map((item: { value: string }) => String(item.value));
}

function extractJobLevelIf(block: readonly string[]): string | undefined {
	const stepsAt = block.findIndex((line) => line === "    steps:");
	const header = block.slice(0, stepsAt === -1 ? block.length : stepsAt);
	const ifAt = header.findIndex((line) => line.startsWith("    if:"));
	if (ifAt === -1) return undefined;
	const lines = [header[ifAt] ?? ""];
	const first = lines[0] ?? "";
	if (/^\s*if:\s*>-/.test(first)) {
		for (let index = ifAt + 1; index < header.length; index += 1) {
			const line = header[index] ?? "";
			if (/^ {4}[A-Za-z0-9_-]+:/.test(line)) break;
			if (line.startsWith("      ")) lines.push(line);
		}
	}
	const folded = lines
		.map((line, index) => {
			if (index === 0) {
				return line
					.replace(/^\s*if:\s*/, "")
					.replace(/^>-\s*/, "")
					.trim();
			}
			return line.trim();
		})
		.join(" ");
	return folded
		.replace(/^\$\{\{\s*/, "")
		.replace(/\s*\}\}$/, "")
		.replaceAll(/\s+/g, " ")
		.trim();
}

export function jobLevelIfHasRequiredDraftGate(
	file: string,
	jobId: string,
	block: readonly string[],
): boolean {
	const expression = extractJobLevelIf(block);
	if (expression === undefined) return false;
	const expected = expectedEntryJobDraftIf(file, jobId);
	return (
		normalizeDraftIfExpression(expression) ===
		normalizeDraftIfExpression(expected)
	);
}

export function draftGateEntryJobs(
	file: string,
	jobIds: readonly string[],
	entryJobIds: readonly string[],
): readonly string[] {
	const aggregateJobs = jobIds.filter((id) =>
		ALLOWLISTED_ENTRY_JOB_DRAFT_IF.has(`${file}:${id}`),
	);
	return [...entryJobIds, ...aggregateJobs];
}

function lintPullRequestDraftPolicy(
	errors: string[],
	file: string,
	text: string,
	doc: ReturnType<typeof parseDocument>,
): void {
	if (!workflowHasPullRequestTrigger(doc, text)) return;

	const pr = pullRequestOnNode(doc);
	const types = pullRequestTypesFromNode(pr);
	const effective =
		types.length > 0 ? types : ["opened", "synchronize", "reopened"];
	for (const required of REQUIRED_PULL_REQUEST_TYPES) {
		if (!effective.includes(required)) {
			errors.push(
				`${file}: pull_request.types must include ${required} (have: ${effective.join(", ")})`,
			);
		}
	}
	if (types.length > 0) {
		const canonical = [...REQUIRED_PULL_REQUEST_TYPES];
		const allowed = new Set<string>([
			...canonical,
			...(ALLOWLISTED_EXTRA_PULL_REQUEST_TYPES.get(file) ?? []),
		]);
		const extra = effective.filter((type) => !allowed.has(type));
		const missing = canonical.filter((type) => !effective.includes(type));
		if (extra.length > 0 || missing.length > 0) {
			const allowedLabel = [
				...canonical,
				...(ALLOWLISTED_EXTRA_PULL_REQUEST_TYPES.get(file) ?? []),
			].join(", ");
			errors.push(
				`${file}: pull_request.types must match ${allowedLabel} (have: ${effective.join(", ")})`,
			);
		}
	}

	const lines = text.split(/\r?\n/);
	const jobsIndex = lines.findIndex((line) => line === "jobs:");
	if (jobsIndex === -1) return;
	const jobIds = lines
		.slice(jobsIndex + 1)
		.filter((line) => /^ {2}[A-Za-z0-9_-]+:$/.test(line))
		.map((line) => line.slice(2, -1));
	const jobBlock = (jobId: string): readonly string[] => {
		const start = lines.findIndex(
			(line, index) => index > jobsIndex && line === `  ${jobId}:`,
		);
		const nextJob = lines.findIndex(
			(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/.test(line),
		);
		return lines.slice(start, nextJob === -1 ? lines.length : nextJob);
	};
	const entryJobIds = jobIds.filter(
		(id) => !jobBlock(id).some((line) => line.startsWith("    needs:")),
	);
	const gateJobs = draftGateEntryJobs(file, jobIds, entryJobIds);
	for (const gateJob of gateJobs) {
		const relay = `relay-${gateJob}`;
		const jobId =
			jobIds.includes(relay) && !entryJobIds.includes(gateJob)
				? relay
				: gateJob;
		const start = lines.findIndex(
			(line, index) => index > jobsIndex && line === `  ${jobId}:`,
		);
		if (start === -1) continue;
		const nextJob = lines.findIndex(
			(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/.test(line),
		);
		const block = lines.slice(start, nextJob === -1 ? lines.length : nextJob);
		if (!jobLevelIfHasRequiredDraftGate(file, gateJob, block)) {
			errors.push(
				`${file}:${start + 1}: job ${jobId} must skip draft pull_request runs (job-level if must be ${expectedEntryJobDraftIf(file, gateJob)})`,
			);
		}
	}
	const gated = new Set(gateJobs.flatMap((id) => [id, `relay-${id}`]));
	for (const jobId of jobIds.filter((id) => !gated.has(id))) {
		const start = lines.findIndex(
			(line, index) => index > jobsIndex && line === `  ${jobId}:`,
		);
		const nextJob = lines.findIndex(
			(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/.test(line),
		);
		const block = lines.slice(start, nextJob === -1 ? lines.length : nextJob);
		const condition = extractJobLevelIf(block);
		const hasNeeds = block.some((line) => /^ {4}needs:\s*/.test(line));
		if (
			hasNeeds &&
			!(
				condition &&
				/\b(?:always|cancelled|success|failure)\(\)/i.test(condition)
			)
		)
			continue;
		try {
			const expression = (condition ?? "true").replaceAll(
				/startsWith\(github\.ref,\s*'refs\/tags\/[^']*'\)/gi,
				"false",
			);
			const labels = new Set([
				"ci:run-draft-checks",
				"hobo/e2e",
				"hobo/e2e-quarantine",
				...[
					...expression.matchAll(
						/github\.event\.label\.name\s*==\s*'([^']+)'/g,
					),
				].map((match) => match[1] ?? ""),
			]);
			const runsOnDraft = [
				"opened",
				"synchronize",
				"reopened",
				"labeled",
				"unlabeled",
				"edited",
				"converted_to_draft",
			].some((action) =>
				[...labels].some((label) =>
					evaluateExpression(expression, (path) => {
						if (path === "github.event_name") return "pull_request";
						if (path === "github.event.pull_request.draft") return true;
						if (path === "github.event.action") return action;
						if (path === "github.event.label.name") return label;
						if (path === "github.event.pull_request.labels.*.name")
							return [...labels];
						if (path === "github.repository") return "Hobo-Labs/HoBo";
						if (path === "github.ref") return "refs/pull/1/merge";
						if (/^needs\..+\.result$/.test(path)) return "skipped";
						if (/^needs\..+\.outputs\./.test(path)) return "";
						return null;
					}),
				),
			);
			if (runsOnDraft)
				errors.push(
					`${file}:${start + 1}: job ${jobId} must skip draft pull_request runs`,
				);
		} catch {
			errors.push(
				`${file}:${start + 1}: cannot verify that job ${jobId} skips draft pull_request runs`,
			);
		}
	}
}

function lintLocalActionsNeedCheckoutFirst(
	errors: string[],
	file: string,
	block: readonly string[],
	jobLine: number,
): void {
	const stepsIndex = block.findIndex((line) => line.trim() === "steps:");
	if (stepsIndex === -1) return;
	let seenCheckout = false;
	for (let i = stepsIndex + 1; i < block.length; i++) {
		const line = block[i] ?? "";
		if (/^ {4}[A-Za-z0-9_-]+:/.test(line)) break;
		if (!/^\s+- /.test(line)) continue;
		const indent = line.match(/^(\s*)-/)?.[1] ?? "      ";
		let end = i + 1;
		while (end < block.length && !block[end]?.startsWith(`${indent}- `)) {
			end += 1;
		}
		const step = block.slice(i, end);
		if (
			step.some((entry) => {
				if (
					/^\s+- uses: actions\/checkout@/.test(entry) ||
					/^\s+uses: actions\/checkout@/.test(entry)
				)
					return true;
				return (
					/^\s+- uses: [.$]\/\.github\/actions\/hobo-checkout\s*$/.test(
						entry,
					) ||
					/^\s+uses: [.$]\/\.github\/actions\/hobo-checkout\s*$/.test(entry) ||
					/^\s+- uses: [.$]\/\.github\/actions\/hobo-repo-checkout\s*$/.test(
						entry,
					) ||
					/^\s+uses: [.$]\/\.github\/actions\/hobo-repo-checkout\s*$/.test(
						entry,
					)
				);
			})
		) {
			seenCheckout = true;
		}
		const local = step
			.map(
				(entry) =>
					entry.match(/^\s+- uses:\s+(\.\/[^\s#]+)\s*$/)?.[1] ??
					entry.match(/^\s+uses:\s+(\.\/[^\s#]+)\s*$/)?.[1],
			)
			.find((value) => value !== undefined);
		if (local && !seenCheckout) {
			errors.push(
				`${file}:${jobLine + i + 1}: repo-local action ${local} must follow a pinned actions/checkout step (self-hosted runners do not auto-fetch local actions)`,
			);
		}
		i = end - 1;
	}
}

const RELAY_USES =
	/^relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}$/;

export function relayRunsOn(relay: string): string {
	return `\${{ needs.${relay}.outputs.runner }}`;
}

export function relayIf(relay: string): string {
	return `\${{ !cancelled() && needs.${relay}.result == 'success' }}`;
}

export function gateRelayRunsOn(relay: string): string {
	return `\${{ needs.${relay}.outputs.runner || 'ubuntu-latest' }}`;
}

export function gateRelayIf(relay: string): string {
	return `\${{ !cancelled() && needs.${relay}.result != 'skipped' }}`;
}

function needsList(value: JsonValue | undefined): readonly string[] {
	const single = asText(value);
	if (single !== undefined) return [single];
	return (asList(value) ?? []).map((entry) => asText(entry) ?? "");
}

function relayRequest(job: Record<string, JsonValue>): string {
	const request = asObject(job.with) ?? {};
	return Object.entries(request)
		.map(([key, value]) => `${key}: ${asText(value) ?? ""}`)
		.join(", ");
}

export const LANE_BUCKET_FILE = "lane-bucket.yml";

const DEPS_LAYER_INLINE_JOBS = new Set([
	"hobo-ci.yml:main_workspace_tests",
	`${LANE_BUCKET_FILE}:lane`,
	...loadPlan().map(
		(job) => `${basename(job.workflow)}:${job.workflowJob ?? job.id}`,
	),
]);

export const LINUX_RELAY_INPUTS: readonly (readonly [string, string])[] = [
	["os", "linux"],
];

export const LINUX_RELAY_REQUEST = LINUX_RELAY_INPUTS.map(
	([input, value]) => `${input}: ${value}`,
).join(", ");

export const GITHUB_HOSTED_RELAY_REQUEST = "github: ubuntu-latest";

function relayOnly(file: string): boolean {
	return ["hobo-ci.yml", LANE_BUCKET_FILE, "merge-queue-reaper.yml"].includes(
		file,
	);
}

const GITHUB_HOSTED_RELAYS = new Set([
	"provider-ledger.yml:relay-ledger",
	"hobo-ci.yml:relay-lint-cache-seed",
	"cd-site.yml:relay-candidate",
	"cd-site.yml:relay-publish",
	"release-hobo.yml:relay-release-publish",
	"release-hobo.yml:relay-release-publish-cli",
	"release-hobo.yml:relay-release-service-images",
	"release-hobo.yml:relay-release-npm",
	"release-hobo.yml:relay-release-tag",
	"runner-cache-prewarm.yml:relay-hosted-store",
]);

function allowedRelayRequest(
	file: string,
	id: string,
	job: Record<string, JsonValue>,
): boolean {
	const inputs = asObject(job.with);
	if (
		file === "hobo-ci.yml" &&
		["relay-validate", "relay-validate-parts"].includes(id)
	) {
		const heavy = id === "relay-validate-parts";
		return (
			!!inputs &&
			inputs.os === "linux" &&
			inputs.github === "ubuntu-latest" &&
			Object.keys(inputs).length === (heavy ? 3 : 2) &&
			(!heavy || inputs.cpus === 4)
		);
	}
	if (inputs && Object.hasOwn(inputs, "cpus"))
		return (
			file === "pricing-ci.yml" &&
			id === "relay-pricing-gate" &&
			Object.keys(inputs).length === 2 &&
			inputs.os === "linux" &&
			inputs.cpus === 4
		);
	const request = relayRequest(job);
	if (GITHUB_HOSTED_RELAYS.has(`${file}:${id}`))
		return request === GITHUB_HOSTED_RELAY_REQUEST;
	return request === "" || request === LINUX_RELAY_REQUEST;
}

const recoveryJobs = new Map<string, string[]>([
	["ci-health.yml:ci-health", []],
	["ci-health.yml:merge-flow", []],
	["merge-queue-reaper.yml:recovery", []],
	["hobo-ci.yml:stack-top", []],
	[
		"hobo-ci.yml:required-checks",
		[
			"validate",
			"validate-direct",
			"validate-retry",
			"validate-parts",
			"stack-top",
		],
	],
	[
		"hobo-ci.yml:validation-probe",
		["validate", "validate-parts", "relay-validate", "relay-validate-parts"],
	],
	["hobo-ci.yml:validate-direct", ["validation-probe", "validate"]],
	["hobo-ci.yml:direct-probe", ["validate-direct"]],
	[
		"hobo-ci.yml:validate-retry",
		[
			"validation-probe",
			"validate-direct",
			"direct-probe",
			"relay-validate",
			"validate",
			"stack-top",
		],
	],
]);

function lintRelayRoutes(
	errors: string[],
	file: string,
	document: JsonObject,
): void {
	const jobs = asObject(document.jobs);
	if (jobs === undefined) return;
	for (const [id, entry] of Object.entries(jobs)) {
		const job = asObject(entry) ?? {};
		const recovery = recoveryJobs.get(`${file}:${id}`);
		if (recovery) {
			const runner =
				id === "validate-direct"
					? "${{ needs.validation-probe.outputs.runner }}"
					: "ubuntu-latest";
			if (
				asText(job["runs-on"]) !== runner ||
				jobs[`relay-${id}`] ||
				needsList(job.needs).join(",") !== recovery.join(",")
			)
				errors.push(
					`${file}: ${id} must run independently on ${runner} after [${recovery.join(", ")}]`,
				);
			continue;
		}
		if (id.startsWith("relay-")) {
			const targetId = id.slice("relay-".length);
			const target = asObject(jobs[targetId]);
			const permissions = asObject(job.permissions);
			const dependencies = needsList(target?.needs).filter(
				(need) => need !== id,
			);
			if (
				target === undefined ||
				!RELAY_USES.test(asText(job.uses) ?? "") ||
				permissions === undefined ||
				Object.keys(permissions).length > 0 ||
				!allowedRelayRequest(file, id, job) ||
				needsList(job.needs).join(",") !== dependencies.join(",")
			)
				errors.push(
					`${file}: ${id} must be a pinned RelayRunner relay with permissions: {}, with the permitted runner inputs, and the needs of job ${targetId}`,
				);
			if (
				dependencies.length > 0 &&
				!/!cancelled\(\)|\balways\(\)/.test(asText(job.if) ?? "")
			)
				errors.push(
					`${file}: ${id} needs [${dependencies.join(", ")}], so its if must start with !cancelled(); without it a skipped ancestor skips ${id} and ${targetId}`,
				);
			continue;
		}
		if (job.uses !== undefined) continue;
		const relay = `relay-${id}`;
		const gate = /\balways\(\)/.test(asText(asObject(jobs[relay])?.if) ?? "");

		const runsOn =
			gate && !relayOnly(file) ? gateRelayRunsOn(relay) : relayRunsOn(relay);
		const condition = gate ? gateRelayIf(relay) : relayIf(relay);
		const jobIf = asText(job.if) ?? "";
		const relayConditionOk =
			jobIf === condition ||
			(jobIf.includes("!cancelled()") &&
				jobIf.includes(`needs.${relay}.result == 'success'`));
		if (
			asText(job["runs-on"]) !== runsOn ||
			!relayConditionOk ||
			needsList(job.needs)[0] !== relay ||
			jobs[relay] === undefined
		)
			errors.push(
				`${file}: ${id} must need ${relay} first, run on ${runsOn} and run if ${condition}`,
			);
	}
}

export const REQUIRED_CHECK_GATES: ReadonlySet<string> = new Set([
	"hobo-ci.yml:required-checks",
]);

export function skipPropagationFindings(
	file: string,
	text: string,
	document?: JsonObject,
): readonly string[] {
	let graph: NeedsGraph;
	try {
		graph =
			document === undefined
				? needsGraph(text)
				: needsGraphFromDocument(document);
	} catch {
		return [];
	}
	const skippable = skippableJobs(graph);
	const findings: string[] = [];
	for (const [id, node] of graph) {
		const condition = node.condition ?? "";
		if (REQUIRED_CHECK_GATES.has(`${file}:${id}`)) {
			const body = JSON.stringify(node.job);
			const unread = node.needs.filter(
				(need) => !body.includes(`needs.${need}.result`),
			);
			if (!/\balways\s*\(\s*\)/iu.test(condition) || unread.length > 0)
				findings.push(
					`${file}: gate ${id} must run if always() and read every needs.<job>.result${unread.length > 0 ? ` (missing ${unread.join(", ")})` : ""}`,
				);
			continue;
		}
		const skippableNeeds = node.needs.filter((need) => skippable.has(need));
		if (skippableNeeds.length === 0) continue;
		if (!optsOutOfPropagation(condition))
			findings.push(
				`${file}: ${id} needs ${skippableNeeds.join(", ")}, which can be skipped; its if must use !cancelled() or always() and check each result, or GitHub skips it with them`,
			);
		for (const need of skippableNeeds)
			if (
				condition.includes(`needs.${need}.outputs.`) &&
				!condition.includes(`needs.${need}.result`)
			)
				findings.push(
					`${file}: ${id} reads needs.${need}.outputs without needs.${need}.result; a skipped ${need} has empty outputs`,
				);
	}
	return findings;
}

function parsedWorkflowJson(
	doc: ReturnType<typeof parseDocument>,
): JsonObject | undefined {
	try {
		return asObject(parseJson(JSON.stringify(doc.toJSON())));
	} catch {
		return undefined;
	}
}

function lintWorkflowYaml(
	errors: string[],
	file: string,
	text: string,
	requireDisabledJobs: boolean,
) {
	const doc = parseDocument(text, { uniqueKeys: true });
	lintWorkflowYamlStrict(errors, file, doc);
	const parsed = !requireDisabledJobs ? parsedWorkflowJson(doc) : undefined;
	if (!requireDisabledJobs && file !== acceptanceFile && parsed !== undefined)
		lintRelayRoutes(errors, file, parsed);
	if (!requireDisabledJobs) lintPullRequestDraftPolicy(errors, file, text, doc);
	if (!requireDisabledJobs)
		errors.push(...skipPropagationFindings(file, text, parsed));
	lintRouting(errors, file, text);
	if (file === providerLedgerFile && !requireDisabledJobs)
		lintProviderLedgerWorkflow(errors, text);
	const lines = text.split(/\r?\n/);
	const jobsIndex = lines.findIndex((line) => line === "jobs:");
	if (jobsIndex === -1) {
		errors.push(`${file}: missing jobs section`);
		return;
	}
	const jobStarts = lines
		.map((line, index) => ({ line, index }))
		.filter(
			(entry) =>
				entry.index > jobsIndex && /^ {2}[A-Za-z0-9_-]+:$/.test(entry.line),
		)
		.map((entry) => entry.index);
	for (const [position, start] of jobStarts.entries()) {
		const end = jobStarts[position + 1] ?? lines.length;
		const block = lines.slice(start, end);
		if (
			requireDisabledJobs &&
			!block.some((line) => line.trim() === "if: ${{ false }}")
		) {
			errors.push(`${file}:${start + 1}: hosted Actions job is not disabled`);
		}
		if (
			!requireDisabledJobs &&
			block.some((line) => line.trim() === "if: ${{ false }}")
		) {
			errors.push(
				`${file}:${start + 1}: authoritative CI job must not be permanently disabled`,
			);
		}
		const jobLine = lines[start] ?? "";
		lintLocalActionsNeedCheckoutFirst(errors, file, block, start + 1);
		lintDepsLayerSteps(errors, file, jobLine, block, start + 1);
		const relayStart = lines.indexOf(`  relay-${jobLine.trim().slice(0, -1)}:`);
		const relayEnd = jobStarts.find((index) => index > relayStart);
		if (!requireDisabledJobs)
			lintAttestedSkips(
				errors,
				file,
				jobLine,
				block,
				start + 1,
				relayStart === -1 ? [] : lines.slice(relayStart, relayEnd),
			);
	}
	const firstCheckout = lines.findIndex((line) =>
		line.includes("actions/checkout@"),
	);
	const firstSetupNode = lines.findIndex((line) =>
		line.includes("actions/setup-node@"),
	);
	if (
		firstSetupNode !== -1 &&
		(firstCheckout === -1 || firstCheckout > firstSetupNode)
	) {
		errors.push(`${file}: actions/checkout must run before actions/setup-node`);
	}
	if (/cache:\s*(npm|yarn)\b/.test(text)) {
		errors.push(`${file}: pnpm repo must not use npm/yarn setup-node cache`);
	}
	if (/\bnpm ci\b|\bnpm install\b|\byarn\b/.test(text)) {
		errors.push(`${file}: workflow must not install with npm/yarn`);
	}
	if (/package-lock\.json|yarn\.lock/.test(text)) {
		errors.push(`${file}: workflow must not reference npm/yarn lockfiles`);
	}
	if (
		/cache:\s*pnpm\b/.test(text) &&
		!/cache-dependency-path:\s*pnpm-lock\.yaml\b/.test(text)
	) {
		errors.push(
			`${file}: pnpm cache must set cache-dependency-path: pnpm-lock.yaml`,
		);
	}
	if (firstSetupNode !== -1 && !/node-version:\s*['"]?24['"]?/.test(text)) {
		errors.push(`${file}: Node version must be explicit and set to 24`);
	}
	if (!requireDisabledJobs) {
		lintPinnedActionRefs(errors, file, text);
	}
}

export const COMPOSITE_STEP_UNSUPPORTED_KEYS = [
	"timeout-minutes",
	"runs-on",
	"needs",
	"strategy",
	"concurrency",
	"services",
	"container",
	"permissions",
	"outputs",
] as const;

const COMPOSITE_STEP_UNSUPPORTED = new Set<string>(
	COMPOSITE_STEP_UNSUPPORTED_KEYS,
);

type YamlSourceLine = Readonly<{ line: number }>;

type YamlMapKey = Readonly<{
	text: string;
	source: YamlSourceLine | undefined;
}>;

function sourceLineFromNode(
	text: string,
	node: YamlAstNode,
): YamlSourceLine | undefined {
	const start = node.range?.[0];
	if (start === undefined) return undefined;
	return { line: text.slice(0, start).split("\n").length };
}

function mapKeyText(key: YamlAstNode | string): string | undefined {
	if (isYamlStringKey(key)) return key;
	if (!isScalar(key)) return undefined;
	const { value } = key;
	const coerced = `${value}`;
	return coerced === value ? coerced : undefined;
}

function parseYamlMapKey(
	key: YamlAstNode | string,
	text: string,
): YamlMapKey | undefined {
	const keyText = mapKeyText(key);
	if (keyText === undefined) return undefined;
	const source = isYamlStringKey(key)
		? undefined
		: isNode(key)
			? sourceLineFromNode(text, key)
			: undefined;
	return { text: keyText, source };
}

function compositeStepKeyLine(
	text: string,
	stepIndex: number,
	key: string,
): number | undefined {
	const lines = text.split("\n");
	let stepsStarted = false;
	let currentStep = -1;
	let inStep = false;
	const stepStart = /^\s+-\s/;
	const stepKey = new RegExp(`^\\s+${key}\\s*:`);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (/^\s*steps:\s*$/.test(line)) {
			stepsStarted = true;
			continue;
		}
		if (!stepsStarted) continue;
		if (stepStart.test(line)) {
			currentStep++;
			inStep = currentStep === stepIndex;
			continue;
		}
		if (currentStep > stepIndex) break;
		if (inStep && stepKey.test(line)) return index + 1;
	}
	return undefined;
}

export function lintCompositeStepFields(
	errors: string[],
	file: string,
	text: string,
): void {
	const doc = parseDocument(text, { uniqueKeys: true });
	for (const error of doc.errors) {
		errors.push(`${file}: invalid action YAML: ${error.message.trim()}`);
	}
	const using = doc.get("runs")?.get("using");
	const usingKey =
		using === null || using === undefined
			? undefined
			: parseYamlMapKey(using, text);
	if (usingKey?.text !== "composite") return;
	const steps = doc.get("runs")?.get("steps");
	if (steps === null || steps === undefined || !isSeq(steps)) return;
	for (const [index, step] of steps.items.entries()) {
		if (!isMap(step)) continue;
		for (const pair of step.items) {
			if (!isPair(pair)) continue;
			const parsedKey = parseYamlMapKey(pair.key, text);
			if (parsedKey === undefined) continue;
			const key = parsedKey.text;
			if (!COMPOSITE_STEP_UNSUPPORTED.has(key)) continue;
			const line =
				parsedKey.source?.line ?? compositeStepKeyLine(text, index, key);
			const at = line === undefined ? file : `${file}:${line}`;
			errors.push(
				`${at}: composite step ${index + 1} must not set ${key} (unsupported in composite actions; use shell timeout or workflow jobs instead)`,
			);
		}
	}
}

function lintCompositeActions(errors: string[], githubRoot: string): void {
	const actionsRoot = join(githubRoot, "actions");
	if (!existsSync(actionsRoot)) return;
	const walk = (directory: string): void => {
		for (const name of readdirSync(directory)) {
			const path = join(directory, name);
			const stat = statSync(path);
			if (stat.isDirectory()) {
				walk(path);
				continue;
			}
			if (name !== "action.yml" && name !== "action.yaml") continue;
			const rel = relative(githubRoot, path).replaceAll("\\", "/");
			const text = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
			lintPinnedActionRefs(errors, rel, text);
			lintRouting(errors, rel, text);
			lintCompositeStepFields(errors, rel, text);
		}
	};
	walk(actionsRoot);
}

/** Lint workflow YAML under `repoRoot/.github` (same rules as the CLI). */
export async function lintActionsRepository(
	repoRoot: string,
): Promise<LintActionsResult> {
	const errors: string[] = [];
	const githubRoot = join(repoRoot, ".github");
	const workflowDir = join(githubRoot, "workflows");
	const disabledWorkflowDir = join(githubRoot, "workflows-disabled");
	const recognizedFiles = existsSync(workflowDir)
		? readdirSync(workflowDir).filter((name) => /\.ya?ml$/i.test(name))
		: [];
	const files = existsSync(disabledWorkflowDir)
		? readdirSync(disabledWorkflowDir)
				.filter((name) => /\.ya?ml$/.test(name))
				.sort()
		: [];
	const skipRemotePinVerify =
		process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY === "1";

	const verifyTargets: { file: string; text: string }[] = [];
	for (const file of recognizedFiles) {
		if (!allowedEnabled.has(file)) {
			errors.push(
				`${file}: enabled workflow is not in the approved CI fabric set (${[...allowedEnabled].join(", ")})`,
			);
			continue;
		}
		const path = join(workflowDir, file);
		const text = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
		verifyTargets.push({ file, text });
		if (file === acceptanceFile) {
			if (
				createHash("sha256").update(text).digest("hex") !== acceptanceDigest
			) {
				errors.push(
					`${file}: manual HoBo acceptance workflow differs from its reviewed recipe (update acceptanceDigest after review)`,
				);
			}
		}
		if (
			file === hostingEvidenceFile &&
			createHash("sha256").update(text).digest("hex") !== hostingEvidenceDigest
		)
			errors.push(
				`${file}: read-only hosting evidence workflow differs from its reviewed recipe (update hostingEvidenceDigest after review)`,
			);
		if (
			file === vercelEvidenceFile &&
			createHash("sha256").update(text).digest("hex") !== vercelEvidenceDigest
		)
			errors.push(
				`${file}: Vercel credential evidence workflow differs from its reviewed recipe (update vercelEvidenceDigest after review)`,
			);
		lintWorkflowYaml(errors, file, text, false);
	}

	for (const file of files) {
		const path = join(disabledWorkflowDir, file);
		const text = readFileSync(path, "utf8");
		lintWorkflowYaml(errors, file, text, true);
	}

	lintCompositeActions(errors, githubRoot);
	lintTemplates(errors, repoRoot);

	const actionsRoot = join(githubRoot, "actions");
	if (!skipRemotePinVerify && existsSync(actionsRoot)) {
		const walkVerify = (directory: string): void => {
			for (const name of readdirSync(directory)) {
				const path = join(directory, name);
				if (statSync(path).isDirectory()) {
					walkVerify(path);
					continue;
				}
				if (name !== "action.yml" && name !== "action.yaml") continue;
				const rel = relative(githubRoot, path).replaceAll("\\", "/");
				verifyTargets.push({
					file: rel,
					text: readFileSync(path, "utf8").replaceAll("\r\n", "\n"),
				});
			}
		};
		walkVerify(actionsRoot);
	}
	if (!skipRemotePinVerify) {
		const seenPins = new Set<string>();
		for (const target of verifyTargets) {
			await verifyPinnedActionShasExist(
				errors,
				target.file,
				target.text,
				seenPins,
			);
		}
	}

	const stdout: string[] = [];
	const stderr: string[] = [];
	const previousLog = console.log;
	const previousError = console.error;
	console.log = (...parts: unknown[]) => {
		stdout.push(parts.map(String).join(" "));
	};
	console.error = (...parts: unknown[]) => {
		stderr.push(parts.map(String).join(" "));
	};
	try {
		if (errors.length > 0) {
			for (const error of errors) console.error(`ERR ${error}`);
			return {
				exitCode: 1,
				stdout: stdout.join("\n"),
				stderr: stderr.join("\n"),
			};
		}
		console.log(
			`actions lint ok: ${files.length} disabled workflow file(s); ${recognizedFiles.length} enabled workflow file(s)`,
		);
		return {
			exitCode: 0,
			stdout: stdout.join("\n"),
			stderr: stderr.join("\n"),
		};
	} finally {
		console.log = previousLog;
		console.error = previousError;
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const { actionsLintVerdict, replayLane } = await import(
		"../lib/lane-verdicts.mts"
	);
	const root = process.cwd();
	const result = await replayLane(
		root,
		actionsLintVerdict(
			process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY ?? "",
		),
		async () => {
			syncProviderPaths(root);
			return lintActionsRepository(root);
		},
	);
	if (result.stdout) process.stdout.write(`${result.stdout}\n`);
	if (result.stderr) process.stderr.write(`${result.stderr}\n`);
	process.exit(result.exitCode);
}
