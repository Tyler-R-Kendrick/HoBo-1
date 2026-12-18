import { createCipheriv, createDecipheriv, createECDH } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { expect, it, vi } from "vitest";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "../src/json.js";
import { composeHoboMcp } from "../src/mcp-serve.js";
import { createOwnerDevice } from "../src/owner-device.js";
import { deliverPaired } from "../src/owner-device-delivery.js";
import { withOwnerDevice } from "../src/owner-device-host.js";
import { runPairedOperations } from "../src/owner-device-operations.js";
import { recoverStore } from "../src/owner-device-recovery.js";
import {
	forgetDeviceStore,
	hasDeviceStore,
	runOwnerDevice,
} from "../src/owner-device-session.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";

function client(server: ReturnType<typeof createOwnerDevice>) {
	const pair = createECDH("prime256v1");
	const key = pair.generateKeys("base64");
	const shared = pair.computeSecret(server.fingerprint, "base64url");
	function nonce(n: number) {
		const iv = Buffer.alloc(12);
		iv.writeUInt32BE(n, 8);
		return iv;
	}
	function packet(seq: number, value: JsonObject) {
		const c = createCipheriv("aes-256-gcm", shared, nonce(seq * 2));
		const body = Buffer.concat([
			c.update(JSON.stringify(value)),
			c.final(),
			c.getAuthTag(),
		]).toString("base64");
		return { key, seq, body };
	}
	function answer(seq: number, body: string) {
		const b = Buffer.from(body, "base64");
		const d = createDecipheriv("aes-256-gcm", shared, nonce(seq * 2 + 1));
		d.setAuthTag(b.subarray(-16));
		return parseJsonObject(
			Buffer.concat([d.update(b.subarray(0, -16)), d.final()]).toString(),
		);
	}
	return { packet, answer };
}
it("binds a single owner to one private form and rejects tampering, replay and a different device", async () => {
	const device = createOwnerDevice("project");
	const { packet, answer } = client(device);
	const first = packet(0, { code: device.code });
	expect(
		device.packet({ ...first, body: first.body.slice(0, -6) }),
	).toBeUndefined();
	const accepted = device.packet(first);
	expect(accepted).toBeTruthy();
	expect(await device.paired).toBe(true);
	expect(device.packet(first)).toBeUndefined();
	const other = client(device);
	expect(device.packet(other.packet(1, { code: device.code }))).toBeUndefined();
	const pending = device.request("elicitation/create", {
		mode: "form",
		message: "private label",
	});
	const sealed = device.packet(packet(1, {}));
	if (!sealed) throw Error();
	expect(sealed).not.toContain("private label");
	const prompt = answer(1, sealed).prompt;
	if (!isJsonObject(prompt) || !isJsonString(prompt.id)) throw Error();
	const completion = packet(2, {
		answer: { action: "accept", id: prompt.id, content: { value: "fixture" } },
	});
	expect(device.packet(completion)).toBeTruthy();
	expect(device.packet(completion)).toBeUndefined();
	expect(await pending).toEqual({
		action: "accept",
		content: { value: "fixture" },
	});
	device.close();
	expect(device.packet(packet(3, {}))).toBeUndefined();
});
it("withdraws requests on cancellation and limits the owner to one outstanding form", async () => {
	const device = createOwnerDevice("project");
	const { packet } = client(device);
	device.packet(packet(0, { code: device.code }));
	const pending = device.request("elicitation/create", { mode: "form" });
	expect(
		await device.request("elicitation/create", { mode: "form" }),
	).toBeUndefined();
	device.packet(packet(1, { cancel: true }));
	expect(await pending).toBeUndefined();
	expect(device.signal.aborted).toBe(true);
});
it("expires pairings and sessions at the exact deadline", async () => {
	let now = 0;
	const device = createOwnerDevice("project", () => now);
	const active = createOwnerDevice("project", () => now);
	active.packet(client(active).packet(0, { code: active.code }));
	now = 600000;
	expect(
		device.packet(client(device).packet(0, { code: device.code })),
	).toBeUndefined();
	expect(await device.paired).toBe(false);
	expect(active.active()).toBe(true);
	now = 1800000;
	expect(active.active()).toBe(false);
});
it("closes after five wrong codes without starting the operation", async () => {
	const device = createOwnerDevice("project");
	for (let i = 0; i < 5; i++)
		expect(
			device.packet(client(device).packet(0, { code: "wrong" })),
		).toBeUndefined();
	expect(await device.paired).toBe(false);
	expect(device.signal.aborted).toBe(true);
});
it.each([
	"http://example.org",
	"https://example.org/path",
	"https://user@example.org",
])("rejects noncanonical portal %s", async (origin) => {
	const run = vi.fn(),
		announce = vi.fn();
	await expect(
		withOwnerDevice({ origin, port: 0, scope: "test", announce }, run),
	).rejects.toThrow();
	expect(run).not.toHaveBeenCalled();
	expect(announce).not.toHaveBeenCalled();
});

it.skipIf(!supportsOwnerGuard())(
	"resumes only the selected family and closes on refusal before invoking a second operation",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "owner-device-"));
		vi.stubEnv("XDG_STATE_HOME", cwd);
		vi.stubEnv("XDG_CONFIG_HOME", cwd);
		const port = createMemorySecretsPort({ id: "fixture" });
		const mcp = composeHoboMcp({
			output: new PassThrough(),
			projectDir: cwd,
			remote: true,
			ephemeralOwner: true,
			ownerSignIn: async () => ({
				kind: "owner",
				owner: {
					id: "bitwarden",
					chosen: true,
					missing: [],
					handOffSignIn: undefined,
					opened: {
						id: "bitwarden",
						port,
						reference: (name) => `owner://${name}`,
					},
					infisicalFolder: undefined,
					unopened: undefined,
					stage: async () => {
						throw Error();
					},
				},
			}),
		});
		const calls = vi.spyOn(mcp.server, "callTool");
		const scope = { cwd, family: "ci" as const };
		const signal = new AbortController().signal;
		const revision = "a".repeat(40);
		try {
			await expect(
				runPairedOperations(
					mcp,
					scope,
					async () => ({ action: "decline" }),
					signal,
					revision,
					vi.fn(),
					async () => {},
				),
			).rejects.toThrow();
			expect(calls).not.toHaveBeenCalled();
			let form = 0;
			calls.mockImplementation(async () => ({
				ok: true,
				code: "HOBO_OTHER",
				tool: "ci",
				status: "ok",
				output: null,
			}));
			await expect(
				runPairedOperations(
					mcp,
					scope,
					async (_method, params) => {
						if (params.paused) {
							expect(params.retry).toBe(false);
							expect(mcp.sessions.status(cwd, "ci").established).toBe(true);
							return { action: "decline", content: {} };
						}
						form++;
						expect(calls).not.toHaveBeenCalled();
						if (form === 1)
							return { action: "accept", content: { approved: true } };
						if (form === 3) {
							expect(params.canGoBack).toBe(true);
							return { action: "decline", content: {} };
						}
						if (form === 5)
							return {
								action: "accept",
								content: {
									BWS_SERVER: "us",
									BITWARDEN_SERVER_URL: "bad-address",
								},
							};
						if (form === 6) {
							expect(params.retry).toBe(true);
							expect(JSON.stringify(params)).not.toContain("bad-address");
							return { action: "accept", content: {} };
						}
						if (form === 7)
							return { action: "accept", content: { BWS_SERVER: "us" } };
						expect([2, 4]).toContain(form);
						return { action: "accept", content: { store: "bitwarden" } };
					},
					signal,
					revision,
					vi.fn(),
					async () => {},
				),
			).rejects.toThrow("Owner operation failed.");
			expect(calls).toHaveBeenCalledOnce();
			expect(calls.mock.calls[0]?.[1]).toMatchObject({
				cwd,
				args: expect.arrayContaining(["preview", revision]),
			});
			expect(mcp.sessions.status(cwd, "ci").established).toBe(true);
			expect(mcp.sessions.status(cwd, "cd").established).toBe(false);
			expect(form).toBe(7);
			const approve = vi.fn(async () => ({
				action: "accept",
				content: { approved: true, store: "bitwarden", BWS_SERVER: "us" },
			}));
			calls.mockClear();
			calls.mockImplementation(async (_name, args) =>
				promoted(
					JSON.stringify(args).includes("production")
						? "production"
						: "preview",
				),
			);
			const check = vi.fn(async () => {});
			await runPairedOperations(
				mcp,
				scope,
				approve,
				signal,
				revision,
				vi.fn(),
				check,
			);
			expect(approve).toHaveBeenCalledOnce();
			expect(check).toHaveBeenCalledTimes(2);
			expect(calls.mock.calls.map((call) => call[1])).toEqual(
				["preview", "production"].map((target) => ({
					cwd,
					args: [
						"deploy",
						"--ref",
						"main",
						"--sha",
						revision,
						"--target",
						target,
						"--build",
						"prebuilt",
						"--provision",
						"--wait",
					],
				})),
			);
			calls.mockClear();
			const controller = new AbortController();
			await expect(
				runPairedOperations(
					mcp,
					scope,
					approve,
					controller.signal,
					revision,
					(status) => {
						if (status === "completed") controller.abort();
					},
					check,
				),
			).rejects.toThrow();
			expect(calls).toHaveBeenCalledOnce();
		} finally {
			await mcp.close();
			vi.unstubAllEnvs();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

it("starts the countdown only on a single same-origin invitation submission", async () => {
	const listener = createServer().listen(0, "127.0.0.1");
	await once(listener, "listening");
	const address = listener.address();
	listener.close();
	await once(listener, "close");
	if (!address || isJsonString(address)) throw Error();
	const port = address.port;
	const host = "owner.example.test",
		origin = `https://${host}`;
	const abort = new AbortController();
	const invite = Promise.withResolvers<string>();
	const run = vi.fn(),
		announce = vi.fn();
	const task = withOwnerDevice(
		{
			origin,
			port,
			scope: "test",
			invite: invite.resolve,
			announce,
			signal: abort.signal,
		},
		run,
	);
	const get = (path: string, source?: string) =>
		new Promise<{
			status: number | undefined;
			body: string;
			location: string | undefined;
		}>((resolve, reject) => {
			const req = request(
				{
					hostname: "127.0.0.1",
					port,
					path,
					method: source ? "POST" : "GET",
					headers: source
						? {
								host,
								origin: source,
								"content-type": "application/x-www-form-urlencoded",
							}
						: { host },
				},
				(res) => {
					let body = "";
					res.setEncoding("utf8");
					res.on("data", (chunk) => {
						body += chunk;
					});
					res.on("end", () =>
						resolve({
							status: res.statusCode,
							body,
							location: res.headers.location,
						}),
					);
				},
			);
			req.on("error", reject);
			req.end();
		});
	try {
		const path = new URL(await invite.promise).pathname;
		expect((await get(path)).body).toContain("Start pairing");
		expect((await get(path, "https://other.example.test")).status).toBe(403);
		expect(announce).not.toHaveBeenCalled();
		const started = await get(path, origin);
		expect(started.status).toBe(303);
		expect((await get(path, origin)).status).toBe(403);
		expect(announce).toHaveBeenCalledOnce();
		const notice = announce.mock.calls[0]?.[0];
		expect(started.location).toBe(notice.verificationUri);
		const page = await get(new URL(notice.verificationUri).pathname);
		expect(page.body).toContain("Code expires in");
		expect(page.body).not.toContain(notice.userCode);
		expect(run).not.toHaveBeenCalled();
	} finally {
		abort.abort();
		await expect(task).rejects.toThrow("authorization ended");
	}
});
it("preserves the public store refusal through shutdown", () => {
	const d = createOwnerDevice("test");
	const c = client(d);
	const stage = "HoBo · refused · HOBO_OWNER_SIGN_IN";
	d.progress(stage);
	d.progress("Stopped");
	expect(c.answer(0, d.packet(c.packet(0, { code: d.code })) ?? "").stage).toBe(
		stage,
	);
	d.close();
});
it("requires a deliberate retry and never replays approval or exposes provider data", async () => {
	const controller = new AbortController();
	const result = {
		structuredContent: {
			status: "sign-in-needed",
			code: "HOBO_CI_BITWARDEN_API_KEY_REJECTED",
			reason: "private-fixture",
		},
	};
	const decline = vi.fn(async () => ({ action: "decline", content: {} }));
	const choose = vi.fn(async () => result);
	expect(await recoverStore(decline, controller.signal, choose)).toBe(result);
	expect(choose).toHaveBeenCalledOnce();
	expect(decline).toHaveBeenCalledOnce();
	expect(JSON.stringify(decline.mock.calls)).not.toContain("private-fixture");
	const approve = vi.fn(async () => ({
		action: "accept",
		content: { done: true },
	}));
	const outcome = await recoverStore(
		approve,
		controller.signal,
		async (ask) => {
			await ask("elicitation/create", {
				mode: "form",
				requestedSchema: { properties: { done: { type: "boolean" } } },
			});
			return result;
		},
	);
	expect(outcome).toBe(result);
	expect(approve).toHaveBeenCalledOnce();
});
it("stops on cancellation during a correction", async () => {
	const controller = new AbortController();
	const choose = vi.fn(async () => ({
		structuredContent: { status: "invalid" },
	}));
	await expect(
		recoverStore(
			async () => {
				controller.abort();
				return { action: "accept", content: {} };
			},
			controller.signal,
			choose,
		),
	).rejects.toThrow();
	expect(choose).toHaveBeenCalledOnce();
});
function promoted(node: string, freightId = "freight", state = "PROMOTED") {
	return {
		ok: true,
		tool: "ci",
		status: "ok",
		code: "HOBO_CI_DEPLOYED",
		output: { data: { delivery: { node, state, freightId } } },
	};
}

it("keeps the session and retries only the paused target after explicit correction", async () => {
	const check = vi.fn(async () => {});
	let corrected = false;
	const send = vi.fn(async (target: string) => {
		if (target === "production" && !corrected)
			return {
				ok: false,
				tool: "ci",
				status: "error",
				code: "HOBO_CI_DEPLOY_YARD_UNREADABLE",
				output: null,
			};
		return promoted(target);
	});
	const outcomes = await deliverPaired(
		async (_method, params) => {
			expect(params).toMatchObject({
				paused: true,
				target: "production",
				retry: true,
			});
			corrected = true;
			return { action: "accept", content: {} };
		},
		new AbortController().signal,
		vi.fn(),
		check,
		() => true,
		send,
	);
	expect(send.mock.calls.flat()).toEqual([
		"preview",
		"production",
		"production",
	]);
	expect(outcomes).toHaveLength(2);
	expect(check).toHaveBeenCalledTimes(3);
});

it.each([
	"in-flight",
	"network",
	"wrong-target",
	"mutation",
	"different-freight",
])("pauses without replay after %s", async (reason) => {
	const send = vi.fn(async (target: string) => {
		if (reason === "network") throw Error("private-fixture");
		if (reason === "wrong-target") return promoted("production");
		if (reason === "different-freight") return promoted(target, target);
		if (reason === "mutation")
			return {
				...promoted(target),
				ok: false,
				code: "HOBO_CI_DEPLOY_AUTH_REQUIRED",
			};
		return promoted(target, "freight", "IN_PROGRESS");
	});
	const prompt = vi.fn(async (_method: string, params: JsonObject) => {
		expect(params.retry).toBe(false);
		expect(JSON.stringify(params)).not.toContain("private-fixture");
		return { action: "accept", content: {} };
	});
	await expect(
		deliverPaired(
			prompt,
			new AbortController().signal,
			vi.fn(),
			async () => {},
			() => true,
			send,
		),
	).rejects.toThrow("Owner operation failed.");
	expect(prompt).toHaveBeenCalledOnce();
	expect(send).toHaveBeenCalledTimes(reason === "different-freight" ? 2 : 1);
});

it("rechecks the owner session before resuming a paused delivery", async () => {
	let connected = true;
	const send = vi.fn(async () => promoted("preview"));
	await expect(
		deliverPaired(
			async () => {
				connected = false;
				return { action: "accept", content: {} };
			},
			new AbortController().signal,
			vi.fn(),
			async () => {
				throw Error();
			},
			() => connected,
			send,
		),
	).rejects.toThrow("Owner session closed.");
	expect(send).not.toHaveBeenCalled();
});

it("resumes a pending form, rotates the encrypted ticket and keeps the original expiry", async () => {
	let time = 1000;
	const device = createOwnerDevice("relay", () => time);
	const first = client(device);
	const opened = device.packet(first.packet(0, { code: device.code }));
	if (!opened) throw Error();
	const original = first.answer(0, opened);
	const resume = original.resume;
	if (!isJsonString(resume)) throw Error();
	expect(opened).not.toContain(resume);
	const pending = device.request("elicitation/create", {
		mode: "form",
		message: "retry",
	});
	time += 700000;
	const next = client(device);
	expect(
		device.packet(client(device).packet(0, { code: device.code })),
	).toBeUndefined();
	expect(
		device.packet(client(device).packet(0, { resume: "z".repeat(64) })),
	).toBeUndefined();
	expect(device.packet(first.packet(1, {}))).toBeTruthy();
	const handshake = next.packet(0, { resume });
	const reply = device.packet(handshake);
	if (!reply) throw Error();
	const restored = next.answer(0, reply);
	expect(restored.deadline).toBe(original.deadline);
	expect(restored.resume).not.toBe(resume);
	expect(device.packet(first.packet(2, {}))).toBeUndefined();
	expect(device.packet(handshake)).toBeUndefined();
	expect(device.packet(client(device).packet(0, { resume }))).toBeUndefined();
	if (!isJsonObject(restored.prompt)) throw Error();
	expect(
		device.packet(
			next.packet(1, {
				answer: { id: restored.prompt.id, action: "accept", content: {} },
			}),
		),
	).toBeTruthy();
	expect(await pending).toEqual({ action: "accept", content: {} });
	time = 1801000;
	expect(
		device.packet(client(device).packet(0, { resume: restored.resume })),
	).toBeUndefined();
	expect(device.signal.aborted).toBe(true);
});

it.skipIf(!supportsOwnerGuard())(
	"restores an approved CI store on a fresh host without showing sign-in again",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "paired-cache-"));
		vi.stubEnv("XDG_STATE_HOME", cwd);
		vi.stubEnv("XDG_CONFIG_HOME", cwd);
		const port = createMemorySecretsPort({ id: "fixture" });
		const secret = "synthetic-stored-test-session";
		let opens = 0;
		let revoked = false;
		const create = () =>
			composeHoboMcp({
				projectDir: cwd,
				output: new PassThrough(),
				remote: true,
				ephemeralOwner: true,
				ownerSignIn: async ({ vault }) => {
					if (opens++ === 0) vault.put("BWS_ACCESS_TOKEN", secret);
					else if (vault.reveal("BWS_ACCESS_TOKEN") !== secret)
						throw Error("Missing scoped selection.");
					if (revoked) throw Error("Provider rejected the saved session.");
					return {
						kind: "owner",
						owner: {
							id: "bitwarden",
							chosen: true,
							missing: [],
							handOffSignIn: undefined,
							opened: {
								id: "bitwarden",
								port,
								reference: (name) => `owner://${name}`,
							},
							infisicalFolder: undefined,
							unopened: undefined,
							stage: async () => {
								throw Error();
							},
						},
					};
				},
			});
		const request = vi.fn(async (_method: string, params: JsonObject) => {
			const schema = params.requestedSchema;
			if (!isJsonObject(schema) || !isJsonObject(schema.properties))
				throw Error("No schema");
			if (schema.properties.approved)
				return { action: "accept", content: { approved: true } };
			if (schema.properties.store)
				return { action: "accept", content: { store: "bitwarden" } };
			if (schema.properties.BWS_SERVER)
				return { action: "accept", content: { BWS_SERVER: "us" } };
			throw Error("Unexpected authentication request");
		});
		async function run(policy: "remember" | "reuse-only") {
			const mcp = create();
			try {
				const calls = vi
					.spyOn(mcp.server, "callTool")
					.mockImplementation(async (_name, args) =>
						promoted(
							JSON.stringify(args).includes("production")
								? "production"
								: "preview",
						),
					);
				await runPairedOperations(
					mcp,
					{ cwd, family: "ci" },
					request,
					new AbortController().signal,
					"a".repeat(40),
					vi.fn(),
					async () => {},
					policy,
				);
				expect(calls).toHaveBeenCalledTimes(2);
				expect(mcp.sessions.status(cwd, "ci").established).toBe(true);
				expect(mcp.sessions.status(cwd, "cd").established).toBe(false);
				expect(JSON.stringify(request.mock.calls)).not.toContain(secret);
			} finally {
				await mcp.close();
			}
		}
		try {
			await run("remember");
			expect(hasDeviceStore(cwd)).toBe(true);
			expect(request).toHaveBeenCalledTimes(3);
			request.mockClear();
			await run("reuse-only");
			expect(request).toHaveBeenCalledOnce();
			expect(opens).toBe(2);
			revoked = true;
			for (const policy of ["reuse-only", "remember"] as const) {
				request.mockClear();
				await expect(run(policy)).rejects.toThrow("No reusable sign-in");
				expect(request).toHaveBeenCalledOnce();
			}
			expect(opens).toBe(4);
			forgetDeviceStore(cwd);
			expect(hasDeviceStore(cwd)).toBe(false);
			request.mockClear();
			await expect(run("reuse-only")).rejects.toThrow("No reusable sign-in");
			expect(request).toHaveBeenCalledOnce();
			expect(opens).toBe(4);
			const announce = vi.fn();
			await expect(
				runOwnerDevice({
					origin: "https://owner.example.test",
					port: 0,
					announce,
					cwd,
					revision: "a".repeat(40),
					storePolicy: "reuse-only",
				}),
			).rejects.toThrow("No reusable sign-in");
			expect(announce).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

it.skipIf(!supportsOwnerGuard())(
	"does not request a sign-in when persistence is unavailable",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "owner-selection-"));
		vi.stubEnv("XDG_STATE_HOME", cwd);
		try {
			await mkdir(join(cwd, ".git"));
			const announce = vi.fn(),
				report = vi.fn();
			for (const storePolicy of ["reuse-only", "remember"] as const) {
				await expect(
					runOwnerDevice({
						origin: "https://owner.example.test",
						cwd,
						revision: "a".repeat(40),
						port: 0,
						storePolicy,
						announce,
						report,
					}),
				).rejects.toThrow("storage unavailable");
			}
			expect(report).toHaveBeenCalledWith(
				"refused",
				"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
			);
			expect(announce).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

it("recovers only an unacknowledged handshake without accepting a replay", async () => {
	let now = 100;
	const device = createOwnerDevice("project", () => now);
	const peer = client(device);
	const first = peer.packet(0, { code: device.code });
	const reply = device.packet(first);
	expect(reply).toBeTruthy();
	expect(device.packet(first)).toBeUndefined();
	expect(device.packet({ recover: first })).toBe(reply);
	expect(
		device.packet({ recover: { ...first, body: first.body.slice(2) } }),
	).toBeUndefined();
	expect(device.packet({ recover: first, extra: true })).toBeUndefined();
	expect(device.packet({ recover: { ...first, seq: 1 } })).toBeUndefined();
	expect(device.packet(peer.packet(1, {}))).toBeTruthy();
	expect(device.packet({ recover: first })).toBeUndefined();
	if (!reply) throw Error();
	const next = client(device);
	const rotated = next.packet(0, { resume: peer.answer(0, reply).resume });
	const after = device.packet(rotated);
	expect(after).toBeTruthy();
	expect(device.packet({ recover: first })).toBeUndefined();
	expect(device.packet({ recover: rotated })).toBe(after);
	now += 1800000;
	expect(device.packet({ recover: rotated })).toBeUndefined();
	expect(device.signal.aborted).toBe(true);
});

it("retries only read failures within the budget and stops on cancellation or invalid data", async () => {
	const { readOwnerSession } = await import("../src/owner-device-failure.js");
	const idle = new AbortController();
	const busy = Object.assign(Error("private path"), { code: "EBUSY" });
	const read = vi
		.fn()
		.mockRejectedValueOnce(busy)
		.mockRejectedValueOnce(busy)
		.mockResolvedValue(true);
	expect(await readOwnerSession(read, idle.signal)).toBe(true);
	expect(read).toHaveBeenCalledTimes(3);
	const unavailable = vi.fn(() => {
		throw busy;
	});
	await expect(
		readOwnerSession(unavailable, idle.signal),
	).rejects.toMatchObject({ code: "HOBO_OWNER_STORAGE_BUSY" });
	expect(unavailable).toHaveBeenCalledTimes(3);
	const invalid = vi.fn(() => {
		throw Object.assign(Error(), { code: "HOBO_OWNER_SELECTION_INVALID" });
	});
	await expect(readOwnerSession(invalid, idle.signal)).rejects.toMatchObject({
		code: "HOBO_OWNER_SELECTION_INVALID",
	});
	expect(invalid).toHaveBeenCalledOnce();
	const cancelled = vi.fn(() => {
		idle.abort();
		return true;
	});
	await expect(readOwnerSession(cancelled, idle.signal)).rejects.toMatchObject({
		code: "HOBO_OWNER_CANCELLED",
	});
	await expect(readOwnerSession(cancelled, idle.signal)).rejects.toMatchObject({
		code: "HOBO_OWNER_CANCELLED",
	});
	expect(cancelled).toHaveBeenCalledOnce();
});

it("refuses cancellation before opening the host and preserves only a typed outcome", async () => {
	const controller = new AbortController();
	controller.abort(Error("private reason"));
	const announce = vi.fn();
	await expect(
		runOwnerDevice({
			origin: "https://owner.example.test",
			cwd: "./",
			revision: "a".repeat(40),
			port: 0,
			signal: controller.signal,
			announce,
			storePolicy: "reuse-only",
		}),
	).rejects.toMatchObject({
		code: "HOBO_OWNER_CANCELLED",
		message: "Owner device authorization ended.",
	});
	expect(announce).not.toHaveBeenCalled();
});
