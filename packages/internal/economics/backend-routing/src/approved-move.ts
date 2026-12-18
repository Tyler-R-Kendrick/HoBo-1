import { createHash, type KeyObject, verify } from "node:crypto";
import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { openSqlite, type SqliteResultRow } from "@hobo/core/sqlite";
import {
	ApprovedMoveSchema,
	MoveSnapshotSchema,
} from "./_generated/approved_move_pb.js";
import {
	parseApprovedMove,
	parseMoveDigest,
	parseMoveId,
	parseMoveInt,
	parseMoveSnapshot,
} from "./_generated/cue/approved_move/parse.js";
import type {
	ApprovedMove,
	MoveCandidate,
	MoveSnapshot,
} from "./_generated/cue/approved_move/types.js";
import { selectBudgetTarget } from "./budget-target.js";

export type { ApprovedMove, MoveCandidate, MoveSnapshot };

function hash(value: string | Uint8Array) {
	return createHash("sha256").update(value).digest("hex");
}
export function routeEndpointDigest(url: string) {
	const endpoint = new URL(url);
	if (
		endpoint.username ||
		endpoint.password ||
		endpoint.hash ||
		endpoint.search ||
		(endpoint.protocol !== "https:" &&
			!(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1"))
	)
		throw new Error("Route expects a public HTTPS address");
	return hash(endpoint.href);
}
type Transition = Omit<
	ApprovedMove,
	"changedAtMs" | "expiresAtMs" | "undoAction" | "signature"
>;
export function moveAuthorization(event: Transition, expiresAtMs: number) {
	return Buffer.from(
		JSON.stringify([
			"hobo.route-approval/v1",
			event.workload,
			event.gatewayDigest,
			event.revision,
			event.previous,
			event.previousDigest,
			event.target,
			event.targetDigest,
			event.cause,
			parseMoveDigest(event.decisionDigest),
			parseMoveInt(expiresAtMs),
		]),
	);
}

type Route = Pick<
	ApprovedMove,
	| "workload"
	| "revision"
	| "target"
	| "targetDigest"
	| "changedAtMs"
	| "gatewayDigest"
> &
	Partial<Pick<ApprovedMove, "previous" | "previousDigest">>;
type Intent = "evaluate" | "undo";

function inspect(
	snapshot: MoveSnapshot,
	now: number,
	route: Route,
	intent: Intent,
	endpointFor: (id: string) => string,
) {
	const observed = parseMoveSnapshot(snapshot);
	if (observed.workload !== route.workload || now < route.changedAtMs)
		throw new Error("Invalid workload or clock regression");
	const offers = observed.offers
		.map((o) => ({ ...o, capabilities: [...new Set(o.capabilities)].sort() }))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	if (new Set(offers.map((o) => o.id)).size !== offers.length)
		throw new Error("Duplicate route candidate");
	const required = [...new Set(observed.required)].sort();
	const incumbent = offers.find((o) => o.id === route.target);
	if (!incumbent || incumbent.endpointDigest !== route.targetDigest)
		throw new Error("Current endpoint does not match evidence");
	const evaluated = offers.map((target) => {
		const stale =
			target.observedAtMs > now ||
			now - target.observedAtMs >= observed.maxAgeMs ||
			now >= target.validUntilMs;
		const remainingCreditsMicros =
			now < target.creditExpiresAtMs ? target.remainingCreditsMicros : 0;
		const net = Math.max(
			0,
			target.estimatedMonthlyCostMicros - remainingCreditsMicros,
		);
		const missing = required.filter((k) => !target.capabilities.includes(k));
		const lost = incumbent.capabilities.filter(
			(k) => !target.capabilities.includes(k),
		);
		const reasons = [
			stale && "stale",
			!target.verified && "unverified",
			!target.healthy && "unhealthy",
			net > observed.budgetCeilingMicros && "above-cap",
			missing.length > 0 && "missing-capabilities",
		].filter((r): r is string => r !== false);
		const endpointUrl = endpointFor(target.id);
		if (routeEndpointDigest(endpointUrl) !== target.endpointDigest)
			throw new Error("Endpoint identity changed");
		return {
			target,
			endpointUrl,
			estimatedMonthlyCostMicros: target.estimatedMonthlyCostMicros,
			remainingCreditsMicros,
			healthy: target.healthy,
			net,
			stale,
			reasons,
			lost,
			missing,
		};
	});
	const current = evaluated.find((x) => x.target === incumbent);
	if (!current) throw new Error("Incumbent absent");
	const eligible = evaluated.filter((x) => !x.reasons.length);
	const hold = now - route.changedAtMs < observed.holdMs;
	const recommend = () => {
		if (observed.stateful) return { status: "migration-required" } as const;
		if (current.stale || !incumbent.verified)
			return { status: "incumbent-evidence-required" } as const;
		if (!eligible.length) return { status: "no-eligible-target" } as const;
		if (hold) return { status: "hold" } as const;
		if (intent === "undo") {
			const previous = eligible.find(
				(x) =>
					x.target.id === route.previous &&
					x.target.endpointDigest === route.previousDigest,
			);
			return previous
				? ({
						status: "approval-required",
						selected: previous.target,
						cause: "undo",
					} as const)
				: ({ status: "recovery-unavailable" } as const);
		}
		const best = selectBudgetTarget({
			offers: eligible,
			budgetCeilingMicros: observed.budgetCeilingMicros,
			incumbent,
			minSavingsToSwitchMicros: Math.max(1, observed.minimumSavingMicros),
		});
		if (best.selected.target === incumbent)
			return {
				status:
					best.reason === "incumbent-held-hysteresis"
						? "minimum-saving"
						: "stay",
			} as const;
		const cause: ApprovedMove["cause"] = !incumbent.healthy
			? "health"
			: current.missing.length
				? "capability"
				: current.net > observed.budgetCeilingMicros
					? "budget"
					: "lower-estimate";
		return {
			status: "approval-required",
			selected: best.selected.target,
			cause,
		} as const;
	};
	const recommendation = recommend();
	const selected = recommendation.selected;
	if (selected && route.revision === 4294967295)
		throw new RangeError("Route revision exhausted");
	const chosen = evaluated.find((item) => item.target === selected);
	function rejection(net: number, credits: number) {
		if (!chosen) return recommendation.status;
		if (intent === "undo") return "not-previous-target";
		if (net > chosen.net) return "higher-net-estimate";
		if (credits < chosen.remainingCreditsMicros)
			return "fewer-credits-at-equal-cost";
		return "equal-cost-id-order";
	}
	const alternatives = evaluated.map(
		({ target, remainingCreditsMicros, net, reasons, lost, missing }) => ({
			id: target.id,
			monthlyEstimateMicros: net,
			remainingCreditsMicros,
			missing,
			lost,
			selected: target === selected,
			reasons: reasons.length
				? reasons
				: target === selected
					? []
					: [rejection(net, remainingCreditsMicros)],
		}),
	);
	const evidence = hash(
		toBinary(
			MoveSnapshotSchema,
			create(MoveSnapshotSchema, { ...observed, offers, required }),
		),
	);
	const decisionDigest = hash(
		JSON.stringify([
			"hobo.move/v1",
			route.workload,
			route.gatewayDigest,
			route.revision,
			route.changedAtMs,
			route.target,
			route.targetDigest,
			route.previous,
			route.previousDigest,
			evidence,
			intent,
			recommendation.status,
			recommendation.cause,
			selected?.id,
			alternatives,
		]),
	);
	const transition: Transition | undefined =
		selected && recommendation.cause
			? {
					workload: route.workload,
					gatewayDigest: route.gatewayDigest,
					revision: route.revision + 1,
					target: selected.id,
					targetDigest: selected.endpointDigest,
					previous: route.target,
					previousDigest: route.targetDigest,
					cause: recommendation.cause,
					decisionDigest,
				}
			: undefined;
	return {
		transition,
		decisionDigest,
		status: recommendation.status,
		selected: selected?.id,

		cause: recommendation.cause,
		previous: route.target,
		revision: route.revision,
		alternatives,
		lastChangeMs: route.changedAtMs,
		holdMs: observed.holdMs,
		minimumSavingMicros: observed.minimumSavingMicros,
		budgetCeilingMicros: observed.budgetCeilingMicros,
		recovery:
			"Review the previous endpoint against current health and budget, then sign the undo proposal.",
	};
}

export function openApprovedGateway(
	path: string,
	options: {
		readonly workload: string;
		readonly publicUrl: string;
		readonly initialTarget: string;
		readonly initialEndpointDigest: string;
		readonly initialSinceMs: number;
		readonly ownerPublicKey: KeyObject;
		readonly observe: () => MoveSnapshot;
		readonly endpointFor: (id: string) => string;
		readonly clock: () => number;
	},
) {
	const { ownerPublicKey, observe, clock, endpointFor } = options;
	if (
		!path ||
		path === ":memory:" ||
		ownerPublicKey.type !== "public" ||
		ownerPublicKey.asymmetricKeyType !== "ed25519"
	)
		throw new Error("Require durable routing and a trusted Ed25519 owner");
	const initial: Route = {
		workload: parseMoveId(options.workload),
		revision: 0,
		target: parseMoveId(options.initialTarget),
		targetDigest: parseMoveDigest(options.initialEndpointDigest),
		changedAtMs: parseMoveInt(options.initialSinceMs),
		gatewayDigest: routeEndpointDigest(options.publicUrl),
	};
	const db = openSqlite(path, { timeout: 5000 });
	try {
		if (
			!db
				.prepare("PRAGMA database_list")
				.all()
				.some((row) => row.name === "main" && row.file)
		)
			throw new Error("Require a persistent journal");
		db.exec(
			"CREATE TABLE IF NOT EXISTS approved_moves(workload TEXT NOT NULL,revision INTEGER NOT NULL,body BLOB NOT NULL,PRIMARY KEY(workload,revision)) STRICT",
		);
	} catch (error) {
		db.close();
		throw error;
	}
	function decode(row: SqliteResultRow) {
		if (!(row.body instanceof Uint8Array))
			throw new Error("Invalid approval record");
		const result = parseApprovedMove(
			toJson(ApprovedMoveSchema, fromBinary(ApprovedMoveSchema, row.body), {
				alwaysEmitImplicit: true,
			}),
		);
		if (
			result.workload !== initial.workload ||
			result.gatewayDigest !== initial.gatewayDigest ||
			result.revision !== row.revision ||
			result.changedAtMs >= result.expiresAtMs ||
			!verify(
				null,
				moveAuthorization(result, result.expiresAtMs),
				ownerPublicKey,
				Buffer.from(result.signature, "hex"),
			)
		)
			throw new Error("Invalid route history");
		return result;
	}
	function current(): Route {
		const row = db
			.prepare(
				"SELECT revision,body FROM approved_moves WHERE workload=? ORDER BY revision DESC LIMIT 1",
			)
			.get(initial.workload);
		return row ? decode(row) : initial;
	}
	function evaluate(route: Route, intent: Intent) {
		const snapshot = structuredClone(observe());
		const endpoints = new Map<string, string>();
		function resolveOnce(id: string) {
			const known = endpoints.get(id);
			if (known !== undefined) return known;
			const url = endpointFor(id);
			endpoints.set(id, url);
			return url;
		}
		const now = parseMoveInt(clock());
		const proposal = inspect(snapshot, now, route, intent, resolveOnce);
		return {
			now,
			proposal,
			confirm(expiresAtMs: number) {
				const at = parseMoveInt(clock());
				if (
					at < now ||
					at >= expiresAtMs ||
					(at !== now &&
						inspect(snapshot, at, route, intent, resolveOnce).decisionDigest !==
							proposal.decisionDigest)
				)
					throw new Error("Fresh authorized proposal required");
				return at;
			},
		};
	}
	return {
		review(intent: Intent = "evaluate") {
			return evaluate(current(), intent).proposal;
		},
		resolve() {
			const route = current();
			const endpoint = endpointFor(route.target);
			if (routeEndpointDigest(endpoint) !== route.targetDigest)
				throw new Error("Endpoint identity changed");
			return new URL(endpoint).href;
		},
		history() {
			return db
				.prepare(
					"SELECT revision,body FROM approved_moves WHERE workload=? ORDER BY revision",
				)
				.all(initial.workload)
				.map(decode);
		},
		apply(
			approval: Pick<
				ApprovedMove,
				"decisionDigest" | "expiresAtMs" | "signature"
			>,
			intent: Intent = "evaluate",
		) {
			db.exec("BEGIN IMMEDIATE");
			try {
				const route = current();
				const { now, proposal, confirm } = evaluate(route, intent);
				const { decisionDigest, expiresAtMs, signature } = approval;
				if (
					!proposal.transition ||
					proposal.decisionDigest !== decisionDigest ||
					now >= expiresAtMs ||
					!/^[a-f0-9]{128}$/u.test(signature) ||
					!verify(
						null,
						moveAuthorization(proposal.transition, expiresAtMs),
						ownerPublicKey,
						Buffer.from(signature, "hex"),
					)
				)
					throw new Error("Fresh authorized proposal required");
				const event = parseApprovedMove({
					...proposal.transition,
					changedAtMs: confirm(expiresAtMs),
					undoAction: "review-previous-target",
					expiresAtMs,
					signature,
				});
				const bytes = toBinary(
					ApprovedMoveSchema,
					create(ApprovedMoveSchema, event),
				);
				db.prepare(
					"INSERT INTO approved_moves(workload,revision,body) VALUES(?,?,?)",
				).run(route.workload, event.revision, bytes);
				db.exec("COMMIT");
				return event;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		close() {
			db.close();
		},
	};
}
