import type { RoutingReceipt } from "../dist/matching/routing/actor.js";
import "./fleet-dispatch.mts";
import "./invoice-dispatch.mts";
import "./mailbox.mts";
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	type RoutingObservation,
	routingActor,
} from "../dist/matching/routing/index.js";

const input: RoutingObservation = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/routing.pact.json", import.meta.url),
		"utf8",
	),
).interactions[0].request.body;
const modes = [
	"optimal",
	"infeasible",
	"partial",
	"unknown",
	"stale",
	"unfenced",
	"wrongCurrency",
	"wrongTime",
	"underpriced",
] as const;
const deliveries = [
	"applied",
	"submitted",
	"refused",
	"mismatch",
	"wrongRevision",
	"timeout",
] as const;
let count = 0;
for (const mode of modes)
	for (const before of [99, 100, 119, 120])
		for (const after of [99, 100, 119, 120])
			for (const accepted of [false, true])
				for (const delivery of deliveries) {
					const signal = structuredClone(input);
					const n = signal.network;
					switch (mode) {
						case "infeasible":
							n.budgetMicros = "1";
							signal.pricing.budget = "0.000001";
							break;
						case "partial":
							n.limit = 1;
							break;
						case "unknown":
							n.limit = 1;
							n.resources[0].healthy = false;
							break;
						case "stale":
							n.resources[0].observedAt = 0;
							break;
						case "unfenced": {
							const d = n.demands[0];
							d.writer = "store";
							d.epoch = 2;
							d.quorum = 1;
							for (const p of d.paths) {
								p.voters = ["east"];
								p.epoch = 3;
								p.lagMs = 0;
								p.fenced = true;
							}
							break;
						}
						case "wrongCurrency":
							for (const o of signal.pricing.offers) o.currency = "EUR";
							break;
						case "wrongTime":
							signal.pricing.at++;
							break;
						case "underpriced":
							signal.pricing.offers.pop();
							break;
					}
					let clock = before;
					const trace: string[] = [];
					let evidence = "";
					const actor = routingActor("a", "USD", {
						now: () => clock,
						journal: (key) => async (m) => {
							strictEqual(key, "a");
							strictEqual(m.revision, 1);
							if (m.kind === "settle") {
								strictEqual(m.evidence, evidence);
								trace.push(m.success ? "success" : "failure");
							} else {
								trace.push(m.kind);
								if (!accepted) throw new Error("rejected");
								if (m.kind === "reserve") {
									evidence = m.evidence;
									clock = after;
								}
							}
						},
						apply: async (a) => {
							trace.push("apply");
							strictEqual(a.evidence, evidence);
							const { evidence: token, ...payload } = a;
							strictEqual(token, JSON.stringify(payload));
							strictEqual(a.plan.expectedMicros, "30");
							if (delivery === "timeout") throw new Error("ambiguous");
							return {
								revision: delivery === "wrongRevision" ? 0 : 1,
								evidence: delivery === "mismatch" ? "other" : a.evidence,
								outcome:
									delivery === "submitted"
										? "submitted"
										: delivery === "refused"
											? "refused"
											: "applied",
							};
						},
					});
					const result = await actor.receive(signal).then(
						(r) => r.status,
						() => "error",
					);
					const invalid =
						mode === "wrongCurrency" ||
						mode === "wrongTime" ||
						mode === "underpriced";
					const permitted = mode === "optimal" && before >= 100 && before < 120;
					const sent = permitted && accepted && after >= before && after < 120;
					const expected: string[] = [];
					if (!invalid) expected.push(permitted ? "reserve" : "hold");
					if (sent) expected.push("apply");
					if (accepted && permitted && !sent) expected.push("failure");
					if (sent && delivery === "applied") expected.push("success");
					if (sent && delivery === "refused") expected.push("failure");
					deepStrictEqual(
						trace,
						expected,
						JSON.stringify({ mode, before, after, accepted, delivery }),
					);
					const expectedStatus =
						invalid || !accepted
							? "error"
							: !sent
								? "held"
								: delivery === "submitted"
									? "pending"
									: delivery === "refused" || delivery === "applied"
										? delivery
										: "error";
					strictEqual(result, expectedStatus);
					count++;
				}
console.log(
	count,
	"abstract routing signal traces checked against the compiled actor",
);
for (const initial of ["applied", "refused"] as const) {
	const receipt: RoutingReceipt = {
		revision: input.revision,
		evidence: "",
		outcome: initial,
	};
	let settled: boolean | undefined;
	const actor = routingActor("a", "USD", {
		now: () => 100,
		journal: () => async (message) => {
			if (message.kind === "settle") {
				settled = message.success;
				receipt.outcome = initial === "applied" ? "refused" : "applied";
			}
		},
		apply: async (action) => {
			receipt.evidence = action.evidence;
			return receipt;
		},
	});
	strictEqual((await actor.receive(input)).status, initial);
	strictEqual(settled, initial === "applied");
}

const events: number[] = [];
const queued = routingActor("a", "USD", {
	now: () => 100,
	journal: () => async (message) => {
		if (message.kind !== "reserve") return;
		events.push(message.revision);
		if (message.revision === 1) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			events.push(-message.revision);
			throw new Error("first rejected");
		}
	},
	apply: async (action) => ({
		revision: action.revision,
		evidence: action.evidence,
		outcome: "applied",
	}),
});
const results = Promise.allSettled(
	[1, 2, 3].map((revision) => queued.receive({ ...input, revision })),
);
deepStrictEqual(
	(await results).map((result) =>
		result.status === "fulfilled" ? result.value.status : result.status,
	),
	["rejected", "applied", "applied"],
);
deepStrictEqual(events, [1, -1, 2, 3]);

let previousEvidence = "";
const evidenceActor = routingActor("a", "USD", {
	now: () => 100,
	journal: () => async (message) => {
		if (message.kind === "settle") throw new Error("unexpected settlement");
	},
	apply: async (action) => {
		const evidence = previousEvidence || action.evidence;
		previousEvidence = action.evidence;
		return { revision: action.revision, evidence, outcome: "submitted" };
	},
});
strictEqual((await evidenceActor.receive(input)).status, "pending");
const changed = structuredClone(input);
changed.network.maxAge++;
await rejects(evidenceActor.receive(changed), /unmatched routing receipt/);
console.log("Reused receipt for a different network freshness policy refused");
