import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import configuration from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import desired from "../data-models/fixtures/valid/desired-policy.json" with {
	type: "json",
};
import {
	CiEventSchema,
	ConfigurationSchema,
	ControlRecordSchema,
} from "../src/_generated/ci_pb.js";
import { LeaseStore } from "../src/store.js";

const firstAt = "2026-10-27T00:00:00Z";
const nextAt = "2026-10-27T00:01:00Z";
const account = "example";
const policyKey = "ci-policy:example";

function body(limitMicros: number, accountId = account) {
	return JSON.stringify({
		...desired,
		accountId,
		budget: { ...desired.budget, limitMicros },
	});
}

function modelRecord(
	key: string,
	accountId: string,
	at: string,
	bodyJson: string,
) {
	return { key, accountId, at, bodyJson };
}
const firstRecord = modelRecord(policyKey, account, firstAt, body(100));
const nextRecord = modelRecord(policyKey, account, nextAt, body(20));

const publicationLaw =
	"a policy publication has one revision, owner, intent and audit history";
const publications = [
	"initial",
	"replace",
	"duplicate",
	"stale",
	"abort record update",
	"foreign publisher",
	"foreign body",
	"unknown policy",
] as const;

oracleProperty({
	id: "ci-durable-control-publication",
	owns: [
		"src/store.ts#LeaseStore.putControlRecord",
		"src/store.ts#LeaseStore.configureWithRecord",
	],
	law: {
		statement:
			"Publishing a policy atomically returns and records its new revision. Duplicate or stale revision writes, cross-account records, malformed desired intent, and a failed control update leave both the revision and the previous budget intact. Rebuilding from the audit history restores the same policy.",
		authority:
			"packages/ci-gh-actions/src/hosted-control.ts, account policy PUT and revision precondition; packages/internal/ci/test/configuration-store.test.ts, atomic revisions and replay",
		limits:
			"One local SQLite partition. Provider evidence and execution use separate laws.",
	},
	histories: [...publications],
	label: (scenario) => scenario,
	model(scenario) {
		const records =
			scenario === "replace" ? [firstRecord, nextRecord] : [firstRecord];
		const revision = records.length;
		return {
			response:
				scenario === "initial" || scenario === "replace" ? revision : "refused",
			revision,
			cap: revision === 2 ? 20 : 100,
			stored: records[revision - 1],
			events: records.flatMap((record) => [
				{
					type: "ci.ConfigurationChanged",
					at: record.at,
					owner: "",
					record: null,
				},
				{
					type: "ci.ControlRecordUpdated",
					at: record.at,
					owner: account,
					record,
				},
			]),
		};
	},
	driver(scenario, observe) {
		const db = new DatabaseSync(":memory:");
		const store = new LeaseStore(":memory:", db, {
			providers: oracleProviders,
		});
		try {
			const config = create(ConfigurationSchema, configuration);
			const runtime = config.accounts[0];
			if (!runtime) throw new Error("missing configured account");
			runtime.budgetMicros = 100;
			const accepted = store.configureWithRecord(
				config,
				0,
				firstAt,
				policyKey,
				account,
				firstRecord.bodyJson,
			);
			let response: number | string = accepted?.revision ?? "no response";
			if (scenario !== "initial") {
				runtime.budgetMicros = 20;
				if (scenario === "abort record update")
					db.exec(
						"CREATE TEMP TRIGGER reject_control BEFORE UPDATE ON control_records BEGIN SELECT RAISE(ABORT, 'blocked policy write'); END",
					);
				try {
					const key =
						scenario === "foreign publisher"
							? "ci-policy:new-account"
							: policyKey;
					const owner =
						scenario === "foreign publisher" ? "new-publisher" : account;
					const policy =
						scenario === "duplicate"
							? firstRecord.bodyJson
							: scenario === "foreign body"
								? body(20, "other")
								: scenario === "unknown policy"
									? "{}"
									: scenario === "foreign publisher"
										? body(20, "new-account")
										: nextRecord.bodyJson;
					const revision =
						scenario === "duplicate" || scenario === "stale" ? 0 : 1;
					response =
						store.configureWithRecord(
							config,
							revision,
							nextAt,
							key,
							owner,
							policy,
						)?.revision ?? "no response";
				} catch {
					response = "refused";
				}
				if (scenario === "abort record update")
					db.exec("DROP TRIGGER reject_control");
			}
			for (const stage of ["written", "rebuilt"]) {
				if (stage === "rebuilt") store.rebuild();
				const saved = store.configuration();
				const actual = store.controlRecord(policyKey);
				const events = store.events().map((event) => {
					const item =
						event.type === "ci.ControlRecordUpdated"
							? fromJsonString(ControlRecordSchema, event.detail)
							: undefined;
					return {
						type: event.type,
						at: event.at,
						owner: event.accountId,
						record: item
							? modelRecord(
									item.key,
									item.accountId,
									item.updatedAt,
									item.bodyJson,
								)
							: null,
					};
				});
				observe(stage, {
					response,
					revision: saved?.revision,
					cap: saved?.configuration.accounts[0]?.budgetMicros,
					stored: actual
						? modelRecord(
								actual.key,
								actual.accountId,
								actual.updatedAt,
								actual.bodyJson,
							)
						: null,
					events,
				});
			}
		} catch (error) {
			observe("unexpected publication failure", String(error));
		} finally {
			store.close();
		}
	},
	check(_scenario, trace, expected) {
		return (
			differs(
				"policy",
				publicationLaw,
				trace.map((step) => step.value),
				[expected, expected],
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "reported a revision although the policy write aborted",
			law: publicationLaw,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), response: 2 },
				})),
		},
	],
});

const journalInputLaw =
	"a refused control document changes no durable policy intent";
const inputs = [
	{ label: "maximum UTF-8 document", accepted: true },
	{ label: "one excess UTF-8 byte", accepted: false },
	{ label: "invalid key", accepted: false },
	{ label: "invalid owner", accepted: false },
	{ label: "non-object", accepted: false },
	{ label: "invalid JSON", accepted: false },
	{ label: "claim existing control", accepted: false },
] as const;

oracleProperty({
	id: "ci-control-record-input",
	owns: ["src/store.ts#LeaseStore.putControlRecord"],
	law: {
		statement:
			"An account can journal a uniquely owned JSON object of up to one MiB in UTF-8. A malformed key, owner or body, oversize document, or attempted owner transfer never appends an event or changes the projected body.",
		authority:
			"packages/internal/ci/src/store.ts, putControlRecord owned keys, JSON records and one MiB input contract",
		limits:
			"Opaque control documents. Desired CI policies additionally use scoped budget validation and atomic revisions.",
	},
	histories: [...inputs],
	label: (input) => input.label,
	model({ accepted }) {
		return {
			accepted,
			journalEntries: accepted ? 2 : 1,
			body: accepted ? "updated" : "original",
		};
	},
	driver({ label }, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const key = "onboarding:request";
			const original = '{"ready":false}';
			store.putControlRecord(key, account, original, firstAt);
			const large =
				label === "maximum UTF-8 document" || label === "one excess UTF-8 byte";

			const data = large
				? JSON.stringify({
						s:
							"é".repeat((1024 * 1024 - 8) / 2) +
							(label === "one excess UTF-8 byte" ? "!" : ""),
					})
				: label === "non-object"
					? "[]"
					: label === "invalid JSON"
						? "{"
						: '{"ready":true}';
			let accepted = true;
			try {
				store.putControlRecord(
					label === "invalid key" ? "invalid/key" : key,
					label === "invalid owner"
						? "invalid/owner"
						: label === "claim existing control"
							? "another"
							: account,
					data,
					nextAt,
				);
			} catch {
				accepted = false;
			}
			for (const stage of ["written", "rebuilt"]) {
				if (stage === "rebuilt") store.rebuild();
				const saved = store.controlRecord(key)?.bodyJson;
				observe(stage, {
					accepted,
					journalEntries: store.events().length,
					body:
						saved === original
							? "original"
							: saved === data
								? "updated"
								: "missing",
				});
			}
		} catch (error) {
			observe("unexpected publication failure", String(error));
		} finally {
			store.close();
		}
	},
	check(_history, trace, expected) {
		return (
			differs(
				"document",
				journalInputLaw,
				trace.map((entry) => entry.value),
				[expected, expected],
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "refused a valid record at exactly the byte limit",
			law: journalInputLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), accepted: false },
				})),
		},
	],
});

const restoreLaw =
	"only account-bound intent can be projected or read after restart";
const restoredInputs = [
	{ kind: "valid", before: "previous", rebuild: "restored", after: "next" },
	{
		kind: "event owner",
		before: "previous",
		rebuild: "refused",
		after: "previous",
	},
	{
		kind: "record owner",
		before: "refused",
		rebuild: "refused",
		after: "refused",
	},
	{
		kind: "body owner",
		before: "refused",
		rebuild: "refused",
		after: "refused",
	},
	{
		kind: "malformed body",
		before: "refused",
		rebuild: "refused",
		after: "refused",
	},
	{
		kind: "misindexed row",
		before: "refused",
		rebuild: "restored",
		after: "previous",
	},
] as const;

oracleProperty({
	id: "ci-policy-document-recovery",
	owns: [
		"src/store.ts#validatePolicyControlRecord",
		"src/store.ts#LeaseStore.controlRecord",
		"src/store.ts#LeaseStore.rebuild",
	],
	law: {
		statement:
			"A recovered policy must bind the requested account key, record owner, desired policy account, and journal publisher. A corrupt journal refuses the whole rebuild. Valid facts repair a misindexed projection.",
		authority:
			"packages/ci-gh-actions/src/hosted-control.ts, self policy ownership; packages/internal/ci/src/store.ts, durable control publication and rebuild",
		limits:
			"A disposable disk partition with an imported policy event or a stale SQLite projection. Other event types have separate replay laws.",
	},
	histories: [...restoredInputs],
	label: ({ kind }) => kind,
	model: ({ before, rebuild, after }) => ({ before, rebuild, after }),
	driver({ kind }, observe) {
		const dir = mkdtempSync(join(tmpdir(), "hobo-policy-recovery-"));
		const path = join(dir, "journal.sqlite");
		const db = new DatabaseSync(path);
		let store = new LeaseStore(path, db, { providers: oracleProviders });
		try {
			store.putControlRecord(policyKey, account, firstRecord.bodyJson, firstAt);
			const record = create(ControlRecordSchema, {
				key: kind === "misindexed row" ? "onboarding:request" : policyKey,
				accountId: kind === "record owner" ? "other" : account,
				updatedAt: nextAt,
				bodyJson:
					kind === "body owner"
						? body(20, "other")
						: kind === "malformed body"
							? "{}"
							: nextRecord.bodyJson,
			});
			const detail = toJsonString(ControlRecordSchema, record);
			if (kind !== "misindexed row") {
				const event = create(CiEventSchema, {
					type: "ci.ControlRecordUpdated",
					at: nextAt,
					accountId: kind === "event owner" ? "other" : record.accountId,
					detail,
				});
				db.prepare("INSERT INTO events(body) VALUES (?)").run(
					toJsonString(CiEventSchema, event),
				);
			}
			if (kind !== "valid" && kind !== "event owner")
				db.prepare("UPDATE control_records SET body=? WHERE key=?").run(
					detail,
					policyKey,
				);
			store.close();
			store = new LeaseStore(path, undefined, { providers: oracleProviders });
			function read() {
				try {
					const saved = store.controlRecord(policyKey)?.bodyJson;
					return saved === nextRecord.bodyJson
						? "next"
						: saved === firstRecord.bodyJson
							? "previous"
							: "unexpected policy";
				} catch {
					return "refused";
				}
			}
			const before = read();
			let rebuild = "restored";
			try {
				store.rebuild();
			} catch {
				rebuild = "refused";
			}
			observe("reopen", { before, rebuild, after: read() });
		} catch (error) {
			observe("unexpected recovery failure", String(error));
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
	check(_history, trace, expected) {
		return differs("reopen", restoreLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "rebuilt a policy attributed to another publisher",
			law: restoreLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), rebuild: "restored" },
				})),
		},
	],
});
