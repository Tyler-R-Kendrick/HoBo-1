import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type ConnectFlow, startConnectPage } from "../src/index.js";
import { consent, stores } from "./support/consent.js";

// Provider verification for contracts/pacts/connect-page.pact.json: each
// interaction is replayed against a real connect page server in the stated
// provider state, under the session path.

interface Interaction {
	readonly description: string;
	readonly request: {
		readonly method: "GET" | "POST";
		readonly path: string;
		readonly body?: object;
	};
	readonly response: { readonly status: number; readonly body: object };
}

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		fileURLToPath(
			new URL("../contracts/pacts/connect-page.pact.json", import.meta.url),
		),
		"utf8",
	),
);

function waitingForStore(): ConnectFlow {
	return {
		initial: {
			kind: "choose-secret-store",
			provider: "forge",
			stores,
		},
		async onAction(action, params) {
			if (action === "connect.chooseStore" && params.store === "team-vault")
				return {
					step: consent("forge"),
				};
			throw new Error(`unexpected ${action}`);
		},
	};
}

describe("connect page provider verification", () => {
	it.each(pact.interactions.map((i) => [i.description, i] as const))(
		"%s",
		async (_name, interaction) => {
			const page = await startConnectPage({
				flow: waitingForStore(),
				assetsDir: "dist/client",
			});
			try {
				const response = await fetch(
					`${page.url}${interaction.request.path.replace(/^\//, "")}`,
					{
						method: interaction.request.method,
						...(interaction.request.body !== undefined
							? {
									headers: { "content-type": "application/json" },
									body: JSON.stringify(interaction.request.body),
								}
							: undefined),
					},
				);
				expect(response.status).toBe(interaction.response.status);
				expect(await response.json()).toMatchObject(interaction.response.body);
			} finally {
				await page.close();
			}
		},
	);
});
