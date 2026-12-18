import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseCiProjectConfig } from "../src/project-config.js";
import { CiProjectDocumentSchema } from "../src/project-schema.js";
import {
	type CiWebhookRoutingContext,
	parseCiProjectSelection,
	resolveCiRelayRoute,
} from "../src/relay-routing.js";

describe("committed .hobo/ci.json routing", () => {
	const repoRoot = fileURLToPath(new URL("../../../../../..", import.meta.url));
	const raw = readFileSync(`${repoRoot}/.hobo/ci.json`, "utf8");
	const document = CiProjectDocumentSchema.parse(JSON.parse(raw));
	const selection = parseCiProjectSelection(document);
	const hoboRelay = z
		.object({ relay: z.object({ origin: z.string() }) })
		.parse(JSON.parse(readFileSync(`${repoRoot}/.hobo/hobo.json`, "utf8")))
		.relay.origin;
	const config = parseCiProjectConfig(raw, undefined, hoboRelay);

	it("loads every committed environment, each relay billing a distinct account", () => {
		expect(Object.keys(config.environments).sort()).toEqual([
			"ci",
			"local",
			"production",
		]);
		const targets = Object.values(config.environments).map((environment) =>
			JSON.stringify([environment.relayOrigin, environment.policy.accountId]),
		);
		expect(new Set(targets).size).toBe(targets.length);
	});

	it("commits main-branch selection to ci, not local", () => {
		const rules = selection?.rules ?? [];
		const mainRule = rules.find((rule) => rule.match?.branch === "main");
		expect(mainRule?.environment).toBe("ci");
	});

	it("routes main-branch pushes to ci, not local", () => {
		const context: CiWebhookRoutingContext = {
			repositoryFullName: "Hobo-Labs/HoBo",
			repositoryId: 1,
			installationId: 1,
			workflowRunId: 1,
			eventName: "push",
			headBranch: "main",
			headRef: "refs/heads/main",
			isForkPullRequest: false,
			configRef: "c".repeat(40),
		};
		const route = resolveCiRelayRoute({ config, selection, context });
		expect(route.environment.name).toBe("ci");
		expect(route.relayOrigin).toBe("https://hobo-ci.vercel.app");
	});

	it("does not select local without explicit environment override semantics", () => {
		expect(config.environments.local?.relayOrigin).toBe(
			"http://127.0.0.1:8787",
		);
		const context: CiWebhookRoutingContext = {
			repositoryFullName: "Hobo-Labs/HoBo",
			repositoryId: 1,
			installationId: 1,
			workflowRunId: 1,
			eventName: "push",
			headBranch: "feature/sandbox",
			headRef: "refs/heads/feature/sandbox",
			isForkPullRequest: false,
			configRef: "d".repeat(40),
		};
		const route = resolveCiRelayRoute({ config, selection, context });
		expect(route.environment.name).toBe("ci");
	});

	it("enables Agent37 with its committed external routing pool", () => {
		const provider = config.environments.ci?.policy.providers.find(
			(entry) => entry.kind === "agent37",
		);
		expect(provider).toMatchObject({
			id: "agent37-runners",
			enabled: true,
			runsOn: "hobo-agent37",
			capacity: {
				case: "pool",
				value: { maxBoxes: 8, template: "agent37-ubuntu@1" },
			},
		});
		expect(document.runnerRouting?.externalPools).toEqual([
			{
				labels: ["hobo-agent37"],
				runnerNamePrefix: "hobo-a37-",
				maxRunners: 8,
			},
			{
				labels: ["hobo-arc"],
				runnerNamePrefix: "hobo-arc-",
				maxRunners: 4,
			},
		]);
	});

	it("enables GitHub-hosted and the Hostinger ARC scale set behind its external pool", () => {
		const providers = config.environments.ci?.policy.providers ?? [];
		expect(providers.every((entry) => entry.enabled)).toBe(true);
		expect(
			providers.find((entry) => entry.id === "github-hosted"),
		).toMatchObject({ kind: "github", runsOn: "ubuntu-24.04", enabled: true });
		expect(
			providers.find((entry) => entry.id === "hostinger-arc"),
		).toMatchObject({
			kind: "kubernetes",
			runsOn: "hobo-arc",
			enabled: true,
			capacity: {
				case: "scaleSet",
				value: { name: "hobo-arc", maxRunners: 4 },
			},
		});
		expect(
			document.runnerRouting?.externalPools.find((pool) =>
				pool.labels.includes("hobo-arc"),
			)?.maxRunners,
		).toBe(4);
	});

	it("routes tag pushes to production on the same relay", () => {
		const context: CiWebhookRoutingContext = {
			repositoryFullName: "Hobo-Labs/HoBo",
			repositoryId: 1,
			installationId: 1,
			workflowRunId: 1,
			eventName: "push",
			headBranch: "v1.0.0",
			headRef: "refs/tags/v1.0.0",
			isForkPullRequest: false,
			configRef: "e".repeat(40),
		};
		const route = resolveCiRelayRoute({ config, selection, context });
		expect(route.environment.name).toBe("production");
		expect(route.relayOrigin).toBe("https://hobo-ci.vercel.app");
	});
});
