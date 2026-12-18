import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { declareLatin1Transport } from "@hobo/cloud-oci-registry";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { HttpTransport } from "@hobo-labs/core";
import { expect, it } from "vitest";
import type { ApplicationSpec } from "../src/cd-application.js";
import { applyDesktopUpdate, updateTarget } from "../src/cd-desktop.js";
import { distributionTarget, publishNative } from "../src/cd-native.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { type JsonValue, parseJsonValue } from "../src/json.js";

const data = Buffer.from([80, 75, 3, 4, 0, 255, 127, 248]);
const digest = sha256Digest(data);
const appId = "123456";
const locator = "owner://TEST";
function release(kind: "ios" | "android" | "desktop") {
	const file =
		kind === "ios" ? "demo.ipa" : kind === "android" ? "demo.aab" : "demo.deb";
	const spec: ApplicationSpec = {
		kind,
		bindle: "demo",
		schemaVersion: "hobo.application/v1",
		version: "1.0.0",
		platform: kind === "desktop" ? "linux" : kind,
		arch: "universal",
		files: [file],
		entry: file,
	};
	return {
		app: { spec, entry: data, files: new Map([[file, data]]) },
		write: true,
		owner: "one",
		freight: digest,
		fence: 1n,
		signal: new AbortController().signal,
	};
}
function response(value: JsonValue) {
	return { status: 200, headers: {}, body: JSON.stringify(value) };
}
async function harness(http: HttpTransport) {
	const root = await mkdtemp(join(tmpdir(), "native-app-"));
	const store = createRuntimeLocalEventStore({
		dataDir: root,
		clock: createManualClock("2026-12-01T00:00:00Z"),
	});
	const mutationJournal = createDurableHostingMutationJournal({
		store,
		tenantId: "local",
		actor: { kind: "service", id: "cd" },
		fenceToken: 1n,
	});
	return {
		root,
		host: {
			http: declareLatin1Transport(http),
			camp: "east/test",
			environment: "candidate",
			mutationJournal,
			credentials: { resolve: async () => ({ token: "test" }) },
		},
		close: async () => {
			await store.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

it("submits the approved AAB once and verifies internal track, byte identity and subsequent processing", async () => {
	const target = distributionTarget.parse({
		type: "google-play",
		track: "internal",
		packageName: "org.example.demo",
		versionCode: 10,
		credentialRef: locator,
	});
	let uploads = 0,
		commits = 0;
	let track: JsonValue = null;
	const { host, close } = await harness(async (request) => {
		expect(new URL(request.url).hostname).toBe(
			"androidpublisher.googleapis.com",
		);
		if (request.url.endsWith("/edits")) return response({ id: "edit" });
		if (request.url.includes("/bundles?")) {
			uploads++;
			expect(Buffer.from(request.body ?? "", "latin1")).toEqual(data);
			return response({ versionCode: 10, sha256: digest.slice(7) });
		}
		if (request.url.endsWith("/tracks/internal")) {
			if (request.method === "PUT") track = parseJsonValue(request.body ?? "");
			return response(track);
		}
		if (request.url.endsWith(":commit")) {
			commits++;
			return response({ id: "edit" });
		}
		if (request.url.endsWith("/generatedApks/10"))
			return response({ generatedApks: [{ certificateSha256Hash: "test" }] });
		throw new Error("unexpected request");
	});
	try {
		const app = release("android");
		expect(await publishNative(target, { ...app, write: false }, host)).toBe(
			false,
		);
		expect(await publishNative(target, app, host)).toBe(false);
		expect(await publishNative(target, app, host)).toBe(true);
		expect([uploads, commits]).toEqual([1, 1]);
		await expect(
			publishNative(
				target,
				{ ...app, freight: `sha256:${"b".repeat(64)}` },
				host,
			),
		).rejects.toThrow();
		expect(uploads).toBe(1);
	} finally {
		await close();
	}
});

it("does not resubmit an uncertain Play upload or commit a mismatched bundle", async () => {
	const target = distributionTarget.parse({
		type: "google-play",
		track: "internal",
		packageName: "org.example.demo",
		versionCode: 10,
		credentialRef: locator,
	});
	let calls = 0;
	const { host, close } = await harness(async (request) => {
		calls++;
		if (request.url.endsWith("/edits")) return response({ id: "edit" });
		return response({ versionCode: 10, sha256: "wrong" });
	});
	try {
		for (let i = 0; i < 2; i++)
			await expect(
				publishNative(target, release("android"), host),
			).rejects.toThrow();
		expect(calls).toBe(2);
	} finally {
		await close();
	}
});

it.each([false, true])(
	"checks Apple upload ranges, credential isolation, processing and internal group membership (invalid host %s)",
	async (foreign) => {
		const target = distributionTarget.parse({
			type: "testflight",
			appId,
			build: "42",
			internalGroup: "group",
			uploadHosts: ["upload.apple.com"],
			credentialRef: locator,
		});
		let uploaded = false,
			inGroup = false,
			assignments = 0,
			parts = 0;
		const { host, close } = await harness(async (request) => {
			const url = new URL(request.url);
			if (url.hostname === "upload.apple.com") {
				expect(request.headers.authorization).toBeUndefined();
				expect(Buffer.from(request.body ?? "", "latin1")).toEqual(
					data.subarray(parts * 4, parts * 4 + 4),
				);
				parts++;
				return response({});
			}
			expect(url.hostname).toBe("api.appstoreconnect.apple.com");
			expect(request.headers.authorization).toBe("Bearer test");
			const path = url.pathname;
			if (path.endsWith("/betaGroups/group"))
				return response({
					data: {
						id: "group",
						attributes: { isInternalGroup: true },
						relationships: { app: { data: { id: appId } } },
					},
				});
			if (path.endsWith("/relationships/builds")) {
				if (request.method === "POST") {
					assignments++;
					return { status: 204, headers: {}, body: "" };
				}
				return response({
					data: inGroup ? [{ type: "builds", id: "build" }] : [],
				});
			}
			if (path.includes("/apps/"))
				return response({
					data: uploaded
						? [
								{
									id: "upload",
									attributes: {
										cfBundleVersion: "42",
										cfBundleShortVersionString: "1.0.0",
										platform: "IOS",
										state: { state: "COMPLETE" },
									},
									relationships: {
										assetFile: { data: { id: "file" } },
										build: { data: { id: "build" } },
									},
								},
							]
						: [],
				});
			if (path.endsWith("/buildUploads"))
				return response({ data: { type: "buildUploads", id: "upload" } });
			if (path.endsWith("/buildUploadFiles"))
				return response({
					data: {
						id: "file",
						type: "buildUploadFiles",
						attributes: {
							uploadOperations: [0, 4].map((offset) => ({
								method: "PUT",
								url:
									foreign && offset === 4
										? "https://foreign.invalid/part"
										: "https://upload.apple.com/part",
								offset,
								length: 4,
								requestHeaders: [],
							})),
						},
					},
				});
			if (path.endsWith("/buildUploadFiles/file")) {
				if (request.method === "PATCH") {
					expect(request.body).toContain(digest.slice(7));
					uploaded = true;
				}
				return response({
					data: {
						id: "file",
						attributes: {
							fileSize: data.length,
							sourceFileChecksums: {
								file: { algorithm: "SHA_256", hash: digest.slice(7) },
							},
						},
					},
				});
			}
			if (path.endsWith("/builds/build"))
				return response({
					data: {
						id: "build",
						attributes: { processingState: "VALID", expired: false },
					},
				});
			throw new Error("unexpected request");
		});
		try {
			const app = release("ios");
			if (foreign) {
				await expect(publishNative(target, app, host)).rejects.toThrow();
				expect(parts).toBe(0);
			} else {
				expect(await publishNative(target, app, host)).toBe(false);
				expect(await publishNative(target, app, host)).toBe(false);
				expect(await publishNative(target, app, host)).toBe(false);
				expect(assignments).toBe(1);
				inGroup = true;
				expect(
					await publishNative(target, { ...app, write: false }, host),
				).toBe(true);
				expect(parts).toBe(2);
			}
		} finally {
			await close();
		}
	},
);

it("publishes a signed desktop feed, verifies it without signing again and rejects rollback and drift", async () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const { root, host, close } = await harness(async () => {
		throw new Error("unexpected transport");
	});
	const channel = {
		type: "desktop-feed",
		root,
		credentialRef: locator,
		sequence: 2,
		publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
	};
	const target = distributionTarget.parse(channel);
	const app = release("desktop");
	try {
		const signer = {
			...host,
			credentials: {
				resolve: async () => ({
					token: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
				}),
			},
		};
		expect(await publishNative(target, app, signer)).toBe(true);
		expect(await publishNative(target, { ...app, write: false }, host)).toBe(
			true,
		);
		if (process.platform === "linux") {
			const stateRoot = await mkdtemp(join(root, "client-"));
			const update = updateTarget.parse({
				type: "desktop-update",
				root,
				stateRoot,
				packageId: "demo",
				sequence: 2,
				publicKeyPem: channel.publicKeyPem,
			});
			let installs = 0;
			let visible = false;
			const installer = {
				async install(path: string) {
					expect(await readFile(path)).toEqual(data);
					installs++;
					visible = true;
				},
				async installed(id: string, version: string) {
					return visible && id === "demo" && version === "1.0.0";
				},
			};
			expect(
				await applyDesktopUpdate(update, { ...app, write: false }, installer),
			).toBe(false);
			expect(await applyDesktopUpdate(update, app, installer)).toBe(true);
			expect(await applyDesktopUpdate(update, app, installer)).toBe(true);
			visible = false;
			await expect(
				applyDesktopUpdate(update, app, installer),
			).rejects.toThrow();
			expect(installs).toBe(1);
		}
		const index = await readFile(join(root, "latest.json"), "utf8");
		expect(index).toContain("ed25519:");
		expect(index).not.toContain("PRIVATE");
		await expect(
			publishNative(
				distributionTarget.parse({ ...channel, sequence: 1 }),
				app,
				signer,
			),
		).rejects.toThrow();
		await writeFile(join(root, "latest.json"), index.replace("1.0.0", "1.0.1"));
		await expect(publishNative(target, app, signer)).rejects.toThrow();
	} finally {
		await close();
	}
});
