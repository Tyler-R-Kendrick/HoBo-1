import assert from "node:assert/strict";
import { test } from "vitest";

import {
	DATA_STORE_ENGINES,
	DATA_STORE_OFFERING_IDS,
	type DataStoreProviderProfile,
	dataStoreOffering,
	matchDataStoreOfferings,
	parseDataStoreOfferingId,
	parseDataStoreProvider,
	parseDataStoreProviderProfile,
	resolveDataStore,
} from "../src/ports/data-store-offerings.js";

function sqliteProfile(): DataStoreProviderProfile {
	return parseDataStoreProviderProfile({
		provider: "sqlite-local",
		offerings: [
			{
				id: "sql.relational",
				stability: "stable",
				fidelity: "real",
				features: [],
			},
			{
				id: "sql.transactions",
				stability: "stable",
				fidelity: "real",
				features: [],
			},
			{
				id: "journal.event-stream",
				stability: "stable",
				fidelity: "real",
				features: [],
			},
		],
		fallbacks: ["cdc.stream", "migrate.dual-write"],
	});
}

test("parse rejects unknown offering ids at the boundary", () => {
	assert.throws(
		() =>
			parseDataStoreProviderProfile({
				provider: "sqlite-local",
				offerings: [{ id: "sql.mystery" }],
			}),
		/offerings\[0\]\.id/u,
	);
});

test("prefer negotiation covers a missing native offering from the fallback ladder", () => {
	const match = matchDataStoreOfferings(sqliteProfile(), {
		features: ["sql.relational", "cdc.stream"],
		negotiation: "prefer",
	});
	assert.equal(match.kind, "partial");
	if (match.kind !== "partial") return;
	assert.deepEqual(match.offerings, ["sql.relational", "cdc.stream"]);
	assert.deepEqual(match.fallbacks, ["cdc.stream"]);
});

test("require negotiation fails closed on an offering outside native + fallbacks", () => {
	const match = matchDataStoreOfferings(sqliteProfile(), {
		features: ["replica.read"],
		negotiation: "require",
	});
	assert.equal(match.kind, "none");
	if (match.kind !== "none") return;
	assert.match(match.remediation, /data-store offerings: replica\.read/u);
});

test("resolve picks the first profile that satisfies the request", () => {
	const custom = parseDataStoreProviderProfile({
		provider: "team/ledger",
		offerings: [
			{ id: "sql.relational" },
			{ id: "sql.transactions" },
			{ id: "replica.read" },
			{ id: "backup.pitr" },
		],
	});
	const resolved = resolveDataStore([sqliteProfile(), custom], {
		features: ["sql.relational", "replica.read"],
		negotiation: "require",
	});
	assert.equal(resolved.kind, "resolved");
	if (resolved.kind !== "resolved") return;
	assert.equal(resolved.provider, "team/ledger");
	assert.deepEqual(resolved.strategy, ["sql.relational", "replica.read"]);
});

test("resolve reports the default missing offering when nothing is registered", () => {
	const resolved = resolveDataStore([]);
	assert.equal(resolved.kind, "unresolved");
	if (resolved.kind !== "unresolved") return;
	assert.deepEqual(resolved.missing, ["sql.relational"]);
	assert.match(resolved.remediation, /no data-store provider profiles/u);
});

test("dataStoreOffering helper defaults to stable + real", () => {
	const entry = dataStoreOffering("kv.point");
	assert.equal(entry.stability, "stable");
	assert.equal(entry.fidelity, "real");
});

test("the engine vocabulary is closed", () => {
	assert.deepEqual(
		[...DATA_STORE_ENGINES],
		["sqlite", "postgres", "sqlserver", "mysql", "mongodb", "other"],
	);
});

const ORIGINAL_OFFERINGS = [
	"sql.relational",
	"sql.transactions",
	"kv.point",
	"blob.object",
	"journal.event-stream",
	"cdc.stream",
	"replica.read",
	"backup.pitr",
	"migrate.dual-write",
	"observe.lag",
] as const;

test("original offerings still parse in their original order", () => {
	for (const id of ORIGINAL_OFFERINGS) {
		assert.equal(parseDataStoreOfferingId(id), id);
	}
	assert.deepEqual(
		DATA_STORE_OFFERING_IDS.slice(0, ORIGINAL_OFFERINGS.length),
		ORIGINAL_OFFERINGS,
	);
});

test("every exported offering id round-trips through its parser", () => {
	for (const id of DATA_STORE_OFFERING_IDS) {
		assert.equal(parseDataStoreOfferingId(JSON.parse(JSON.stringify(id))), id);
	}
	assert.equal(
		new Set(DATA_STORE_OFFERING_IDS).size,
		DATA_STORE_OFFERING_IDS.length,
	);
});

test("accepts provider-owned identifiers and refuses malformed identities", () => {
	for (const id of ["@team/archive", "lab:db", "team/ledger"]) {
		assert.equal(parseDataStoreProvider(id), id);
	}
	for (const malformed of [
		null,
		5,
		"",
		"two words",
		"trailing ",
		"line\nfeed",
	]) {
		assert.throws(() => parseDataStoreProvider(malformed), /provider/u);
	}
});

test("a profile written with the new ids survives a JSON round trip", () => {
	const profile = parseDataStoreProviderProfile({
		provider: "team/archive-replica",
		offerings: [
			{ id: "sql.relational" },
			{ id: "auth.identity-token", features: [" iam "] },
			{ id: "replica.multi-region", stability: "preview" },
		],
		fallbacks: ["write.multi-writer"],
	});
	assert.deepEqual(
		parseDataStoreProviderProfile(JSON.parse(JSON.stringify(profile))),
		profile,
	);
	assert.deepEqual(profile.offerings[1]?.features, ["iam"]);
});

test("provider fallback requirements do not satisfy missing features", () => {
	const profile = parseDataStoreProviderProfile({
		provider: "team/archive",
		offerings: [{ id: "sql.relational" }, { id: "replica.read" }],
	});
	assert.deepEqual(profile.fallbacks, [
		"journal.event-stream",
		"cdc.stream",
		"migrate.dual-write",
	]);
	const match = matchDataStoreOfferings(profile, {
		features: ["sql.relational", "auth.identity-token"],
		negotiation: "require",
	});
	assert.equal(match.kind, "none");
});
