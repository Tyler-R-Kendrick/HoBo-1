import {
	create,
	fromBinary,
	fromJsonString,
	toBinary,
	toJson,
} from "@bufbuild/protobuf";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkReleaseRecordedRecord } from "../../src/_generated/cue/release/parse.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import {
	createFreightLedger,
	parseRelease,
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
	releaseId,
} from "../../src/freight/index.js";
import {
	clock,
	MapArtifactVerifier,
	MemoryEventStore,
	OPERATOR,
	RecordingTelemetry,
	TENANT,
} from "./fakes.js";

const content =
	"sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03";
const revision = {
	account: "team-A",
	id: "dpl_A",
	project: "shop",
	provider: "vercel",
};
const platform = { key: "web", arch: "universal", os: "portable" };
const asset = { ...platform, content, type: "static", entry: "index.html" };
const staged = { ...platform, revision, type: "staged", entry: "" };
const fileId =
	"sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824";
const providerId =
	"sha256:db5e3cb09fd834b385aedf2fca1be6da2c0bb92298f28cd9827b9e04ad38418e";
const document = { v: 1, app: "checkout", version: "2.4.0", members: [asset] };

function parsed(text: string) {
	const result = parseRelease(text);
	if (!result.ok) throw new Error(result.reasons[0]?.message);
	return result.value;
}

function identify(member: typeof asset | typeof staged) {
	return releaseId(parsed(JSON.stringify({ ...document, members: [member] })));
}

describe("release v1 identity", () => {
	it("pins the published vectors and preserves an explicit empty entry across protobuf", () => {
		expect(identify(asset)).toBe(fileId);
		expect(identify(staged)).toBe(providerId);
		const provider = parsed(JSON.stringify({ ...document, members: [staged] }));
		const copy = fromBinary(
			ReleaseRecordSchema,
			toBinary(ReleaseRecordSchema, provider),
		);
		expect(releaseId(copy)).toBe(providerId);
		expect(toJson(ReleaseRecordSchema, copy)).toEqual({
			...document,
			members: [staged],
		});
		expect(
			identify({ ...asset, content: `${content.slice(0, -1)}2` }),
		).not.toBe(fileId);
		expect(identify({ ...asset, entry: "start.html" })).not.toBe(fileId);
		expect(
			identify({ ...staged, revision: { ...revision, account: "team-a" } }),
		).not.toBe(providerId);
	});

	it("uses key order for members and canonical object order across 100 permutations", () => {
		const members = [
			asset,
			{ ...asset, key: "api", type: "service" },
			{ ...staged, key: "web-staged" },
		];
		const entries = Object.entries(document);
		const expected = releaseId(
			parsed(JSON.stringify({ ...document, members })),
		);
		fc.assert(
			fc.property(
				fc.shuffledSubarray(members, { minLength: members.length }),
				fc.shuffledSubarray(entries, { minLength: entries.length }),
				(ordered, pairs) => {
					const text = JSON.stringify({
						...Object.fromEntries(pairs),
						members: ordered,
					});
					const release = parsed(text);
					expect(release.members.map((member) => member.key)).toEqual([
						"api",
						"web",
						"web-staged",
					]);
					expect(releaseId(release)).toBe(expected);
				},
			),
			{ numRuns: 100, seed: 1015 },
		);
	});

	it("holds the member and label boundaries and rejects ambiguity before hashing", () => {
		const members = Array.from({ length: 64 }, (_, i) => ({
			...asset,
			key: `m-${i}`,
		}));
		const full = { ...document, version: "v".repeat(128), members };
		expect(parsed(JSON.stringify(full)).members).toHaveLength(64);
		for (const fields of [
			{ v: 2 },
			{ v: "1" },
			{ app: null },
			{ version: "v".repeat(129) },
			{ app: "" },
			{ version: "\n" },
			{ version: "é" },
			{ tenant: "north" },
			{ alias: "current" },
			{ url: "https://example.invalid" },
			{ secret: "untrusted" },
			{ members: [] },
			{ members: [asset, staged] },
			{ members: [...members, asset] },
		])
			expect(parseRelease(JSON.stringify({ ...document, ...fields })).ok).toBe(
				false,
			);
		for (const member of [
			{ ...platform, type: "static", entry: "index.html" },
			{ ...asset, revision },
			{ ...asset, revision: null },
			{ ...asset, key: "WEB" },
			{ ...asset, type: "other" },
			{ ...asset, content: "sha256:0" },
			{ ...asset, content: content.toUpperCase() },
			{ ...staged, entry: "file" },
			{ ...staged, entry: undefined },
			{ ...staged, revision: { ...revision, id: "latest" } },
			{ ...staged, revision: { ...revision, id: "https://example.invalid" } },
			{ ...staged, revision: { ...revision, token: "untrusted" } },
			...[
				"../file",
				"/root",
				"a/./b",
				"a//b",
				"a/NUL.txt",
				"x. ",
				"x\\y",
				"x.pem",
				"a\n",
				"",
			].map((entry) => ({ ...asset, entry })),
		])
			expect(
				parseRelease(JSON.stringify({ ...document, members: [member] })).ok,
			).toBe(false);
		const raw = JSON.stringify(document);
		expect(
			parseRelease(raw.replace('"app":', '"app":"other","\\u0061pp":')).ok,
		).toBe(false);
		expect(
			parseRelease(raw.replace('"content":', '"content":null,"content":')).ok,
		).toBe(false);
		expect(parseRelease(new Uint8Array([0xff])).ok).toBe(false);
		expect(parseRelease(new TextEncoder().encode(raw)).ok).toBe(true);
		const malformed = fromJsonString(ReleaseRecordSchema, raw);
		malformed.members.push(...malformed.members);
		expect(() => releaseId(malformed)).toThrow(TypeError);
	});

	it("replays a CUE-constrained event without creating Freight in the legacy reader", async () => {
		const release = parsed(JSON.stringify({ ...document, members: [staged] }));
		const event = create(ReleaseRecordedRecordSchema, {
			releaseId: releaseId(release),
			release,
			bindings: [{ key: "web", evidenceRefs: ["readback-1"] }],
			recordedAt: "2026-12-14T00:00:00.000Z",
			recordedBy: "reviewer",
		});
		const bytes = toBinary(ReleaseRecordedRecordSchema, event);
		const data = toJson(
			ReleaseRecordedRecordSchema,
			fromBinary(ReleaseRecordedRecordSchema, bytes),
		);
		expect(checkReleaseRecordedRecord(data).ok).toBe(true);
		expect(checkReleaseRecordedRecord({ releaseId: providerId }).ok).toBe(
			false,
		);
		const store = new MemoryEventStore();
		await store.append(
			CD_STREAMS.release(providerId),
			[{ type: CD_EVENTS.ReleaseRecorded, v: 1, data }],
			{ expectedSeq: 0, actor: OPERATOR, tenant: TENANT },
		);
		const ledger = createFreightLedger({
			store,
			tenant: TENANT,
			now: clock().now,
			artifacts: new MapArtifactVerifier(),
			telemetry: new RecordingTelemetry(),
		});
		expect(await ledger.list()).toEqual([]);
	});
});
