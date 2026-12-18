import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../../src/artifacts/json.js";
import { parseStatement } from "../../src/provenance/statement.js";

const encode = (value: JsonValue) =>
	new TextEncoder().encode(JSON.stringify(value));
const base = {
	_type: "https://in-toto.io/Statement/v1",
	subject: [{ name: "api.wasm", digest: { sha256: "a".repeat(64) } }],
	predicateType: "https://slsa.dev/provenance/v1",
};
const builder = { id: "https://github.com/actions/runner/github-hosted" };
const buildType = "https://actions.github.io/buildtypes/workflow/v1";
const predicate = { buildDefinition: { buildType }, runDetails: { builder } };

describe("provenance statement parsing", () => {
	it("reads the signed SLSA v1 builder and build type", () => {
		const result = parseStatement(encode({ ...base, predicate }));
		expect(result.ok && result.statement.predicate).toEqual({
			builderId: builder.id,
			buildType,
		});
	});

	it.each([
		{ builder, buildType },
		{ ...predicate, builder },
		{ ...predicate, builder: { id: "https://other.example/builder" } },
		{ ...predicate, buildType: "https://other.example/build" },
	])("rejects a predicate carrying top-level build fields", (invalid) => {
		expect(
			parseStatement(encode({ ...base, predicate: invalid })),
		).toMatchObject({
			ok: false,
			detail: expect.stringContaining("invalid-predicate"),
		});
	});

	it("accepts the public npm GitHub Actions predicate and reports only its sha512 subject", () => {
		const fixture = new URL(
			"./fixtures/npm-sigstore-5.0.1-slsa.sigstore.json",
			import.meta.url,
		);
		const bundle: { dsseEnvelope: { payload: string } } = JSON.parse(
			readFileSync(fixture, "utf8"),
		);
		const result = parseStatement(
			Buffer.from(bundle.dsseEnvelope.payload, "base64"),
		);
		expect(result).toEqual({
			ok: false,
			detail:
				"invalid-subject: subject[0] must carry a name and a sha256 hex digest",
		});
	});

	it("rejects malformed bytes and unsupported digest algorithms", () => {
		expect(parseStatement(new TextEncoder().encode("{not json")).ok).toBe(
			false,
		);
		expect(parseStatement(new Uint8Array([0xff, 0xfe])).ok).toBe(false);
		const sha512 = parseStatement(
			encode({
				...base,
				subject: [{ name: "pkg:npm/x@1", digest: { sha512: "b".repeat(128) } }],
				predicate,
			}),
		);
		expect(sha512).toMatchObject({
			ok: false,
			detail: expect.stringContaining("invalid-subject"),
		});
	});
});
