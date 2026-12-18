import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCiAgentBlock } from "@hobo/ci-gh-actions/project-config";
import { describe, expect, it, vi } from "vitest";
import {
	createConfiguredEngines,
	type QueueProfile,
	resolveQueueProfile,
} from "../src/ai-sdk-engine.js";
import { parseAgentConfig } from "../src/config.js";
import { startAgentDaemonFromEnvironment } from "../src/daemon-main.js";
import { startRelayWithAgentFromEnvironment } from "../src/relay-main.js";

const primary = {
	id: "primary",
	kind: "harness",
	model: "claude-code",
} as const;
const fallback = {
	id: "fallback",
	kind: "anthropic",
	model: "claude-sonnet-5-5",
} as const;
const agent = {
	mode: "apply",
	engines: [primary, { ...fallback, credential: "env:ANTHROPIC_API_KEY" }],
	queue: {
		label: "hobo-queue",
		maxDepth: 50,
		maxBatchSize: 20,
		maxWaitMinutes: 240,
		priorityLabels: ["hotfix"],
	},
	resolution: { maxConflictedFiles: 25, maxConflictRegions: 100 },
};
const profile: QueueProfile = {
	version: 1,
	role: "queue",
	hosts: ["embedded"],
	tools: "none",
	maxMode: "apply",
	publish: true,
	engines: [primary, fallback],
	budget: {
		maxInputTokens: 60000,
		maxOutputTokens: 8000,
		maxTokensPerDay: 2000000,
		timeoutSeconds: 120,
		maxResolutionsPerTick: 2,
	},
};

const document = JSON.stringify({ agent });
function parse() {
	const block = parseCiAgentBlock(document);
	if (!block) throw new Error("missing fixture");
	return parseAgentConfig(block);
}
function ports() {
	return {
		trustedConfig: parse(),
		queueProfile: profile,
		authorizeEngine: () => true,
		credential: vi.fn(() => "fixture"),
		harnessRunner: vi.fn(async () => ({
			run: async () => {
				throw new Error("unused");
			},
		})),
	};
}

describe("owner queue profile", () => {
	it("checks the actual host before the daemon or relay opens state", async ({
		onTestFinished,
	}) => {
		const directory = mkdtempSync(join(tmpdir(), "queue-profile-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const env = {
			HOBO_CI_AGENT_CONFIG: join(directory, "ci.json"),
			HOBO_CI_AGENT_REPOSITORIES: "example/repo",
			HOBO_CI_AGENT_DIR: join(directory, "state"),
		};
		writeFileSync(env.HOBO_CI_AGENT_CONFIG, document);
		const host = ports();
		await expect(startAgentDaemonFromEnvironment(env, host)).rejects.toThrow(
			"approved host",
		);
		await expect(startRelayWithAgentFromEnvironment(env, host)).rejects.toThrow(
			"approved host",
		);
		expect(host.harnessRunner).not.toHaveBeenCalled();
		expect(existsSync(env.HOBO_CI_AGENT_DIR)).toBe(false);
	});
	it("refuses implicit API credentials and over-budget turns", async () => {
		const injected = ports();
		const implicit = JSON.stringify({ ...agent, engines: [primary, fallback] });
		await expect(
			createConfiguredEngines(parseAgentConfig(implicit), {
				...injected,
				trustedConfig: parseAgentConfig(implicit),
			}),
		).rejects.toThrow("name its credential");
		expect(injected.harnessRunner).not.toHaveBeenCalled();
		const [engine] = await createConfiguredEngines(parse(), injected);
		await expect(
			engine?.resolve({
				path: "a",
				oursLabel: "left",
				theirsLabel: "right",
				regions: [],
				maxOutputTokens: 8001,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("queue output limit");
	});
	it("round-trips the apply chain without rewriting the file and can downgrade", async () => {
		const config = parse();
		const injected = ports();
		const result = resolveQueueProfile(
			config,
			injected.trustedConfig,
			profile,
			"embedded",
		);
		expect(result).toMatchObject({
			mode: "apply",
			publish: true,
			engines: [primary, fallback],
			budget: profile.budget,
		});
		expect(JSON.stringify(result)).not.toContain("ANTHROPIC_API_KEY");
		const active = await createConfiguredEngines(config, injected);
		const legacy = await createConfiguredEngines(parse(), {
			credential: injected.credential,
			harnessRunner: injected.harnessRunner,
		});
		expect(active.map((e) => e.id)).toEqual(["primary", "fallback"]);
		expect(legacy.map((e) => e.id)).toEqual(active.map((e) => e.id));
		expect(config).toEqual(parse());
		expect(parseCiAgentBlock("{}")).toBeUndefined();
	});
	it("rejects unsupported profiles, hosts and partial grants before reading secrets", async () => {
		const injected = ports();
		for (const change of [
			{ version: 2 },
			{ role: "review" },
			{ tools: "shell" },
			{ secret: "env:OTHER" },
			{ maxMode: "suggest" },
			{ publish: false },
			{ engines: [primary] },
			{ engines: [{ ...primary, model: "codex" }, fallback] },
			...Object.keys(profile.budget).map((k) => ({
				budget: { ...profile.budget, [k]: 1 },
			})),
		]) {
			await expect(
				createConfiguredEngines(parse(), {
					...injected,
					queueProfile: JSON.parse(JSON.stringify({ ...profile, ...change })),
				}),
			).rejects.toThrow(/queue/);
		}
		for (const host of ["relay", "daemon"] as const)
			await expect(
				createConfiguredEngines(parse(), injected, host),
			).rejects.toThrow("approved host");
		expect(injected.credential).not.toHaveBeenCalled();
		expect(injected.harnessRunner).not.toHaveBeenCalled();
	});
	it("keeps repository requests from changing scope, fallback, signing or vault references", async () => {
		const injected = ports();
		for (const change of [
			{ engines: [agent.engines[1], primary] },
			{ engines: [primary, { ...fallback, credential: "env:OTHER" }] },
			{ commit: { signingKey: "env:OTHER" } },
			{ queue: { ...agent.queue, label: "other" } },
			{ resolution: { protectedPaths: ["other/**"] } },
		]) {
			const request = parseAgentConfig(JSON.stringify({ ...agent, ...change }));
			await expect(createConfiguredEngines(request, injected)).rejects.toThrow(
				"owner-approved",
			);
		}
		expect(() =>
			parseAgentConfig(JSON.stringify({ ...agent, queueProfile: profile })),
		).toThrow("invalid CI agent");
		expect(injected.credential).not.toHaveBeenCalled();
		expect(injected.harnessRunner).not.toHaveBeenCalled();
	});
	it("requires a separate approved config, grant and runner and checks revocation before API fallback", async () => {
		const injected = ports();
		const { queueProfile, credential, trustedConfig, authorizeEngine } =
			injected;
		await expect(
			createConfiguredEngines(parse(), {
				queueProfile,
				credential,
				trustedConfig,
			}),
		).rejects.toThrow("live engine grant");
		await expect(
			createConfiguredEngines(parse(), {
				queueProfile,
				credential,
				authorizeEngine,
			}),
		).rejects.toThrow("independent");
		await expect(
			createConfiguredEngines(trustedConfig, injected),
		).rejects.toThrow("owner-approved");
		await expect(
			createConfiguredEngines(parse(), {
				queueProfile,
				credential,
				trustedConfig,
				authorizeEngine,
			}),
		).rejects.toThrow("tool-free");
		let allowed = true;
		await expect(
			createConfiguredEngines(parse(), {
				...injected,
				authorizeEngine: () => allowed,
				harnessRunner: async () => {
					allowed = false;
					return injected.harnessRunner();
				},
			}),
		).rejects.toThrow("chain denied");
		expect(credential).not.toHaveBeenCalled();
	});
});
