import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fromJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { GithubReleasePinSchema } from "../src/_generated/provider_github_pb.js";
import {
	createGithubReleaseSource,
	type GithubReleaseSourceOptions,
} from "../src/release-assets.js";

const bytes = Uint8Array.of(0, 255, 1, 2, 3);
const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const otherDigest = `sha256:${"a".repeat(64)}`;
const api = "https://api.github.com/repos/north/shop";
const cdn =
	"https://release-assets.githubusercontent.com/github-production-release-asset/42/item";
const release = {
	id: 10,
	tag_name: "v2",
	draft: false,
	prerelease: false,
	immutable: true,
	zipball_url: "unused",
	tarball_url: "unused",
};
const asset = {
	id: 72,
	name: "site.zip",
	state: "uploaded",
	size: bytes.length,
	digest,
};
const ref = "github-app://north/shop";

function fixture(overrides: Partial<GithubReleaseSourceOptions> = {}) {
	const token = randomUUID();
	const signature = randomUUID();
	const headers: string[] = [];
	const paths: string[] = [];
	const metadata = new Map<string, () => Response>([
		["", () => Response.json({ id: 42, full_name: "north/shop" })],
		[
			"/releases?per_page=100&page=1",
			() =>
				Response.json([
					release,
					{ ...release, id: 11, draft: true },
					{ ...release, id: 12, prerelease: true },
				]),
		],
		["/releases/10", () => Response.json(release)],
		[
			"/releases/10/assets?per_page=100&page=1",
			() =>
				Response.json(
					[
						{ ...asset, id: 71 },
						{ ...asset, id: 70, state: "starter" },
					],
					{
						headers: {
							Link:
								"<" +
								api +
								'/releases/10/assets?per_page=100&page=2>; rel="next"',
						},
					},
				),
		],
		["/releases/10/assets?per_page=100&page=2", () => Response.json([asset])],
		[
			"/releases/assets/72",
			() => Response.redirect(`${cdn}?sig=${signature}`, 302),
		],
		[cdn, () => new Response(bytes)],
	]);
	const source = createGithubReleaseSource({
		credentialRef: ref,
		repositoryId: "42",
		installationId: 90,
		resolveInstallation: async (credentialRef) => ({
			credentialRef,
			installationId: 90,
			contents: "read",
			token,
		}),
		fetchImpl: async (input, init) => {
			const url = String(input);
			const h = new Headers(init?.headers);
			headers.push(
				[
					init?.method,
					init?.redirect,
					h.get("accept"),
					h.get("authorization") === null
						? "anonymous"
						: h.get("authorization") === `Bearer ${token}`
							? "installation"
							: "other",
				].join(" "),
			);
			const path =
				url === `${cdn}?sig=${signature}`
					? cdn
					: url.startsWith(api)
						? url.slice(api.length)
						: "unexpected";
			paths.push(path);
			return metadata.get(path)?.() ?? new Response(null, { status: 404 });
		},
		...overrides,
	});
	const written: number[] = [];
	const outcomes: string[] = [];
	function sink() {
		return new WritableStream<Uint8Array>({
			write(chunk) {
				written.push(...chunk);
			},
			abort() {
				outcomes.push("aborted");
			},
			close() {
				outcomes.push("committed");
			},
		});
	}
	return {
		source,
		paths,
		headers,
		metadata,
		signature,
		token,
		written,
		outcomes,
		sink,
	};
}

describe("GitHub Release asset reader", () => {
	it("resolves a unique uploaded ID across pages and reads it with a credential-free second hop", async () => {
		const f = fixture();
		expect((await f.source.list()).map((a) => a.assetId)).toEqual(["71", "72"]);
		await expect(f.source.select({ glob: "*.zip" })).rejects.toMatchObject({
			code: "AMBIGUOUS_ASSET",
		});
		const pin = await f.source.select({ tag: "v2", assetId: "72" });
		expect(pin).toEqual({
			asset: {
				repositoryId: "42",
				releaseId: "10",
				tag: "v2",
				assetId: "72",
				name: "site.zip",
				size: bytes.length,
				immutable: true,
				draft: false,
				prerelease: false,
				publishedDigest: digest,
			},
			digest,
		});
		f.metadata.set("/releases?per_page=100&page=1", () =>
			Response.json([{ ...release, id: 99 }]),
		);
		await expect(f.source.stream(pin, f.sink())).resolves.toEqual(pin);
		expect(f.written).toEqual([...bytes]);
		expect(f.outcomes).toEqual(["committed"]);
		expect(f.headers[0]).toBe(
			"GET manual application/vnd.github+json installation",
		);
		expect(f.headers.slice(-2)).toEqual([
			"GET manual application/octet-stream installation",
			"GET manual application/octet-stream anonymous",
		]);
		expect(JSON.stringify(pin)).not.toContain(f.signature);
		expect(JSON.stringify(pin)).not.toContain(f.token);
	});
	it("excludes generated archives and opts in to draft and prerelease records independently", async () => {
		const f = fixture({ includePrereleases: true, includeDrafts: true });
		for (const id of [11, 12])
			f.metadata.set(`/releases/${id}/assets?per_page=100&page=1`, () =>
				Response.json([{ ...asset, id }]),
			);
		expect((await f.source.list()).map((a) => a.assetId)).toEqual([
			"71",
			"72",
			"11",
			"12",
		]);
		await expect(
			f.source.select({ name: "Source code (zip)" }),
		).rejects.toMatchObject({ code: "SOURCE_PENDING" });
	});
	it("requires the configured authorized installation and the repository's immutable identity", async () => {
		for (const wrong of [
			{ installationId: 91 },
			{ contents: "none" },
			{ credentialRef: "github-app://south/shop" },
		] as const) {
			const f = fixture({
				resolveInstallation: async (credentialRef) => ({
					credentialRef,
					installationId: 90,
					contents: "read",
					token: randomUUID(),
					...wrong,
				}),
			});
			await expect(f.source.list()).rejects.toMatchObject({
				code: "WRONG_TARGET",
			});
			expect(f.paths).toEqual([]);
		}
		const f = fixture({ repositoryId: "777" });
		await expect(f.source.list()).rejects.toMatchObject({
			code: "WRONG_TARGET",
		});
		expect(f.paths).toEqual([""]);
	});
	it("requires current independent evidence for mutable or digestless assets", async () => {
		let trusted = false;
		const f = fixture({
			trustedEvidence: async () =>
				trusted ? { digest, evidenceRef: otherDigest } : undefined,
		});
		f.metadata.set("/releases/10", () =>
			Response.json({ ...release, immutable: false }),
		);
		const selector = { releaseId: "10", assetId: "72" };
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		trusted = true;
		const pin = await f.source.select(selector);
		expect(pin.evidenceRef).toBe(otherDigest);
		trusted = false;
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		expect(f.written).toEqual([]);
		f.metadata.set("/releases/10", () => Response.json(release));
		f.metadata.set("/releases/10/assets?per_page=100&page=1", () =>
			Response.json([{ ...asset, digest: null }]),
		);
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		trusted = true;
		expect((await f.source.select(selector)).digest).toBe(digest);
	});
	it("never substitutes a new upload with the same name", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.metadata.set("/releases/10/assets?per_page=100&page=2", () =>
			Response.json([{ ...asset, id: 73 }]),
		);
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
		});
		expect(f.paths.some((p) => p.startsWith("/releases/assets/"))).toBe(false);
	});
	it("reacquires an expired redirect only once from the exact ID and reports bounded retry hints", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		let count = 0;
		f.metadata.set(cdn, () =>
			++count === 1 ? new Response(null, { status: 403 }) : new Response(bytes),
		);
		await f.source.stream(pin, f.sink());
		expect(f.paths.filter((p) => p === "/releases/assets/72")).toHaveLength(2);
		for (const status of [404, 429]) {
			f.metadata.set(
				"/releases/assets/72",
				() => new Response(null, { status, headers: { "retry-after": "30" } }),
			);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "SOURCE_PENDING",
				retryAfterMs: 30000,
			});
		}
		expect(f.outcomes).toEqual(["committed", "aborted", "aborted"]);
	});
	it("does not commit truncated, oversized, altered or misdeclared binary content", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		for (const response of [
			new Response(bytes.slice(1)),
			new Response(new Uint8Array(6)),
			new Response(new Uint8Array(5)),
			new Response(bytes, { headers: { "content-length": "4" } }),
		]) {
			f.metadata.set("/releases/assets/72", () => response);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "INTEGRITY_MISMATCH",
			});
		}
		expect(f.outcomes).toEqual(Array(4).fill("aborted"));
	});
	it("refuses unapproved redirects, suppresses remote errors and obeys cancellation", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		for (const location of [
			"https://example.org/file",
			"https://objects.githubusercontent.com/foreign",
			"http://release-assets.githubusercontent.com/github-production-release-asset/42/a",
		]) {
			f.metadata.set("/releases/assets/72", () =>
				Response.redirect(`${location}?sig=${f.signature}`),
			);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "WRONG_TARGET",
			});
			expect(f.paths.at(-1)).toBe("/releases/assets/72");
		}
		f.metadata.set("/releases/assets/72", () => {
			throw new Error(f.signature + f.token);
		});
		await expect(f.source.stream(pin, f.sink())).rejects.toThrow(
			/^SOURCE_PENDING$/u,
		);
		const before = f.paths.length;
		await expect(
			f.source.stream(pin, f.sink(), AbortSignal.abort()),
		).rejects.toMatchObject({ code: "CANCELLED" });
		expect(f.paths).toHaveLength(before);
	});

	it("refuses an over-limit download, inconsistent independent evidence and a changed pin before sending bytes", async () => {
		const selector = { releaseId: "10", assetId: "72" };
		const f = fixture();
		const pin = await f.source.select(selector);
		const decoded = fromJson(
			GithubReleasePinSchema,
			JSON.parse(JSON.stringify(pin)),
		);
		expect(decoded.asset?.assetId).toBe(72n);
		expect(decoded.digest).toBe(digest);
		await expect(
			f.source.stream({ ...pin, digest: otherDigest }, f.sink()),
		).rejects.toMatchObject({ code: "INTEGRITY_MISMATCH" });
		f.metadata.set("/releases/10/assets?per_page=100&page=1", () =>
			Response.json([{ ...asset, size: 512 * 1024 * 1024 + 1 }]),
		);
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "LIMIT_EXCEEDED",
		});
		expect(f.paths.some((p) => p.startsWith("/releases/assets/"))).toBe(false);
		const other = fixture({
			trustedEvidence: async () => ({
				digest: otherDigest,
				evidenceRef: digest,
			}),
		});
		await expect(other.source.select(selector)).rejects.toMatchObject({
			code: "INTEGRITY_MISMATCH",
		});
	});
	it("limits signed URL refreshes and aborts staging on cancellation during a body read", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.metadata.set(cdn, () => new Response(null, { status: 403 }));
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
		});
		expect(f.paths.filter((path) => path === cdn)).toHaveLength(2);
		const controller = new AbortController();
		let cancelled = false;
		f.metadata.set(
			cdn,
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(control) {
							control.enqueue(bytes.slice(0, 2));
						},
						cancel() {
							cancelled = true;
						},
					}),
				),
		);
		const sink = new WritableStream<Uint8Array>({
			write() {
				controller.abort();
			},
			abort() {
				f.outcomes.push("aborted");
			},
		});
		await expect(
			f.source.stream(pin, sink, controller.signal),
		).rejects.toMatchObject({ code: "CANCELLED" });
		expect(cancelled).toBe(true);
		expect(f.outcomes).toEqual(["aborted", "aborted"]);
	});
	it("replays the GitHub release pact and returns only the retry decision", async () => {
		const pact: {
			interactions: {
				request: {
					method: string;
					path: string;
					query?: string;
					headers: Record<string, string>;
				};
				response: {
					status: number;
					headers: Record<string, string>;
					body: object;
				};
			}[];
		} = JSON.parse(
			readFileSync(
				new URL(
					"../contracts/provider-github-releases.pact.json",
					import.meta.url,
				),
				"utf8",
			),
		);
		const requests: (typeof pact.interactions)[number]["request"][] = [];
		const f = fixture({
			fetchImpl: async (input, init) => {
				const url = new URL(String(input));
				const headers = new Headers(init?.headers);
				const interaction = pact.interactions[requests.length];
				requests.push({
					method: init?.method ?? "GET",
					path: url.pathname,
					...(url.search ? { query: url.search.slice(1) } : undefined),
					headers: {
						accept: headers.get("accept") ?? "",
						"x-github-api-version": headers.get("x-github-api-version") ?? "",
					},
				});
				if (!interaction) return new Response(null, { status: 500 });
				const { status, headers: responseHeaders, body } = interaction.response;
				return Response.json(body, { status, headers: responseHeaders });
			},
		});
		const pin = await fixture().source.select({ assetId: "72" });
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
			retryAfterMs: 45000,
		});
		expect(requests).toEqual(pact.interactions.map((i) => i.request));
		expect(f.outcomes).toEqual(["aborted"]);
	});
});
