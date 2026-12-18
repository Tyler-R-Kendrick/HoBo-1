import { gzipSync } from "node:zlib";
import { zipSync } from "fflate";
import { Header, Pax } from "tar";
import { describe, expect, it } from "vitest";
import {
	DistributionBudget,
	distributionLimits,
} from "../../src/artifacts/distribution-budget.js";
import {
	ARTIFACT_REASON,
	createArtifactStore,
	type DistributionLimits,
	readArchive,
	sha256Digest,
} from "../../src/artifacts/index.js";

import { parseRelease } from "../../src/freight/release.js";
import { normalizeApplicationRelease } from "../../src/ingest/release-normalization.js";
import {
	context,
	MemoryEventStore,
	T0,
	TENANT,
} from "../../src/testing/artifacts.js";

const html = Buffer.from("<img src='assets/icon.png'>");
const icon = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);

function member(
	path: string,
	content = Buffer.alloc(0),
	type: Header["type"] = "File",
) {
	const header = Buffer.alloc(512);
	new Header({
		path,
		size: content.length,
		type,
		mode: 0o644,
		linkpath: type === "Link" || type === "SymbolicLink" ? "index.html" : "",
	}).encode(header);
	return Buffer.concat([
		header,
		content,
		Buffer.alloc((512 - (content.length % 512)) % 512),
	]);
}

function tar(...entries: readonly Uint8Array[]) {
	return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function read(bytes: Uint8Array, limits?: Partial<DistributionLimits>) {
	return readArchive(bytes, sha256Digest(bytes), undefined, limits);
}

async function refused(
	bytes: Uint8Array,
	code: string = ARTIFACT_REASON.corrupt,
) {
	expect(await read(bytes)).toMatchObject({ ok: false, reasons: [{ code }] });
}

describe("verified web distributions", () => {
	it("produces one ordered tree independent of format, names with ./ and input order", async () => {
		const packed = tar(
			member("./", undefined, "Directory"),
			member("./assets/", undefined, "Directory"),
			member("./assets/icon.png", icon),
			member("./index.html", html),
		);
		const sources = [
			zipSync({ "index.html": html, "assets/icon.png": icon }),
			zipSync({ "assets/icon.png": icon, "index.html": html }, { level: 0 }),
			packed,
			gzipSync(packed),
		];
		expect(new Set(sources.map(sha256Digest)).size).toBe(sources.length);
		for (const source of sources) {
			const result = await read(source);
			expect(result.ok && [...result.value]).toEqual([
				["assets/icon.png", icon],
				["index.html", html],
			]);
		}
	});

	it("pins bytes before yielding and keeps nested distributions opaque", async () => {
		const nested = Buffer.from(zipSync({ "../untrusted": icon }));
		const source = zipSync({ "nested.zip": nested, empty: new Uint8Array() });
		const pending = read(source);
		source.fill(0);
		expect(await pending).toEqual({
			ok: true,
			value: new Map([
				["empty", Buffer.alloc(0)],
				["nested.zip", nested],
			]),
		});
	});

	it("checks the original digest before inspecting any paths", async () => {
		const source = zipSync({ "../outside": html });
		expect(await readArchive(source, sha256Digest(html))).toMatchObject({
			ok: false,
			reasons: [{ code: ARTIFACT_REASON.digestMismatch }],
		});
	});

	it.each([
		"../escape",
		"/absolute",
		"x/../escape",
		"x//y",
		"C:/file",
		"C:\\file",
		"folder/COM1.exe",
		"aux",
		"folder/..",
		"name.",
		"index.html:stream",
		"e\u0301",
		"é",
	])("refuses unsafe path %s in either format", async (path) => {
		await refused(tar(member(path, icon)));
		await refused(zipSync({ [path]: icon }));
	});

	it.each([
		["a", "a"],
		["./a", "a"],
		["Icon", "icon"],
		["A/x", "a/y"],
		["a", "a/b"],
		["a/b", "a"],
		["x", "x/"],
	])("rejects conflicting paths %s and %s", async (left, right) => {
		await refused(tar(member(left), member(right)));
		if (left !== right) await refused(zipSync({ [left]: icon, [right]: icon }));
	});

	it("uses the effective PAX or GNU name and refuses pending metadata", async () => {
		const name = "p".repeat(240);
		for (const meta of [
			new Pax({ path: name }).encode(),
			member("LongLink", Buffer.from(`${name}\0`), "NextFileHasLongPath"),
		]) {
			expect(await read(tar(meta, member("short", icon)))).toEqual({
				ok: true,
				value: new Map([[name, icon]]),
			});
			await refused(tar(meta));
		}
		await refused(
			tar(new Pax({ path: "../escape" }).encode(), member("safe", icon)),
		);
		await refused(
			tar(new Pax({ linkpath: "target" }).encode(), member("safe", icon)),
		);
	});

	it("refuses links, devices and non-regular members", async () => {
		const types: readonly Header["type"][] = [
			"SymbolicLink",
			"Link",
			"BlockDevice",
			"CharacterDevice",
			"FIFO",
			"SparseFile",
		];
		for (const type of types)
			await refused(
				tar(member("index.html", html), member("special", undefined, type)),
			);
		for (const attrs of [0xa1ff0000, 0x21ff0000, 0x400, 0x10]) {
			await refused(zipSync({ special: [icon, { attrs, os: 3 }] }));
		}
	});

	it("refuses truncated streams, bad checksums, name disagreement and trailing tar entries", async () => {
		const packed = tar(member("icon", icon));
		const zip = zipSync({ icon }, { level: 0 });
		for (const bytes of [packed, gzipSync(packed), zip])
			await refused(bytes.subarray(0, bytes.length - 1));
		await refused(Buffer.concat([packed, packed]));
		const badName = zip.slice();
		badName[30] = 65;
		await refused(badName);
		zip[34] = 0;
		await refused(zip);
		packed[0] = 0;
		await refused(packed);
		await refused(tar());
		await refused(Buffer.from("invalid"));
	});

	it("rejects expansion bombs in both compressed formats", async () => {
		const large = Buffer.alloc(128 * 1024);
		await refused(zipSync({ large }), ARTIFACT_REASON.tooLarge);
		await refused(
			gzipSync(tar(member("large", large))),
			ARTIFACT_REASON.tooLarge,
		);
	});

	it("enforces destination limits while reading either format", async () => {
		for (const source of [
			tar(member("a", icon), member("b", icon)),
			zipSync({ a: icon, b: icon }),
		]) {
			expect(
				(
					await read(source, {
						members: 2,
						memberBytes: icon.length,
						expandedBytes: 2 * icon.length,
					})
				).ok,
			).toBe(true);
			for (const limits of [
				{ members: 1 },
				{ memberBytes: icon.length - 1 },
				{ expandedBytes: 2 * icon.length - 1 },
			]) {
				expect(await read(source, limits)).toMatchObject({
					ok: false,
					reasons: [{ code: ARTIFACT_REASON.tooLarge }],
				});
			}
		}
	});

	it("discards a cancelled inspection and leaves the source reusable", async () => {
		const source = gzipSync(tar(member("icon", icon)));
		const controller = new AbortController();
		const pending = readArchive(
			source,
			sha256Digest(source),
			controller.signal,
		);
		controller.abort();
		expect(await pending).toMatchObject({
			ok: false,
			reasons: [{ code: ARTIFACT_REASON.unverifiable }],
		});
		expect((await read(source)).ok).toBe(true);
	});
});

describe("distribution counters", () => {
	it("caps downloads at 512 MiB, members at 64 MiB and their sum at 1 GiB", () => {
		const mib = 1024 * 1024;
		const all = new DistributionBudget(512 * mib);
		expect(() => new DistributionBudget(512 * mib + 1)).toThrow(
			"downloadBytes",
		);
		for (let i = 0; i < 16; i++) all.member(String(i), false, 64 * mib);
		expect(() => all.member("more", false, 1)).toThrow("expandedBytes");
		expect(() =>
			new DistributionBudget(mib).member("large", false, 64 * mib + 1),
		).toThrow("memberBytes");
	});

	it("caps entry count, normalized bytes and expansion even with looser overrides", () => {
		const budget = new DistributionBudget(1, {
			members: 10001,
			ratio: 101,
			pathBytes: 241,
		});
		expect(budget.limits).toEqual(distributionLimits);
		budget.member("x".repeat(240), false, 100);
		expect(() => budget.checkExpansion(101)).toThrow("ratio");
		for (let i = 1; i < 10_000; i++) budget.countMember();
		expect(() => budget.countMember()).toThrow("members");
		expect(() =>
			new DistributionBudget(1).member("x".repeat(241), false, 1),
		).toThrow("pathBytes");
	});
});

function application(
	content: string,
	type = "static",
	os = "portable",
	entry = "index.html",
) {
	const release = parseRelease(
		JSON.stringify({
			v: 1,
			app: "checkout",
			version: "2.4.0",
			members: [{ key: "app", type, os, arch: "universal", entry, content }],
		}),
	);
	if (!release.ok) throw new Error("invalid fixture");
	const artifacts = createArtifactStore(
		{ backend: "memory" },
		{ store: new MemoryEventStore(), tenant: TENANT, now: () => T0 },
	);
	return {
		artifacts,
		normalize: (bytes: Uint8Array, kind: "raw" | "archive") =>
			normalizeApplicationRelease(
				{ release: release.value, memberKey: "app", payload: { kind, bytes } },
				{ tenant: TENANT, artifacts, readArchive },
				context(),
			),
	};
}

describe("application archive normalization", () => {
	it("retains each published archive and verifies the canonical tree against the loose file vector", async () => {
		const hello = Buffer.from("hello\n");
		const style = Buffer.from([0, 255, 1]);
		const zipped = zipSync({ "style.css": style, "index.html": hello });
		const packed = tar(member("index.html", hello), member("style.css", style));
		const treeDigest =
			"sha256:6cd0be657fa74c48ee99be72a9954c32a6f4634123714861fe9a6c928fb0db7a";
		expect(sha256Digest(zipped)).not.toBe(sha256Digest(packed));
		for (const source of [zipped, packed, gzipSync(packed)]) {
			const archiveDigest = sha256Digest(source);
			const { artifacts, normalize } = application(archiveDigest);
			expect((await normalize(source.slice(1), "archive")).ok).toBe(false);
			expect(await normalize(source, "archive")).toMatchObject({
				ok: true,
				value: { treeDigest, archiveDigest },
			});
			for (const bytes of [source, hello, style])
				expect(await artifacts.get(sha256Digest(bytes))).toEqual(
					Uint8Array.from(bytes),
				);
		}
	});

	it.each([
		["ios", "ios", "app.ipa"],
		["android", "android", "app.aab"],
		["desktop", "win32", "app.exe"],
	])(
		"keeps signed %s bytes opaque even if they look like an archive",
		async (type, os, entry) => {
			const bytes = zipSync({ "../outside": icon });
			const digest = sha256Digest(bytes);
			const { artifacts, normalize } = application(digest, type, os, entry);
			expect((await normalize(bytes, "archive")).ok).toBe(false);
			expect((await normalize(bytes, "raw")).ok).toBe(true);
			expect(await artifacts.get(digest)).toEqual(bytes);
		},
	);
});
