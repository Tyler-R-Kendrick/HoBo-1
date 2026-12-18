import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type AgentTickReport,
	type CiAgent,
	createCiAgent,
} from "@hobo/ci-agent-core/agent";
import {
	createGitWorkspace,
	gitRepositoryEnvironment,
} from "@hobo/ci-agent-core/git";
import type { ResolutionEngine } from "@hobo/ci-agent-core/resolver";
import type { CommitSigningKey } from "@hobo/ci-agent-core/signing";
import { createSqliteJournal } from "@hobo/ci-agent-core/sqlite";
import type { StructuredMerger } from "@hobo/ci-agent-core/structured-merge";
import type { ParsedAgentConfig } from "./config.js";
import { agentPolicies } from "./config.js";
import type { EvidenceScheduler } from "./evidence-scheduler.js";
import {
	createGithubGraphql,
	createGithubQueue,
	githubDefaultBranch,
} from "./github-queue.js";

export {
	collectPullEvidence,
	type EvidenceRead,
	githubEvidenceRead,
	type PullEvidence,
} from "./evidence.js";
export { maintainEvidenceJournal } from "./evidence-maintenance.js";
export {
	createEvidenceScheduler,
	type EvidenceScheduler,
} from "./evidence-scheduler.js";

const REPOSITORY = /^(?!\.)[A-Za-z0-9_.-]+\/(?!\.)[A-Za-z0-9_.-]+$/;

export type RelayConnection = Readonly<{
	installationId: number;
	repository: string;
}>;

export function createRelayAgent(options: {
	config: ParsedAgentConfig;
	evidence?: EvidenceScheduler | undefined;
	connections: () => Promise<readonly RelayConnection[]>;
	token: (installationId: number) => Promise<string>;
	stateDirectory: string;
	engines: readonly ResolutionEngine[];
	structured?: StructuredMerger | undefined;
	signingKey?: CommitSigningKey | undefined;
	intervalMs?: number;
	fetch?: typeof fetch | undefined;
	git?: string;
	remoteUrl?: ((repository: string) => string) | undefined;
	now?: () => string;
	onReport?: ((report: AgentTickReport) => void) | undefined;
}) {
	mkdirSync(join(options.stateDirectory, "repositories"), { recursive: true });
	const journal = createSqliteJournal(
		join(options.stateDirectory, "agent.sqlite"),
	);
	const agents = new Map<string, { identity: string; agent: CiAgent }>();
	const run = promisify(execFile);

	async function agentFor(connection: RelayConnection): Promise<CiAgent> {
		const { repository, installationId } = connection;
		if (!REPOSITORY.test(repository))
			throw new Error("invalid repository name");
		const token = () => options.token(installationId);
		const graphql = createGithubGraphql({ token, fetch: options.fetch });
		const baseRef = await githubDefaultBranch(graphql, repository);
		const identity = `${installationId}@${baseRef}`;
		const existing = agents.get(repository);
		if (existing?.identity === identity) return existing.agent;
		const directory = join(
			options.stateDirectory,
			"repositories",
			`${repository.replace("/", "__")}.git`,
		);
		const git = options.git ?? "git";
		await run(git, ["init", "--quiet", "--bare", directory], {
			env: gitRepositoryEnvironment(),
		});
		await run(
			git,
			[
				"config",
				"remote.origin.url",
				options.remoteUrl?.(repository) ??
					`https://github.com/${repository}.git`,
			],
			{ cwd: directory, env: gitRepositoryEnvironment() },
		);
		const queue = createGithubQueue({
			repository,
			baseRef,
			label: agentPolicies(options.config).queue.label,
			graphql,
			now: options.now,
		});
		const agent = createCiAgent({
			config: options.config,
			queue,
			publisher: queue,
			workspace: createGitWorkspace({
				directory,
				auth: token,
				authHost: "https://github.com/",
				authUser: "x-access-token",
				git: options.git,
				identity: agentPolicies(options.config).commit,
				signer: options.signingKey,
			}),
			engines: options.engines,
			structured: options.structured,
			journal,
			now: options.now,
		});
		agents.set(repository, { identity, agent });
		return agent;
	}

	async function pass(): Promise<readonly AgentTickReport[]> {
		const reports: AgentTickReport[] = [];
		let failed = 0;
		const connections = await options.connections();
		const capture = async () => {
			if (!options.evidence) return;
			for (const connection of connections)
				await options.evidence.pass(connection).catch(() => undefined);
		};
		const evidence = capture();
		for (const connection of connections)
			try {
				if (options.evidence && !options.evidence.queueEnabled(connection))
					continue;
				const report = await (await agentFor(connection)).tick();
				reports.push(report);
				options.onReport?.(report);
			} catch {
				failed++;
			}
		await evidence;
		if (failed > 0)
			throw new Error(`CI agent failed for ${failed} repositories`);
		return reports;
	}

	return {
		intervalMs: options.intervalMs ?? 60_000,
		journal,
		pass,
		async tick(): Promise<void> {
			await pass();
		},
		close() {
			options.evidence?.close();
			journal.close();
		},
	};
}

export function reportLogEntries(
	report: AgentTickReport,
): readonly Readonly<Record<string, string | number>>[] {
	return [
		{
			event: "agent.pass",
			resolutions: report.resolutions.length,
			enqueued: report.enqueued.length,
			ejected: report.ejected.length,
			failures: report.failures,
		},
		...report.engineFailures.map((failure) => ({
			event: "agent.engine_failed",
			engine: failure.engineId,
			reason: failure.reason,
			status: failure.status,
		})),
	];
}

export { collectRepositoryEvidence } from "./repository-evidence.js";
export { collectWorkflowEvidence } from "./workflow-evidence.js";
