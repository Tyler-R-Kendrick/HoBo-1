import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { foldBudgetSignals } from "../../../economics/broker/src/budget-signals.js";
import { createCiRelayClient } from "../../../providers/ci/gh-actions/src/client.js";
import { createHostedCiBudgetRoutingBridge } from "../src/hosted-ci-routing.js";

it("executes both CI policy Pact interactions through the shipped client and Station budget bridge", async () => {
	const pact = JSON.parse(
		readFileSync(
			new URL("./ci-budget-routing.pact.json", import.meta.url),
			"utf8",
		),
	) as {
		consumer: { name: string };
		provider: { name: string };
		interactions: {
			request: {
				method: "GET" | "POST";
				path: string;
				headers: Record<string, string>;
				body?: object;
			};
			response: { status: number; body: object };
		}[];
	};
	expect(pact.consumer.name).toBe("HoboCiBudgetRouting");
	expect(pact.provider.name).toBe("HoboCiAccountControlApi");
	expect(pact.interactions).toHaveLength(2);
	let matched = 0;
	const client = createCiRelayClient({
		origin: "https://relay.example",
		accountToken: () => "station-ci-budget-token-with-at-least-32-characters",
		fetch: async (url, init) => {
			const interaction = pact.interactions[matched++];
			if (!interaction) throw new Error("unmatched CI account request");
			expect(String(url)).toBe(
				`https://relay.example${interaction.request.path}`,
			);
			expect(init?.method).toBe(interaction.request.method);
			expect(Object.fromEntries(new Headers(init?.headers))).toEqual(
				Object.fromEntries(new Headers(interaction.request.headers)),
			);
			if (interaction.request.body !== undefined)
				expect(JSON.parse(String(init?.body))).toEqual(
					interaction.request.body,
				);
			else expect(init?.body).toBeUndefined();
			return Response.json(interaction.response.body, {
				status: interaction.response.status,
			});
		},
	});
	const bridge = createHostedCiBudgetRoutingBridge({
		accountId: "account-a",
		tenantId: "tenant-a",
		client,
	});
	const [, signal] = foldBudgetSignals(
		[
			{
				type: "meter.UsageRecorded",
				data: {
					tenantId: "tenant-a",
					budgetId: "ci",
					periodId: "manual-1",
					costUsd: 80,
				},
			},
		],
		{
			budgetUsd: 100,
			thresholds: [0.8],
			identity: {
				tenantId: "tenant-a",
				budgetId: "ci",
				periodId: "manual-1",
				policyRevision: "r1",
			},
		},
	).signals;
	expect(signal).toBeDefined();
	expect(await bridge.accept(JSON.stringify(signal))).toEqual({
		changed: true,
		revision: 2,
	});
	expect(matched).toBe(2);
});
