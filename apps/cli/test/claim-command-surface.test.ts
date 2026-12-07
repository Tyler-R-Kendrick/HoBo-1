import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { YardRuntime } from "@hobo/commands";
import { deploymentIdFor, parseArgv } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";

import {
	type RemoteBrokerClient,
	RemoteBrokerClientError,
	type RemoteClaimRequest,
	type RemoteClaimResult,
} from "../src/broker-remote-client.js";
import {
	type ClaimCommandDeps,
	createClaimCommand,
} from "../src/claim-command.js";
import { createDefaultYardRuntime } from "../src/index.js";

const BROKER = "https://public.example.com";

let openStores: RuntimeLocalEventStore[] = [];
const credentialHomes: string[] = [];

afterEach(() => {
	for (const store of openStores) store.close();
	openStores = [];
	for (const home of credentialHomes.splice(0))
		rmSync(home, { recursive: true, force: true });
});

function runtime(): YardRuntime {
	const created = createDefaultYardRuntime();
	// SAFETY: the default runtime factory owns and returns a RuntimeLocalEventStore.
	openStores.push(created.store as RuntimeLocalEventStore);
	return created;
}

function fakeRemote(answer: Partial<RemoteClaimResult> = {}) {
	const calls: RemoteClaimRequest[] = [];
	const unused = async () => {
		throw new Error("Unexpected non-claim operation");
	};
	const client: RemoteBrokerClient = {
		brokerUri: BROKER,
		discover: unused,
		createAnonymousSession: unused,
		place: unused,
		claim: async (input: RemoteClaimRequest) => {
			calls.push(input);
			return {
				deploymentId: "dep-1",
				alreadyClaimed: false,
				owner: { kind: "user", id: "acme" },
				previousOwner: { kind: "user", id: "temp:abc" },
				resources: { web: "https://app.example", kv: "kv://store" },
				primaryUrl: "https://app.example",
				status: "running",
				...answer,
			};
		},
	};
	return {
		calls,
		client,
	};
}

const NO_PRESENTER: NonNullable<ClaimCommandDeps["presenter"]> = {
	presentAuthenticated: async () => null,
	presentAnonymous: () => {
		throw new Error("not used by claim");
	},
};

async function run(
	args: readonly string[],
	options: {
		readonly flags?: Partial<ReturnType<typeof parseArgv>["flags"]>;
		readonly deps?: ClaimCommandDeps;
		readonly cwd?: string;
	} = {},
) {
	const cwd = options.cwd ?? "/tmp/hobo-claim-project";
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-claim-credentials-"));
	credentialHomes.push(hoboHome);
	const env = { HOBO_HOME: hoboHome };
	return createClaimCommand({
		env,
		presenter: NO_PRESENTER,
		...options.deps,
	}).run({
		context: {
			cwd,
			projectDir: cwd,
			identity: null,
			clients: { readApi: "fixture", runtime: "fixture" },
		},
		flags: { ...parseArgv(["claim"]).flags, ...options.flags },
		args: [...args],
		verb: "claim",
		emitProgress: () => {},
	});
}

describe("account argument", () => {
	it("refuses without an account, showing both ways to give one", async () => {
		const result = await run([]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CLAIM_NO_ACCOUNT");
		expect(result.message).toContain("hobo claim <account>");
		expect(result.message).toContain("--to <account>");
	});

	it("accepts the account positionally or via --to", async () => {
		const { client, calls } = fakeRemote();
		for (const [args, flags] of [
			[["acme"], { broker: BROKER, token: "tok" }],
			[[], { to: "acme", broker: BROKER, token: "tok" }],
		] as const) {
			await run(args, {
				flags: { ...flags },
				deps: { createRemoteClient: () => client },
			});
		}
		expect(calls.map((call) => call.account)).toEqual(["acme", "acme"]);
	});

	it("treats an empty account as no account at all", async () => {
		for (const [args, flags] of [
			[[""], {}],
			[[], { to: "" }],
		] as const) {
			expect((await run(args, { flags: { ...flags } })).code).toBe(
				"HOBO_CLAIM_NO_ACCOUNT",
			);
		}
	});
});

describe("remote lane selection", () => {
	it("refuses a token with no broker rather than falling back to local", async () => {
		const result = await run(["acme"], { flags: { token: "tok" } });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CLAIM_NO_BROKER");
		expect((result.remediation ?? []).join(" ")).toContain("--token");
		expect((result.remediation ?? []).join(" ")).toContain("omit both");
	});

	it("refuses a broker with no token, naming where the token comes from", async () => {
		const result = await run(["acme"], { flags: { broker: BROKER } });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CLAIM_NO_TOKEN");
		expect((result.remediation ?? []).join(" ")).toContain("--anonymous");
		expect((result.remediation ?? []).join(" ")).toContain(BROKER);
		expect(result.data).toMatchObject({ brokerUri: BROKER });
	});

	it("accepts the broker under either flag spelling", async () => {
		for (const flags of [
			{ broker: BROKER, token: "tok" },
			{ brokerUri: BROKER, token: "tok" },
		]) {
			const { client } = fakeRemote();
			const result = await run(["acme"], {
				flags,
				deps: { createRemoteClient: () => client },
			});
			expect(result.ok).toBe(true);
			expect(result.data).toMatchObject({ mode: "remote" });
		}
	});

	it("treats an empty token as absent", async () => {
		expect(
			(await run(["acme"], { flags: { broker: BROKER, token: "" } })).code,
		).toBe("HOBO_CLAIM_NO_TOKEN");
	});
});

describe("remote claim", () => {
	it("binds the deployment and reports the URL as preserved", async () => {
		const { client, calls } = fakeRemote();
		const result = await run(["acme"], {
			flags: { broker: BROKER, token: "tok-1" },
			deps: { createRemoteClient: () => client },
		});
		expect(result.ok).toBe(true);
		expect(result.status).toBe("claimed");
		expect(result.data).toMatchObject({
			urlPreserved: true,
			primaryUrl: "https://app.example",
			previousOwner: { id: "temp:abc" },
			owner: { id: "acme" },
		});
		expect(calls[0]).toMatchObject({ claimToken: "tok-1", account: "acme" });
	});

	it("counts the preserved resources in the message", async () => {
		const { client } = fakeRemote();
		const result = await run(["acme"], {
			flags: { broker: BROKER, token: "tok" },
			deps: { createRemoteClient: () => client },
		});
		expect(result.message).toContain("2 resource(s) preserved");
	});

	it("reports a second claim as already bound, not as a failure", async () => {
		const { client } = fakeRemote({ alreadyClaimed: true });
		const result = await run(["acme"], {
			flags: { broker: BROKER, token: "tok" },
			deps: { createRemoteClient: () => client },
		});
		expect(result.ok).toBe(true);
		expect(result.status).toBe("already_claimed");
		expect(result.message).toContain("already bound to acme");
	});

	it("offers the credential when the presenter has one, and claims without", async () => {
		const withNone = fakeRemote();
		await run(["acme"], {
			flags: { broker: BROKER, token: "tok" },
			deps: { createRemoteClient: () => withNone.client },
		});
		expect(withNone.calls[0]).not.toHaveProperty("credential");

		const withSome = fakeRemote();
		await run(["acme"], {
			flags: { broker: BROKER, token: "tok" },
			deps: {
				createRemoteClient: () => withSome.client,
				presenter: {
					presentAuthenticated: async () => ({
						scheme: "bearer-session",
						principal: { kind: "user", id: "user:ada" },
						tenant: "acme",
						accessToken: "tok",
						audience: BROKER,
						expiresAt: "2026-02-01T00:00:00.000Z",
					}),
					presentAnonymous: () => {
						throw new Error("not used");
					},
				},
			},
		});
		expect(withSome.calls[0]).toHaveProperty("credential");
	});

	it("surfaces a broker refusal under its own code, with expiry guidance", async () => {
		const result = await run(["acme"], {
			flags: { broker: BROKER, token: "stale" },
			deps: {
				createRemoteClient: () => ({
					...fakeRemote().client,
					claim: async () => {
						throw new RemoteBrokerClientError(
							"claim token expired",
							"HOBO_CLAIM_TOKEN_EXPIRED",
							{ expiredAt: "2026-01-01T00:00:00.000Z" },
						);
					},
				}),
			},
		});
		expect(result.ok).toBe(false);
		expect(result.status).toBe("remote_claim_failed");
		expect(result.code).toBe("HOBO_CLAIM_TOKEN_EXPIRED");
		expect(result.data).toMatchObject({
			expiredAt: "2026-01-01T00:00:00.000Z",
		});
		expect((result.remediation ?? []).join(" ")).toContain("TTL elapsed");
	});

	it("lets a non-broker throw escape rather than reporting it as a claim failure", async () => {
		await expect(
			run(["acme"], {
				flags: { broker: BROKER, token: "tok" },
				deps: {
					createRemoteClient: () => ({
						...fakeRemote().client,
						claim: async () => {
							throw new TypeError("client is broken");
						},
					}),
				},
			}),
		).rejects.toThrow("client is broken");
	});
});

describe("local lane", () => {
	it("refuses without a wired Yard runtime", async () => {
		const result = await run(["acme"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_NO_RUNTIME");
	});

	it("reports no deployment for a project that was never deployed", async () => {
		const result = await run(["acme"], {
			cwd: "/tmp/hobo-claim-never-deployed",
			deps: { runtime: runtime() },
		});
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CLAIM_NO_DEPLOYMENT");
		expect(result.message).toContain("hobo up");
		expect(result.data).toMatchObject({
			deploymentId: deploymentIdFor("/tmp/hobo-claim-never-deployed"),
		});
	});
});
