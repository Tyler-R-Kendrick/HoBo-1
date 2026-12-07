import { existsSync, readFileSync } from "node:fs";

import { turboConcurrencyArg } from "../lib/turbo-concurrency.ts";

export type Check = {
	command: string;
	args: string[];
	reason: string;
	serial?: boolean;
};

export type RelevantCheckPolicyOptions = {
	files: string[];
	base: string;
	workspaceTestFiles?: string[];
	staged?: boolean;
	all?: boolean;
	includeBuild?: boolean;
	includeBroadSweeps?: boolean;
	/**
	 * The caller requires separate jobs to run all selected workspace tests
	 * and the scripts lane (`workspace_tests` and `scripts-tests` in CI).
	 */
	workspaceTestsCoveredExternally?: boolean;
	pluginCheckCoveredExternally?: boolean;
	formatCoveredExternally?: boolean;
	rootPackageJsonScriptsOnlyChanged?: boolean;
	workspacePackageExists?: (workspace: string) => boolean;
	/** Whether a changed TypeScript file under packages/ names a ts-autocode module (default: reads it). */
	importsTsAutocode?: (file: string) => boolean;
	releaseIntegrationTestFiles?: (workspace: string) => readonly string[];
};

export type RelevantCheckPolicy = {
	checks: Check[];
	scopes: string[];
	workspaces: string[];
};

export function workspaceFor(file: string) {
	const normalized = file.replaceAll("\\", "/");
	const production = normalized.match(
		/^(packages\/providers\/[^/]+|packages\/[^/]+|apps|tools|examples)\/([^/]+)\//u,
	);
	if (!production) return undefined;
	return `${production[1]}/${production[2]}`;
}

function workspaceTestRelevant(file: string) {
	const normalized = file.replaceAll("\\", "/");
	const workspace = workspaceFor(normalized);
	if (!workspace) return false;

	const relative = normalized.slice(workspace.length + 1);
	return (
		/^(src|app|apps|test|tests|type-tests|features|contracts|simulation|scripts|data-models)\//u.test(
			relative,
		) ||
		/^(package|tsconfig(?:\.[^.]+)?)\.json$/u.test(relative) ||
		/^(pnpm-lock\.yaml|turbo\.json)$/u.test(relative) ||
		/\.(?:proto|cue|pact\.json)$/u.test(relative)
	);
}

function defaultWorkspacePackageExists(workspace: string) {
	return existsSync(`${workspace}/package.json`);
}

const RELEASE_INTEGRATION_CONFIG = "vitest.release-integration.config.ts";

function defaultReleaseIntegrationTestFiles(
	workspace: string,
): readonly string[] {
	const list = `${workspace}/test/support/release-integration-test-files.ts`;
	if (!existsSync(`${workspace}/${RELEASE_INTEGRATION_CONFIG}`)) return [];
	if (!existsSync(list)) return [];
	return [...readFileSync(list, "utf8").matchAll(/"(test\/[^"]+)"/gu)].map(
		(match) => match[1] ?? "",
	);
}

function defaultWorkspaceTestInfo(
	workspace: string,
): { name: string; narrow: boolean } | undefined {
	try {
		const manifest: {
			name?: string;
			scripts?: { test?: string; pretest?: string; posttest?: string };
		} = JSON.parse(readFileSync(`${workspace}/package.json`, "utf8"));
		if (!manifest.name) return undefined;
		const { test, pretest, posttest } = manifest.scripts ?? {};
		return {
			name: manifest.name,
			narrow:
				test === "vitest run" &&
				posttest === undefined &&
				(pretest === undefined ||
					/^node --experimental-strip-types (?:\.\.\/)+scripts\/dev\/ensure-built\.mts$/u.test(
						pretest,
					)),
		};
	} catch {
		return undefined;
	}
}

const PACKAGE_TYPESCRIPT = /^packages\/.+\.(?:[cm]?ts|tsx)$/u;
/** In any quote, a template literal's included: the surface test scans those too. */
const TS_AUTOCODE_SPECIFIER =
	/["'`]ts-autocode(?:-[a-z]+)?(?:\/[^"'`]*)?["'`]/u;

/**
 * What the grounding drift test compiles granular.ts with, beyond ts-autocode
 * itself: the types its conversion assigns to and the compiler options. None
 * of them imports ts-autocode, so the import check alone would not select it.
 */
const GROUNDING_DRIFT_INPUTS = new Set([
	"packages/runtime/core/src/json.ts",
	"packages/runtime/core/src/training/types.ts",
	"packages/runtime/core/tsconfig.json",
	"tsconfig.base.json",
]);

/** Whether source text names a ts-autocode module specifier. */
export function namesTsAutocode(text: string) {
	return TS_AUTOCODE_SPECIFIER.test(text);
}

/** A file that is gone (deleted, renamed away) imports nothing. */
function defaultImportsTsAutocode(file: string) {
	try {
		return namesTsAutocode(readFileSync(file, "utf8"));
	} catch {
		return false;
	}
}

/** The tests that hold signed local runs (pnpm ci:attest) to their rules. */
export const SIGNED_LOCAL_RUN_TESTS = [
	"scripts/test/attestation.test.ts",
	"scripts/test/verify-attestation.test.ts",
	"scripts/test/trusted-route.test.ts",
	"scripts/test/attested-jobs.test.ts",
	"scripts/test/merge-group-gate.test.ts",
	"scripts/test/lint-actions-runner.test.ts",
	"scripts/test/draft-pull-request-workflows.test.ts",
	"scripts/test/local-attest.test.ts",
	"scripts/test/fleet-signoff.test.ts",
	"scripts/test/github-pr-target.test.ts",
	"scripts/test/github-status-permission.test.ts",
	"scripts/test/github-merge-group.test.ts",
	"scripts/test/local-merge-group.test.ts",
];

const SIGNED_LOCAL_RUN_GUARDED = new Set([
	".github/workflows/hobo-ci.yml",
	".github/workflows/release-hobo.yml",
	".hobo/ci-attestors.json",
	"scripts/ci/attested-jobs.json",
	"scripts/ci/attested-jobs.mts",
	"scripts/ci/attestation.mts",
	"scripts/ci/verify-attestation.mts",
	"scripts/ci/local-attest.mts",
	"scripts/ci/fleet-signoff.mts",
	"scripts/ci/github-pr-target.mts",
	"scripts/ci/github-target.mts",
	"scripts/ci/github-status-permission.mts",
	"scripts/ci/github-merge-group.mts",
	"scripts/ci/route-runner.mts",
	"scripts/ci/runner-routing.mts",
	"scripts/ci/pool-routing.mts",
	"scripts/lib/workflow-job-steps.mts",
	"scripts/checks/lint-actions.ts",
	...SIGNED_LOCAL_RUN_TESTS,
]);

export const RUNNER_SPEND_TESTS = [
	"scripts/test/runner-integrations-enabled.test.ts",
	"scripts/test/pr-batch-route.test.ts",
	"scripts/test/route-runner.test.ts",
];

const RUNNER_SPEND_GUARDED = new Set([
	".hobo/ci.json",
	"scripts/ci/route-runner.mts",
	"scripts/ci/runner-routing.mts",
	"scripts/ci/pool-routing.mts",
	...RUNNER_SPEND_TESTS,
]);

/** Whether a changed file is one the signed-local-run guards protect. */
function guardsSignedLocalRuns(file: string): boolean {
	return (
		SIGNED_LOCAL_RUN_GUARDED.has(file) ||
		file.startsWith(".github/actions/route-runner/")
	);
}

export function selectRelevantChecks(
	options: RelevantCheckPolicyOptions,
): RelevantCheckPolicy {
	const files = options.files.map((file) => file.replaceAll("\\", "/"));
	const workspaceTestFiles = (options.workspaceTestFiles ?? options.files).map(
		(file) => file.replaceAll("\\", "/"),
	);
	const staged = Boolean(options.staged);
	const includeBuild = Boolean(options.includeBuild);
	const includeBroadSweeps = Boolean(options.includeBroadSweeps || options.all);
	const workspacePackageExists =
		options.workspacePackageExists ?? defaultWorkspacePackageExists;
	const releaseIntegrationTestFiles =
		options.releaseIntegrationTestFiles ?? defaultReleaseIntegrationTestFiles;
	const importsTsAutocode =
		options.importsTsAutocode ?? defaultImportsTsAutocode;

	const workspaces = [
		...new Set(
			workspaceTestFiles
				.filter(workspaceTestRelevant)
				.map(workspaceFor)
				.filter((value): value is string => Boolean(value)),
		),
	].filter(workspacePackageExists);
	const touched = (prefixes: string[]) =>
		files.some((file) =>
			prefixes.some(
				(prefix) => file === prefix || file.startsWith(`${prefix}/`),
			),
		);
	const touchedAny = (patterns: RegExp[]) =>
		files.some((file) => patterns.some((pattern) => pattern.test(file)));

	const automationChanged =
		touched([
			"scripts",
			".githooks",
			".github",
			".codex",
			".cursor",
			".claude",
			".agents",
		]) ||
		touchedAny([
			/^package\.json$/u,
			/^pnpm-lock\.yaml$/u,
			/^pnpm-workspace\.yaml$/u,
			/^turbo\.json$/u,
		]);
	const rootConfigChanged = touchedAny([
		/^package\.json$/u,
		/^pnpm-lock\.yaml$/u,
		/^pnpm-workspace\.yaml$/u,
		/^turbo\.json$/u,
		/^tsconfig.*\.json$/u,
	]);
	const konsistentConfigChanged = touchedAny([/^konsistent\.json$/u]);
	const sourceChanged = touched([
		"src",
		"contracts",
		"test",
		"tests",
		"packages",
		"apps",
		"tools",
		"examples",
	]);
	const docsChanged =
		touched(["docs"]) ||
		touchedAny([
			/^README\.md$/u,
			/^CONTRIBUTING\.md$/u,
			/^AGENTS\.md$/u,
			/^CLAUDE\.md$/u,
		]);
	const workspaceSchemaChanged = files.some(
		(file) => /\.(?:proto|cue)$/u.test(file) && Boolean(workspaceFor(file)),
	);
	const rootSchemaChanged =
		touched(["contracts"]) ||
		touchedAny([/(^|\/)_generated\//u, /(^|\/)buf(\.gen)?\.yaml$/u]) ||
		files.some((file) => /\.(?:proto|cue)$/u.test(file) && !workspaceFor(file));
	const schemaChanged = rootSchemaChanged || workspaceSchemaChanged;
	const pactChanged = touchedAny([/(^|\/)pacts\//u, /\.pact\.json$/u]);
	const rootPactChanged = files.some(
		(file) =>
			(/(^|\/)pacts\//u.test(file) || file.endsWith(".pact.json")) &&
			!workspaceFor(file),
	);
	const uiChanged =
		touched(["apps/web", "packages/ui", "apps/site"]) ||
		touchedAny([
			/\.(tsx|jsx|css|astro)$/u,
			/^scripts\/checks\/visual-tokens\.mts$/u,
		]);
	const uiDiscoveryManifestChanged = touchedAny([
		/^(?:packages|examples|apps)\/.+\/package\.json$/u,
	]);
	const visualTokensChanged =
		touchedAny([
			/^scripts\/checks\/(?:visual-tokens\.mts|visual-token-contract\.json)$/u,
			/^test\/visual-tokens\.test\.ts$/u,
			/^turbo\.json$/u,
			/^packages\/ui\/connect\/(?:src\/client\/styles\.css|test\/connect-ui-design-lint\.test\.ts)$/u,
			/^packages\/core\/mcp\/(?:src\/secret-capture\/html\.ts|test\/secret-capture-design-lint\.test\.ts)$/u,
			/^packages\/observability\/status-page\/(?:src\/tokens\.ts|test\/status-page-design-lint\.test\.ts)$/u,
			/(?:^|\/)(?:palette|visual-tokens?|themes?)(?:\.[^/]+)?$/u,
			/(?:^|\/)DESIGN\.md$/u,
			/^apps\/site\/(src\/styles|src\/components|src\/layouts)\//u,
		]) ||
		uiChanged ||
		uiDiscoveryManifestChanged;
	const behaviorChanged =
		touched(["tests/behavior"]) ||
		// Catalog starter trees may ship Gherkin fixtures; they are not the
		// repository behavior lane.
		files.some(
			(file) =>
				!/(^|\/)\.optimizexp\/features\//u.test(file) &&
				!/(^|\/)packages\/core\/patterns\/patterns\//u.test(file) &&
				[
					/(^|\/)features\//u,
					/\.feature$/u,
					/^test\/features\/cucumber\.ya?ml$/u,
					/playwright\.behavior\.config\./u,
				].some((pattern) => pattern.test(file)),
		);
	const visualChanged =
		touched(["tests/visual", "storybook"]) ||
		touchedAny([/playwright\.visual\.config\./u, /\.stories\./u]);
	const agentEvalChanged =
		touched(["evals"]) ||
		touchedAny([
			/(^|\/)(prompts?|agent-evals?)(\/|$)/iu,
			/\.(?:prompt|eval)\.(?:ts|md|json)$/iu,
		]);
	const optimizexpChanged = touchedAny([
		/(^|\/)\.optimizexp(\/|$)/u,
		/^\.(agents|claude)\/skills\/optimizexp(\/|$)/u,
		/^\.(agents|claude)\/skills\/sdlc(\/|$)/u,
		/^scripts\/checks\/optimizexp\.mts$/u,
	]);

	const checks: Check[] = [];
	checks.push({
		command: "pnpm",
		args: [
			"run",
			"source:guard",
			"--",
			staged ? "--staged" : `--base=${options.base}`,
		],
		reason: "new code and documents must follow the common repository rules",
	});
	checks.push({
		command: "pnpm",
		args: [
			"run",
			"secrets:guard",
			"--",
			staged ? "--staged" : `--base=${options.base}`,
		],
		reason:
			"agents never store secrets or read credentials from the environment",
	});

	if (rootConfigChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "install:check"],
			reason: "package manager or root task graph changed",
			serial: true,
		});
	}

	if (sourceChanged || automationChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "case:check"],
			reason: "Windows case-collision preflight for tracked paths",
		});
		checks.push({
			command: "pnpm",
			args: [
				"run",
				staged ? "architecture:guard:staged" : "architecture:guard",
				"--",
				`--base=${options.base}`,
			],
			reason: "architecture-sensitive source or automation changed",
		});
		if (!options.formatCoveredExternally)
			checks.push({
				command: "pnpm",
				args: ["run", "lint:code"],
				reason:
					"Biome code formatting is enforced for source or automation changes",
			});
	}

	const slopLintChanged =
		sourceChanged ||
		automationChanged ||
		touchedAny([/^oxlint\.config\.ts$/u, /^tools\/oxlint\//u]);
	if (slopLintChanged) {
		checks.push({
			command: "pnpm",
			args: [
				"run",
				"lint:slop:changed",
				"--",
				staged ? "--staged" : `--base=${options.base}`,
			],
			reason:
				"anti-slop Oxlint rules enforced on changed TS/JS files (warnings denied); pre-existing backlog stays out of scope",
		});
	}

	const domainModelChanged = touchedAny([
		/^packages\/(?:economics\/backend-routing|economics\/broker|cd\/core|ci\/core|providers\/ci\/gh-actions|economics\/dispatcher|core\/stations)\/src\/domain\//u,
		/^packages\/(?:economics\/backend-routing|economics\/broker|cd\/core|ci\/core|providers\/ci\/gh-actions|economics\/dispatcher|core\/stations)\/test\/.*-domain\.test\.ts$/u,
		/^scripts\/checks\/domain-boundaries\.mts$/u,
	]);
	if (domainModelChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "lint:domain-boundaries"],
			reason:
				"Alchemy Domain packages changed; verify no raw I/O in domain, secret-shaped fields, Domain.verify, and Story BDD coverage",
		});
	}

	const effectAlchemyChanged =
		files.some(
			(file) =>
				PACKAGE_TYPESCRIPT.test(file) &&
				/^packages\/(?:economics\/backend-routing|economics\/broker|cd\/core|ci\/core|providers\/ci\/gh-actions|economics\/dispatcher|core\/stations)\//u.test(
					file,
				),
		) ||
		touchedAny([
			/^scripts\/checks\/effect-tsgo\.mts$/u,
			/^tsconfig\.base\.json$/u,
			/^tsconfig\.json$/u,
		]);
	if (effectAlchemyChanged) {
		checks.push({
			command: "pnpm",
			args: [
				"run",
				"typecheck:effect",
				"--",
				staged ? "--staged" : `--base=${options.base}`,
			],
			reason:
				"Effect/Alchemy workspace paths changed; run @effect/tsgo on impacted packages",
		});
	}

	const relayChecksChanged = touchedAny([
		/^packages\/providers\/ci\/gh-actions\/src\/relay-checks\//u,
		/^packages\/providers\/ci\/gh-actions\/test\/relay-checks\.test\.ts$/u,
	]);
	if (relayChecksChanged) {
		checks.push({
			command: "pnpm",
			args: [
				"--filter",
				"@hobo/ci-gh-actions",
				"exec",
				"vitest",
				"run",
				"test/relay-checks.test.ts",
			],
			reason:
				"GH relay lint/check tooling changed; run the relay-checks unit lane",
		});
	}

	const shellChanged =
		automationChanged ||
		files.some((file) => file.endsWith(".sh") || file.endsWith(".bash"));
	if (shellChanged) {
		checks.push({
			command: "pnpm",
			args: [
				"run",
				"lint:shell:changed",
				"--",
				staged ? "--staged" : `--base=${options.base}`,
			],
			reason: "changed shell scripts must pass bash -n and shellcheck in CI",
		});
	}

	const oracleGovernedChanged = touchedAny([
		/^packages\/(?:ci\/core|core\/commands|core\/control-plane|economics\/broker|economics\/dispatcher)\/(?:src|test)\//u,
		/^eslint\.oracle\.config\.mjs$/u,
	]);
	if (oracleGovernedChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "lint:oracles"],
			reason:
				"oracle-governed package or oracle lint config changed; run lint:oracles",
		});
	}

	const tlaSpecsChanged = touchedAny([
		/^specs\//u,
		/^packages\/.*\/model\//u,
		/^scripts\/checks\/(?:specs-drift|run-tla-suite)\.mts$/u,
		/^scripts\/lib\/tla-model-runner\.mts$/u,
	]);
	if (tlaSpecsChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "specs:drift"],
			reason: "TLA+ specs manifest or model runner changed; verify specs drift",
		});
	}

	if (sourceChanged || automationChanged || konsistentConfigChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "konsistent"],
			reason:
				"structural package conventions (konsistent.json) are enforced when packages, automation, or the convention config change",
		});
	}

	if (rootSchemaChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "test:schema"],
			reason:
				"root protobuf/CUE/schema changed; run repository schema compatibility lane",
		});
		if (includeBroadSweeps) {
			checks.push({
				command: "pnpm",
				args: ["run", "test:contract:consumer"],
				reason:
					"final/all root schema validation can affect consumer contracts",
			});
			checks.push({
				command: "pnpm",
				args: ["run", "test:contract:provider"],
				reason:
					"final/all root schema validation can affect provider verification",
			});
		}
	} else if (rootPactChanged && includeBroadSweeps) {
		checks.push({
			command: "pnpm",
			args: ["run", "test:contract:consumer"],
			reason: "final/all root Pact validation can affect consumer contracts",
		});
		checks.push({
			command: "pnpm",
			args: ["run", "test:contract:provider"],
			reason: "final/all root Pact validation can affect provider verification",
		});
	}

	const narrowWorkspaceTests = workspaces.flatMap((workspace) => {
		if (!staged) return [];
		const relevantFiles = workspaceTestFiles.filter(
			(file) => workspaceTestRelevant(file) && workspaceFor(file) === workspace,
		);
		const testFiles = relevantFiles.filter((file) =>
			file.startsWith(`${workspace}/test/`),
		);
		const vitestPaths = testFiles
			.filter((file) => /\.(?:test|spec)\./u.test(file))
			.map((file) => file.slice(`${workspace}/`.length));
		const requiresFullWorkspaceTest =
			relevantFiles.length !== testFiles.length ||
			testFiles.includes(`${workspace}/test/subprocess-teardown.ts`) ||
			files.some((file) => file.startsWith(`${workspace}/vitest.config.`)) ||
			(testFiles.length > 0 && vitestPaths.length === 0);
		if (requiresFullWorkspaceTest) return [];
		const testInfo = defaultWorkspaceTestInfo(workspace);
		if (!testInfo?.narrow) return [];
		return [{ workspace, packageName: testInfo.name, vitestPaths }];
	});
	const narrowWorkspaces = new Set(
		narrowWorkspaceTests.map(({ workspace }) => workspace),
	);

	if (workspaces.length > 0 && !options.workspaceTestsCoveredExternally) {
		const turboWorkspaces = workspaces.filter(
			(workspace) => !narrowWorkspaces.has(workspace),
		);
		if (turboWorkspaces.length > 0) {
			checks.push({
				command: "pnpm",
				args: [
					"exec",
					"turbo",
					"run",
					"test",
					...turboWorkspaces.map((workspace) => `--filter=./${workspace}`),
					"--continue",
					"--output-logs=new-only",
					turboConcurrencyArg(),
				],
				reason: `workspace tests for ${turboWorkspaces.length} changed package(s) via Turbo; strict env passes HOBO_* and NODE_OPTIONS; warm runs replay from cache`,
			});
		}
	}

	if (
		narrowWorkspaceTests.length > 0 &&
		!options.workspaceTestsCoveredExternally
	) {
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"build",
				...narrowWorkspaceTests.map(
					({ workspace }) => `--filter=./${workspace}`,
				),
				"--output-logs=new-only",
				turboConcurrencyArg(),
			],
			reason:
				"build each narrow-test workspace and its dependencies before running its selected tests",
			serial: true,
		});
	}

	for (const {
		workspace,
		packageName,
		vitestPaths,
	} of options.workspaceTestsCoveredExternally ? [] : narrowWorkspaceTests) {
		const releaseOwned = new Set(releaseIntegrationTestFiles(workspace));
		const defaultPaths = vitestPaths.filter((file) => !releaseOwned.has(file));
		const releasePaths = vitestPaths.filter((file) => releaseOwned.has(file));
		if (defaultPaths.length > 0)
			checks.push({
				command: "pnpm",
				args: [
					"--filter",
					packageName,
					"exec",
					"vitest",
					"run",
					...defaultPaths,
				],
				reason: `staged changes are test-only; run ${defaultPaths.length} changed test file(s) directly`,
			});
		if (releasePaths.length > 0)
			checks.push({
				command: "pnpm",
				args: [
					"--filter",
					packageName,
					"exec",
					"vitest",
					"run",
					"--config",
					RELEASE_INTEGRATION_CONFIG,
					...releasePaths,
				],
				reason: `staged changes are test-only; run ${releasePaths.length} changed release-integration test file(s) under their own config`,
			});
	}

	if (workspaces.includes("apps/site")) {
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"typecheck",
				"--filter=./apps/site",
				"--output-logs=new-only",
				turboConcurrencyArg(),
			],
			reason: "site browser code must stay type-clean",
		});
	}

	if (files.some((file) => /^\.(claude|agents)\/skills\//u.test(file))) {
		checks.push({
			command: "pnpm",
			args: ["run", "skills:mirror-check"],
			reason:
				"repo-local skill mirrors must stay byte-identical across .claude and .agents",
		});
	}

	const agentPluginBundleInputs = files.some(
		(file) =>
			/^apps\/agent-plugin\/(bin|fixtures|src)\//u.test(file) ||
			file.startsWith("apps/cli/src/") ||
			file.startsWith("apps/ci/src/") ||
			file === "scripts/agent/build-plugin.mts",
	);
	if (agentPluginBundleInputs && !narrowWorkspaces.has("apps/cli")) {
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"build",
				"--filter=./apps/cli",
				"--output-logs=new-only",
				turboConcurrencyArg(),
			],
			reason:
				"build @hobo/cli and its dependencies before bundling the plugin's MCP server",
			serial: true,
		});
	}
	if (agentPluginBundleInputs) {
		checks.push({
			command: "pnpm",
			args: [
				"--filter",
				"@hobo/cli",
				"exec",
				"vitest",
				"run",
				"test/agent-plugin-bundle.test.ts",
			],
			reason:
				"the portable MCP bundle must build and answer initialize/tools/list when its inputs change",
			serial: true,
		});
	}
	const agentPluginChanged = files.some(
		(file) =>
			file.startsWith("apps/agent-plugin/") ||
			file === "scripts/agent/check-plugin.ts" ||
			file === "scripts/lib/nbgv-release-version.mts" ||
			file === "scripts/agent/build-plugin.mts" ||
			file === "scripts/test/check-agent-plugin.test.ts" ||
			file.startsWith("tools/agent-skills/") ||
			file.startsWith("apps/ci/") ||
			file.startsWith("apps/cli/src/") ||
			file === "apps/cli/test/agent-plugin-bundle.test.ts" ||
			file.startsWith("tools/agent-plugins/schemas/") ||
			file === "docs/development/agent-tooling.md" ||
			file === "version.json" ||
			file.startsWith(".agents/skills/hobo-setup/") ||
			file.startsWith(".agents/skills/hobo-deploy/"),
	);
	if (agentPluginChanged && !options.pluginCheckCoveredExternally) {
		checks.push({
			command: "pnpm",
			args: ["run", "agent-plugin:check"],
			reason:
				"the apps/agent-plugin manifest, MCP wiring, synced skills, agent-tooling extract, and release-train version pin must satisfy Agent Plugins 1.0.0",
			serial: agentPluginBundleInputs,
		});
	}

	if (
		files.some(
			(file) =>
				/^(?:tools\/oxlint\/anti-slop|\.(?:claude|agents)\/skills\/install-anti-slop\/assets\/anti-slop)\//u.test(
					file,
				) || file === "scripts/test/anti-slop-vendor.test.ts",
		)
	) {
		checks.push({
			command: "node",
			args: [
				"--import",
				"tsx",
				"--test",
				"scripts/test/anti-slop-vendor.test.ts",
			],
			reason:
				"vendored anti-slop copies must match their SHA-256 manifests and each other (ADR-0173)",
		});
	}

	if (
		files.some(
			(file) =>
				file === "scripts/ci/betterleaks-main-scan.mts" ||
				file === "scripts/test/betterleaks-main-scan.test.ts" ||
				file === ".github/workflows/hobo-ci.yml",
		)
	) {
		checks.push({
			command: "node",
			args: [
				"--import",
				"tsx",
				"--test",
				"scripts/test/betterleaks-main-scan.test.ts",
			],
			reason:
				"blobless main-gate betterleaks must write an exit file and bound the wait (finding 75)",
		});
	}

	if (files.some((file) => RUNNER_SPEND_GUARDED.has(file))) {
		checks.push({
			command: "node",
			args: ["--import", "tsx", "--test", ...RUNNER_SPEND_TESTS],
			reason:
				"every committed runner provider integration stays enabled, and routing spends only prepaid capacity in capacity order",
		});
	}

	// The guards on signed local runs must run on the changes they guard: the
	// workflows that skip jobs for one, the verifier, the trusted keys, the
	// description a local run executes, and the lint that pins all of it.
	if (files.some(guardsSignedLocalRuns)) {
		checks.push({
			command: "node",
			args: ["--import", "tsx", "--test", ...SIGNED_LOCAL_RUN_TESTS],
			reason:
				"signed local runs: the verifier, the trusted keys, the gate's decision table and the job conditions must hold",
		});
		checks.push({
			command: "pnpm",
			args: ["run", "actions:lint"],
			reason:
				"signed local runs: only a covered job may be skipped for one, and a gate must read the route job's result",
		});
	}

	if (
		files.some(
			(file) =>
				file === "scripts/lib/read-stdin.mts" ||
				file === "scripts/test/read-stdin.test.ts" ||
				file === "scripts/test/job-scope.test.ts" ||
				file === "scripts/ci/job-scope.mts" ||
				file === "scripts/ci/state-machine-scope.mts" ||
				file === "scripts/ci/dependent-tests.mts" ||
				file === "scripts/ci/impact-classifier.mts",
		)
	) {
		checks.push({
			command: "node",
			args: [
				"--import",
				"tsx",
				"--test",
				"scripts/test/read-stdin.test.ts",
				"scripts/test/job-scope.test.ts",
			],
			reason:
				"changed-path stdin readers must keep surviving a late writer on a non-blocking pipe (EAGAIN)",
		});
	}

	if (
		files.some(
			(file) =>
				file === "scripts/ci/state-machine-scope.mts" ||
				file === "scripts/test/state-machine-scope.test.ts" ||
				file === "scripts/ci/job-scope.mts" ||
				file === "scripts/ci/affected-lanes.mts" ||
				file === "scripts/checks/all-state-machines.sh" ||
				file === "scripts/checks/state-machine.sh" ||
				file.startsWith(".agents/skills/verify-"),
		)
	) {
		checks.push({
			command: "node",
			args: [
				"--import",
				"tsx",
				"--test",
				"scripts/test/state-machine-scope.test.ts",
			],
			reason:
				"the PR impact plan skips state-machine verification only when no changed path reaches the verification skills",
		});
	}

	if (
		files.some(
			(file) =>
				file === "scripts/checks/all-state-machines.sh" ||
				file === "scripts/test/verify-all-state-machines.test.ts",
		)
	) {
		checks.push({
			command: "node",
			args: [
				"--import",
				"tsx",
				"--test",
				"scripts/test/verify-all-state-machines.test.ts",
			],
			reason:
				"the aggregate state-machine verifier must keep its selection, shards and bounded parallel jobs",
		});
	}

	if (
		files.some(
			(file) =>
				file === "external/ts-autocode" ||
				file === "pnpm-workspace.yaml" ||
				file === "tools/pins/siblings.json" ||
				file === "scripts/test/ts-autocode-consumer-surface.test.ts" ||
				file === "scripts/test/ts-autocode-grounding-drift.test.ts" ||
				GROUNDING_DRIFT_INPUTS.has(file) ||
				(PACKAGE_TYPESCRIPT.test(file) && importsTsAutocode(file)),
		)
	) {
		checks.push({
			command: "node",
			args: [
				"--import",
				"tsx",
				"--test",
				"scripts/test/ts-autocode-consumer-surface.test.ts",
				"scripts/test/ts-autocode-grounding-drift.test.ts",
			],
			reason:
				"every name HoBo imports from ts-autocode must still be exported at the pinned commit, and the grounding fields @hobo/runtime-core registers must still be checked against it (ADR-0128)",
		});
	}

	if (uiChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "test:dom"],
			reason: "UI rendered-state lane for component/browser-surface changes",
		});
		checks.push({
			command: "pnpm",
			args: ["run", "test:component"],
			reason: "component behavior lane uses mocked service boundaries",
		});
	}

	const parityChanged = touchedAny([
		/^test\/features\/ci-parity\//u,
		/^docs\/ci\/parity-scorecard\.md$/u,
		/^scripts\/ci\/parity-scorecard\.mts$/u,
		/^packages\/ci\/core\/(src|test\/support)\//u,
		/^packages\/providers\/ci\/gh-actions\/(src|test\/support)\//u,
		/^apps\/ci-dashboard\/(src|test\/support)\//u,
		/^apps\/cli\/(src\/ci-|test\/support\/ci-)/u,
	]);
	if (behaviorChanged || parityChanged) {
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"build",
				// features/steps/**/*.ts loads on every run and imports these
				// packages from source; their dependencies resolve through dist/.
				"--filter=@hobo/testing-conformance^...",
				"--filter=@hobo/example-cd-conformance-kit^...",
				"--filter=@hobo/cli^...",
				"--filter=@hobo/ci-gh-actions^...",
				"--filter=@hobo/ci-dashboard^...",
				"--filter=@hobo/fleet-authority...",
				"--output-logs=new-only",
				"--concurrency=100%",
			],
			reason:
				"behavior steps import their workspace dependencies from dist, which a scoped run has not built",
			serial: true,
		});
	}
	if (behaviorChanged)
		checks.push({
			command: "pnpm",
			args: ["run", "test:behavior"],
			reason: "browser-driven behavior specs; never full-stack E2E",
		});
	if (parityChanged)
		checks.push({
			command: "pnpm",
			args: ["run", "ci:parity-scorecard:check"],
			reason:
				"the parity scorecard is generated from the parity scenarios and must not go stale",
		});
	if (visualChanged)
		checks.push({
			command: "pnpm",
			args: ["run", "test:visual"],
			reason: "visual/story state changed",
		});
	const propertyOracleChanged = touchedAny([
		/^packages\/core\/bindles\/src\/manifest\//u,
		/^packages\/ui\/control-api\/src\//u,
	]);
	if (propertyOracleChanged && !workspaces.includes("tools/fuzz")) {
		checks.push({
			command: "pnpm",
			args: ["run", "test:property"],
			reason:
				"Bindle canonicalization or control-api surface changed; run bounded fast-check oracles",
		});
	}
	if (agentEvalChanged)
		checks.push({
			command: "pnpm",
			args: ["run", "eval:agent:mock"],
			reason: "agent workflow/eval changed; live evals are manual only",
		});

	const openSaasVitestInputs = (file: string) => {
		const normalized = file.replaceAll("\\", "/");
		return (
			normalized.startsWith("examples/wasp-opensaas/app/src/") ||
			normalized.startsWith("examples/wasp-opensaas/app/test/") ||
			normalized.startsWith("examples/wasp-opensaas/app/scripts/") ||
			normalized === "examples/wasp-opensaas/app/package.json" ||
			normalized === "examples/wasp-opensaas/app/vitest.config.ts"
		);
	};
	if (files.some(openSaasVitestInputs)) {
		checks.push({
			command: "npm",
			args: ["--prefix", "examples/wasp-opensaas/app", "run", "ci:test:unit"],
			reason:
				"Open SaaS example app source/tests changed; npm ci:test:unit lane (not a pnpm workspace)",
		});
	}

	if (touched(["scripts", "test", "tests"]) || rootConfigChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "test:root"],
			reason: "root scripts/tests changed",
		});
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"typecheck:root",
				"--output-logs=new-only",
				turboConcurrencyArg(),
			],
			reason:
				"root scripts/tests must stay type-clean (turbo builds workspace deps first)",
		});
	}

	// Every test under scripts/test (finding 0144). A staged commit leaves it
	// to the pull request, and CI runs it in the required job scripts-tests.
	if (
		touched(["scripts", "test", ".github"]) &&
		!staged &&
		!options.workspaceTestsCoveredExternally
	) {
		checks.push({
			command: "pnpm",
			args: ["run", "test:scripts"],
			reason:
				"scripts, root tests or workflows changed; the scripts lane gates pull requests",
		});
	}

	if (automationChanged || sourceChanged) {
		checks.push({
			command: "pnpm",
			args: staged
				? ["run", "standards:check", "--", "--staged", `--base=${options.base}`]
				: ["run", "standards:check", "--", `--base=${options.base}`],
			reason: "technical standards evidence may need refreshing",
		});
	}

	// Any manifest or lockfile edit can change outbound licence metadata or
	// pull in a dependency whose licence is not on the allowlist.
	if (
		rootConfigChanged ||
		touchedAny([
			/^(packages|examples|site)\/.*package\.json$/u,
			/^(packages|examples)\/.*\/LICENSE$/u,
		])
	) {
		checks.push({
			command: "pnpm",
			args: ["run", "licenses:check"],
			reason:
				"package manifests or dependencies changed; licence metadata must stay compliant",
		});
	}

	if (docsChanged || automationChanged) {
		checks.push({
			command: "pnpm",
			args: [
				"run",
				staged ? "lint:docs:staged" : "lint:docs:changed",
				"--",
				`--base=${options.base}`,
			],
			reason: "markdown docs linters may be affected",
		});
		checks.push({
			command: "pnpm",
			args: ["run", "docs:coverage"],
			reason: "documentation coverage may be affected",
		});
		checks.push({
			command: "pnpm",
			args: ["run", "plans:guard"],
			reason: "plans are working documents and are never committed",
		});
	}

	if (visualTokensChanged || automationChanged) {
		checks.push({
			command: "pnpm",
			args: ["run", "design:lint"],
			reason:
				"UI changes must preserve the implemented palette contrast requirements",
		});
	}

	if (sourceChanged || automationChanged) {
		checks.push({
			command: "pnpm",
			args: staged
				? ["run", "docs:freshness:staged"]
				: ["run", "docs:freshness", "--", `--base=${options.base}`],
			reason: "docs freshness gate for code/config changes",
		});
	}
	if (optimizexpChanged)
		checks.push({
			command: "pnpm",
			args: ["run", "optimizexp:check"],
			reason:
				"OptimizeXP personas/features/bus or its gate changed; drift-protection lane",
		});
	if (includeBuild) {
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"build",
				"typecheck",
				"test",
				"--filter=[HEAD^...HEAD]",
				turboConcurrencyArg(),
			],
			reason: "explicit build-impact check requested",
		});
		checks.push({
			command: "pnpm",
			args: ["run", "lint:all", "--", "--engine=biome", "--base=HEAD^"],
			reason:
				"Biome check on the build-impact commit, served from the per-file lint cache",
		});
		checks.push({
			command: "pnpm",
			args: [
				"exec",
				"turbo",
				"run",
				"lint",
				"--filter={./examples/*}[HEAD^...HEAD]",
				turboConcurrencyArg(),
			],
			reason:
				"examples keep their own lint scripts (ESLint in convex-swaghaus), outside the root Biome scope",
		});
	}

	const scopes = [
		schemaChanged && "schema",
		pactChanged && "contract",
		uiChanged && "ui",
		visualTokensChanged && "visual-tokens",
		behaviorChanged && "behavior",
		visualChanged && "visual",
		agentEvalChanged && "agent-eval",
		optimizexpChanged && "optimizexp",
		docsChanged && "docs",
		automationChanged && "automation",
	].filter((scope): scope is string => Boolean(scope));

	return { checks, scopes, workspaces };
}
