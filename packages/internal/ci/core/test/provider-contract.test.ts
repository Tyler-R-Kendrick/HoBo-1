import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseConfiguration } from "../src/config.js";
import { parseCiPolicy } from "../src/policy.js";
import { route } from "../src/routing.js";
import { departmentRunner } from "./fixtures/department-runner.js";

const registry = new Map([["department", departmentRunner]]);
const configuredOffer = {
	id: "worker",
	provider: "department",
	backend: "private-worker",
	providerAccountId: "owner",
	enabled: true,
	runsOn: "team-linux",
	freeMinutes: 50,
	priceMicrosPerMinute: 0,
	budgetMicros: 0,
	spentMicros: 0,
	concurrency: 1,
	observedAt: "2026-11-01T00:00:00Z",
	validUntil: "2026-11-05T00:00:00Z",
	sourceUrl: "https://runner.example/rates",
	bridgeAcknowledged: true,
};
const account = {
	id: "team",
	budgetMicros: 0,
	spentMicros: 0,
	maxRuntimeMinutes: 10,
	startupMinutes: 1,
	offers: [configuredOffer],
};
const config = JSON.stringify({ accounts: [account], connections: [] });
it("requires the registered provider when reading offers and routing a job", () => {
	expect(() => parseConfiguration(config, new Map())).toThrow(
		"unsupported provider",
	);
	const [parsed] = parseConfiguration(config, registry).accounts;
	if (!parsed) throw new Error("account missing");
	expect(
		route(parsed, [], "2026-11-01T00:02:00Z", { providers: registry })?.offer
			.id,
	).toBe("worker");
	expect(
		route(parsed, [], "2026-11-01T00:02:00Z", { providers: new Map() }),
	).toBeUndefined();
	expect(() =>
		parseConfiguration(config.replace("private-worker", "foreign"), registry),
	).toThrow("unexpected worker");
});
it("delegates an authored policy's settings to its installed provider", () => {
	const base = JSON.parse(
		readFileSync(
			new URL(
				"../data-models/fixtures/valid/desired-policy.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	base.providers = [
		{
			id: "runner",
			kind: "department",
			connectionRef: "private-runner",
			runsOn: "team-linux",
			enabled: true,
			settings: { queue: "short", regions: ["west"] },
		},
	];
	const written = JSON.stringify(base);
	expect(() => parseCiPolicy(written, new Map())).toThrow();
	expect(() =>
		parseCiPolicy(written.replace('"short"', '"unregistered"'), registry),
	).toThrow();
	const settings = parseCiPolicy(written, registry).providers[0]?.settings;
	expect(settings?.queue).toBe("short");
	expect(Object.isFrozen(settings?.regions)).toBe(true);
});
