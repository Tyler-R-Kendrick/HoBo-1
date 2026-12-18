import {
	createOwnerJobs,
	ONE_PASSWORD_SERVICE_ACCOUNT_EXPIRES_AT,
	type OwnerChannel,
	type OwnerSettingsStore,
	type OwnerStoreDeps,
	openSecretStore,
} from "@hobo/ci";
import type { CommandRunInput, PrepareInput } from "@hobo/cli-shell";
import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort } from "@hobo/identity-core";
import type { SavedSettings } from "@hobo/ui-connect";
import { describe, expect, it } from "vitest";
import { ONE_PASSWORD_TEST_TOKEN } from "../../../ci/test/support/onepassword-service-account.js";

import {
	prepareVercelConnection,
	VERCEL_DEVICE_AUTHORIZATION_URL,
	VERCEL_DEVICE_TOKEN_URL,
} from "../../src/index.js";
import { fakeWorkload, handedOverInfisicalToken } from "../support/workload.js";

function throughMcp(): PrepareInput {
	const run: Pick<CommandRunInput, "emitProgress" | "flags"> = {
		emitProgress: () => undefined,
		flags: { json: true, quiet: false } as CommandRunInput["flags"],
	};
	return {
		action: "up",
		projectDir: "/tmp/hobo-cd-mcp",
		whatIf: false,
		yes: false,
		handOff: true,
		run: run as CommandRunInput,
	};
}

function virtualClock() {
	let at = 0;
	const waits: number[] = [];
	return {
		waits,
		now: () => at,
		sleep: async (ms: number) => {
			waits.push(ms);
			at += ms;
		},
	};
}

function vercel(script: readonly ("pending" | "slow_down" | "denied")[] = []) {
	let approved = false;
	let polls = 0;
	const code = "WXYZ-1234";
	const fetchImpl = async (input: string | URL | Request) => {
		const url = String(input);
		if (url === VERCEL_DEVICE_AUTHORIZATION_URL)
			return Response.json({
				device_code: "device-code",
				user_code: code,
				verification_uri: "https://vercel.com/device",
				verification_uri_complete: `https://vercel.com/device?user_code=${code}`,
				expires_in: 600,
				interval: 5,
			});
		if (url === VERCEL_DEVICE_TOKEN_URL) {
			const scripted = script[polls];
			polls += 1;
			if (scripted === "denied")
				return Response.json({ error: "access_denied" }, { status: 400 });
			if (scripted === "slow_down")
				return Response.json({ error: "slow_down" }, { status: 400 });
			return approved && scripted === undefined
				? Response.json({ access_token: "vercel-token" })
				: Response.json({ error: "authorization_pending" }, { status: 400 });
		}
		if (url.startsWith("https://api.vercel.com/v2/teams"))
			return Response.json({
				teams: [{ id: "team_abc", slug: "acme" }],
				pagination: { next: null },
			});
		return new Response("{}", { status: 404 });
	};
	return {
		fetch: fetchImpl as typeof fetch,
		approve: () => {
			approved = true;
		},
	};
}

function harness(
	provider: ReturnType<typeof vercel>,
	confirm?: OwnerChannel["confirm"],
	selection?: OwnerSettingsStore,
) {
	const clock = virtualClock();
	const jobs = createOwnerJobs();
	const shown: string[] = [];
	const owner: OwnerChannel = {
		openUrl: async () => undefined,
		captureSecret: async () => undefined,
		holds: () => false,
		show: async (url) => {
			shown.push(url);
		},
		...(confirm !== undefined ? { confirm } : undefined),
		jobs,
		...(selection ? { storeSettings: selection } : undefined),
	};
	const port = createMemorySecretsPort({ id: "memory" });
	const store = {
		id: "infisical" as const,
		port,
		reference: (name: string) => `infisical://proj/prod/cd/${name}`,
	};
	const run = () =>
		prepareVercelConnection(throughMcp(), {
			env: {},
			vault: handedOverInfisicalToken(),
			workload: fakeWorkload(),
			ownerChannel: owner,
			locator: selection ?? {
				read: async () => ({
					HOBO_SECRET_STORE: "infisical",
					INFISICAL_PROJECT_ID: "proj",
				}),
				write: async () => undefined,
			},
			openStore: async () => ({ ok: true, store }),
			fetch: provider.fetch,
			sleep: clock.sleep,
			now: clock.now,
			startPage: () => {
				throw new Error("no page through MCP");
			},
		});
	return { clock, jobs, shown, port, run };
}

const LINK = "https://vercel.com/device?user_code=WXYZ-1234";

describe("SPEC cd up through MCP: Vercel's device grant off the request path", () => {
	it("opens an existing 1Password account through the owner channel", async () => {
		const token = ONE_PASSWORD_TEST_TOKEN;
		const kept = createTrustedVault();
		let pending = true;
		const owner: OwnerChannel = {
			privateCaptureAllowed: true,
			vault: kept,
			openUrl: async () => undefined,
			holds: (name) => name === "OP_SERVICE_ACCOUNT_TOKEN" && pending,
			captureSecret: async () => {
				pending = false;
				return token;
			},
			jobs: createOwnerJobs(),
		};
		const saved: SavedSettings = {
			HOBO_SECRET_STORE: "1password",
			OP_VAULT_ID: "a".repeat(26),
		};
		let opens = 0;
		let clientOpens = 0;
		const validate = async () => true;
		const openStore: NonNullable<OwnerStoreDeps["openStore"]> = async (
			id,
			coordinates,
			signIn,
		) => {
			opens += 1;
			return openSecretStore(id, coordinates, signIn, {
				validateOnePasswordServiceAccount: validate,
				onePasswordClient: async (_coordinates, holder) => {
					clientOpens += 1;
					expect(holder.reveal("OP_SERVICE_ACCOUNT_TOKEN")).toBe(token);
					return {
						items: {
							list: async () => [],
							get: async () => {
								throw new Error("fixture vault holds no items");
							},
							create: async (item) => item,
							put: async (item) => item,
						},
					};
				},
			});
		};
		const outcome = await prepareVercelConnection(throughMcp(), {
			env: {},
			ownerChannel: owner,
			openStore,
			validateOnePasswordServiceAccount: validate,
			fetch: async () => Response.json({}, { status: 400 }),
			locator: {
				read: async () => ({ ...saved }),
				write: async (values) => {
					Object.assign(saved, values);
				},
			},
		});
		expect(outcome).toMatchObject({
			kind: "refused",
			result: { code: "HOBO_CD_VERCEL_DEVICE_FAILED" },
		});
		expect(opens).toBeGreaterThan(0);
		expect(clientOpens).toBeGreaterThan(0);
		expect(saved[ONE_PASSWORD_SERVICE_ACCOUNT_EXPIRES_AT] ?? "").not.toBe("");
		expect(kept.reveal("OP_SERVICE_ACCOUNT_TOKEN")).toBe(token);
		expect(JSON.stringify(outcome)).not.toContain(token);
		kept.clear();
	});

	it("refuses a retained 1Password token with no reuse lease before the SDK client opens", async () => {
		const token = ONE_PASSWORD_TEST_TOKEN;
		const kept = createTrustedVault();
		let pending = true;
		const owner: OwnerChannel = {
			privateCaptureAllowed: true,
			vault: kept,
			openUrl: async () => undefined,
			holds: (name) => name === "OP_SERVICE_ACCOUNT_TOKEN" && pending,
			captureSecret: async () => {
				pending = false;
				return token;
			},
			jobs: createOwnerJobs(),
		};
		const validate = async () => true;
		let clientOpens = 0;
		const outcome = await prepareVercelConnection(throughMcp(), {
			env: {},
			ownerChannel: owner,
			openStore: async (id, coordinates, signIn) =>
				openSecretStore(id, coordinates, signIn, {
					validateOnePasswordServiceAccount: validate,
					onePasswordClient: async () => {
						clientOpens += 1;
						return {
							items: {
								list: async () => [],
								get: async () => {
									throw new Error("fixture vault holds no items");
								},
								create: async (item) => item,
								put: async (item) => item,
							},
						};
					},
				}),
			validateOnePasswordServiceAccount: validate,
			fetch: async () => Response.json({}, { status: 400 }),
			locator: {
				read: async () => ({
					HOBO_SECRET_STORE: "1password",
					OP_VAULT_ID: "a".repeat(26),
				}),
				write: async () => undefined,
			},
		});
		expect(clientOpens).toBe(0);
		expect(outcome).toMatchObject({
			kind: "refused",
			result: { code: "HOBO_CD_STORE_UNAVAILABLE" },
		});
		expect(JSON.stringify(outcome)).not.toContain(token);
		kept.clear();
	});

	it("does not write a device grant after the owner changes the store", async () => {
		const controller = new AbortController();
		const selection: OwnerSettingsStore = {
			selectionSignal: controller.signal,
			assertCurrent: () => {
				if (controller.signal.aborted) throw new Error("session changed");
			},
			read: async () => ({
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_PROJECT_ID: "fixture",
				INFISICAL_SIGN_IN: "egress-proxy",
			}),
			write: async () => {},
		};
		const provider = vercel();
		provider.approve();
		let release: (() => void) | undefined;
		let entered: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const polling = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const delayed = {
			...provider,
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				if (String(input) === VERCEL_DEVICE_TOKEN_URL) {
					entered?.();
					await gate;
				}
				return provider.fetch(input, init);
			},
		};
		const h = harness(delayed, undefined, selection);
		await h.run();
		await polling;
		controller.abort();
		release?.();
		await h.jobs.settled();
		expect((await h.port.access("HOBO_CD_VERCEL_TOKEN")).status).not.toBe("ok");
	});
	it("shows only the accepted grant when two starts race for one store", async () => {
		const provider = vercel();
		let starts = 0;
		let releaseStarts: () => void = () => undefined;
		let releasePoll: () => void = () => undefined;
		const bothStarted = new Promise<void>((resolve) => {
			releaseStarts = resolve;
		});
		const pollReady = new Promise<void>((resolve) => {
			releasePoll = resolve;
		});
		const racing = {
			...provider,
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				if (String(input) === VERCEL_DEVICE_AUTHORIZATION_URL) {
					starts += 1;
					if (starts === 2) releaseStarts();
					await bothStarted;
				}
				if (String(input) === VERCEL_DEVICE_TOKEN_URL) await pollReady;
				return provider.fetch(input, init);
			},
		};
		const h = harness(racing);
		const results = await Promise.all([h.run(), h.run()]);
		expect(
			results.every((result) => JSON.stringify(result).includes(LINK)),
		).toBe(true);
		expect(h.shown).toEqual([LINK]);
		provider.approve();
		releasePoll();
		await h.jobs.settled();
	});

	it("does not start another grant if the first finishes while a second starts", async () => {
		const provider = vercel();
		provider.approve();
		let starts = 0;
		let releaseSecond: () => void = () => undefined;
		let secondStarted: () => void = () => undefined;
		const secondReady = new Promise<void>((resolve) => {
			secondStarted = resolve;
		});
		const secondMayFinish = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		const racing = {
			...provider,
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				if (
					String(input) === VERCEL_DEVICE_AUTHORIZATION_URL &&
					++starts === 2
				) {
					secondStarted();
					await secondMayFinish;
				}
				return provider.fetch(input, init);
			},
		};
		const h = harness(racing);
		const first = h.run();
		const second = h.run();
		await secondReady;
		await first;
		await h.jobs.settled();
		releaseSecond();
		expect((await second).kind).toBe("ready");
		expect(h.shown).toEqual([LINK]);
	});
	it("returns at once with the link shown, then the next call finds the connection", async () => {
		const provider = vercel();
		const h = harness(provider);
		const first = await h.run();
		expect(first).toMatchObject({
			kind: "refused",
			result: { code: "HOBO_CD_VERCEL_AWAITING_APPROVAL" },
		});
		expect(JSON.stringify(first)).not.toMatch(/HANDOFF_SILENT|--json/u);
		expect(h.shown).toEqual([LINK]);
		provider.approve();
		await h.jobs.settled();
		expect(await h.port.access("HOBO_CD_VERCEL_TOKEN")).toMatchObject({
			status: "ok",
		});
		const second = await h.run();
		expect(second.kind).toBe("ready");
	});

	it("a call while the owner has not approved yet starts nothing new and repeats the same link", async () => {
		const h = harness(vercel(["pending", "pending"]));
		await h.run();
		const again = await h.run();
		expect(again).toMatchObject({
			result: { code: "HOBO_CD_VERCEL_AWAITING_APPROVAL" },
		});
		expect(JSON.stringify(again)).toContain(LINK);
		expect(h.shown).toEqual([LINK]);
	});

	it("honours slow_down: the next poll waits five seconds longer (RFC 8628 §3.5)", async () => {
		const provider = vercel(["slow_down"]);
		const h = harness(provider);
		await h.run();
		provider.approve();
		await h.jobs.settled();
		expect(h.clock.waits.slice(0, 2)).toEqual([5000, 10000]);
	});

	it("a denied grant is reported on the next call, and the call after starts a fresh one", async () => {
		const h = harness(vercel(["denied"]));
		await h.run();
		await h.jobs.settled();
		const denied = await h.run();
		expect(denied).toMatchObject({
			result: { code: "HOBO_CD_VERCEL_DEVICE_DENIED" },
		});
		const fresh = await h.run();
		expect(fresh).toMatchObject({
			result: { code: "HOBO_CD_VERCEL_AWAITING_APPROVAL" },
		});
		expect(h.shown).toEqual([LINK, LINK]);
	});

	it("through a form: submitted once approved, the same call ends ready on the stored connection", async () => {
		const provider = vercel();
		const asked: string[] = [];
		const h = harness(provider, async ({ url }) => {
			asked.push(url);
			provider.approve();
			return true;
		});
		const outcome = await h.run();
		expect(outcome.kind).toBe("ready");
		expect(asked).toEqual([LINK]);
		expect(h.shown).toEqual([]);
		expect(await h.port.access("HOBO_CD_VERCEL_TOKEN")).toMatchObject({
			status: "ok",
		});
	});

	it("through a form: submitted but denied on Vercel, the same call ends with Vercel's refusal", async () => {
		const h = harness(vercel(["denied"]), async () => true);
		const outcome = await h.run();
		expect(outcome).toMatchObject({
			kind: "refused",
			result: { code: "HOBO_CD_VERCEL_DEVICE_DENIED" },
		});
	});

	it("through a form: closed, the call says it waits, and the next call shows the same link and code again", async () => {
		const asked: string[] = [];
		const h = harness(vercel(["pending", "pending"]), async ({ url }) => {
			asked.push(url);
			return false;
		});
		const first = await h.run();
		expect(first).toMatchObject({
			result: { code: "HOBO_CD_VERCEL_AWAITING_APPROVAL" },
		});
		await h.run();
		expect(asked).toEqual([LINK, LINK]);
	});
});
