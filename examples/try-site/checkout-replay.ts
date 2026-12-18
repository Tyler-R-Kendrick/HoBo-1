import { readFile, stat } from "node:fs/promises";
import {
	BudgetRouterError,
	selectBudgetTarget,
} from "@hobo/economics-backend-routing";
import * as Schema from "effect/Schema";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const status = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(100),
	Schema.isLessThanOrEqualTo(599),
);
const host = Schema.String.check(
	Schema.isPattern(/^(AWS|Cloudflare|host-[1-9][0-9]{0,4})$/u),
);
const receipt = Schema.decodeUnknownSync(
	Schema.Struct({
		execution: Schema.Literal("local"),
		pricing: Schema.Literal("demo-monthly-usd"),
		capMicros: Schema.NullOr(count),
		minSavingsToSwitchMicros: count,
		offers: Schema.Array(
			Schema.Struct({
				host,
				healthy: Schema.Boolean,
				estimateMicros: count,
				creditMicros: count,
				netMicros: count,
			}),
		),
		reason: Schema.Literals([
			"credits-preferred",
			"lowest-cost-within-budget",
			"incumbent-held-hysteresis",
			"budget-exhausted",
			"no-healthy-offers",
			"no-route",
			"budget-changed",
			"upstream-unavailable",
		]),
		selected: Schema.NullOr(host),
		heldIncumbent: Schema.NullOr(host),
		attempts: Schema.Array(
			Schema.Struct({
				host,
				status,
				source: Schema.Literals(["transport", "response"]),
			}),
		),
		result: Schema.Struct({ host: Schema.NullOr(host), status }),
	}),
);

function verifyDecision(row: ReturnType<typeof receipt>, incumbent?: string) {
	const [first, retry] = row.attempts;
	const last = row.attempts.at(-1);
	if (
		row.attempts.length > 2 ||
		row.selected !== (first?.host ?? null) ||
		row.result.host !== (last?.host ?? null) ||
		(row.reason === "incumbent-held-hysteresis" ? row.selected : null) !==
			row.heldIncumbent ||
		new Set(row.offers.map((offer) => offer.host)).size !== row.offers.length ||
		row.offers.some(
			(offer) =>
				offer.netMicros !==
				Math.max(0, offer.estimateMicros - offer.creditMicros),
		)
	)
		return false;

	switch (row.reason) {
		case "no-route":
			return row.capMicros === null && !first && row.result.status === 503;
		case "budget-changed":
			return row.capMicros !== null && !first && row.result.status === 503;
		case "upstream-unavailable":
			return row.capMicros !== null && row.result.status === 502;
		default:
			break;
	}

	if (row.capMicros === null) return false;
	const offers = row.offers.map((offer) => ({
		target: { host: offer.host },
		endpointUrl: "",
		healthy: offer.healthy,
		remainingCreditsMicros: offer.creditMicros,
		estimatedMonthlyCostMicros: offer.estimateMicros,
	}));
	const incumbentTarget = offers.find(
		(offer) => offer.target.host === incumbent,
	)?.target;
	try {
		const decision = selectBudgetTarget({
			offers,
			...(incumbentTarget && { incumbent: incumbentTarget }),
			budgetCeilingMicros: row.capMicros,
			minSavingsToSwitchMicros: row.minSavingsToSwitchMicros,
		});
		return (
			decision.selected.target.host === first?.host &&
			decision.reason === row.reason &&
			last?.status === row.result.status &&
			(!retry ||
				(first.status >= 500 && retry.host === decision.fallback?.target.host))
		);
	} catch (error) {
		return (
			error instanceof BudgetRouterError &&
			error.reason === row.reason &&
			row.result.status === 503 &&
			!first
		);
	}
}

const limit = 1024 * 1024;

export function replayCheckoutTrace(text: string) {
	if (Buffer.byteLength(text) > limit)
		throw new RangeError("Checkout trace is too large");
	const lines = text.trim().split(/\r?\n/u);
	let incumbent: string | undefined;
	const timeline = lines.map((line, index) => {
		try {
			const row = receipt(JSON.parse(line));
			if (!verifyDecision(row, incumbent)) throw new TypeError();
			incumbent = row.result.host ?? incumbent;
			return { step: index + 1, ...row };
		} catch {
			throw new TypeError(`Invalid checkout receipt on line ${index + 1}`);
		}
	});
	return { mode: "offline-replay", billedMicros: null, timeline } as const;
}

if (import.meta.main) {
	try {
		const path = process.argv[2];
		if (!path || process.argv.length !== 3)
			throw new TypeError("Provide one checkout receipt file");
		const file = await stat(path);
		if (!file.isFile() || file.size > limit)
			throw new RangeError("Provide a checkout receipt file under one MiB");
		console.log(
			JSON.stringify(
				replayCheckoutTrace(await readFile(path, "utf8")),
				null,
				2,
			),
		);
	} catch {
		console.error(
			"Could not replay the local checkout receipts. Provide one valid NDJSON trace under one MiB.",
		);
		process.exitCode = 1;
	}
}
