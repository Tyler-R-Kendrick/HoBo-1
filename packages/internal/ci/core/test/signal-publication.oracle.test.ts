import { DatabaseSync } from "node:sqlite";
import { create, toJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	CiEventSchema,
	ConfigurationSchema,
	ConfigurationStateSchema,
} from "../src/_generated/ci_pb.js";
import { LeaseStore } from "../src/store.js";

const at = "2026-10-27T12:00:00Z";
const publishedAt = "2026-10-27T12:01:00Z";
const limit = 0xffff_ffff;
const full = 'broker:v2:["example","ci","period","r1"]:1';
const half = 'broker:v2:["example","ci","period","r1"]:0.5';
const renewed = 'broker:v2:["example","ci","period","r2"]:1';
type Signal = readonly [
	account: string,
	key: string,
	cycle: number,
	crossed: boolean,
];
const crossed: Signal = ["main", full, 2, true];
const other: Signal = ["other", full, 1, false];
const initial = [crossed, other];
const law = "atomic publication of scoped budget signal history";

type Publication = {
	name: string;
	incoming: readonly Signal[];
	accounts?: string[];
	baseRevision?: number;
	expectedRevision?: number;
	outcome:
		| "saved"
		| "revision conflict"
		| "revision exhausted"
		| "lost watermark"
		| "invalid transition";
};

const histories: Publication[] = [
	{ name: "same cycle and state", incoming: initial, outcome: "saved" },
	{
		name: "one recovery",
		incoming: [["main", full, 3, false], other],
		outcome: "saved",
	},
	{
		name: "two edges return to crossed",
		incoming: [["main", full, 4, true], other],
		outcome: "saved",
	},
	{
		name: "three edges include a recovery",
		incoming: [["main", full, 5, false], other],
		outcome: "saved",
	},
	{
		name: "one edge cannot preserve crossed",
		incoming: [["main", full, 3, true], other],
		outcome: "invalid transition",
	},
	{
		name: "two edges cannot recover",
		incoming: [["main", full, 4, false], other],
		outcome: "invalid transition",
	},
	{
		name: "unchanged cycle cannot recover",
		incoming: [["main", full, 2, false], other],
		outcome: "invalid transition",
	},
	{
		name: "rewound cycle",
		incoming: [["main", full, 1, false], other],
		outcome: "lost watermark",
	},
	{
		name: "one account loses its signal",
		incoming: [other],
		outcome: "lost watermark",
	},
	{
		name: "removed account with standing signal",
		incoming: [other],
		accounts: ["other"],
		outcome: "lost watermark",
	},
	{
		name: "renamed account cannot inherit watermark",
		incoming: [["renamed", full, 2, true], other],
		accounts: ["renamed", "other"],
		outcome: "lost watermark",
	},
	{
		name: "new threshold cannot replace an observed one",
		incoming: [["main", half, 2, true], other],
		outcome: "lost watermark",
	},
	{
		name: "new policy identity cannot stand in for observed identity",
		incoming: [["main", renewed, 1, false], other],
		outcome: "lost watermark",
	},
	{
		name: "new scope keeps old history",
		incoming: [crossed, ["main", renewed, 1, false], other],
		outcome: "saved",
	},
	{
		name: "other account flips its own threshold",
		incoming: [crossed, ["other", full, 2, true]],
		outcome: "saved",
	},
	{
		name: "largest watermark preserves odd edge count",
		incoming: [["main", full, limit, false], other],
		outcome: "saved",
	},
	{
		name: "stale publication",
		incoming: initial,
		expectedRevision: 0,
		outcome: "revision conflict",
	},
	{
		name: "future publication",
		incoming: initial,
		expectedRevision: 2,
		outcome: "revision conflict",
	},
	{
		name: "last available revision",
		incoming: initial,
		baseRevision: limit - 1,
		outcome: "saved",
	},
	{
		name: "revision exhausted",
		incoming: initial,
		baseRevision: limit,
		outcome: "revision exhausted",
	},
];

function configuration(signals: readonly Signal[], owners = ["main", "other"]) {
	return create(ConfigurationSchema, {
		accounts: owners.map((id) => {
			const owned = signals.filter(([account]) => account === id);
			return {
				id,
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
				routingSignalCycles: Object.fromEntries(
					owned.map(([, key, cycle]) => [key, cycle]),
				),
				routingSignalCrossed: Object.fromEntries(
					owned.map(([, key, , state]) => [key, state]),
				),
			};
		}),
	});
}

function refusal(error: Error) {
	if (error.message === "configuration revision conflict")
		return "revision conflict";
	if (error.message === "invalid configuration revision")
		return "revision exhausted";
	if (error.message === "routing signal watermark cannot move backwards")
		return "lost watermark";
	if (error.message.startsWith("routing signal state "))
		return "invalid transition";
	return error.message;
}

oracleProperty({
	id: "ci-scoped-signal-publication",
	owns: ["src/store.ts#LeaseStore.configure"],
	law: {
		statement:
			"The current revision and a representable successor authorize one configuration publication. Every previously observed threshold remains bound to its account and budget scope. Each Broker edge flips crossed state. A rejected snapshot changes neither the revision nor the journal.",
		authority:
			"packages/internal/ci/README.md, compare-and-swap ConfigurationState; packages/ci-gh-actions/README.md, Follow HoBo platform budgets; packages/broker/src/budget-signals.ts, one cycle per crossing or recovery",
		limits:
			"Two accounts in one real SQLite partition. The revision ceiling uses a valid journal checkpoint. Each history compares the commit and reconstructed projection.",
	},
	histories,
	label: ({ name }) => name,
	model({ baseRevision = 1, incoming, accounts, outcome }) {
		const accepted = outcome === "saved";
		return {
			outcome,
			revision: baseRevision + Number(accepted),
			at: accepted ? publishedAt : at,
			accounts: accepted ? (accounts ?? ["main", "other"]) : ["main", "other"],
			signals: accepted ? incoming : initial,
			eventCount: accepted ? 2 : 1,
		};
	},
	driver({ baseRevision = 1, expectedRevision, incoming, accounts }, observe) {
		const database = new DatabaseSync(":memory:");
		const store = new LeaseStore(":memory:", database, {
			providers: oracleProviders,
		});
		try {
			const basis = configuration(initial);
			if (baseRevision === 1) {
				try {
					store.configure(basis, 0, at);
				} catch (error) {
					observe("first publication", {
						refused:
							error instanceof Error ? error.message : "invalid publication",
					});
					return;
				}
			} else {
				const detail = toJsonString(
					ConfigurationStateSchema,
					create(ConfigurationStateSchema, {
						revision: baseRevision,
						updatedAt: at,
						configuration: basis,
					}),
				);
				database.prepare("INSERT INTO events(body) VALUES (?)").run(
					toJsonString(
						CiEventSchema,
						create(CiEventSchema, {
							type: "ci.ConfigurationChanged",
							at,
							detail,
						}),
					),
				);
				store.rebuild();
			}
			let outcome = "saved";
			try {
				store.configure(
					configuration(incoming, accounts),
					expectedRevision ?? baseRevision,
					publishedAt,
				);
			} catch (error) {
				outcome = error instanceof Error ? refusal(error) : "unexpected error";
			}
			for (const stage of ["committed", "replayed"]) {
				try {
					if (stage === "replayed") store.rebuild();
					const state = store.configuration();
					const current = state?.configuration.accounts ?? [];
					observe(stage, {
						outcome,
						revision: state?.revision,
						at: state?.updatedAt,
						accounts: current.map((account) => account.id),
						signals: current.flatMap((account) =>
							Object.entries(account.routingSignalCycles).map(
								([key, cycle]) => [
									account.id,
									key,
									cycle,
									account.routingSignalCrossed[key],
								],
							),
						),
						eventCount: store.events().length,
					});
				} catch (error) {
					observe(stage, {
						unreadable:
							error instanceof Error ? error.message : "invalid journal",
					});
				}
			}
		} finally {
			store.close();
			if (database.isOpen) database.close();
		}
	},
	check(_history, trace, expected) {
		return (
			differs(
				"journal",
				law,
				trace.map((entry) => entry.value),
				[expected, expected],
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "a conflicting publication appended a journal entry",
			law,
			history: { enumerated: 16 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), eventCount: 2 },
				})),
		},
	],
});
