import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { workloadOidcOf } from "../../apps/ci/src/prepare.ts";
import { agentPluginCiActive } from "./check-plugin.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const pluginRoot = path.join(repoRoot, "apps", "agent-plugin");
const entry = path.join(repoRoot, "apps/cli/src/bin/hobo-mcp.ts");
const fixturesSource = path.join(repoRoot, "apps/cli/fixtures/deploy");
const buildLockPath = path.join(pluginRoot, ".agent-plugin-build.lock");
const nonPublishingMarker = ".agent-plugin-nonpublishing.json";

async function withBuildLock(run: () => Promise<void>): Promise<void> {
	const deadline = Date.now() + 600_000;
	while (Date.now() < deadline) {
		try {
			const fd = openSync(buildLockPath, "wx");
			writeFileSync(fd, String(process.pid));
			closeSync(fd);
			try {
				await run();
			} finally {
				unlinkSync(buildLockPath);
			}
			return;
		} catch (error) {
			const lockHeld =
				error instanceof Error && "code" in error && error.code === "EEXIST";
			if (!lockHeld) throw error;
			let ownerAlive = false;
			try {
				const owner = Number(readFileSync(buildLockPath, "utf8").trim());
				if (Number.isInteger(owner) && owner > 0) {
					process.kill(owner, 0);
					ownerAlive = true;
				}
			} catch {}
			if (!ownerAlive) {
				rmSync(buildLockPath, { force: true });
				continue;
			}
			await delay(100);
		}
	}
	console.error(
		"agent-plugin:build: timed out waiting for another agent-plugin:build",
	);
	process.exitCode = 1;
}

type EsbuildPluginData = {
	readonly deduped?: boolean;
};

type EsbuildResolveArgs = {
	readonly path: string;
	readonly kind: string;
	readonly resolveDir: string;
	readonly pluginData?: EsbuildPluginData;
};

type EsbuildLoadArgs = {
	readonly path: string;
};

type EsbuildLoadResult = {
	readonly contents: string;
	readonly loader: "js" | "ts";
};

type EsbuildResolvedPath = {
	readonly path: string;
	readonly external: boolean;
	readonly sideEffects: boolean;
	readonly namespace: string;
	readonly suffix: string;
};

type EsbuildResolveResult = EsbuildResolvedPath & {
	readonly errors: readonly { readonly text?: string }[];
};

type EsbuildPluginBuild = {
	resolve: (
		path: string,
		options?: {
			readonly resolveDir?: string;
			readonly kind?: string;
			readonly pluginData?: EsbuildPluginData;
		},
	) => Promise<EsbuildResolveResult>;
	onResolve: (
		options: { readonly filter: RegExp },
		callback: (
			args: EsbuildResolveArgs,
		) =>
			| Promise<EsbuildResolvedPath | undefined>
			| EsbuildResolvedPath
			| undefined,
	) => void;
	onLoad: (
		options: { readonly filter: RegExp },
		callback: (
			args: EsbuildLoadArgs,
		) => Promise<EsbuildLoadResult | undefined> | EsbuildLoadResult | undefined,
	) => void;
};

type EsbuildPlugin = {
	readonly name: string;
	readonly setup: (build: EsbuildPluginBuild) => void;
};

type EsbuildBuildOptions = {
	entryPoints: readonly string[];
	bundle: boolean;
	platform: "node";
	format: "esm";
	target: string;
	outfile: string;
	allowOverwrite: boolean;
	minify: boolean;
	treeShaking: boolean;
	sourcemap: boolean;
	legalComments: "none";
	logLevel: "info";
	plugins?: readonly EsbuildPlugin[];
	alias: Readonly<Record<string, string>>;
	external: readonly string[];
	banner: { readonly js: string };
};

type EsbuildModule = {
	build: (
		options: EsbuildBuildOptions,
	) => Promise<{ readonly errors: readonly unknown[] }>;
};

const requireFromHoboPackage = createRequire(
	path.join(repoRoot, "apps/cli/package.json"),
);
const esbuild: EsbuildModule = requireFromHoboPackage("esbuild");

export function agentPluginLocalBuildAllowed(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.HOBO_AGENT_PLUGIN_LOCAL_BUILD === "1" && !agentPluginCiActive(env);
}

export function agentPluginBuildIsNonPublishing(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const eventName = env.GITHUB_EVENT_NAME?.trim();
	return eventName === "pull_request" || eventName === "merge_group";
}

export function agentPluginBuildAttestationIssue(
	env: NodeJS.ProcessEnv = process.env,
	headSha: string | undefined,
	checkedOutTreeMatchesEventCommit = false,
): string | undefined {
	if (agentPluginLocalBuildAllowed(env)) return undefined;
	if (!agentPluginCiActive(env)) {
		return "agent-plugin:build requires trusted CI or HOBO_AGENT_PLUGIN_LOCAL_BUILD=1 for an explicitly local build";
	}
	if (env.GITHUB_ACTIONS !== "true") {
		return "CI bundle builds require GitHub Actions";
	}
	const eventName = env.GITHUB_EVENT_NAME?.trim();
	const nonPublishing = agentPluginBuildIsNonPublishing(env);
	const nonPublishingRef =
		eventName === "pull_request"
			? /^refs\/pull\/[1-9][0-9]*\/(?:merge|head)$/u.test(
					env.GITHUB_REF?.trim() ?? "",
				)
			: eventName === "merge_group"
				? /^refs\/heads\/gh-readonly-queue\/.+\/pr-[1-9][0-9]*-[0-9a-f]{40}$/u.test(
						env.GITHUB_REF?.trim() ?? "",
					)
				: false;
	const runIdentity = [
		"GITHUB_RUN_ID",
		"GITHUB_RUN_ATTEMPT",
		"GITHUB_SHA",
		"GITHUB_SERVER_URL",
	] as const;
	const identityComplete = runIdentity.every(
		(name) => (env[name]?.trim() ?? "").length > 0,
	);
	if (
		env.GITHUB_REPOSITORY?.toLowerCase() !== "hobo-labs/hobo" ||
		env.GITHUB_SERVER_URL?.trim().replace(/\/$/u, "") !==
			"https://github.com" ||
		!identityComplete ||
		(nonPublishing
			? !nonPublishingRef
			: (eventName !== "push" &&
					eventName !== "schedule" &&
					eventName !== "workflow_dispatch") ||
				env.GITHUB_REF !== "refs/heads/main")
	) {
		return nonPublishing
			? "non-publishing PR bundle builds require the HoBo repository, the event's GitHub pull-request or merge-group ref, and complete run, attempt, commit, and server identity"
			: "CI bundle builds require non-publishing PR validation or the HoBo repository's trusted main ref with complete run, attempt, commit, and server identity";
	}
	const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
	if (!commitPattern.test(env.GITHUB_SHA?.trim() ?? "")) {
		return "GITHUB_SHA must be a full commit ID";
	}
	if (headSha === undefined || !commitPattern.test(headSha)) {
		return "could not resolve the checked-out HEAD commit";
	}
	if (
		headSha.toLowerCase() !== env.GITHUB_SHA?.trim().toLowerCase() &&
		!(nonPublishing && checkedOutTreeMatchesEventCommit)
	) {
		return "GITHUB_SHA does not match the checked-out commit";
	}
	if (nonPublishing) return undefined;
	if (env.GITHUB_JOB === "main-gate") return undefined;
	const workloadOidc = workloadOidcOf(env);
	const requestUrl = workloadOidc?.ACTIONS_ID_TOKEN_REQUEST_URL?.trim() ?? "";
	const requestToken =
		workloadOidc?.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim() ?? "";
	let oidcRequestUrlValid = false;
	if (requestUrl.length > 0) {
		try {
			const parsed = new URL(requestUrl);
			const hostname = parsed.hostname.toLowerCase();
			oidcRequestUrlValid =
				parsed.protocol === "https:" &&
				parsed.username === "" &&
				parsed.password === "" &&
				(hostname === "token.actions.githubusercontent.com" ||
					hostname.endsWith(".actions.githubusercontent.com"));
		} catch {
			oidcRequestUrlValid = false;
		}
	}
	const oidcRequestTokenValid =
		/^[A-Za-z0-9._-]{20,}$/u.test(requestToken) && !/\s/u.test(requestToken);
	const publishesProvenance =
		env.GITHUB_JOB === "agent-plugin-provenance" &&
		oidcRequestUrlValid &&
		oidcRequestTokenValid;
	if (!publishesProvenance) {
		return "trusted main bundle builds require the main-gate verification job or the isolated provenance job's OIDC capability";
	}
	return undefined;
}

function gitOutput(args: readonly string[]): string | undefined {
	const result = spawnSync("git", args, {
		cwd: repoRoot,
		encoding: "utf8",
	});
	return result.status === 0 ? (result.stdout?.trim() ?? "") : undefined;
}

function trustedBuildFromDirtyTree(): boolean {
	if (agentPluginLocalBuildAllowed()) return false;
	const status = gitOutput(["status", "--porcelain", "--untracked-files=all"]);
	return status === undefined || status.length > 0;
}

function removeStaleOutputs(
	targetPluginRoot: string,
	targetOutfile: string,
	targetFixtures: string,
): void {
	for (const stale of [
		path.join(targetPluginRoot, ".bundle-attestation.json"),
		path.join(targetPluginRoot, nonPublishingMarker),
		targetOutfile,
		targetFixtures,
	]) {
		rmSync(stale, { recursive: true, force: true });
		if (existsSync(stale)) {
			throw new Error(
				`agent-plugin:build: could not remove stale output ${path.relative(repoRoot, stale)}`,
			);
		}
	}
}

export async function buildAgentPlugin(
	targetPluginRoot = pluginRoot,
): Promise<void> {
	const targetOutdir = path.join(targetPluginRoot, "bin");
	const targetOutfile = path.join(targetOutdir, "hobo-mcp.mjs");
	const targetFixtures = path.join(targetPluginRoot, "fixtures/deploy");
	const headSha = gitOutput(["rev-parse", "HEAD"]);
	const eventSha = process.env.GITHUB_SHA?.trim().toLowerCase() ?? "";
	const headTreeSha =
		headSha !== undefined &&
		headSha.toLowerCase() !== eventSha &&
		/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(eventSha)
			? gitOutput(["rev-parse", "HEAD^{tree}"])
			: undefined;
	const checkedOutTreeMatchesEventCommit =
		headTreeSha !== undefined &&
		headTreeSha === gitOutput(["rev-parse", `${eventSha}^{tree}`]);
	const attestationIssue = agentPluginBuildAttestationIssue(
		process.env,
		headSha,
		checkedOutTreeMatchesEventCommit,
	);
	if (attestationIssue !== undefined) {
		console.error(`agent-plugin:build: ${attestationIssue}`);
		process.exitCode = 1;
		return;
	}
	if (trustedBuildFromDirtyTree()) {
		console.error(
			"agent-plugin:build: refuse to bundle a dirty tree in CI; commit or clean all tracked changes",
		);
		process.exitCode = 1;
		return;
	}
	const cliResolveDir = path.join(repoRoot, "apps/cli");
	const dedupeFallback = new Map<string, EsbuildResolvedPath>();
	const dedupeBundlePackages: EsbuildPlugin = {
		name: "dedupe-bundle-packages",
		setup(build) {
			build.onResolve(
				{
					filter:
						/^(zod|@bufbuild\/protobuf|alchemy|@better-auth\/core|effect|undici)(\/.*)?$/,
				},
				async (args) => {
					if (args.pluginData?.deduped === true) return undefined;
					const cached = dedupeFallback.get(args.path);
					if (cached !== undefined) return cached;
					const resolved = await build.resolve(args.path, {
						resolveDir: cliResolveDir,
						kind: args.kind,
						pluginData: { deduped: true },
					});
					if (resolved.errors.length === 0 && resolved.path !== "") {
						const result: EsbuildResolvedPath = {
							path: resolved.path,
							external: resolved.external,
							sideEffects: resolved.sideEffects,
							namespace: resolved.namespace,
							suffix: resolved.suffix,
						};
						dedupeFallback.set(args.path, result);
						return result;
					}
					const local = await build.resolve(args.path, {
						resolveDir: args.resolveDir,
						kind: args.kind,
						pluginData: { deduped: true },
					});
					if (local.errors.length === 0 && local.path !== "") {
						const result: EsbuildResolvedPath = {
							path: local.path,
							external: local.external,
							sideEffects: local.sideEffects,
							namespace: local.namespace,
							suffix: local.suffix,
						};
						dedupeFallback.set(args.path, result);
						return result;
					}
					return undefined;
				},
			);
		},
	};
	const markCueParserPure: EsbuildPlugin = {
		name: "mark-cue-parser-pure",
		setup(build) {
			build.onLoad({ filter: /_generated\/cue\/.*\/parse\.[jt]s$/ }, (args) => {
				const source = readFileSync(args.path, "utf8");
				if (!source.includes("cueParser(")) return undefined;
				return {
					contents: source.replaceAll("cueParser(", "/*#__PURE__*/ cueParser("),
					loader: args.path.endsWith(".ts") ? "ts" : "js",
				};
			});
		},
	};
	removeStaleOutputs(targetPluginRoot, targetOutfile, targetFixtures);
	mkdirSync(targetOutdir, { recursive: true });
	const result = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		outfile: targetOutfile,
		allowOverwrite: true,
		minify: true,
		treeShaking: true,
		sourcemap: false,
		legalComments: "none",
		logLevel: "info",
		plugins: [dedupeBundlePackages, markCueParserPure],
		alias: {
			"@bitwarden/sdk-napi": path.join(
				repoRoot,
				"apps/agent-plugin/src/bitwarden-sdk-napi.mts",
			),
			"@alchemy.run/sigil": path.join(
				repoRoot,
				"apps/agent-plugin/src/sigil-stub.mts",
			),
			"@alchemy.run/sigil/ansi": path.join(
				repoRoot,
				"apps/agent-plugin/src/sigil-stub.mts",
			),
			"@alchemy.run/sigil/capabilities": path.join(
				repoRoot,
				"apps/agent-plugin/src/sigil-stub.mts",
			),
			"@alchemy.run/sigil/terminal": path.join(
				repoRoot,
				"apps/agent-plugin/src/sigil-stub.mts",
			),
			"@alchemy.run/sigil/react": path.join(
				repoRoot,
				"apps/agent-plugin/src/sigil-stub.mts",
			),
			"@alchemy.run/sigil/jsx-runtime": path.join(
				repoRoot,
				"apps/agent-plugin/src/sigil-stub.mts",
			),
			"ts-autocode-training": path.join(
				repoRoot,
				"external/ts-autocode/packages/training/dist/source.js",
			),
		},
		external: [
			"typescript",
			"@effect/platform-bun/*",
			"react-devtools-core",
			"@hobo/ci-agent",
			"@hobo/ci-agent/*",
			"esbuild",
			"tsx",
			"tsx/*",
			"@pulumi/pulumi",
			"@pulumi/pulumi/*",
			"@earendil-works/pi-coding-agent",
		],
		banner: {
			js: 'import { createRequire as __hoboCreateRequire } from "node:module";const require = __hoboCreateRequire(import.meta.url);',
		},
	});
	if (result.errors.length > 0) {
		rmSync(targetOutfile, { force: true });
		process.exitCode = 1;
		return;
	}
	cpSync(fixturesSource, targetFixtures, { recursive: true });
	if (agentPluginBuildIsNonPublishing()) {
		const marker = {
			publishable: false,
			reason: process.env.GITHUB_EVENT_NAME?.trim(),
			runId: process.env.GITHUB_RUN_ID?.trim(),
			runAttempt: process.env.GITHUB_RUN_ATTEMPT?.trim(),
			commitSha: process.env.GITHUB_SHA?.trim(),
			digest: createHash("sha256")
				.update(readFileSync(targetOutfile))
				.digest("hex"),
		};
		writeFileSync(
			path.join(targetPluginRoot, nonPublishingMarker),
			`${JSON.stringify(marker, null, 2)}\n`,
			{ flag: "wx" },
		);
		console.error(
			"agent-plugin:build: untrusted PR bundle marked non-publishing; it must not be attested or shipped",
		);
	}
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	await withBuildLock(buildAgentPlugin);
}
