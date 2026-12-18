import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { camp } from "@hobo/camps";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { Yard as VercelYard } from "@hobo/yard-vercel";
import {
	YardBindingError,
	type YardBindingInput,
	YardBoundaryError,
} from "@hobo/yards";
import { yard as yardCatalog } from "@hobo/yards/catalog";
import { describe, expect, it } from "vitest";
import { configService as relayConfigImplementation } from "../../relay/deploy/connections.js";

import {
	loadRelayJoinedYards,
	loadRelayYard,
	RelayPlacementRefusal,
	resolveRelayPlacement,
} from "../src/ci-relay-yard.js";

// The relay's placement: a Yard's Camp for the target, and the rows chosen for
// the profiles it requires (ADR-0151 hard gates, then canonical order). Yards
// here are built in memory; the real one is loaded once at the end.

const CACHE = "kv.redis-compatible/v1";
const VALKEY = "kv.valkey/v1";
const CONFIG = "secret-ref.runtime-projection/v1";

const marketplace: YardBindingInput = {
	profile: CACHE,
	productId: "upstash.redis/v1",
	connectivityId: "vercel.marketplace/v1",
	properties: { integration: "upstash/upstash-kv", resource: "relay-cache" },
};
const configService: YardBindingInput = {
	profile: CONFIG,
	productId: "infisical.secrets/v1",
	connectivityId: "infisical.oidc-auth/v1",
	properties: {
		settings: { HOBO_CI_CONFIG_SERVICE: "infisical" },
		inputs: ["HOBO_CI_EVENTS_URL", "HOBO_CI_EVENTS_TENANT"],
	},
};

// The config service is Infisical's: its row lives in Infisical's Yard,
// joined to the relay's Vercel Yard by the relay's junction.
const configYard = configYardWith(configService);

function configYardWith(row: YardBindingInput) {
	return configureYard(
		yardCatalog("relay-config", { provider: "infisical", bindings: [row] }),
		relayConfigImplementation,
	);
}

function relayYard(
	bindings: readonly YardBindingInput[],
	camps = [
		camp("production", {
			envType: "production",
			require: [CACHE, CONFIG],
			resolverConfig: {
				properties: { settings: { HOBO_CI_SANDBOX_PLAN: "prod" } },
			},
		}),
		camp("preview", { envType: "preview", require: [CACHE] }),
	],
) {
	return VercelYard({
		name: "relay",
		properties: { project: "relay", repository: "example/relay" },
		bindings,
		camps,
	});
}

function credentialRefusal(
	run: () => void,
): RelayPlacementRefusal | YardBindingError {
	try {
		run();
	} catch (error) {
		if (
			error instanceof RelayPlacementRefusal &&
			error.code === "HOBO_CI_DEPLOY_SETTING_REFUSED"
		)
			return error;
		if (
			error instanceof YardBindingError &&
			error.code === "YARD_BINDING_CREDENTIAL_PROPERTY"
		)
			return error;
		throw error;
	}
	throw new Error("expected a credential refusal");
}

function refusal(run: () => void): RelayPlacementRefusal {
	try {
		run();
	} catch (error) {
		if (error instanceof RelayPlacementRefusal) return error;
		throw error;
	}
	throw new Error("expected a refusal");
}

describe("resolveRelayPlacement", () => {
	it("chooses the Camp the target names, and the rows its required profiles have", () => {
		const placement = resolveRelayPlacement(
			relayYard([marketplace]),
			"production",
			[configYard],
		);
		expect(placement).toMatchObject({
			yard: "relay",
			camp: "relay/production",
			providerId: "vercel",
			project: "relay",
			repository: "example/relay",
			inputs: ["HOBO_CI_EVENTS_TENANT", "HOBO_CI_EVENTS_URL"],
			attachments: [
				{
					profile: CACHE,
					integration: "upstash/upstash-kv",
					resource: "relay-cache",
				},
			],
		});
		expect([...placement.settings]).toEqual([
			["HOBO_CI_CONFIG_SERVICE", "infisical"],
			["HOBO_CI_SANDBOX_PLAN", "prod"],
		]);
		expect(
			placement.bindings.map((binding) => [binding.profile, binding.selected]),
		).toEqual([
			[CACHE, true],
			[CONFIG, true],
		]);
	});

	it("projects nothing from a row its Camp does not require", () => {
		const placement = resolveRelayPlacement(
			relayYard([marketplace]),
			"preview",
			[configYard],
		);
		expect(placement.camp).toBe("relay/preview");
		expect([...placement.settings]).toEqual([]);
		expect(placement.inputs).toEqual([]);
		expect(placement.bindings.find((b) => b.profile === CONFIG)).toMatchObject({
			selected: false,
			settings: ["HOBO_CI_CONFIG_SERVICE"],
			inputs: ["HOBO_CI_EVENTS_TENANT", "HOBO_CI_EVENTS_URL"],
		});
	});

	it("chooses the first row of a profile in canonical order, whatever order it was written in", () => {
		// Two offerings Vercel provisions and runs for us (Marketplace), so
		// both are internal to the Vercel Yard.
		const aiven: YardBindingInput = {
			profile: VALKEY,
			productId: "aiven.valkey/v1",
			connectivityId: "vercel.marketplace/v1",
			properties: { integration: "aiven", resource: "relay-cache" },
		};
		const selfHosted: YardBindingInput = {
			profile: VALKEY,
			productId: "upstash.valkey/v1",
			connectivityId: "vercel.marketplace/v1",
			properties: { integration: "upstash", resource: "relay-cache" },
		};
		const camps = [camp("preview", { envType: "preview", require: [VALKEY] })];
		for (const rows of [
			[selfHosted, aiven],
			[aiven, selfHosted],
		]) {
			const placement = resolveRelayPlacement(
				relayYard(rows, camps),
				"preview",
			);
			expect(
				placement.bindings
					.filter((binding) => binding.selected)
					.map((binding) => binding.productId),
			).toEqual(["aiven.valkey/v1"]);
		}
	});

	it("refuses another vendor's service inside the Vercel Yard; it belongs to its own Yard", () => {
		expect(() => relayYard([marketplace, configService])).toThrow(
			YardBoundaryError,
		);
	});

	it("fails closed on a required profile the Yard has no row for", () => {
		const error = refusal(() =>
			resolveRelayPlacement(relayYard([marketplace]), "production"),
		);
		expect(error.code).toBe("HOBO_CI_DEPLOY_BINDING_UNAVAILABLE");
		expect(error.message).toContain(`requires ${CONFIG}`);
	});

	it("refuses a target with no Camp, or with two", () => {
		const none = refusal(() =>
			resolveRelayPlacement(
				relayYard([marketplace], [camp("preview", { envType: "preview" })]),
				"production",
			),
		);
		expect(none.code).toBe("HOBO_CI_DEPLOY_NO_CAMP");
		const two = refusal(() =>
			resolveRelayPlacement(
				relayYard(
					[marketplace],
					[
						camp("preview", { envType: "preview" }),
						camp("preview-2", { envType: "preview" }),
					],
				),
				"preview",
			),
		);
		expect(two.code).toBe("HOBO_CI_DEPLOY_NO_CAMP");
	});

	it("refuses a binding that projects a credential, by name or by value", () => {
		for (const settings of [
			{ BASIC_AUTH: "synthetic" },
			{ UPSTASH_REDIS_REST_URL: "https://synthetic.example.test" },
			{ HOBO_CI_PUBLIC_URL: "https://user:synthetic-pw@ci.example.test" },
		]) {
			const error = credentialRefusal(() =>
				resolveRelayPlacement(relayYard([marketplace]), "production", [
					configYardWith({ ...configService, properties: { settings } }),
				]),
			);
			expect(error.message).not.toContain("synthetic");
		}
	});

	it("refuses a store coordinate as a row's setting or input", () => {
		for (const properties of [
			{
				settings: {
					INFISICAL_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
				},
			},
			{ inputs: ["INFISICAL_IDENTITY_ID"] },
			{ inputs: ["VERCEL_TEAM_ID"] },
		]) {
			const error = refusal(() =>
				resolveRelayPlacement(relayYard([marketplace]), "production", [
					configYardWith({ ...configService, properties }),
				]),
			);
			expect(error.code).toBe("HOBO_CI_DEPLOY_SETTING_REFUSED");
			expect(error.message).not.toContain("00000000");
		}
	});

	it("refuses an input that names a credential", () => {
		const error = refusal(() =>
			resolveRelayPlacement(relayYard([marketplace]), "production", [
				configYardWith({
					...configService,
					properties: { inputs: ["INFISICAL_UNIVERSAL_AUTH_CLIENT_ID"] },
				}),
			]),
		);
		expect(error.code).toBe("HOBO_CI_DEPLOY_SETTING_REFUSED");
	});

	it("refuses two chosen rows that set one setting differently, and a setting that is also an input", () => {
		const disagreeing = refusal(() =>
			resolveRelayPlacement(
				relayYard([
					{
						...marketplace,
						properties: {
							...marketplace.properties,
							settings: { HOBO_CI_CONFIG_SERVICE: "env" },
						},
					},
				]),
				"production",
				[configYard],
			),
		);
		expect(disagreeing.code).toBe("HOBO_CI_DEPLOY_BINDING_CONFLICT");
		const both = refusal(() =>
			resolveRelayPlacement(
				relayYard(
					[marketplace],
					[
						camp("production", {
							envType: "production",
							require: [CACHE, CONFIG],
							resolverConfig: {
								properties: { settings: { HOBO_CI_EVENTS_URL: "x" } },
							},
						}),
					],
				),
				"production",
				[configYard],
			),
		);
		expect(both.code).toBe("HOBO_CI_DEPLOY_BINDING_CONFLICT");
	});

	it("refuses a Marketplace row that does not name its integration and resource", () => {
		const error = refusal(() =>
			resolveRelayPlacement(
				relayYard(
					[{ ...marketplace, properties: { integration: "Upstash KV!" } }],
					[camp("preview", { envType: "preview", require: [CACHE] })],
				),
				"preview",
			),
		);
		expect(error.code).toBe("HOBO_CI_DEPLOY_BINDING_MALFORMED");
	});
});

describe("loadRelayYard", () => {
	it("loads the relay's own Yard from apps/relay/deploy/yard.ts", async () => {
		const loaded = await loadRelayYard(
			fileURLToPath(new URL("../../../apps/relay/", import.meta.url)),
		);
		expect(loaded?.name).toBe("hobo-ci-relay");
		expect(loaded?.providerId).toBe("vercel");
		const relayDir = fileURLToPath(
			new URL("../../../apps/relay/", import.meta.url),
		);
		const joined =
			loaded === undefined ? [] : await loadRelayJoinedYards(relayDir, loaded);
		// Infisical, Aiven and self-hosted Valkey each have a Yard of their own.
		expect(joined.map((member) => [member.name, member.providerId])).toEqual([
			["hobo-ci-relay-config", "infisical"],
			["hobo-ci-relay-cache-aiven", "aiven"],
			["hobo-ci-relay-cache-valkey", "valkey"],
		]);
		const production = resolveRelayPlacement(
			loaded ?? relayYard([]),
			"production",
			joined,
		);
		expect(production.inputs).toEqual([]);
		expect([...production.settings.keys()]).toEqual([]);
		expect(production.bindings).toContainEqual(
			expect.objectContaining({
				profile: CONFIG,
				selected: true,
				settings: [],
				inputs: [],
			}),
		);
		expect(production.attachments).toEqual([
			{
				profile: CACHE,
				integration: "upstash/upstash-kv",
				resource: "hobo-ci-cache",
			},
		]);
	});

	it("refuses a Yard module that does not type-check before importing it", async () => {
		const project = mkdtempSync(
			join(fileURLToPath(new URL("..", import.meta.url)), ".relay-yard-type-"),
		);
		try {
			mkdirSync(join(project, "deploy"));
			writeFileSync(
				join(project, "deploy", "yard.ts"),
				'import { camp } from "@hobo/camps";\nexport default camp("prod", { envType: "production", tier: "backend" });\n',
			);
			await expect(loadRelayYard(project)).rejects.toMatchObject({
				code: "HOBO_MODULE_TYPE_ERROR",
				message: expect.stringContaining("backend"),
			});
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});

	it("answers undefined for a project with no Yard source", async () => {
		expect(
			await loadRelayYard(
				fileURLToPath(
					new URL("./fixtures/relay-yards/no-yard/", import.meta.url),
				),
			),
		).toBeUndefined();
	});
});
