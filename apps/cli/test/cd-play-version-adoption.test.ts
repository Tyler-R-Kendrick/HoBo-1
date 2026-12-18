import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseLease } from "@hobo/cd-core/feed";
import { declareLatin1Transport } from "@hobo/cloud-oci-registry";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { expect, it } from "vitest";
import type { MachineRelease } from "../src/cd-machine.js";
import {
	distributionTarget,
	publishNative,
	publishPlayVersion,
} from "../src/cd-native.js";
import type {
	PlayBindings,
	PlayVersionTarget,
} from "../src/cd-play-version-adoption.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { cloneAsJson, type JsonValue, parseJsonValue } from "../src/json.js";

const bytes = Uint8Array.of(80, 75, 3, 4, 2, 255, 0);
const digest = sha256Digest(bytes);
const upload = sha256Digest(Buffer.from("upload"));
const signing = sha256Digest(Buffer.from("signing"));
const prior = {
	track: "internal",
	releases: [
		{ status: "completed", name: "existing", versionCodes: ["7"] },
		{ status: "draft", versionCodes: ["8"] },
	],
} satisfies PlayVersionTarget["expectedTrack"];
const target: PlayVersionTarget = {
	type: "google-play",
	account: "123",
	packageName: "org.example.checkout",
	track: "internal",
	credentialRef: "owner://GOOGLE_PLAY",
	versionCode: 10,
	variant: "aab",
	formFactor: "phone",
	appSigningCertificate: signing,
	uploadCertificate: upload,
	payload: digest,
	editId: "reviewed",
	allowUpload: true,
	expectedTrack: prior,
};
const release: MachineRelease = {
	write: true,
	owner: "north",
	freight: digest,
	fence: 1n,
	signal: new AbortController().signal,
	app: {
		spec: {
			kind: "android",
			bindle: "checkout",
			schemaVersion: "hobo.application/v1",
			version: "2.4.0",
			platform: "android",
			arch: "universal",
			entry: "demo.aab",
			files: ["demo.aab"],
		},
		entry: bytes,
		files: new Map([["demo.aab", bytes]]),
	},
};
async function fixture(fault = "") {
	const root = await mkdtemp(join(tmpdir(), "play-version-"));
	const store = createRuntimeLocalEventStore({
		dataDir: root,
		clock: createManualClock("2026-12-01T00:00:00Z"),
	});
	const now = Date.UTC(2026, 11, 1);
	const expiresAt = now + 120000;
	const lease = parseLease({
		reconcilerId: "controller",
		campId: "east/shop",
		holderId: "worker",
		fence: "1",
		expiresAtMs: expiresAt,
	});
	if (!lease.ok) throw new Error("lease fixture");
	const journal = () =>
		createDurableHostingMutationJournal({
			store,
			tenantId: "north",
			actor: { kind: "service", id: "controller" },
			fenceToken: 1n,
		});
	const perform: PlayBindings["perform"] = async (request, _, provider) => {
		const state = journal();
		const operation = {
			mutationId: request.idempotencyKey,
			requestDigest: request.requestDigest,
		};
		const claim = await state.claim(operation);
		try {
			if (claim.status === "claimed") {
				const evidenceDigest = await provider.send();
				await state.acknowledge(operation.mutationId, operation.requestDigest);
				return { ok: true, value: { status: "accepted", evidenceDigest } };
			}
			const result = await provider.observe();
			if (result.status === "accepted") return { ok: true, value: result };
		} catch {
			if (claim.status === "claimed")
				await state.uncertain(operation.mutationId, operation.requestDigest);
		}
		return { ok: true, value: { status: "uncertain" } };
	};
	const counts = { uploads: 0, writes: 0, validated: 0, commits: 0, fresh: 0 };
	const bundle = { versionCode: 10, sha256: digest.slice(7) };
	let present = fault === "adopt" || fault === "conflict";
	let committed = false;
	let track: JsonValue = cloneAsJson(prior);
	let available = false;
	const reply = (body: JsonValue, status = 200) => ({
		status,
		headers: {},
		body: JSON.stringify(body),
	});
	const edit = (id: string) => ({
		id,
		expiryTimeSeconds: String(
			(fault === "expired" ? now - 1000 : expiresAt) / 1000,
		),
	});
	const http = declareLatin1Transport(async (request) => {
		const url = new URL(request.url);
		expect(url.hostname).toBe("androidpublisher.googleapis.com");
		expect(request.headers.authorization).toBe("Bearer scoped");
		const path = url.pathname;
		if (path.endsWith("/edits/reviewed"))
			return committed ? reply({}, 404) : reply(edit("reviewed"));
		if (path.endsWith("/bundles") && request.method === "GET")
			return reply({
				bundles: present
					? [
							fault === "conflict"
								? { ...bundle, sha256: signing.slice(7) }
								: bundle,
						]
					: [],
			});
		if (path.startsWith("/upload/")) {
			if (fault === "before-upload") throw new Error("offline");
			expect(Buffer.from(request.body ?? "", "latin1")).toEqual(
				Buffer.from(bytes),
			);
			counts.uploads++;
			present = true;
			if (fault === "after-upload") throw new Error("lost response");
			return reply(bundle);
		}
		if (path.endsWith("/tracks/internal")) {
			if (request.method === "PUT") {
				counts.writes++;
				track = parseJsonValue(request.body ?? "");
			}
			if (fault === "stale" || (fault === "actor" && counts.validated))
				return reply({ track: "internal", releases: [] });
			if (path.includes("/fresh/") && fault === "readback")
				return reply({ track: "internal", releases: [] });
			return reply(track);
		}
		if (path.endsWith(":validate")) {
			counts.validated++;
			return reply(edit("reviewed"));
		}
		if (path.endsWith(":commit")) {
			if (fault === "before-commit") throw new Error("offline");
			counts.commits++;
			committed = true;
			if (fault === "after-commit") throw new Error("lost response");
			return reply({ id: "reviewed" });
		}
		if (path.endsWith("/edits") && request.method === "POST") {
			expect(committed).toBe(true);
			counts.fresh++;
			return reply(edit("fresh"));
		}
		if (path.endsWith("/edits/fresh") && request.method === "DELETE")
			return reply(null, 204);
		if (path.endsWith("/generatedApks/10"))
			return reply({
				generatedApks: available
					? [
							{
								certificateSha256Hash: (fault === "wrong-key"
									? upload
									: signing
								).slice(7),
							},
						]
					: [],
			});
		throw new Error("unexpected request");
	});
	const bindings: PlayBindings = {
		lease: lease.value,
		plan: { tenant: "north", planDigest: signing, generation: 1, expiresAt },
		ctx: {
			tenant: "north",
			principal: { kind: "service", id: "controller" },
			now: () => now,
		},
		verifySignedAab: async (data) =>
			fault === "signature"
				? undefined
				: {
						level: "producer-verified",
						digest: sha256Digest(data),
						evidenceDigest: signing,
						expiresAt,
						packageName: "org.example.checkout",
						versionCode: 10,
						uploadCertificate: upload,
					},
		authorize: async (target) => target.account === "123" && fault !== "denied",
		mutationJournal: journal(),
		perform,
	};
	const host = () => ({
		camp: "east/shop",
		environment: "candidate",
		http,
		mutationJournal: journal(),
		credentials: {
			resolve: async (ref: string, scope: string) => {
				expect([ref, scope]).toEqual([
					target.credentialRef,
					"cd-realize:east/shop",
				]);
				return { token: "scoped" };
			},
		},
	});
	const submit = (overrides: Partial<PlayVersionTarget> = {}) =>
		publishPlayVersion({ ...target, ...overrides }, release, {
			...bindings,
			...host(),
		});
	const {
		type,
		credentialRef,
		track: channel,
		versionCode,
		packageName,
		...review
	} = target;
	const delivery = {
		type,
		credentialRef,
		track: channel,
		versionCode,
		packageName,
		review: { ...review, allowUpload: false },
	};
	return {
		submit,
		delivery,
		observe: () =>
			publishNative(
				distributionTarget.parse(delivery),
				{ ...release, write: false },
				{ ...host(), play: bindings },
			),
		counts,
		ready: () => {
			available = true;
		},
		read: () => track,
		close: async () => {
			await store.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

it("adopts an existing Play bundle without uploading and waits for verified app signing after a fresh track read", async () => {
	const h = await fixture("adopt");
	try {
		expect(
			distributionTarget.safeParse({ ...h.delivery, track: "production" })
				.success,
		).toBe(false);
		expect(
			distributionTarget.safeParse({
				...h.delivery,
				review: { ...h.delivery.review, formFactor: "wear" },
			}).success,
		).toBe(false);
		expect(await h.observe()).toBe(false);
		expect(await h.submit({ allowUpload: false })).toBe("processing");
		h.ready();
		expect(await h.observe()).toBe(true);
		expect(h.counts).toEqual({
			uploads: 0,
			writes: 1,
			validated: 1,
			commits: 1,
			fresh: 1,
		});
		expect(h.read()).toEqual({
			track: "internal",
			releases: [
				{ ...prior.releases[0], versionCodes: ["7", "10"] },
				prior.releases[1],
			],
		});
	} finally {
		await h.close();
	}
});

it("uploads a verified AAB at most once across twenty competing attempts and preserves the committed receipt", async () => {
	const h = await fixture();
	try {
		h.ready();
		await Promise.all(Array.from({ length: 20 }, () => h.submit()));
		expect(await h.submit()).toBe("available");
		expect(h.counts).toEqual({
			uploads: 1,
			writes: 1,
			validated: 1,
			commits: 1,
			fresh: 1,
		});
	} finally {
		await h.close();
	}
});

it("never commits a conflicting, expired, unapproved, unsigned or stale target", async () => {
	for (const fault of [
		"signature",
		"denied",
		"conflict",
		"expired",
		"stale",
		"actor",
		"approval",
		"package",
	]) {
		const h = await fixture(fault);
		try {
			const result = await h.submit({
				allowUpload: fault !== "approval",
				packageName: fault === "package" ? "org.other.app" : target.packageName,
			});
			expect(["blocked", "uncertain"]).toContain(result);
			expect(h.counts.commits, fault).toBe(0);
			if (fault !== "actor") expect(h.counts.uploads, fault).toBe(0);
		} finally {
			await h.close();
		}
	}
});

it("uses observed membership to resolve a lost commit and never resubmits an unknown write", async () => {
	for (const fault of [
		"before-upload",
		"after-upload",
		"before-commit",
		"after-commit",
		"readback",
		"wrong-key",
	]) {
		const h = await fixture(fault);
		try {
			h.ready();
			await h.submit();
			expect(await h.submit(), fault).toBe(
				fault === "after-commit"
					? "available"
					: fault === "wrong-key"
						? "blocked"
						: "uncertain",
			);
			expect(h.counts.uploads).toBeLessThanOrEqual(1);
			expect(h.counts.commits).toBeLessThanOrEqual(1);
		} finally {
			await h.close();
		}
	}
});
