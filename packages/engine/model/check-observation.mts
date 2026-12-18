import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { route } from "../../internal/economics/routing/dist/index.js";
import { verify } from "../../internal/economics/routing/model/certify.mts";
import { certifyNetwork } from "../../internal/economics/routing/model/quote.mts";
import {
	type RoutingAction,
	type RoutingObservation,
	routingActor,
} from "../dist/matching/routing/index.js";

async function certify(
	input: RoutingObservation,
	currency: string,
	at: number,
) {
	const certificate =
		Number.isSafeInteger(input.revision) &&
		input.revision > 0 &&
		Number.isSafeInteger(input.expires)
			? certifyNetwork(input, currency)
			: {
					pricing: 0,
					rejection: {
						name: "RangeError",
						message: "invalid routing revision or expiration",
					},
				};
	let reads = 0;

	const events: string[] = [];
	const attempts: RoutingAction[] = [];
	let reserved = "";
	const actor = routingActor("audit", currency, {
		now: () => {
			reads++;
			return at;
		},

		journal: (key) => {
			strictEqual(key, "audit");
			return async (message) => {
				events.push(message.kind);
				if (message.kind !== "settle")
					strictEqual(message.observed, network.now);
				strictEqual(message.revision, input.revision);

				if (message.kind === "reserve") {
					ok(message.evidence.length > 0);
					reserved = message.evidence;
				} else if (message.kind === "settle") {
					ok(message.success);
					strictEqual(message.evidence, reserved);
				}
			};
		},
		apply: async (action) => {
			events.push("apply");
			attempts.push(action);
			return {
				outcome: "applied",
				revision: action.revision,
				evidence: action.evidence,
			};
		},
	});
	if ("rejection" in certificate) {
		ok(certificate.rejection);
		await rejects(actor.receive(input), certificate.rejection);
		strictEqual(reads, 0);
		deepStrictEqual(events, []);
		deepStrictEqual(attempts, []);
		console.log(certificate);
		return "rejected";
	}
	const { network, pricing } = certificate;
	const valid = network.resources.every(
		(r) => r.observedAt <= at && at - r.observedAt <= network.maxAge,
	);
	const f = input.fleet,
		d = network.demands[0];
	if (
		f &&
		network.demands.length === 1 &&
		(!d.writer || "writer" in f) &&
		valid &&
		Number.isSafeInteger(at) &&
		at >= network.now &&
		at < input.expires &&
		d.paths.some((path) => path.id !== path.hops.at(-1))
	) {
		const decision = route(network);
		if (decision.status === "optimal") {
			const routing = verify(network, decision);
			const rejection = {
				name: "RangeError",
				message: "path must end at its named backend",
			};
			await rejects(actor.receive(input), rejection);
			strictEqual(reads, 1);
			deepStrictEqual(events, []);
			deepStrictEqual(attempts, []);
			console.log({ pricing, routing, rejection });
			return "path-rejected";
		}
	}
	let result: Awaited<ReturnType<typeof actor.receive>>;
	try {
		result = await actor.receive(input);
	} catch (error) {
		deepStrictEqual(events, []);
		throw error;
	}
	const routing = verify(network, result.decision);
	const baseline = result.decision.plan?.scenarios[0]?.routes[0]?.path;
	const selected = d.paths.find((p) => p.id === baseline);
	const authorized = f
		? network.demands.length === 1 &&
			(f.action === "switch" || f.action === "failover") &&
			!!d.incumbent &&
			d.incumbent !== baseline &&
			f.target === baseline &&
			d.paths.every((p) => p.hops.at(-1) === p.id) &&
			!!selected &&
			Number.isSafeInteger(f.decidedAtMs) &&
			f.decidedAtMs >= network.now * 1000 &&
			f.decidedAtMs < (network.now + 1) * 1000 &&
			f.candidates.some((c) => c.backend === baseline && c.eligible === true) &&
			("writer" in f
				? !!d.writer &&
					f.writer === d.incumbent &&
					f.epoch === d.epoch &&
					(f.action !== "failover" ||
						(Number.isSafeInteger(f.lossWindowMs) &&
							f.candidates.some(
								(c) =>
									c.backend === baseline &&
									c.eligible === true &&
									c.lagMs === f.lossWindowMs,
							))) &&
					Number.isSafeInteger(f.lossWindowMs ?? 0) &&
					(f.lossWindowMs ?? 0) >= 0 &&
					selected?.epoch === f.epoch + 1 &&
					(selected.lagMs ?? -1) >= (f.lossWindowMs ?? 0)
				: !d.writer && f.active === d.incumbent)
		: !network.demands.some((d) => d.writer);
	const permit =
		valid &&
		at >= network.now &&
		at < input.expires &&
		authorized &&
		result.decision.status === "optimal";
	deepStrictEqual(events, permit ? ["reserve", "apply", "settle"] : ["hold"]);
	if (permit) {
		const action = attempts[0];
		ok(action);
		strictEqual(action.evidence, reserved);
		strictEqual(action.revision, input.revision);
		strictEqual(action.currency, currency);
		strictEqual(action.fleetId, "audit");
		deepStrictEqual(action.fleet, input.fleet);
		const expires = network.resources.reduce(
			(v, r) => Math.min(v, 1 + network.maxAge + r.observedAt),
			input.expires,
		);
		strictEqual(action.expires, expires);
		const expected = JSON.stringify({
			fleetId: "audit",
			revision: input.revision,
			expires,
			currency,
			network,
			plan: result.decision.plan,
			fleet: input.fleet,
		});
		strictEqual(reserved, expected);
		deepStrictEqual(action.network, network);
		deepStrictEqual(action.plan, result.decision.plan);
		strictEqual(result.status, "applied");
	} else strictEqual(result.status, "held");
	console.log({
		pricing,
		routing,
		decision: result.decision.status,
		dispatch: result.status,
		reason: result.status === "held" ? result.reason : undefined,
	});
	return [
		result.decision.status,
		result.status,
		result.status === "held" ? result.reason : undefined,
	] as const;
}
const [file, currency, when] = process.argv.slice(2);
if (file) {
	ok(currency && when && Number.isSafeInteger(Number(when)));
	const verdict = await certify(
		JSON.parse(readFileSync(file, "utf8")),
		currency,
		Number(when),
	);
	if (verdict === "rejected" || verdict === "path-rejected")
		process.exitCode = 1;
} else {
	const sample: RoutingObservation = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/routing.pact.json", import.meta.url),
			"utf8",
		),
	).interactions[0].request.body;
	deepStrictEqual(await certify(sample, "USD", 100), [
		"optimal",
		"applied",
		undefined,
	]);
	const huge = `1${"0".repeat(34)}`;
	const changes: ((input: RoutingObservation) => void)[] = [
		(x) => {
			x.network.events[0].required = false;
			x.network.events.push(structuredClone(x.network.events[0]));
		},
		(x) => {
			x.network.events[0].probabilityBps = 9999;
			x.network.demands[0].writer = "db";
		},
		(x) => {
			x.network.events.push({
				...x.network.events[0],
				id: "other",
				probabilityBps: 0,
				failed: ["missing"],
			});
		},
		(x) => {
			x.network.demands[0].incumbent = "missing";
			x.network.demands[0].writer = "db";
		},
		(x) => {
			x.network.demands[0].writer = "db";
		},
		(x) => {
			x.network.demands[0].paths[0].hops[0] = "missing";
		},
		(x) => {
			x.network.demands[0].source = "disconnected";
			x.network.demands[0].paths[0].voters = ["missing"];
		},
		(x) => {
			x.network.demands[0].paths[0].voters = ["missing", "missing"];
		},
		(x) => {
			x.network.demands[0].paths[0].voters = ["missing"];
		},
		(x) => {
			const d = x.network.demands[0];
			Object.assign(d, { writer: "db", epoch: 0, quorum: 1 });
			d.paths[0].voters = ["east", "west"];
		},
		(x) => {
			const d = x.network.demands[0];
			Object.assign(d, { writer: "db", epoch: 0, quorum: 1 });
			d.paths[0].voters = ["east"];
			const other = d.paths[1];
			ok(other);
			other.voters = ["west"];
		},
		(x) => {
			const d = x.network.demands[0];
			Object.assign(d, { writer: "db", epoch: 0, quorum: 1 });
			x.network.demands.push({ ...structuredClone(d), id: "replica" });
		},
		(x) => {
			x.revision = 0;
			x.network.budgetMicros = "-1";
		},
		(x) => {
			x.network.budgetMicros = "-1";
			x.pricing.usage.pop();
		},
		(x) => {
			x.pricing.usage.pop();
		},
		(x) => {
			x.pricing.at++;
		},
		(x) => {
			x.pricing.offers[0].currency = "EUR";
		},
		(x) => {
			x.pricing.budget = "0.0003001";
		},
		(x) => {
			x.pricing.offers.pop();
		},
		(x) => {
			x.pricing.offers[0].id = "west";
		},
		(x) => {
			x.pricing.offers[0].id = "absent";
		},
		(x) => {
			x.pricing.offers[0].fixed = "0.0000001";
		},
		(x) => {
			x.pricing.offers[0].fixed = huge;
		},
		(x) => {
			x.pricing.offers[0].fixed = huge;
			const second = x.pricing.offers[1];
			ok(second);
			second.rates[0].dimension = "missing";
		},
	];
	for (const change of changes) {
		const input = structuredClone(sample);
		change(input);
		strictEqual(await certify(input, "USD", 100), "rejected");
	}
	deepStrictEqual(await certify(sample, "USD", 120), [
		"optimal",
		"held",
		"expired",
	]);
	const writer = structuredClone(sample);
	writer.network.objective = "latency";
	const demand = writer.network.demands[0];
	demand.incumbent = "east";
	demand.writer = "db";
	demand.epoch = 1;
	demand.quorum = 2;
	for (const path of demand.paths) {
		path.fenced = true;
		path.voters = ["east", "west"];
		path.lagMs = 20;
		path.epoch = 2;
	}
	const move = {
		action: "failover",
		epoch: 1,
		writer: "east",
		target: "west",
		lossWindowMs: 20,
		reasons: [],
		decidedAtMs: 100000,
		candidates: [
			{
				backend: "west",
				eligible: true,
				feasibility: "feasible",
				lagMs: 20,
				exhaustsInMs: undefined,
				reasons: [],
			},
		],
	} as const;
	const events: string[] = [];
	const audit = routingActor("audit", "USD", {
		now: () => 100,
		journal: () => async (message) => {
			events.push(message.kind);
		},
		apply: async (action) => {
			events.push("apply");
			return { ...action, outcome: "applied" as const };
		},
	});
	for (const exhaustsInMs of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	]) {
		await rejects(
			audit.receive({
				...writer,
				fleet: {
					...move,
					candidates: [{ ...move.candidates[0], exhaustsInMs }],
				},
			}),
			RangeError,
		);
	}
	deepStrictEqual(events, []);
	deepStrictEqual(await certify({ ...writer, fleet: move }, "USD", 100), [
		"optimal",
		"applied",
		undefined,
	]);
	const mismatched = structuredClone(writer);
	const paths = mismatched.network.demands[0].paths;
	paths.push({ ...paths[0], id: "other" });
	strictEqual(
		await certify({ ...mismatched, fleet: move }, "USD", 100),
		"path-rejected",
	);
	deepStrictEqual(await certify({ ...mismatched, fleet: move }, "USD", 120), [
		"optimal",
		"held",
		"expired",
	]);
	deepStrictEqual(await certify(mismatched, "USD", 100), [
		"optimal",
		"held",
		"writer requires fenced transition",
	]);
	for (const decidedAtMs of [99999, 100000.5, 100999, 101000, Number.NaN])
		deepStrictEqual(
			await certify({ ...writer, fleet: { ...move, decidedAtMs } }, "USD", 100),
			decidedAtMs === 100999
				? ["optimal", "applied", undefined]
				: ["optimal", "held", "fleet veto"],
		);
	for (const lossWindowMs of [undefined, -1, 0, 0.5, Number.NaN, 19, 21])
		deepStrictEqual(
			await certify(
				{ ...writer, fleet: { ...move, lossWindowMs } },
				"USD",
				100,
			),
			["optimal", "held", "fleet veto"],
		);
	const standby = move.candidates[0];
	for (const candidates of [
		[{ ...standby, lagMs: undefined }],
		[
			{ ...standby, lagMs: 19 },
			{ ...standby, eligible: false },
		],
		[
			{ ...standby, backend: "east" },
			{ ...standby, lagMs: 19 },
		],
		[{ ...standby, lagMs: 19 }, standby],
	])
		await certify({ ...writer, fleet: { ...move, candidates } }, "USD", 100);
	await certify(
		{
			...writer,
			fleet: { ...move, action: "switch", lossWindowMs: undefined },
		},
		"USD",
		100,
	);
	await certify(
		{
			...writer,
			fleet: {
				...move,
				lossWindowMs: 0,
				candidates: [{ ...standby, lagMs: 0 }],
			},
		},
		"USD",
		100,
	);
	deepStrictEqual(
		await certify({ ...writer, fleet: { ...move, epoch: 0 } }, "USD", 100),
		["optimal", "held", "fleet veto"],
	);
	const malformed = structuredClone(writer);
	const alternative = malformed.network.demands[0].paths.find(
		(p) => p.id === "east",
	);
	ok(alternative);
	alternative.id = "alias";
	malformed.network.demands[0].incumbent = "alias";
	strictEqual(
		await certify(
			{ ...malformed, fleet: { ...move, writer: "alias" } },
			"USD",
			100,
		),
		"path-rejected",
	);
	deepStrictEqual(
		await certify(
			{
				...sample,
				network: { ...sample.network, budgetMicros: "1" },
				pricing: { ...sample.pricing, budget: "0.000001" },
			},
			"USD",
			100,
		),
		["infeasible", "held", "infeasible"],
	);
	deepStrictEqual(
		await certify(
			{ ...sample, network: { ...sample.network, limit: 1 } },
			"USD",
			100,
		),
		["feasible", "held", "feasible"],
	);
}
