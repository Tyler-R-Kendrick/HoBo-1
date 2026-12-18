import type {
	CdContext,
	ClusterSyncPort,
	CredentialResolver,
} from "@hobo/cd-core";
import { pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createArgoCdControlClient } from "../../src/client.js";
import { PACT_TOKEN, argocdControlPact as pact } from "./argocd-pact.js";

const REV = "9f8e7d6c5b4a39281706f5e4d3c2b1a098f7e6d5";

const ctx: CdContext = {
	tenant: "acme",
	principal: { kind: "service", id: "cd" },
	now: () => Date.parse("2026-11-12T12:00:00.000Z"),
};

const credentials: CredentialResolver = {
	async resolve() {
		return { token: PACT_TOKEN };
	},
};

const config = {
	apiBaseUrl: "https://argo.example",
	application: "hobo-prod",
	appNamespace: "argocd",
	tokenRef: "owner://SYNTHETIC_ARGO_TOKEN",
};

const target = { name: config.application, namespace: config.appNamespace };

const DRIVERS = {
	"read Application status for convergence observation": async (client) => {
		expect(
			await client.observeSync({ ...target, revision: REV }, ctx),
		).toMatchObject({
			state: "converged",
			healthy: true,
			appliedRevision: REV,
		});
	},
	"trigger Application sync at a published revision with the hook strategy":
		async (client) => {
			expect(
				await client.requestSync(
					{ ...target, revision: REV, manual: true },
					ctx,
				),
			).toEqual({ ok: true, value: undefined });
		},
	"trigger Application sync at a published revision with the default strategy":
		async (client) => {
			expect(
				await client.requestSync({ ...target, revision: REV }, ctx),
			).toEqual({ ok: true, value: undefined });
		},
} satisfies Readonly<
	Record<string, (client: ClusterSyncPort) => Promise<void>>
>;

describe("Argo CD control boundary (consumer side of the pact)", () => {
	it("drives every recorded interaction", () => {
		expect(Object.keys(DRIVERS).sort()).toEqual(
			pact.interactions.map((interaction) => interaction.description).sort(),
		);
	});

	for (const interaction of pact.interactions) {
		it(interaction.description, async () => {
			const drive = Object.entries(DRIVERS).find(
				([description]) => description === interaction.description,
			)?.[1];
			if (drive === undefined) {
				throw new Error(`no driver for ${interaction.description}`);
			}
			const world = pactBackedTransport(pact);
			await drive(
				createArgoCdControlClient(config, world.transport, credentials),
			);
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
			expect(world.calls).toHaveLength(1);
			expect(world.calls[0]).toMatchObject({
				method: interaction.request.method,
				path: interaction.request.path,
				headers: interaction.request.headers,
			});
			expect(world.calls[0]?.body).toEqual(interaction.request.body);
		});
	}
});
