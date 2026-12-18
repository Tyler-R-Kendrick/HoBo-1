import assert from "node:assert/strict";
import { test } from "vitest";
import {
	boolField,
	decodeEventBody,
	type EventJsonValue,
	encodeEventBody,
	eventSchema,
	jsonField,
	stringField,
	stringsField,
	u32Field,
	validateEventBody,
} from "../src/upcaster.js";
import { MIGRATION_EVENT_CONTRACTS } from "../src/upcaster-corpus.js";

const SCHEMA = eventSchema("example.Recorded", 1, [
	stringField("id", 1),
	boolField("flag", 2),
	stringsField("names", 3),
	jsonField("detail", 4, { required: false }),
	boolField("optionalFlag", 5, { required: false }),
	u32Field("count", 6, { required: false }),
]);

test("a body with a flag, a list and an object validates and round-trips through the wire form", () => {
	const body = {
		id: "e-1",
		flag: false,
		names: ["plan", "gate", "prepare"],
		detail: {
			position: "0/16B3748",
			nested: { applied: 12, list: [1, "a", null] },
		},
		optionalFlag: true,
		count: 0,
	};
	assert.deepEqual(validateEventBody(SCHEMA, body), { ok: true, errors: [] });
	assert.deepEqual(
		decodeEventBody(SCHEMA, encodeEventBody(SCHEMA, body)),
		body,
	);
	const absent = { id: "e-1", flag: false, names: ["a"] };
	assert.deepEqual(
		decodeEventBody(SCHEMA, encodeEventBody(SCHEMA, absent)),
		absent,
	);
});

test("the wire form of an object does not depend on the order its members were written in", () => {
	const one = {
		id: "e",
		flag: true,
		names: ["a"],
		detail: { a: 1, b: { c: 2, d: 3 } },
	};
	const two = {
		id: "e",
		flag: true,
		names: ["a"],
		detail: { b: { d: 3, c: 2 }, a: 1 },
	};
	assert.deepEqual(encodeEventBody(SCHEMA, one), encodeEventBody(SCHEMA, two));
});

test("each type refuses what it is not", () => {
	const valid = { id: "e", flag: true, names: ["a"] };
	const errorsOf = (override: Record<string, EventJsonValue>) =>
		validateEventBody(SCHEMA, { ...valid, ...override } as never).errors;
	assert.deepEqual(errorsOf({ flag: "true" }), ["flag must be a boolean"]);
	assert.deepEqual(errorsOf({ flag: 1 }), ["flag must be a boolean"]);
	assert.deepEqual(errorsOf({ names: "a,b" }), [
		"names must be a list of strings",
	]);
	assert.deepEqual(errorsOf({ names: ["a", 2] }), [
		"names must be a list of strings",
	]);
	assert.deepEqual(errorsOf({ detail: "{}" }), [
		"detail must be a JSON object",
	]);
	assert.deepEqual(errorsOf({ detail: [1] }), ["detail must be a JSON object"]);
	assert.deepEqual(errorsOf({ detail: null }), [
		"detail must be a JSON object",
	]);
	assert.deepEqual(errorsOf({ undeclared: 1 }), [
		"undeclared is not declared in example.Recorded@v1",
	]);
	assert.throws(
		() => encodeEventBody(SCHEMA, { ...valid, flag: "yes" }),
		/boolean/u,
	);
});

test("each migration type exposes a single current wire contract and a matching pinned body", () => {
	const versions = Object.fromEntries(
		MIGRATION_EVENT_CONTRACTS.map((contract) => [
			contract.type,
			contract.currentVersion,
		]),
	);
	assert.deepEqual(versions, {
		"migration.Planned": 2,
		"migration.SnapshotTaken": 1,
		"migration.PhaseApplied": 2,
		"migration.Verified": 1,
		"migration.CutOver": 2,
		"migration.RolledBack": 2,
		"migration.Failed": 1,
		"migration.Exported": 1,
		"migration.Imported": 1,
		"migration.Held": 1,
		"migration.Resumed": 1,
		"migration.Completed": 1,
		"migration.FenceRequested": 1,
		"migration.RollbackDecided": 1,
		"migration.FenceRaised": 1,
		"migration.PhaseIntended": 1,
	});
	for (const contract of MIGRATION_EVENT_CONTRACTS) {
		assert.deepEqual(contract.upcasters, []);
		assert.deepEqual(
			contract.schemas.map((schema) => schema.version),
			[contract.currentVersion],
		);
		for (const schema of contract.schemas) {
			assert.ok(
				contract.goldenCorpus.some((entry) => entry.version === schema.version),
				`${contract.type}@v${schema.version} has no pinned body`,
			);
		}
	}
});
