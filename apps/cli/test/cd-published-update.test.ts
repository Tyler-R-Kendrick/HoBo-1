import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	createPublishedUpdateAdapter,
	type PublishedUpdateHost,
	type PublishedUpdatePlan,
	type PublishedUpdateReader,
} from "../src/cd-published-update.js";
import { runCdReleaseCommand } from "../src/cd-release-cli.js";

const ctx = {
	tenant: "north",
	principal: { kind: "service" as const, id: "cd" },
	now: () => 1000,
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const dispose: (() => void)[] = [];
afterEach(() => {
	while (dispose.length) dispose.pop()?.();
});
const id = (n: number) =>
	`aaaaaaaa-bbbb-cccc-dddd-${String(n).padStart(12, "0")}`;
const projectId = id(1);
const source = Buffer.from("published module");
const hash = createHash("sha256").update(source).digest("base64url");
const fingerprint = sha256Digest(Buffer.from("native-api"));
const compatibilityDigest = sha256Digest(Buffer.from("compatible"));
const keyDigest = sha256Digest(
	publicKey.export({ format: "der", type: "spki" }),
);
const marker = "synthetic-credential";
function document(updateId: string) {
	const bytes = Buffer.from(
		JSON.stringify({
			id: updateId,
			runtimeVersion: "2.1.0",
			extra: { eas: { projectId } },
			launchAsset: { key: "launch", hash, url: "https://cdn.example/launch" },
			assets: [{ key: "icon", hash, url: "https://cdn.example/icon" }],
		}),
	);
	return {
		bytes,
		keyId: "root",
		algorithm: "rsa-v1_5-sha256",
		signature: sign("RSA-SHA256", bytes, privateKey),
	};
}
function group(start: number) {
	function pin(updateId: string) {
		return {
			updateId,
			runtimeVersion: "2.1.0",
			nativeFingerprint: fingerprint,
			manifestDigest: sha256Digest(document(updateId).bytes),
		};
	}
	return {
		projectId,
		branchId: id(start),
		groupId: id(start + 1),
		headRevision: "r1",
		ios: pin(id(start + 2)),
		android: pin(id(start + 3)),
	};
}
const before = group(10),
	after = group(20);
const plan: PublishedUpdatePlan = {
	tenant: ctx.tenant,
	accountId: "owner",
	current: {
		projectId,
		channel: "production",
		branchId: before.branchId,
		revision: "v1",
	},
	action: "promote",
	previous: before,
	selected: after,
	signingKeyDigest: keyDigest,
	compatibilityDigest,
};

function fixture(guarded = true) {
	const dir = mkdtempSync(join(tmpdir(), "published-update-"));
	dispose.push(() => rmSync(dir, { recursive: true, force: true }));
	const state = {
		mapping: { ...plan.current },
		lost: false,
		authorized: true,
		observed: true,
		signature: true,
		missing: false,
		drift: false,
		race: false,
		lag: false,
		expired: false,
		writes: 0,
		served: [] as string[],
	};
	const reader: PublishedUpdateReader = {
		async readChannel() {
			return { ...state.mapping };
		},
		async readEligibleHead(_, branch) {
			const value = branch === before.branchId ? before : after;
			return state.drift ? { ...value, headRevision: "r2" } : value;
		},
		async readPublished(_, groupId, client) {
			const item = groupId === before.groupId ? before : after;
			const result = document(item[client.platform].updateId);
			if (!state.signature) result.signature.fill(0);
			return result;
		},
		async readServed(_project, _channel, client) {
			const item =
				state.lag || state.mapping.branchId === before.branchId
					? before
					: after;
			const receipt = item[client.platform].updateId;
			state.served.push(receipt);
			return document(receipt);
		},
		async readAsset(_project, _update, key) {
			return key === "icon" && state.missing ? new Uint8Array() : source;
		},
	};
	const control: NonNullable<PublishedUpdateHost["control"]> = {
		guardsChannelRevision: true,
		guardsEligibleHeads: true,
		async compatibility(input) {
			return {
				compatibilityDigest,
				expiresAt: state.expired ? 500 : 3000,
				recovery: {
					predecessorId: input.previous.groupId,
					restoreDatabase: false,
				},
			};
		},
		async authorize(input) {
			return state.authorized && ["promote", "restore"].includes(input.action);
		},
		async previouslyObserved() {
			return state.observed;
		},
		async compareAndSet(input, _operation, token) {
			if (
				state.race ||
				state.mapping.revision !== input.current.revision ||
				state.drift
			)
				return "conflict";
			if (token !== marker) throw new Error("wrong credential");
			state.writes++;
			state.mapping = {
				...state.mapping,
				branchId: input.selected.branchId,
				revision: `v${state.writes + 1}`,
			};
			if (state.lost) throw new Error(marker);
			return "accepted";
		},
	};
	const host: PublishedUpdateHost = {
		accountId: "owner",
		projectId,
		credentialRef: "owner://EXPO",
		signingKey: publicKey,
		keyId: "root",
		async openReader(token) {
			if (token !== marker) throw new Error("wrong credential");
			return reader;
		},
		async verifyRevision(value) {
			return {
				level: "provider-revision-only",
				revision: {
					provider: "expo",
					account: "owner",
					project: projectId,
					id: value.groupId,
				},
			};
		},
		...(guarded ? { control } : undefined),
	};
	function connect() {
		const store = createRuntimeLocalEventStore({
			dataDir: dir,
			clock: createManualClock("2026-10-29T12:00:00Z"),
		});
		dispose.push(() => store.close());
		return createPublishedUpdateAdapter(
			host,
			{
				async resolve(ref) {
					if (ref !== host.credentialRef) throw new Error("wrong locator");
					return { token: marker };
				},
			},
			store,
			ctx.tenant,
		);
	}
	return { state, connect, adapter: connect() };
}
function operation(input = plan) {
	const adapter = fixture();
	const provider = adapter.adapter.operation(input);
	return {
		...adapter,
		provider,
		ref: {
			operationId: sha256Digest(Buffer.from("approve")),
			requestDigest: provider.requestDigest,
			fence: 1n,
		},
	};
}

describe("published Expo updates", () => {
	it("inspects an owner-scoped signed Expo snapshot via the CLI without granting a channel write", async () => {
		const observer = generateKeyPairSync("ed25519");
		const snapshotUrl = "https://mirror.example/eas/snapshot.json";
		const inspection = JSON.stringify({
			plan,
			keyId: "root",
			snapshotUrl,
			signingKeyPem: publicKey.export({ format: "pem", type: "spki" }),
			observerKeyPem: observer.publicKey.export({
				format: "pem",
				type: "spki",
			}),
		});
		const blobs = new Map<string, Buffer>();
		function remember(bytes: Buffer) {
			blobs.set(
				new URL(`sha256/${sha256Digest(bytes).slice(7)}`, snapshotUrl).href,
				bytes,
			);
		}
		remember(source);
		const published = [
			before.ios,
			before.android,
			after.ios,
			after.android,
		].map(({ updateId }) => {
			const { bytes, keyId, algorithm, signature } = document(updateId);
			remember(bytes);
			return {
				updateId,
				keyId,
				algorithm,
				signature: signature.toString("base64"),
			};
		});
		const payload = {
			plan,
			observedAt: Date.now(),
			published,
			served: { ios: before.ios.updateId, android: before.android.updateId },
		};
		const signature = sign(
			null,
			Buffer.from(planIdentity(["hobo.expo-snapshot/v1", payload])),
			observer.privateKey,
		).toString("base64");
		const calls: string[] = [];
		let observations = 0;
		let revoked = false;
		const fetchImpl: typeof fetch = async (input, init) => {
			const request = new Request(input, init);
			calls.push(request.method);
			if (
				request.headers.get("authorization") !== `Bearer ${marker}` ||
				request.redirect !== "error"
			)
				throw new Error("wrong session");
			if (request.url === snapshotUrl) {
				observations++;
				return Response.json({ payload, signature });
			}
			const bytes = blobs.get(request.url);
			return bytes
				? new Response(Uint8Array.from(bytes))
				: new Response(null, { status: 404 });
		};
		const guide = readFileSync(
			join(import.meta.dirname, "..", "CD.md"),
			"utf8",
		);
		const lines = guide
			.split("\n")
			.filter((line) => line.startsWith("hobo cd inspect-expo "));
		expect(lines).toEqual([
			`hobo cd inspect-expo --project ${projectId} --channel production --group ${after.groupId} --json`,
		]);
		const args = lines[0]?.split(/\s+/u).slice(2) ?? [];
		const run = (...extra: string[]) =>
			runCdReleaseCommand([...args, ...extra], {
				cwd: "/",
				env: {},
				fetch: fetchImpl,
				credentials: {
					async resolve(ref, scope) {
						if (scope !== "cd:source:read" || revoked) return { token: "" };
						if (ref === "owner://HOBO_CD_EXPO_INSPECTION")
							return { token: inspection };
						return {
							token: ref === "owner://HOBO_CD_EXPO_READER" ? marker : "",
						};
					},
				},
			});
		const result = await run();
		expect(result.stdout).toContain('"mutation":"UNSUPPORTED"');
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('"live":false');
		expect(result.stdout).toContain(after.ios.updateId);
		expect(result.stdout).toContain(after.android.updateId);
		expect(result.stdout).not.toContain(marker);
		expect(observations).toBe(2);
		const count = calls.length;
		expect((await run("--promote")).exitCode).toBe(1);
		revoked = true;
		expect((await run()).stdout).toContain("APPROVAL_REQUIRED");
		expect(calls).toHaveLength(count);
		revoked = false;
		payload.observedAt--;
		expect((await run()).stdout).toContain("UNTRUSTED_PUBLISHER");
		expect(new Set(calls)).toEqual(new Set(["GET"]));
	});
	it("resolves exact iOS and Android IDs, then independently verifies both served manifests", async () => {
		const f = operation();
		const evidence = await f.adapter.inspect(plan, ctx);
		expect(evidence.group.ios.updateId).toBe(id(22));
		expect(evidence.group.android.updateId).toBe(id(23));
		expect(evidence.actions.map((value) => value.operation)).toContain(
			"promote",
		);
		expect(f.state.writes).toBe(0);
		const digest = await f.provider.send(f.ref, ctx);
		expect(f.state.served.slice(-2)).toEqual([id(22), id(23)]);
		expect(await f.provider.observe(f.ref, ctx)).toEqual({
			status: "accepted",
			evidenceDigest: digest,
		});
		expect(f.state.writes).toBe(1);
		expect(JSON.stringify(evidence)).not.toContain(marker);
	});
	it("exposes inspection alone on a mutable-only provider", async () => {
		const f = fixture(false);
		const evidence = await f.adapter.inspect(plan, ctx);
		expect(evidence.decision).toBe("UNSUPPORTED");
		expect(
			evidence.actions.every((action) => action.operation === "inspect"),
		).toBe(true);
		const op = f.adapter.operation(plan);
		await expect(
			op.send(
				{
					operationId: compatibilityDigest,
					requestDigest: op.requestDigest,
					fence: 1n,
				},
				ctx,
			),
		).rejects.toMatchObject({ code: "UNSUPPORTED" });
		expect(f.state.writes).toBe(0);
	});
	it("reconciles a lost response after a restart and makes no claim about an older client", async () => {
		const f = operation();
		f.state.lost = true;
		await expect(f.provider.send(f.ref, ctx)).rejects.toMatchObject({
			code: "UNKNOWN_OUTCOME",
		});
		const restart = f.connect();
		f.state.lag = true;
		expect(await restart.operation(plan).observe(f.ref, ctx)).toEqual({
			status: "unknown",
		});
		f.state.lag = false;
		expect(await restart.operation(plan).observe(f.ref, ctx)).toMatchObject({
			status: "accepted",
		});
		await restart.operation(plan).send(f.ref, ctx);
		expect(f.state.writes).toBe(1);
		const calls = f.state.served.length;
		expect(
			await restart.observeClient(
				plan,
				{
					platform: "ios",
					runtimeVersion: "1.0.0",
					nativeFingerprint: fingerprint,
				},
				ctx,
			),
		).toEqual({ status: "incompatible" });
		expect(f.state.served).toHaveLength(calls);
		expect(
			await restart.observeClient(
				plan,
				{
					platform: "android",
					runtimeVersion: "2.1.0",
					nativeFingerprint: fingerprint,
				},
				ctx,
			),
		).toEqual({ status: "served", updateId: id(23) });
	});
	it("requires explicit authority and a compatible observed predecessor to restore", async () => {
		const f = operation();
		await f.provider.send(f.ref, ctx);
		const restoration = {
			...plan,
			action: "restore" as const,
			previous: after,
			selected: before,
			current: { ...f.state.mapping },
		};
		const provider = f.adapter.operation(restoration);
		const ref = {
			operationId: sha256Digest(Buffer.from("restore")),
			requestDigest: provider.requestDigest,
			fence: 2n,
		};
		f.state.observed = false;
		await expect(provider.send(ref, ctx)).rejects.toMatchObject({
			code: "RECOVERY_UNAVAILABLE",
		});
		f.state.observed = true;
		f.state.authorized = false;
		await expect(provider.send(ref, ctx)).rejects.toMatchObject({
			code: "APPROVAL_REQUIRED",
		});
		f.state.authorized = true;
		await provider.send(ref, ctx);
		expect(f.state.writes).toBe(2);
		expect(f.state.served.slice(-2)).toEqual([id(12), id(13)]);
	});
	it("rejects a foreign project, changed ABI and runtime mismatch before writing", async () => {
		const f = fixture();
		await expect(
			f.adapter.inspect(
				{ ...plan, current: { ...plan.current, projectId: id(99) } },
				ctx,
			),
		).rejects.toMatchObject({ code: "WRONG_TARGET" });
		for (const patch of [
			{ nativeFingerprint: compatibilityDigest },
			{ runtimeVersion: "3.0" },
		]) {
			await expect(
				f.adapter.inspect(
					{ ...plan, selected: { ...after, ios: { ...after.ios, ...patch } } },
					ctx,
				),
			).rejects.toMatchObject({ code: "INCOMPATIBLE" });
		}
		expect(f.state.writes).toBe(0);
	});
	it.each([
		[{ missing: true }, "INTEGRITY_MISMATCH"],
		[{ signature: false }, "UNTRUSTED_PUBLISHER"],
		[{ drift: true }, "STALE_PLAN"],
		[{ race: true }, "STALE_PLAN"],
		[{ expired: true }, "INCOMPATIBLE"],
		[{ authorized: false }, "APPROVAL_REQUIRED"],
	] as const)(
		"holds incompatible or stale changes %o",
		async (patch, reason) => {
			const f = operation();
			Object.assign(f.state, patch);
			await expect(f.provider.send(f.ref, ctx)).rejects.toMatchObject({
				code: reason,
			});
			expect(f.state.writes).toBe(0);
		},
	);
});
