import { createVerify, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createGithubAppManifest } from "@hobo/ci-gh-actions";
import type {
	CommandRunInput,
	PrepareInput,
	PrepareOutcome,
} from "@hobo/cli-shell";
import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort, type SecretsPort } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import {
	type OpenedSecretStore,
	OWNER_CAPTURE_LINE_PREFIX,
	prepareGithubConnection,
	type SecretStoreOpening,
} from "../../src/index.js";
import { heldOwnerChannel } from "../support/remote-owner.js";

const LOOPBACK = /\b(127\.0\.0\.1|localhost|\[::1\])\b/iu;
const OWNER_TOKEN = "owner-token-from-hobo-capture";

function infisicalSignedInWith(
	token: string | undefined,
	port: SecretsPort,
): SecretsPort {
	const authorized = () => token === OWNER_TOKEN;
	const denied = {
		status: "denied",
		reason: "401 from Infisical",
		code: "unauthenticated",
	} as const;
	return {
		id: port.id,
		kind: port.kind,
		async access(name) {
			return authorized() ? port.access(name) : denied;
		},
		async accessVersion(name, versionId) {
			return authorized() ? port.accessVersion(name, versionId) : denied;
		},
		async listVersions(name) {
			if (!authorized()) throw new Error("401 from Infisical");
			return port.listVersions(name);
		},
		async put(name, value) {
			if (!authorized()) throw new Error("401 from Infisical");
			return port.put(name, value);
		},
	};
}

function handOffInput(see: (line: string) => void): PrepareInput {
	const run: Pick<CommandRunInput, "emitProgress" | "flags"> = {
		emitProgress: see,
		// SAFETY: the preparation reads only progress and these output flags.
		flags: { json: false, quiet: false } as CommandRunInput["flags"],
	};
	// SAFETY: the preparation reads only progress and these output flags.
	return {
		action: "up",
		projectDir: "/box/project",
		cwd: "/box/project",
		whatIf: false,
		yes: false,
		handOff: true,
		run: run as CommandRunInput,
	};
}

/** Everything the owner was shown, and the run's own words if it refused. */
function ownerFacingText(shown: readonly string[], outcome: PrepareOutcome) {
	return [
		...shown,
		...(outcome.kind === "refused"
			? [outcome.result.message, ...(outcome.result.remediation ?? [])]
			: []),
	];
}

function expectNoLoopback(lines: readonly string[]) {
	for (const line of lines) expect(line).not.toMatch(LOOPBACK);
}

const noPage = () => {
	throw new Error("a handed-off run must serve no page in the box");
};

function storeOpener() {
	const port = createMemorySecretsPort({ id: "memory" });
	const tokens: (string | undefined)[] = [];
	return {
		port,
		tokens,
		open: async (
			_id: string,
			_coordinates: Readonly<Record<string, string | undefined>>,
			signIn: { reveal(name: string): string | undefined },
		): Promise<SecretStoreOpening> => {
			const token = signIn.reveal("INFISICAL_TOKEN");
			tokens.push(token);
			const store: OpenedSecretStore = {
				id: "infisical",
				port: infisicalSignedInWith(token, port),
				reference: (name) => `infisical://proj/prod/folder/${name}`,
			};
			return { ok: true, store };
		},
	};
}

const LOCATOR = {
	read: async () => ({
		HOBO_SECRET_STORE: "infisical",
		INFISICAL_PROJECT_ID: "proj",
		INFISICAL_SIGN_IN: "typed",
	}),
	write: async () => undefined,
};

// The GitHub App the relay already runs, in the relay's folder: CI reuses it.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const PACT: {
	readonly interactions: readonly {
		readonly request: { readonly method: string; readonly path: string };
		readonly response: { readonly status: number; readonly body: object };
	}[];
} = JSON.parse(
	readFileSync(
		fileURLToPath(
			new URL(
				"../../contracts/pacts/github-app-manifest.pact.json",
				import.meta.url,
			),
		),
		"utf8",
	),
);

const reviewed = createGithubAppManifest({
	name: "HoBo CI",
	relayUrl: "https://ci.hobo.example",
	manifestCallbackUrl: "https://ci.hobo.example/ci/app-bootstrap/callback",
	installationCallbackUrl:
		"https://ci.hobo.example/ci/app-registration/install-callback",
});

function github(): typeof fetch {
	return async (input, init) => {
		const url = new URL(String(input));
		const call = `${init?.method ?? "GET"} ${url.pathname}`;
		if (call.startsWith("GET /app")) {
			const parts =
				new Headers(init?.headers)
					.get("authorization")
					?.replace(/^Bearer /u, "")
					.split(".") ?? [];
			if (
				parts.length !== 3 ||
				!createVerify("RSA-SHA256")
					.update(`${parts[0]}.${parts[1]}`)
					.verify(publicKey, Buffer.from(parts[2] ?? "", "base64url"))
			)
				return new Response(null, { status: 401 });
		}
		const match = PACT.interactions.find(
			(i) => `${i.request.method} ${i.request.path}` === call,
		);
		if (match === undefined) return new Response("{}", { status: 404 });
		const body = {
			...match.response.body,
			...("owner" in match.response.body
				? {
						owner: { id: 4242, type: "User" },
						permissions: reviewed.defaultPermissions,
						events: reviewed.defaultEvents,
					}
				: undefined),
		};
		return Response.json(body, { status: match.response.status });
	};
}

describe("EVAL remote box: hobo ci up --hand-off", () => {
	it("completes from outside with the relay's App, once the owner hands the token to HoBo's capture", async () => {
		const channel = heldOwnerChannel();
		const store = storeOpener();
		const seed = {
			HOBO_CI_GITHUB_APP_PRIVATE_KEY: PEM,
			HOBO_CI_WEBHOOK_SECRET: "whsec",
			HOBO_CI_GITHUB_APP_CLIENT_SECRET: "client-secret",
			HOBO_CI_GITHUB_APP_CLIENT_ID: "Iv1.test",
			HOBO_CI_GITHUB_APP_ID: "777",
			HOBO_CI_SETTINGS: JSON.stringify({
				HOBO_CI_PUBLIC_URL: "https://ci.hobo.example",
				HOBO_CI_GITHUB_OWNER: "octo",
			}),
		};
		for (const [name, value] of Object.entries(seed))
			await store.port.put(name, value);
		const shown: string[] = [];
		const run = () =>
			prepareGithubConnection(
				handOffInput((line) => shown.push(line)),
				{
					env: {
						HOBO_CI_GITHUB_OWNER_ID: "4242",
						HOBO_CI_GITHUB_OWNER_TYPE: "User",
					},
					vault: createTrustedVault(),
					locator: LOCATOR,
					openStore: store.open,
					ownerChannel: channel,
					fetch: github(),
					startPage: noPage,
				},
			);
		const asked = await run();
		const capture = ownerFacingText(shown, asked).find((line) =>
			line.startsWith(`${OWNER_CAPTURE_LINE_PREFIX} name=INFISICAL_TOKEN `),
		);
		const guide = /guide=(\S+)/u.exec(capture ?? "")?.[1] ?? "";
		expect(new URL(guide).protocol).toBe("https:");
		expectNoLoopback(ownerFacingText(shown, asked));
		channel.deposit("INFISICAL_TOKEN", OWNER_TOKEN);
		const outcome = await run();
		if (outcome.kind !== "ready")
			throw new Error(`refused: ${JSON.stringify(outcome)}`);
		expect(outcome).toMatchObject({
			steps: [{ id: "github-app", outcome: "unchanged" }],
		});
		expect(store.tokens.at(-1)).toBe(OWNER_TOKEN);
		expect(channel.holds("INFISICAL_TOKEN")).toBe(false);
		const text = ownerFacingText(shown, outcome).join("\n");
		expect(text).not.toContain(OWNER_TOKEN);
		expect(text).not.toMatch(/credential form|egress/u);
		expectNoLoopback(ownerFacingText(shown, outcome));
	});

	it("without an App or an owner channel, names the HoBo MCP route, never a terminal or a broker", async () => {
		const shown: string[] = [];
		const vault = createTrustedVault();
		vault.put("INFISICAL_TOKEN", OWNER_TOKEN);
		const outcome = await prepareGithubConnection(
			handOffInput((line) => shown.push(line)),
			{
				env: {},
				vault,
				locator: LOCATOR,
				openStore: storeOpener().open,
				startPage: noPage,
			},
		);
		expect(outcome).toMatchObject({
			kind: "refused",
			result: { code: "HOBO_CI_APP_NEEDS_OWNER" },
		});
		const text = ownerFacingText(shown, outcome);
		expectNoLoopback(text);
		expect(text.join("\n")).toContain("through the HoBo MCP server");
		expect(text.join("\n")).not.toMatch(/terminal/u);
		expect(text.join("\n")).not.toContain("--via-workflow");
		expect(text.join("\n")).not.toMatch(/relay/u);
	});
});
