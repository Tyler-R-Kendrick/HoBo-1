import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
	affectedLanes,
	cliRootFileReader,
	mainGateScope,
} from "./affected-lanes.mts";
import { parseLane } from "./ci-lanes.mts";
import {
	isIntegrationTest,
	planDependentTests,
	readRepo,
} from "./dependent-tests.mts";
import {
	independentSettingsBase,
	parseLaneCheckpointName,
} from "./pr-fabric-reuse.mts";
import { type Git, runGit } from "./proven-tree.mts";

const CHECKPOINT_LANES = [
	"scripts-tests",
	"workspace-tests",
	"state-machine-verification",
	"release-integration",
] as const;
const POLICY = [
	".github/workflows/hobo-ci.yml",
	".github/actions",
	".hobo/ci.json",
	"scripts/ci",
	"scripts/lib/manual-verification-tests.mts",
];
const SHA = /^[0-9a-f]{40}$/u;

const providerOnly = new Set([
	".github/actions/provider-setup/action.yml",
	".github/actions/provider-cache/action.yml",
	"scripts/ci/provider-push.mts",
]);

function onlyPushCallers(git: Git, trusted: string): boolean {
	const callers = git([
		"grep",
		"-l",
		"-E",
		"provider-(setup|cache)|provider-push[.]mts",
		trusted,
		"--",
		".github/actions",
		".github/workflows",
	]);
	if (!callers) return false;
	const allowed = new Set([
		".github/actions/provider-setup/action.yml",
		".github/workflows/aws-emulator.yml",
		".github/workflows/cloudflare-container.yml",
		".github/workflows/cloudflare-workerd.yml",
	]);
	return callers
		.trimEnd()
		.split("\n")
		.every(
			(line) =>
				line.startsWith(`${trusted}:`) &&
				allowed.has(line.slice(trusted.length + 1)),
		);
}

export function checkpointPolicyMatches(
	git: Git,
	trusted: string,
	head: string,
): boolean {
	const diff = git([
		"diff",
		"--raw",
		"--no-renames",
		"--no-abbrev",
		"-z",
		trusted,
		head,
		"--",
		...POLICY,
	]);
	if (diff === undefined) return false;
	if (diff === "") return true;
	let pushOnly: boolean | undefined;
	const fields = diff.split("\0");
	if (fields.pop() !== "" || fields.length % 2 !== 0) return false;
	for (let i = 0; i < fields.length; i += 2) {
		const change = /^:(100644|100755) \1 [a-f0-9]{40} [a-f0-9]{40} M$/u.exec(
			fields[i] ?? "",
		);
		const path = fields[i + 1];
		if (!change) return false;
		if (path && providerOnly.has(path) && change[1] === "100644") {
			pushOnly ??= onlyPushCallers(git, trusted);
			if (!pushOnly) return false;
			continue;
		}
		if (path === "scripts/ci/README.md" && change[1] === "100644") continue;
		if (path !== "scripts/ci/lanes/pricing-models.sh" || change[1] !== "100755")
			return false;
		const lane = "scripts/ci/lanes/pricing-models.json";
		const spec = git(["show", `${trusted}:${lane}`]);
		if (!spec) return false;
		try {
			const { events } = parseLane(spec, lane);
			if (events.length !== 1 || events[0] !== "workflow_dispatch")
				return false;
		} catch {
			return false;
		}
	}
	return true;
}

type Result = Readonly<{ id: string; status: string }>;

export function shardCount(lane: string, planned: readonly string[]): number {
	const shards = planned.filter(
		(id) => id === lane || id.startsWith(`${lane}:`),
	);
	const count = shards.length;
	return count > 0 &&
		count <= 9 &&
		Array.from(
			{ length: count },
			(_, index) => `${lane}:${index}/${count}`,
		).every((id) => shards.includes(id))
		? count
		: 0;
}

export function completeLaneCounts(
	planned: readonly string[],
	results: readonly Result[],
): readonly number[] {
	const seen = new Map<string, boolean>();
	for (const result of results)
		seen.set(result.id, !seen.has(result.id) && result.status === "passed");
	return CHECKPOINT_LANES.map((lane) => {
		const count = shardCount(lane, planned);
		return planned
			.filter((id) => id.startsWith(`${lane}:`))
			.every((id) => seen.get(id) === true)
			? count
			: 0;
	});
}

function runtimeKey(env: NodeJS.ProcessEnv): readonly string[] | undefined {
	const runtime = [
		process.platform,
		process.arch,
		process.versions.node,
		env.HOBO_TURBO_USE_AFFECTED ?? "",
	];
	if (
		env.RUNNER_ENVIRONMENT === "github-hosted" &&
		env.ImageOS &&
		env.ImageVersion
	)
		return [...runtime, "github-hosted", env.ImageOS, env.ImageVersion];
	if (env.RUNNER_ENVIRONMENT !== "self-hosted" || process.platform !== "linux")
		return undefined;
	try {
		const image = createHash("sha256");
		for (const file of ["/etc/os-release", "/var/lib/dpkg/status"]) {
			const data = readFileSync(file);
			if (!data.length) return undefined;
			image.update(data);
		}
		return [
			...runtime,
			"self-hosted",
			env.ImageOS ?? "",
			env.ImageVersion ?? "",
			image.digest("hex"),
		];
	} catch {
		return undefined;
	}
}

export function checkpointBinding(
	base: string,
	commit: string,
	tree: string,
	env: NodeJS.ProcessEnv,
): string {
	const runtime = runtimeKey(env);
	if (!runtime || ![base, commit, tree].every((sha) => SHA.test(sha)))
		return "";
	return createHash("sha256")
		.update(JSON.stringify([base, commit, tree, runtime]))
		.digest("hex");
}

export function checkpointName(
	input: Readonly<{
		commit: string;
		base: string;
		planned: readonly string[];
		results: readonly Result[];
		env: NodeJS.ProcessEnv;
		git: Git;
	}>,
): string {
	if (!SHA.test(input.commit)) return "";
	const tree = input.git(["rev-parse", `${input.commit}^{tree}`]);
	if (!tree) return "";
	const binding = checkpointBinding(input.base, input.commit, tree, input.env);
	const counts = completeLaneCounts(input.planned, input.results);
	const gate = "pr-gate-validation";
	const results = input.results.filter((result) => result.id === gate);
	if (
		binding &&
		input.planned.filter((id) => id === gate).length === 1 &&
		results.length === 1 &&
		results[0]?.status === "passed"
	)
		return `pr-fabric-lanes-v3-${input.commit}-${binding}-${counts.join("")}1`;
	return binding && counts.some(Boolean)
		? `pr-fabric-lanes-v2-${input.commit}-${binding}-${counts.join("")}`
		: "";
}

export function verifiedCheckpointLanes(
	input: Readonly<{
		name: string;
		proven: string;
		tree: string;
		base: string;
		planned: readonly string[];
		env: NodeJS.ProcessEnv;
		git: Git;
		settingsBase?: typeof independentSettingsBase;
		workspaceCovered: (base: string, git: Git) => boolean;
	}>,
): string[] {
	const { name, proven, tree, base, planned, env, git } = input;
	const match = parseLaneCheckpointName(name);
	if (!match || match.commit !== proven || !SHA.test(base)) return [];
	const impact = "pr-gate-validation";
	const headTree = git(["rev-parse", "HEAD^{tree}"]);
	if (!headTree) return [];
	const exact = headTree === tree;
	const eligibleImpact =
		match.counts.length === 5 &&
		planned.includes(impact) &&
		env.HOBO_TURBO_USE_AFFECTED !== "1";
	if (!exact && !eligibleImpact) return [];
	const tested = exact ? base : input.settingsBase?.(base, headTree, tree);
	if (!tested || checkpointBinding(tested, proven, tree, env) !== match.binding)
		return [];
	if (git(["merge-base", "--is-ancestor", base, "HEAD"]) === undefined)
		return [];
	const trusted = git(["merge-base", "refs/remotes/origin/main", base]);
	if (
		!trusted ||
		(!exact && trusted !== base) ||
		!checkpointPolicyMatches(git, trusted, "HEAD")
	)
		return [];
	if (eligibleImpact) {
		const paths = git([
			"diff",
			"--name-only",
			"--no-renames",
			"-z",
			base,
			"HEAD",
		])
			?.split("\0")
			.filter(Boolean);
		if (
			paths?.length &&
			paths.some((path) => !path.startsWith("docs/")) &&
			paths.every(
				(path) =>
					isIntegrationTest(path) ||
					/^docs\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.md$/u.test(path) ||
					/^(?:apps|packages|examples)\/[a-zA-Z0-9_./-]+$/u.test(path),
			) &&
			mainGateScope(paths, undefined, cliRootFileReader(base)).mode ===
				"affected"
		)
			return [impact];
	}
	if (!exact) return [];
	return CHECKPOINT_LANES.flatMap((lane, index) => {
		const count = Number(match.counts[index]);
		if (!count || shardCount(lane, planned) !== count) return [];
		if (
			lane === "workspace-tests" &&
			(env.HOBO_TURBO_USE_AFFECTED === "1" ||
				!input.workspaceCovered(base, git))
		)
			return [];
		return planned.filter((id) => id.startsWith(`${lane}:`));
	});
}

function workspaceCovered(base: string, git: Git): boolean {
	const diff = git(["diff", "--name-only", base, "HEAD"]);
	if (diff === undefined) return false;
	const paths = diff.split("\n");
	const readRootFile = cliRootFileReader(base);
	return (
		affectedLanes(paths, undefined, undefined, readRootFile).mode !== "all" ||
		planDependentTests(paths, readRepo(base), readRootFile).mode === "all"
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [action, ...args] = process.argv.slice(2);
	const env = process.env;
	const git = runGit;
	if (action === "record") {
		const [file, list] = args;
		const base = git(["rev-parse", "HEAD^1"]);
		if (!file || !list || !base)
			throw new Error("missing PR checkpoint inputs");
		const results = JSON.parse(readFileSync(file, "utf8")) as Result[];
		console.log(
			checkpointName({
				commit: env.GITHUB_SHA ?? "",
				base,
				planned: list.split(","),
				results,
				env,
				git,
			}),
		);
	} else if (action === "verify" || action === "impact") {
		const gate = "pr-gate-validation";
		const requested = (args[0] ?? "").split(",");
		const planned = requested.filter((id) =>
			action === "impact" ? id === gate : id !== gate,
		);
		const covered = new Set(
			verifiedCheckpointLanes({
				name: env.PROVEN_LANE_CHECKPOINT ?? "",
				proven: env.PROVEN_PR_BASE ?? "",
				tree: env.PROVEN_PR_TREE ?? "",
				base: env.CI_BASE ?? "",
				planned,
				env,
				git,
				settingsBase: independentSettingsBase,
				workspaceCovered,
			}),
		);
		if (covered.size)
			console.error(`Verified lane checkpoints: ${[...covered].join(", ")}`);
		console.log(
			action === "impact"
				? covered.has(gate)
				: requested.filter((id) => !covered.has(id)).join(","),
		);
	} else {
		throw new Error("expected record, verify or impact");
	}
}
