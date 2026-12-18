import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JsonObject } from "@hobo/core/json";
import { isJsonBoolean, isJsonObject } from "@hobo/core/json-value";
import {
	checkGithubReleaseAsset,
	checkGithubReleaseId,
	checkGithubReleasePin,
} from "./_generated/cue/provider_github/parse.js";
import type {
	GithubReleaseAsset,
	GithubReleasePin,
} from "./_generated/cue/provider_github/types.js";

import {
	discard,
	fail,
	type GithubReleaseSession,
	githubReleaseReader,
	idOf,
	readRelease,
} from "./release-http.js";

export type GithubReleaseSourceOptions = GithubReleaseSession &
	Readonly<{
		includeDrafts?: boolean;
		includePrereleases?: boolean;
		trustedEvidence?: (
			asset: Readonly<GithubReleaseAsset>,
			signal: AbortSignal,
		) => Promise<Readonly<{ digest: string; evidenceRef: string }> | undefined>;
	}>;

export type GithubReleaseSelector = Readonly<
	Partial<
		Pick<GithubReleaseAsset, "releaseId" | "assetId" | "tag" | "name">
	> & { glob?: string }
>;

type Reader = ReturnType<typeof githubReleaseReader>;
const maximumAssets = 10000;
const maxDownloadBytes = 512 * 1024 * 1024;

function matchesName(name: string, glob?: string) {
	if (glob === undefined) return true;
	const [prefix = "", suffix = "", ...others] = glob.split("*");
	if (glob.length > 240 || others.length > 0) fail("AMBIGUOUS_ASSET");
	if (!glob.includes("*")) return name === glob;
	return (
		prefix.length + suffix.length <= name.length &&
		name.startsWith(prefix) &&
		name.endsWith(suffix)
	);
}

async function* releases(
	reader: Reader,
	id?: string,
): AsyncGenerator<JsonObject> {
	if (id === undefined) {
		yield* reader.pages("/releases");
		return;
	}
	const checked = checkGithubReleaseId(id);
	if (!checked.ok) fail("WRONG_TARGET");
	const { body } = await reader.metadata(`/releases/${checked.value}`);
	if (!isJsonObject(body) || idOf(body.id) !== id) fail("WRONG_TARGET");
	yield body;
}

async function candidates(
	reader: Reader,
	options: GithubReleaseSourceOptions,
	selector: GithubReleaseSelector,
) {
	await reader.checkRepository();
	const found = new Map<string, Readonly<GithubReleaseAsset>>();
	for await (const release of releases(reader, selector.releaseId)) {
		if (!isJsonBoolean(release.draft) || !isJsonBoolean(release.prerelease))
			fail("INTEGRITY_MISMATCH");
		if (
			(release.draft && !options.includeDrafts) ||
			(release.prerelease && !options.includePrereleases)
		)
			continue;
		if (selector.tag !== undefined && selector.tag !== release.tag_name)
			continue;
		const releaseId = idOf(release.id);
		for await (const entry of reader.pages(`/releases/${releaseId}/assets`)) {
			if (entry.state !== "uploaded") continue;
			const assetId = idOf(entry.id);
			if (selector.assetId !== undefined && assetId !== selector.assetId)
				continue;
			if (selector.name !== undefined && entry.name !== selector.name) continue;
			const details = {
				repositoryId: options.repositoryId,
				releaseId,
				tag: release.tag_name,
				immutable: release.immutable ?? false,
				draft: release.draft,
				prerelease: release.prerelease,
				assetId,
				name: entry.name,
				size: entry.size,
			};
			const checked = checkGithubReleaseAsset(
				entry.digest == null
					? details
					: { ...details, publishedDigest: entry.digest },
			);
			if (!checked.ok) {
				if (
					checked.violations.some(
						(v) => v.path === "/size" && v.keyword === "maximum",
					)
				)
					fail("LIMIT_EXCEEDED");
				fail("INTEGRITY_MISMATCH");
			}
			const asset = Object.freeze(checked.value);
			if (!matchesName(asset.name, selector.glob)) continue;
			const previous = found.get(assetId);
			if (previous && !isDeepStrictEqual(previous, asset))
				fail("INTEGRITY_MISMATCH");
			found.set(assetId, asset);
			if (found.size > maximumAssets) fail("LIMIT_EXCEEDED");
		}
	}
	return Array.from(found.values());
}

async function pinAsset(
	reader: Reader,
	options: GithubReleaseSourceOptions,
	selector: GithubReleaseSelector,
	signal: AbortSignal,
) {
	const [asset, ...others] = await candidates(reader, options, selector);
	if (!asset) fail("SOURCE_PENDING");
	if (others.length) fail("AMBIGUOUS_ASSET");
	const evidence = await options.trustedEvidence?.(asset, signal);
	if (!evidence && (!asset.immutable || asset.draft || !asset.publishedDigest))
		fail("UNTRUSTED_PUBLISHER");
	if (
		evidence &&
		asset.publishedDigest &&
		asset.publishedDigest !== evidence.digest
	)
		fail("INTEGRITY_MISMATCH");
	signal.throwIfAborted();
	const result = checkGithubReleasePin(
		evidence
			? { asset, digest: evidence.digest, evidenceRef: evidence.evidenceRef }
			: { asset, digest: asset.publishedDigest },
	);
	if (!result.ok) fail("INTEGRITY_MISMATCH");
	return Object.freeze(result.value);
}

async function copyAsset(
	response: Response,
	pin: GithubReleasePin,
	writer: WritableStreamDefaultWriter<Uint8Array>,
	signal: AbortSignal,
) {
	const declared = response.headers.get("content-length");
	const encoding = response.headers.get("content-encoding");
	if (
		!response.body ||
		(declared !== null && declared !== String(pin.asset.size)) ||
		(encoding !== null && encoding.toLowerCase() !== "identity") ||
		response.headers.has("content-range")
	) {
		discard(response);
		return fail("INTEGRITY_MISMATCH");
	}
	const stream = response.body.getReader();
	const hash = createHash("sha256");
	let bytes = 0;
	const cancel = () => {
		void stream.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		for (;;) {
			signal.throwIfAborted();
			const next = await stream.read();
			if (next.done) break;
			bytes += next.value.byteLength;
			if (bytes > pin.asset.size || bytes > maxDownloadBytes)
				fail("INTEGRITY_MISMATCH");
			hash.update(next.value);
			await writer.write(next.value);
		}
		signal.throwIfAborted();
		if (
			bytes !== pin.asset.size ||
			`sha256:${hash.digest("hex")}` !== pin.digest
		)
			fail("INTEGRITY_MISMATCH");
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		stream.releaseLock();
	}
}

export function createGithubReleaseSource(binding: GithubReleaseSourceOptions) {
	const options = Object.freeze({ ...binding });
	return Object.freeze({
		list(selector: GithubReleaseSelector = {}, cancel?: AbortSignal) {
			return readRelease(cancel, (signal) =>
				candidates(githubReleaseReader(options, signal), options, {
					...selector,
				}),
			);
		},
		select(selector: GithubReleaseSelector, cancel?: AbortSignal) {
			return readRelease(cancel, (signal) =>
				pinAsset(
					githubReleaseReader(options, signal),
					options,
					{ ...selector },
					signal,
				),
			);
		},
		stream(
			pin: GithubReleasePin,
			staging: WritableStream<Uint8Array>,
			cancel?: AbortSignal,
		) {
			return readRelease(cancel, async (signal) => {
				const writer = staging.getWriter();
				try {
					const expected = checkGithubReleasePin(structuredClone(pin));
					if (
						!expected.ok ||
						expected.value.asset.repositoryId !== options.repositoryId
					)
						fail("WRONG_TARGET");
					const reader = githubReleaseReader(options, signal);
					const { releaseId, assetId } = expected.value.asset;
					const current = await pinAsset(
						reader,
						options,
						{ releaseId, assetId },
						signal,
					);
					if (!isDeepStrictEqual(expected.value, current))
						fail("INTEGRITY_MISMATCH");
					await copyAsset(
						await reader.download(assetId),
						current,
						writer,
						signal,
					);
					await writer.close();
					return current;
				} catch (error) {
					await writer.abort().catch(() => {});
					throw error;
				} finally {
					writer.releaseLock();
				}
			});
		},
	});
}

export type { GithubReleaseAsset, GithubReleasePin };
