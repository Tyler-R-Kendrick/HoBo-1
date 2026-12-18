import { generateKeyPairSync } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyDesktopUpdate,
	desktopTarget,
	updateTarget,
} from "../src/cd-desktop.js";
import type { MachineRelease } from "../src/cd-machine.js";
import { publishNative } from "../src/cd-native.js";
import {
	type DesktopFeedTrust,
	readDesktopFeed,
} from "../src/cd-release-feed.js";
import { decodeFeed } from "../src/cd-release-keys.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";

const start = Date.UTC(2026, 10, 12);
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const finish of close.splice(0)) await finish();
});

function installer(version: string): MachineRelease {
	const entry = Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from(version)]);
	return {
		app: {
			spec: {
				kind: "desktop",
				bindle: "checkout",
				schemaVersion: "hobo.application/v1",
				version,
				platform: "linux",
				arch: "universal",
				files: ["checkout.deb"],
				entry: "checkout.deb",
			},
			entry,
			files: new Map([["checkout.deb", entry]]),
		},
		write: true,
		owner: "north",
		freight: sha256Digest(entry),
		fence: 1n,
		signal: new AbortController().signal,
	};
}

async function fixture() {
	const base = await realpath(await mkdtemp(join(tmpdir(), "desktop-feed-")));
	const root = join(base, "feed"),
		stateRoot = join(base, "publisher"),
		client = join(base, "client");
	for (const path of [root, stateRoot, client]) await mkdir(path);
	const store = createRuntimeLocalEventStore({
		dataDir: base,
		clock: createManualClock(new Date(start).toISOString()),
	});
	close.push(async () => {
		await store.close();
		await rm(base, { recursive: true, force: true });
	});
	const material = new Map<string, string>();
	function key(name: string) {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const ref = `owner://${name}`;
		material.set(
			ref,
			privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
		);
		return {
			ref,
			pem: publicKey.export({ format: "pem", type: "spki" }).toString(),
		};
	}
	const a = key("first"),
		b = key("second"),
		c = key("third"),
		d = key("fourth");
	const pin = {
		channel: "stable",
		platformSigner: "issuer:checkout",
		additionalKeys: [b.pem],
		threshold: 2,
		rootExpiresAt: start + 10000,
	};
	const next = {
		generation: 2,
		threshold: 2,
		keys: [c.pem, d.pem],
		expiresAt: start + 20000,
	};
	const one = installer("2.3.0"),
		two = installer("2.4.0");
	const first = {
		type: "desktop-feed",
		root,
		sequence: 1,
		publicKeyPem: a.pem,
		credentialRef: a.ref,
		policy: {
			...pin,
			stateRoot,
			expiresAt: start + 1000,
			operationId: "one",
			expectedSequence: 0,
			additionalRefs: [b.ref],
		},
	};
	const second = {
		...first,
		sequence: 2,
		credentialRef: c.ref,
		policy: {
			...first.policy,
			operationId: "two",
			expectedSequence: 1,
			additionalRefs: [d.ref],
			rotation: { next, previousRefs: [a.ref, b.ref] },
		},
	};
	const live = {
		time: start,
		revoked: false,
		revokedKeys: [] as string[],
		signer: pin.platformSigner,
		producer: "producer-verified",
		retained: true,
		crash: "",
		replaced: 0,
		signatures: 0,
	};
	const desktopTrust: DesktopFeedTrust = {
		tenant: "north",
		now: () => live.time,
		async read({ tenant, release }) {
			return {
				tenant,
				platformSigner: live.signer,
				revoked: live.revoked,
				revokedKeys: live.revokedKeys,
				assurance: {
					level: live.producer,
					digest: release.digest,
					verifiedAt: start,
					expiresAt: start + 30000,
					provenance: { signerIdentity: "ci-builder" },
				},
				retention: {
					digest: release.digest,
					digests: live.retained ? [release.digest] : [],
				},
			};
		},
		async checkpoint(phase) {
			if (phase === "after-replace") live.replaced++;
			if (phase === live.crash) throw new Error("interrupted publication");
		},
	};
	const host = {
		desktopTrust,
		environment: "candidate",
		camp: "east/shop",
		http: async () => {
			throw new Error("no network");
		},
		mutationJournal: createDurableHostingMutationJournal({
			store,
			tenantId: "north",
			actor: { kind: "service", id: "cd" },
			fenceToken: 1n,
		}),
		credentials: {
			async resolve(ref: string, scope: string) {
				if (scope !== "cd-realize:east/shop") throw new Error("wrong scope");
				const token = material.get(ref);
				if (!token) throw new Error("unknown feed authority");
				live.signatures++;
				return { token };
			},
		},
	};
	const pointer = join(root, "latest.json");
	const bytes = () => readFile(pointer, "utf8");
	const update = (sequence: number) =>
		updateTarget.parse({
			type: "desktop-update",
			root,
			stateRoot: client,
			packageId: "checkout",
			publicKeyPem: a.pem,
			sequence,
			policy: pin,
		});
	async function read(
		sequence: number,
		app: MachineRelease,
		override = update(sequence),
	) {
		if (!override.policy) throw new Error("missing pin");
		return readDesktopFeed(override, client, override.policy, app, {
			...desktopTrust,
		});
	}
	function publish(target: typeof first, app: MachineRelease) {
		return publishNative(desktopTarget.parse(target), app, host);
	}
	return {
		host,
		root,
		client,
		first,
		second,
		one,
		two,
		live,
		update,
		read,
		publish,
		pointer,
		bytes,
	};
}

describe("pinned desktop release feed", () => {
	it("reads exact producer bytes from a clean subscription and across dual threshold rotation, rejecting rollback after reopening", async () => {
		const f = await fixture();
		expect(await f.publish(f.first, f.one)).toBe(true);
		const older = await f.bytes();
		const old = await f.read(1, f.one);
		expect(old.bytes).toEqual(f.one.app.entry);
		expect(old.release).toMatchObject({
			digest: sha256Digest(f.one.app.entry),
			size: f.one.app.entry.length,
			version: "2.3.0",
			sequence: 1,
			keyGeneration: 1,
		});
		expect(await f.publish(f.second, f.two)).toBe(true);
		const current = await f.bytes();
		const fresh = await f.read(2, f.two);
		expect(fresh.bytes).toEqual(f.two.app.entry);
		expect(fresh.release).toMatchObject({
			version: "2.4.0",
			sequence: 2,
			keyGeneration: 2,
		});
		expect(decodeFeed(current).rotations[0]?.signatures).toHaveLength(4);
		expect(current).not.toContain("PRIVATE");
		expect(await readFile(join(f.root, fresh.release.file))).toEqual(
			f.two.app.entry,
		);
		await writeFile(f.pointer, older);
		await expect(f.read(1, f.one)).rejects.toThrow("rollback");
		await expect(f.publish(f.second, f.two)).rejects.toThrow("rollback");
		expect(f.live.replaced).toBe(2);
		expect(await f.bytes()).toBe(older);
		await writeFile(f.pointer, current);
		expect((await f.read(2, f.two)).bytes).toEqual(f.two.app.entry);
	});

	it("requires both old and new thresholds, rejects duplicated keys and never replaces on failure", async () => {
		const f = await fixture();
		await f.publish(f.first, f.one);
		const { policy } = f.second;
		for (const changes of [
			{
				rotation: { ...policy.rotation, previousRefs: [f.first.credentialRef] },
			},
			{ additionalRefs: [] },
			{ additionalRefs: [f.second.credentialRef] },
			{
				rotation: {
					...policy.rotation,
					next: { ...policy.rotation.next, generation: 3 },
				},
			},
		])
			await expect(
				f.publish({ ...f.second, policy: { ...policy, ...changes } }, f.two),
			).rejects.toThrow();
		expect(f.live.replaced).toBe(1);
		expect((await f.read(1, f.one)).bytes).toEqual(f.one.app.entry);
	});

	it("refuses changes to every signed field, signatures, root and channel", async () => {
		const f = await fixture();
		await f.publish(f.first, f.one);
		await f.publish(f.second, f.two);
		const text = await f.bytes(),
			data = decodeFeed(text);
		for (const [key, value] of Object.entries(data.release)) {
			const changed = Number.isSafeInteger(value)
				? Number(value) + 1
				: `${value}x`;
			await writeFile(
				f.pointer,
				canonicalJson({
					...data,
					release: { ...data.release, [key]: changed },
				}),
			);
			await expect(f.read(2, f.two), key).rejects.toThrow();
		}
		for (const bad of [
			{ ...data, signatures: data.signatures.slice(1) },
			{
				...data,
				signatures: data.signatures.map((proof) => ({
					...proof,
					value: `ed25519:${Buffer.alloc(64).toString("base64")}`,
				})),
			},
			{
				...data,
				rotations: data.rotations.map((change) => ({
					...change,
					signatures: change.signatures.slice(1),
				})),
			},
		]) {
			await writeFile(f.pointer, canonicalJson(bad));
			await expect(f.read(2, f.two)).rejects.toThrow();
		}
		await writeFile(f.pointer, text);
		const update = f.update(2);
		await expect(
			f.read(2, f.two, {
				...update,
				publicKeyPem: f.second.policy.rotation.next.keys[0] ?? "",
			}),
		).rejects.toThrow();
		await expect(
			f.read(
				2,
				f.two,
				updateTarget.parse({
					...update,
					policy: { ...update.policy, channel: "other" },
				}),
			),
		).rejects.toThrow();
		await writeFile(join(f.root, data.release.file), "substituted");
		await expect(f.read(2, f.two)).rejects.toThrow();
	});

	it("checks live trust, retention and expiry on cached updates and read-only observations", async () => {
		const f = await fixture();
		await f.publish(f.first, f.one);
		const signed = decodeFeed(await f.bytes());
		const firstKey = signed.signatures[0]?.key;
		if (!firstKey) throw new Error("unsigned release");
		await f.read(1, f.one);
		for (const change of [
			{ revoked: true },
			{ revokedKeys: [firstKey] },
			{ signer: "other" },
			{ producer: "byte-verified" },
			{ retained: false },
			{ time: f.first.policy.expiresAt },
		]) {
			const saved = { ...f.live };
			Object.assign(f.live, change);
			await expect(f.read(1, f.one)).rejects.toThrow();
			await expect(
				f.publish(f.first, { ...f.one, write: false }),
			).rejects.toThrow();
			Object.assign(f.live, saved);
		}
		expect(f.live.signatures).toBe(2);
	});

	it("allows one replacement across twenty racing publishers and never exposes an incomplete generation", async () => {
		const f = await fixture();
		const attempts = await Promise.allSettled(
			Array.from({ length: 20 }, (_, i) =>
				f.publish(
					{
						...f.first,
						policy: { ...f.first.policy, operationId: `publish-${i}` },
					},
					f.one,
				),
			),
		);
		expect(
			attempts.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect((await f.read(1, f.one)).bytes).toEqual(f.one.app.entry);
		expect(f.live.replaced).toBe(1);
	});

	it.each(["before-replace", "after-replace"])(
		"recovers a crash %s without repeating the pointer update",
		async (phase) => {
			const f = await fixture();
			await f.publish(f.first, f.one);
			f.live.crash = phase;
			await expect(f.publish(f.second, f.two)).rejects.toThrow(
				"interrupted publication",
			);
			const prior = phase === "before-replace";
			const observed = await f.read(prior ? 1 : 2, prior ? f.one : f.two);
			expect(observed.bytes).toEqual(prior ? f.one.app.entry : f.two.app.entry);
			f.live.crash = "";
			expect(await f.publish(f.second, f.two)).toBe(true);
			const count = f.live.signatures;
			expect(await f.publish(f.second, f.two)).toBe(true);
			expect(f.live.signatures).toBe(count);
			expect(f.live.replaced).toBe(2);
			expect(
				(await readdir(f.root)).filter((file) =>
					file.startsWith("latest.json."),
				),
			).toEqual([]);
		},
	);

	it("retains the no-build candidate boundary and rechecks revoked trust before installation", async () => {
		const f = await fixture();
		const target = desktopTarget.parse(f.first);
		await expect(
			publishNative(target, f.one, { ...f.host, environment: "production" }),
		).rejects.toThrow();
		await f.publish(f.first, f.one);
		let installs = 0;
		const installer = {
			async installed() {
				return installs === 1;
			},
			async install(path: string) {
				expect(await readFile(path)).toEqual(f.one.app.entry);
				installs++;
			},
		};
		if (process.platform === "linux") {
			expect(
				await applyDesktopUpdate(
					f.update(1),
					f.one,
					installer,
					f.host.desktopTrust,
				),
			).toBe(true);
			f.live.revoked = true;
			await expect(
				applyDesktopUpdate(f.update(1), f.one, installer, f.host.desktopTrust),
			).rejects.toThrow();
			expect(installs).toBe(1);
		}
	});
});
