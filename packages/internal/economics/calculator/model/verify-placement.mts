import { deepStrictEqual, equal, throws } from "node:assert/strict";
import {
	comparePlacementCosts,
	type PlacementComparison,
	type PlacementTerms,
} from "../dist/index.js";

function admission(q: PlacementComparison, t: PlacementTerms) {
	const reasons: string[] = [];
	if (q.currency !== t.currency) reasons.push("currency");
	if (q.region !== t.region) reasons.push("region");
	if (!new Set(q.accounts).has(t.account)) reasons.push("account");
	if (!t.privateNetwork && q.needsPrivateNetwork)
		reasons.push("private-network");
	if (q.services > t.maxServices) reasons.push("service-count");
	if (q.cpuMilliPerService > t.maxCpuMilli) reasons.push("per-service-cpu");
	if (q.memoryMibPerService > t.maxMemoryMib)
		reasons.push("per-service-memory");
	if (q.startDay < t.quotedDay) reasons.push("future-quote");
	if (q.startDay >= t.validUntilDay) reasons.push("expired-quote");
	for (const f of q.requiredFeatures ?? [])
		if (!new Set(t.features).has(f)) reasons.push(`feature:${f}`);
	const context = {
		id: t.id,
		payer: t.payer,
		source: t.source,
		quotedDay: t.quotedDay,
		choice: t.choice,
		account: t.account,
	};
	if (reasons.length) return { ...context, status: "excluded", reasons };
	const missing: string[] = [];
	function need(label: string, rate: string | undefined, volume: string) {
		if (rate === undefined && /[1-9]/.test(volume)) missing.push(label);
	}
	need("service-day", t.serviceDay, String(q.services));
	need("disk", t.diskGibDay, q.retainedGib);
	need("backup", t.backupGibDay, q.backupGib);
	if (t.choice !== "pause") {
		need("egress", t.egressGib, q.dailyEgressGib);
		need("build-minute", t.buildMinute, q.dailyBuildMinutes);
	}
	if (t.choice === "move") {
		need("transfer", t.transferGib, q.migrationGib);
		need("overlap", t.overlap, "1");
	}
	if (t.credit) {
		if (t.currency !== t.credit.asset) missing.push("credit-currency");
		if (t.credit.expires <= (t.credit.starts ?? 0))
			missing.push("credit-window");
	}
	return missing.length
		? { ...context, status: "unpriced", missing }
		: { ...context, status: "estimated" };
}
function modelReceipt(q: PlacementComparison) {
	const model = q.model;
	if (!model) return {};
	const kind = model.kind;
	const source = model.source;
	const currency = model.currency;
	const quotedDay = model.quotedDay;
	const validUntilDay = model.validUntilDay;
	const pricePerToken = model.pricePerToken;
	const tokensPerDay = model.tokensPerDay;
	if (kind !== "metered") return { model: { kind } };
	if (
		source === undefined ||
		currency === undefined ||
		quotedDay === undefined ||
		validUntilDay === undefined ||
		pricePerToken === undefined
	)
		return { model: { kind, reason: "missing-model-quote" } };
	if (q.currency !== currency)
		return { model: { kind, reason: "model-currency" } };
	if (!(quotedDay <= q.startDay && q.startDay < validUntilDay))
		return { model: { kind, reason: "model-quote-outside-validity" } };
	const quote = { kind, source, currency, quotedDay, validUntilDay };
	if (tokensPerDay === undefined)
		return { model: { ...quote, reason: "missing-model-usage" } };
	return {
		model: {
			...quote,
			tokensPerDay,
			pricePerToken,
			dailyEstimate: text(value(pricePerToken) * value(tokensPerDay)),
		},
	};
}
function hostingReceipt(q: PlacementComparison) {
	const maxFirstMonthCost = q.maxFirstMonthCost;
	if (maxFirstMonthCost === undefined) return {};
	const cap = value(maxFirstMonthCost) * scale;
	const overBudgetIds: string[] = [];
	let blocked = false;
	let selectedId: string | null = null;
	let minimum = cap + 1n;
	for (const term of q.terms) {
		if (term.choice === "pause") continue;
		const row = admission(q, term);
		if (row.status === "unpriced") blocked = true;
		if (row.status !== "estimated") continue;
		const day30 = forecast(q, term).day30;
		if (day30 > cap) overBudgetIds.push(term.id);
		else if (
			day30 < minimum ||
			(day30 === minimum && selectedId !== null && term.id < selectedId)
		) {
			minimum = day30;
			selectedId = term.id;
		}
	}
	const reason = blocked
		? "unpriced-hosting"
		: selectedId !== null
			? "lowest-estimated-first-month"
			: overBudgetIds.length
				? "over-budget"
				: "no-compatible-hosting";
	return {
		recommendation: {
			maxFirstMonthCost,
			selectedId: blocked ? null : selectedId,
			reason,
			overBudgetIds: overBudgetIds.sort(),
		},
	};
}
export function verifyPlacement(q: PlacementComparison) {
	if (
		new Set(q.terms.map((t) => t.id)).size < q.terms.length ||
		q.terms.reduce((n, t) => n + Number(t.choice === "stay"), 0) !== 1
	) {
		throws(() => comparePlacementCosts(q), RangeError);
		return;
	}
	const { options, lowestEstimated90DayIds, ...context } =
		comparePlacementCosts(q);
	deepStrictEqual(context, {
		startDay: q.startDay,
		currency: q.currency,
		region: q.region,
		workload: q.workload,
		...modelReceipt(q),
		...hostingReceipt(q),
	});
	equal(options.length, q.terms.length);
	const stay = q.terms.find((t) => t.choice === "stay");
	const baseline =
		stay && admission(q, stay).status === "estimated"
			? forecast(q, stay)
			: undefined;
	let complete = !!baseline;
	const prices = new Map<string, bigint>();
	for (const [i, t] of [...q.terms]
		.sort((a, b) => (a.id < b.id ? -1 : 1))
		.entries()) {
		const r = options[i];
		if (!r) throw Error("missing placement");
		if (r.status === "estimated") {
			const { totals, serving, breakEvenByDay90, ...view } = r;
			deepStrictEqual(view, admission(q, t));
			equal(serving, t.choice !== "pause");
			const projection = forecast(q, t);
			deepStrictEqual(totals, projection.totals);
			if (t.choice !== "pause") prices.set(t.id, projection.day90);
			let first: number | null = null;
			if (t.choice === "move" && baseline) {
				for (let j = 89; j >= 0; j--) {
					const a = projection.costs[j],
						b = baseline.costs[j];
					if (a === undefined || b === undefined)
						throw Error("missing daily projection");
					if (a > b) break;
					first = j + 1;
				}
			}
			equal(breakEvenByDay90, first);
		} else {
			deepStrictEqual(r, admission(q, t));
			if (r.status === "unpriced" && t.choice !== "pause") complete = false;
		}
	}
	const winners = [...prices]
		.filter(([, cost]) => [...prices.values()].every((v) => cost <= v))
		.map(([id]) => id)
		.sort();
	deepStrictEqual(lowestEstimated90DayIds, complete ? winners : []);
}
const scale = 10n ** 36n;
const base = scale * scale;
function value(amount = "0") {
	const [whole = "0", fraction = ""] = amount.split(".");
	return BigInt(whole) * scale + BigInt(fraction.padEnd(36, "0"));
}
function text(amount: bigint) {
	const fraction = (amount % base)
		.toString()
		.padStart(72, "0")
		.replace(/0+$/, "");
	return fraction ? `${amount / base}.${fraction}` : String(amount / base);
}
function forecast(q: PlacementComparison, t: PlacementTerms) {
	const unit = base / 10n ** BigInt(q.minorDigits);
	const rounded = (amount: bigint) =>
		((2n * amount + unit) / (2n * unit)) * unit;
	const hosting = value(t.serviceDay) * BigInt(q.services) * scale;
	const disk = value(t.diskGibDay) * value(q.retainedGib);
	const backups = value(t.backupGibDay) * value(q.backupGib);
	const network =
		t.choice === "pause" ? 0n : value(t.egressGib) * value(q.dailyEgressGib);
	const builds =
		t.choice === "pause"
			? 0n
			: value(t.buildMinute) * value(q.dailyBuildMinutes);
	const daily = hosting + disk + backups + network + builds;
	const transfer =
		t.choice === "move" ? value(t.transferGib) * value(q.migrationGib) : 0n;
	const overlap = t.choice === "move" ? value(t.overlap) * scale : 0n;
	const grant = value(t.credit?.amount) * scale;
	const eligible = (day: number) =>
		t.credit && (t.credit.starts ?? 0) <= day && day < t.credit.expires;
	let balance = grant;
	let due = transfer + overlap;
	let month = 0n;
	const costs: bigint[] = [];
	for (let offset = 0; offset < 90; offset++) {
		const debit = eligible(q.startDay + offset)
			? daily > balance
				? balance
				: daily
			: 0n;
		balance -= debit;
		due += daily - debit;
		costs.push(rounded(due));
		if (offset === 29) month = grant - balance;
	}
	const today = costs[0],
		day30 = costs[29],
		day90 = costs[89];
	if (today === undefined || day30 === undefined || day90 === undefined)
		throw Error("forecast horizon");
	return {
		costs,
		day30,
		day90,
		totals: {
			dailyAfterCreditExpiry: text(rounded(daily)),
			today: text(today),
			day30: text(day30),
			day90: text(day90),
			day90DoubleTransfer: text(rounded(due + transfer)),
			transfer: text(transfer),
			overlap: text(overlap),
			daily: {
				hosting: text(hosting),
				disk: text(disk),
				backups: text(backups),
				network: text(network),
				builds: text(builds),
			},
			credit: t.credit
				? {
						available: eligible(q.startDay) ? text(grant) : "0",
						expires: t.credit.expires,
						applied30: text(month),
						applied90: text(grant - balance),
					}
				: null,
		},
	};
}
