import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type CampId,
	type Outcome,
	type Realizer,
	ReasonRecordSchema,
} from "@hobo/cd-core";
import type { RunnerHostPorts } from "@hobo/ci-gh-actions/runner-host";
import {
	CD_RUNNER_HOST_ENV,
	parseRunnerHostAgentConfig,
} from "./cd-agent-runner-host.js";
import type { JsonValue } from "./json.js";

function refusal(code: string, message: string, remediation: string) {
	return {
		ok: false as const,
		reasons: [create(ReasonRecordSchema, { code, message, remediation })],
	};
}

export type AgentRealizerInput = Readonly<{
	simulate: boolean;
	env: Readonly<Record<string, string | undefined>>;
	cwd: string;
	now: () => number;
	sleep?: ((ms: number) => Promise<void>) | undefined;
	campIds: readonly CampId[];
	simulated: () => Realizer;
	kube?: (() => Realizer) | undefined;
	runnerHost?: RunnerHostPorts | undefined;
}>;

export async function agentRealizer(
	input: AgentRealizerInput,
): Promise<Outcome<Realizer>> {
	if (input.simulate) return { ok: true, value: input.simulated() };
	const configFile = input.env[CD_RUNNER_HOST_ENV]?.trim();
	if (configFile) return runnerHostRealizer(input, configFile);
	if (input.kube) return { ok: true, value: input.kube() };
	return refusal(
		"compose-realizer-missing",
		"no agent-local realizer is configured",
		`On a runner host set ${CD_RUNNER_HOST_ENV} to its agent config; on a Kubernetes fleet configure HOBO_CD_KUBE_FLEET; or pass --simulate.`,
	);
}

async function runnerHostRealizer(
	input: AgentRealizerInput,
	configFile: string,
): Promise<Outcome<Realizer>> {
	let raw: JsonValue;
	try {
		raw = JSON.parse(await readFile(resolve(input.cwd, configFile), "utf8"));
	} catch (error) {
		return refusal(
			"runner-host-config-invalid",
			`${configFile}: ${error instanceof Error ? error.message : String(error)}`,
			`${CD_RUNNER_HOST_ENV} must name a readable JSON agent config (packages/internal/providers/ci/gh-actions/deploy/runner-fleet/README.md).`,
		);
	}
	const parsed = parseRunnerHostAgentConfig(raw);
	if (!parsed.ok) return parsed;
	const config = parsed.value;
	const own = `hobo-ci-runners/${config.hostId}`;
	const foreign = input.campIds.filter((campId) => campId !== own);
	if (foreign.length > 0)
		return refusal(
			"runner-host-camp-unbound",
			`this runner host realizes ${own} only; --camp also names ${foreign.join(", ")}`,
			`Run the agent with --camp ${own}.`,
		);
	const runnerHost = await import("@hobo/ci-gh-actions/runner-host");
	const files = runnerHost.workerHostFiles(
		resolve(
			input.cwd,
			config.workerDatabase ||
				input.env.HOBO_CI_WORKER_DB?.trim() ||
				runnerHost.defaultWorkerDatabasePath(input.env, homedir()),
		),
	);
	const jobs =
		input.runnerHost?.jobs ??
		runnerHost.createWorkerHostJobs({
			files,
			hostKind: config.hostKind,
			now: input.now,
		});
	let ports: RunnerHostPorts;
	if (config.controller?.mode === "process") {
		let fetchRelease: ReturnType<typeof runnerHost.releaseFetchFrom>;
		try {
			fetchRelease = runnerHost.releaseFetchFrom(config.controller.releases);
		} catch (error) {
			return refusal(
				"runner-host-config-invalid",
				error instanceof Error ? error.message : String(error),
				"Set controller.releases to an absolute directory or an https:// base URL holding <hex>.mjs per release.",
			);
		}
		ports = {
			process:
				input.runnerHost?.process ??
				runnerHost.createControllerProcessPort({
					files,
					fetchRelease,
					now: input.now,
				}),
			jobs,
		};
	} else
		ports = {
			containers:
				input.runnerHost?.containers ??
				runnerHost.createCliDockerDriver({
					env: input.env as NodeJS.ProcessEnv,
					...(config.dockerBinary
						? { binary: config.dockerBinary }
						: undefined),
				}),
			jobs,
		};
	const gaps = runnerHost.runnerHostInterfaceGaps(ports);
	if (gaps.length > 0)
		return refusal(
			"runner-host-interface-missing",
			`this ${config.hostKind} host has no ${gaps.join(", ")}; the runner-host realizer drains, swaps and verifies only through the worker's controller port and job ports`,
			"Run the agent with the default ports (the engine CLI or the supervisor's control files, and the worker's data directory), or from a composition that supplies the missing ones.",
		);
	const { createRunnerHostRealizer } = await import(
		"./cd-agent-runner-host.js"
	);
	return {
		ok: true,
		value: createRunnerHostRealizer({
			resolver: runnerHost.createRunnerHostResolver({
				hostId: config.hostId,
				hostKind: config.hostKind,
				host: ports,
				now: input.now,
				...(input.sleep ? { sleep: input.sleep } : undefined),
				...(config.drainDeadlineMs === undefined
					? undefined
					: { drainDeadlineMs: config.drainDeadlineMs }),
			}),
			hostId: config.hostId,
			credentialRef: config.credentialRef,
			reference: runnerHost.runnerHostReferenceParameter(
				config.hostKind,
				config.controller?.mode ?? "container",
			),
			now: input.now,
		}),
	};
}
