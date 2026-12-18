import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { create } from "@bufbuild/protobuf";
import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	ArtifactRefSchema,
	DiscoveredArtifactRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { createArtifactStore } from "../../src/artifacts/store.js";
import { parseRelease } from "../../src/freight/release.js";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "../../src/ingest/release-normalization.js";
import { createGitDriver } from "../../src/sources/drivers/git.js";
import {
	applyDelta,
	pktLine,
	readPackets,
} from "../../src/sources/drivers/git-pack.js";
import type { GitReleaseBindings } from "../../src/sources/drivers/git-release.js";
import { MemoryEventStore, T0, TENANT } from "../../src/testing/artifacts.js";
import { gitExchanges, gitFixture } from "./git-fixtures.js";
import {
	clock,
	context,
	digestOf,
	FixtureTransport,
	type SubscriptionInit,
	signal,
} from "./support.js";

const { base, commits } = gitFixture;

function sub(extra: SubscriptionInit = {}) {
	return create(SubscriptionRecordSchema, {
		name: "decl",
		kind: SubscriptionKind.GIT_REPOSITORY,
		locator: base,
		...extra,
	});
}

async function discover(
	set: "t1" | "t2" | "t3",
	subscription: ReturnType<typeof sub>,
	cursor?: string,
) {
	const fixture = new FixtureTransport(gitExchanges(set));
	const outcome = await createGitDriver({ http: fixture.http }).discover(
		cursor === undefined
			? { source: "web", subscription, signal }
			: { source: "web", subscription, cursor, signal },
		context(clock().now),
	);
	if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
	expect(fixture.unmatched.map((item) => item.body)).toEqual([]);
	expect(
		fixture.requests.every(
			(item) =>
				item.method === "GET" || item.headers["git-protocol"] === "version=2",
		),
	).toBe(true);
	return outcome.value;
}

describe("Git driver (smart HTTP v2, recorded from git upload-pack)", () => {
	it("discovers tags by SemVer with ls-refs peeling and a shallow tree:0 fetch", async () => {
		const result = await discover(
			"t3",
			sub({ selection: SelectionStrategy.SEMVER }),
		);
		expect(result.artifacts.map((item) => [item.version, item.commit])).toEqual(
			[
				["v1.0.0", commits.c1],
				["v1.1.0", commits.c2],
				["v1.2.0", commits.c3],
			],
		);
		expect(result.artifacts[2]?.artifact?.coordinate).toBe(
			`${base}@${commits.c3}`,
		);
		expect(result.artifacts[2]?.artifact?.ecosystem).toBe("git");
		expect(
			new Set(result.artifacts.map((item) => item.artifact?.digest)).size,
		).toBe(3);
	});

	it("never discovers an older tag after a newer one", async () => {
		const first = await discover(
			"t3",
			sub({ selection: SelectionStrategy.SEMVER, semverRange: ">=1.2.0" }),
		);
		expect(first.artifacts.map((item) => item.version)).toEqual(["v1.2.0"]);
		const second = await discover(
			"t3",
			sub({ selection: SelectionStrategy.SEMVER }),
			first.cursor,
		);
		expect(second.artifacts).toEqual([]);
	});

	it("tracks a branch head, and with a path filter ignores commits that change nothing under it", async () => {
		const filtered = sub({
			branch: "main",
			includePaths: ["deploy"],
			selection: SelectionStrategy.NEWEST_COMMIT,
		});
		const t1 = await discover("t1", filtered);
		expect(t1.artifacts.map((item) => item.commit)).toEqual([commits.c1]);
		const t2 = await discover("t2", filtered, t1.cursor);
		expect(t2.artifacts).toEqual([]);
		expect(JSON.parse(t2.cursor).at).toBe(commits.c2);
		const t3 = await discover("t3", filtered, t2.cursor);
		expect(t3.artifacts.map((item) => item.commit)).toEqual([commits.c3]);
		expect(t3.artifacts[0]?.artifact?.digest).not.toBe(
			t1.artifacts[0]?.artifact?.digest,
		);
		const whole = sub({
			branch: "main",
			selection: SelectionStrategy.NEWEST_COMMIT,
		});
		const w1 = await discover("t1", whole);
		const w2 = await discover("t2", whole, w1.cursor);
		expect(w2.artifacts.map((item) => item.commit)).toEqual([commits.c2]);
	});

	it("does not rediscover the same head", async () => {
		const whole = sub({ branch: "main" });
		const first = await discover("t3", whole);
		const again = await discover("t3", whole, first.cursor);
		expect(again.artifacts).toEqual([]);
	});

	it("refuses a server without protocol v2", async () => {
		const fixture = new FixtureTransport([
			{
				url: `${base}/info/refs?service=git-upload-pack`,
				response: "001e# service=git-upload-pack\n0000",
			},
		]);
		const outcome = await createGitDriver({ http: fixture.http }).discover(
			{ source: "web", subscription: sub(), signal },
			context(clock().now),
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			"source-git-capability-missing",
		);
	});

	it("refuses a non-https locator and a body that is not byte-transparent", async () => {
		const plain = await createGitDriver({
			http: new FixtureTransport([]).http,
		}).discover(
			{
				source: "web",
				subscription: sub({ locator: "http://git.example.com/x.git" }),
				signal,
			},
			context(clock().now),
		);
		expect(!plain.ok && plain.reasons[0]?.code).toBe("source-invalid");
		const fixture = new FixtureTransport([
			{ url: `${base}/info/refs?service=git-upload-pack`, response: "☃" },
		]);
		const wide = await createGitDriver({ http: fixture.http }).discover(
			{ source: "web", subscription: sub(), signal },
			context(clock().now),
		);
		expect(!wide.ok && wide.reasons[0]?.code).toBe(
			"source-transport-not-binary-safe",
		);
	});

	it("parses pkt-lines and applies copy/insert deltas", () => {
		expect(
			readPackets(new TextEncoder().encode("0009hello00000001")).map(
				(item) => item.kind,
			),
		).toEqual(["data", "flush", "delim"]);
		const baseBytes = new TextEncoder().encode("hello world");
		const delta = new Uint8Array([11, 9, 0x90, 5, 4, 0x20, 0x67, 0x69, 0x74]);
		expect(new TextDecoder().decode(applyDelta(baseBytes, delta))).toBe(
			"hello git",
		);
	});
});

function object(type: "commit" | "tree" | "blob", data: Buffer) {
	const oid = createHash("sha1")
		.update(`${type} ${data.length}\0`)
		.update(data)
		.digest("hex");
	const code = type === "commit" ? 1 : type === "tree" ? 2 : 3;
	const header = [
		(code << 4) | (data.length & 15) | (data.length >= 16 ? 128 : 0),
	];
	for (let n = data.length >>> 4; n > 0; n >>>= 7)
		header.push((n & 127) | (n >= 128 ? 128 : 0));
	return {
		oid,
		packed: Buffer.concat([Buffer.from(header), deflateSync(data)]),
	};
}
function pack(objects: ReturnType<typeof object>[]) {
	const preamble = Buffer.alloc(12);
	preamble.write("PACK");
	preamble.writeUInt32BE(2, 4);
	preamble.writeUInt32BE(objects.length, 8);
	const pack = Buffer.concat([preamble, ...objects.map((o) => o.packed)]);
	const payload = Buffer.concat([
		Buffer.from([1]),
		pack,
		createHash("sha1").update(pack).digest(),
	]);
	return (
		pktLine("packfile\n") +
		(payload.length + 4).toString(16).padStart(4, "0") +
		payload.toString("latin1") +
		"0000"
	);
}
function siteFixture(
	options: {
		count?: number;
		unrelated?: string;
		mode?: string;
		lfs?: boolean;
		sourceOnly?: boolean;
		missing?: boolean;
		moved?: boolean;
		branch?: boolean;
		script?: boolean;
		external?: "https" | "oci" | "invalid";
		cancel?: boolean;
	} = {},
) {
	const files = new Map<string, Uint8Array>();
	const blobs = new Map<string, ReturnType<typeof object>>();
	const controller = new AbortController();
	const selectedBody = options.lfs
		? "version https://git-lfs.github.com/spec/v1\noid sha256:missing"
		: "<!doctype html>ok";
	const entry = (mode: string, name: string, oid: string) =>
		Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]);
	function blob(text: string) {
		const b = object("blob", Buffer.from(text));
		blobs.set(b.oid, b);
		return b.oid;
	}
	const entries = [];
	for (let i = 0; i < (options.count ?? 1); i++) {
		const name =
			i === 0
				? options.sourceOnly
					? "package.json"
					: "index.html"
				: `asset-${i}.txt`;
		const contents = i === 0 ? selectedBody : `asset ${i}`;
		files.set(name, Uint8Array.from(Buffer.from(contents)));
		entries.push(entry(options.mode ?? "100644", name, blob(contents)));
	}
	const directory = object("tree", Buffer.concat(entries));
	const externalBytes = Uint8Array.from(Buffer.from("signed package"));
	const digest = digestOf(externalBytes);
	const coordinate =
		options.external === "oci"
			? `registry.example.com/acme/web@${digest}`
			: "https://cdn.example.org/v1/archive.zip";
	const externalMember = {
		key: "api",
		type: options.external === "oci" ? "oci" : "service",
		os: "portable",
		arch: "universal",
		entry: "server.js",
		content: digest,
	};
	const doc = {
		v: 1,
		app: "shop",
		version: "1.0.0",
		members: [
			{
				key: "web",
				type: "static",
				os: "portable",
				arch: "universal",
				entry: "index.html",
				content: fileIndexDigest(files),
			},
			...(options.external ? [externalMember] : []),
		],
	};
	const locations = options.external
		? {
				web: "dist",
				api: options.external === "invalid" ? "file:///etc/passwd" : coordinate,
			}
		: { web: "dist" };
	const descriptor = blob(
		options.script
			? "#!/bin/sh\nexit 0"
			: JSON.stringify({ release: doc, locations }),
	);
	const root = object(
		"tree",
		Buffer.concat([
			entry("100644", "README.md", blob(options.unrelated ?? "unrelated")),
			entry("40000", "dist", directory.oid),
			entry("100644", "release.json", descriptor),
		]),
	);
	const commit = object(
		"commit",
		Buffer.from(
			`tree ${root.oid}\nparent ${"9".repeat(40)}\ncommitter Fixture <demo@example.com> 1700000000 +0000\n\nversion\n`,
		),
	);
	const tag = options.branch ? "refs/heads/main" : "refs/tags/v1.0.0";
	const state = { reads: 0, pages: 0, requests: [] as string[] };
	const http: HttpTransport = async (request) => {
		const command = request.body ?? "";
		state.requests.push(command);
		let body: string;
		if (request.method === "GET")
			body =
				pktLine("version 2\n") +
				pktLine("ls-refs\n") +
				pktLine("fetch=shallow filter\n") +
				"0000";
		else if (command.includes("command=ls-refs")) {
			const changed = options.moved && state.reads >= 2;
			const oid = changed
				? "1".repeat(40)
				: options.branch
					? commit.oid
					: "2".repeat(40);
			state.reads++;
			body = [
				pktLine(
					`${oid} ${tag}${options.branch ? "" : ` peeled:${commit.oid}`}\n`,
				),
				"0000",
			].join("");
		} else if (command.includes("filter blob:limit=")) {
			state.pages++;
			if (options.cancel) controller.abort();
			body = pack(
				[...blobs.values()].filter(
					(value) =>
						command.includes(value.oid) &&
						(!options.missing || value.oid === descriptor),
				),
			);
		} else body = pack([commit, root, directory]);
		return { status: 200, headers: {}, body };
	};
	const driver = createGitDriver({ http });
	const ctx = context(clock().now);
	const subscription = sub(
		options.branch
			? { branch: "main" }
			: { selection: SelectionStrategy.SEMVER },
	);
	const artifacts = createArtifactStore(
		{ backend: "memory" },
		{ store: new MemoryEventStore(), tenant: TENANT, now: () => T0 },
	);
	const deps: GitReleaseBindings = {
		sources: {
			tenant: TENANT,
			artifacts,
			authorize: async () => true,
			allowsOrigin: (origin) =>
				origin === new URL(base).origin ||
				origin === "https://cdn.example.org" ||
				origin === "https://registry.example.com",
		},
		assurance: {
			tenant: TENANT,
			policy: { required: "byte-verified", version: digestOf("policy") },
		},
		async external(url, expected, _ctx, key) {
			if (
				url !== coordinate ||
				key !== externalMember.key ||
				expected !== digest
			)
				return;
			const kind =
				options.external === "oci"
					? SubscriptionKind.OCI_REPOSITORY
					: SubscriptionKind.HTTP_INDEX;
			const item = create(ArtifactRefSchema, {
				kind: ArtifactKind.PACKAGE,
				name: "archive",
				coordinate,
				digest,
				sizeBytes: BigInt(externalBytes.length),
				mediaType: "application/octet-stream",
				ecosystem: options.external === "oci" ? "oci" : "http",
			});
			const linked = create(DiscoveredArtifactRecordSchema, {
				source: "published",
				subscription: "output",
				artifact: item,
				version: "1",
			});
			const other = sub({
				name: "output",
				kind,
				locator:
					options.external === "oci"
						? "registry.example.com/acme/web"
						: "https://cdn.example.org/index",
			});
			return {
				input: {
					source: "published",
					subscription: other,
					artifact: linked,
					signal,
				},
				driver: {
					kind,
					async discover() {
						return { ok: true, value: { artifacts: [linked], cursor: "one" } };
					},
					resolution: {
						async lookup() {
							return { ok: true, value: item };
						},
						async stream() {
							return {
								ok: true,
								value: {
									origin:
										options.external === "oci"
											? "https://registry.example.com"
											: "https://cdn.example.org",
									body: new ReadableStream({
										start(stream) {
											stream.enqueue(externalBytes);
											stream.close();
										},
									}),
								},
							};
						},
					},
				},
			};
		},
	};
	const parsed = parseRelease(JSON.stringify(doc));
	if (!parsed.ok) throw new Error("bad release fixture");
	const resolve = async (mode: "directory" | "declaration" = "declaration") => {
		const input = { source: "web", subscription, signal: controller.signal };
		const found = await driver.discover(input, ctx);
		if (!found.ok || !found.value.artifacts[0])
			throw new Error("bad Git discovery fixture");
		return driver.resolveRelease(
			{ ...input, artifact: found.value.artifacts[0] },
			mode === "directory"
				? { kind: "directory", path: "dist", release: parsed.value }
				: { kind: "declaration", path: "release.json" },
			deps,
			ctx,
		);
	};
	return {
		resolve,
		files,
		state,
		deps,
		ctx,
		release: parsed.value,
		commit: commit.oid,
		digest,
	};
}

describe("pinned Git output resolution", () => {
	it("matches manual normalization for a tagged shallow site, excluding unrelated paths and paging selected blobs", async () => {
		const f = siteFixture({ count: 65 });
		const picked = await f.resolve();
		if (!picked.ok) throw new Error(JSON.stringify(picked.reasons));
		const manual = await normalizeApplicationRelease(
			{
				release: f.release,
				memberKey: "web",
				payload: { kind: "directory", files: f.files },
			},
			f.deps.sources,
			f.ctx,
		);
		if (!manual.ok) throw new Error("manual fixture failed");
		expect(picked.value.directories.get("web")).toEqual(manual.value);
		expect(picked.value.commit).toBe(f.commit);
		expect(picked.value.paths).not.toContain("README.md");
		expect(f.state.pages).toBe(3);
		expect(
			f.state.requests
				.filter((body) => body.includes("command=fetch"))
				.every((body) => body.includes("deepen 1")),
		).toBe(true);
		const other = await siteFixture({
			count: 65,
			unrelated: "another commit",
		}).resolve("directory");
		if (!other.ok) throw new Error(JSON.stringify(other.reasons));
		expect(other.value.commit).not.toBe(f.commit);
		expect(other.value.directories.get("web")?.treeDigest).toBe(
			manual.value.treeDigest,
		);
		expect(other.value.releaseId).toBe(picked.value.releaseId);
	});
	it.each(["https", "oci"] as const)(
		"retains an immutable %s member and its commit evidence",
		async (external) => {
			const f = siteFixture({ external });
			const output = await f.resolve();
			if (!output.ok) throw new Error(JSON.stringify(output.reasons));
			expect(output.value.external.get("api")?.artifact.digest).toBe(f.digest);
			expect(output.value.commit).toBe(f.commit);
			expect(output.value.assurance.map((a) => a.level)).toEqual([
				"byte-verified",
				"byte-verified",
			]);
		},
	);
	it.each([
		[{ sourceOnly: true }, "BUILD_REQUIRED"],
		[{ mode: "120000" }, "SOURCE_UNSUPPORTED"],
		[{ mode: "160000" }, "SOURCE_UNSUPPORTED"],
		[{ script: true }, "INTEGRITY_MISMATCH"],
		[{ lfs: true }, "SOURCE_UNSUPPORTED"],
		[{ missing: true }, "INTEGRITY_MISMATCH"],
		[{ cancel: true }, "SOURCE_CANCELLED"],
		[{ moved: true }, "STALE_PLAN"],
		[{ branch: true, moved: true }, "STALE_PLAN"],
		[{ external: "invalid" }, "SOURCE_UNSUPPORTED"],
	] as const)("blocks the entire selection for %o", async (options, reason) => {
		const result = await siteFixture(options).resolve();
		expect(!result.ok && result.reasons[0]?.code).toBe(reason);
	});
});
