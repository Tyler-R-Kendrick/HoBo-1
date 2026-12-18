import { describe, expect, it } from "vitest";
import {
	comparePlacementCosts,
	type PlacementComparison,
	type PlacementTerms,
} from "../src/index.js";

const incumbent: PlacementTerms = {
	id: "source",
	choice: "stay",
	region: "west",
	currency: "USD",
	payer: "owner",
	source: "catalog-v1",
	quotedDay: 100,
	validUntilDay: 105,
	account: "account",
	features: ["sql", "job"],
	privateNetwork: true,
	maxServices: 2,
	maxCpuMilli: 500,
	maxMemoryMib: 256,
	serviceDay: "1",
	diskGibDay: "0.01",
	backupGibDay: "0.1",
	egressGib: "0.1",
	buildMinute: "0.1",
};
const move: PlacementTerms = {
	...incumbent,
	id: "destination",
	choice: "move",
	serviceDay: "0.5",
	transferGib: "0.5",
	overlap: "2",
	credit: { asset: "USD", amount: "15", expires: 105 },
};
const request: PlacementComparison = {
	startDay: 100,
	workload: "web+worker",
	region: "west",
	currency: "USD",
	minorDigits: 2,
	accounts: ["account"],
	requiredFeatures: ["sql", "job"],
	needsPrivateNetwork: true,
	services: 2,
	cpuMilliPerService: 500,
	memoryMibPerService: 256,
	retainedGib: "10",
	backupGib: "2",
	dailyEgressGib: "3",
	dailyBuildMinutes: "4",
	migrationGib: "20",
	terms: [incumbent, move],
};

describe("cost of equivalent placements", () => {
	it("compares equal service levels and separates the price of a pause", () => {
		const pause: PlacementTerms = {
			...incumbent,
			id: "retained",
			choice: "pause",
			serviceDay: "0",
		};
		const plan = comparePlacementCosts({
			...request,
			terms: [...request.terms, pause],
		});
		expect(plan.lowestEstimated90DayIds).toEqual(["destination"]);
		expect(plan.options).toMatchObject([
			{
				id: "destination",
				source: "catalog-v1",
				quotedDay: 100,
				payer: "owner",
				breakEvenByDay90: 4,
				totals: {
					today: "12",
					dailyAfterCreditExpiry: "2",
					day30: "62",
					day90: "182",
					day90DoubleTransfer: "192",
					credit: { available: "15", applied30: "10", applied90: "10" },
				},
			},
			{ id: "retained", serving: false, totals: { day30: "9", day90: "27" } },
			{ id: "source", totals: { day30: "90", day90: "270", credit: null } },
		]);
	});
	it("matches day-by-day integer bills across 96 transfers, grants and service rates", () => {
		function* scenarios() {
			for (const dayRate of [1, 2, 3, 4])
				for (const transfer of [0, 10])
					for (const start of [100, 103])
						for (const duration of [1, 5, 95])
							for (const amount of [1, 11])
								yield { dayRate, transfer, start, duration, amount };
		}
		for (const { dayRate, transfer, start, duration, amount } of scenarios()) {
			const term = {
				...move,
				serviceDay: String((dayRate - 1) / 2),
				transferGib: String(transfer / 20),
				credit: {
					asset: "USD",
					amount: String(amount),
					starts: start,
					expires: start + duration,
				},
			};
			const report = comparePlacementCosts({
				...request,
				terms: [incumbent, term],
			});
			let available = amount;
			let total = transfer + 2;
			let month = 0;
			let lastLoss = 0;
			for (let day = 1; day <= 90; day++) {
				const date = 99 + day;
				const used =
					date >= start && date < start + duration
						? Math.min(available, dayRate)
						: 0;
				available -= used;
				total += dayRate - used;
				if (total > 3 * day) lastLoss = day;
				if (day === 30) month = total;
			}
			expect(report.options[0], JSON.stringify(term)).toMatchObject({
				id: "destination",
				breakEvenByDay90: lastLoss === 90 ? null : lastLoss + 1,
				totals: {
					day30: String(month),
					day90: String(total),
					day90DoubleTransfer: String(total + transfer),
					credit: { applied90: String(amount - available) },
				},
			});
		}
	});
	it("excludes the inadequate tier before comparing and keeps zero distinct from missing", () => {
		const small = {
			...move,
			maxServices: 1,
			maxCpuMilli: 250,
			maxMemoryMib: 128,
			region: "elsewhere",
			account: "other",
			features: [],
			privateNetwork: false,
		};
		const plan = comparePlacementCosts({
			...request,
			terms: [small, incumbent],
		});
		expect(plan.lowestEstimated90DayIds).toEqual(["source"]);
		expect(plan.options[0]).toMatchObject({
			status: "excluded",
			reasons: [
				"region",
				"account",
				"private-network",
				"service-count",
				"per-service-cpu",
				"per-service-memory",
				"feature:sql",
				"feature:job",
			],
		});
		const { transferGib, ...unknown } = move;
		const incomplete = comparePlacementCosts({
			...request,
			terms: [incumbent, unknown],
		});
		expect(incomplete.lowestEstimated90DayIds).toEqual([]);
		expect(incomplete.options[0]).toMatchObject({
			status: "unpriced",
			missing: ["transfer"],
		});
		const zero = comparePlacementCosts({
			...request,
			terms: [incumbent, { ...move, transferGib: "0" }],
		});
		expect(zero.options[0]).toMatchObject({
			totals: { transfer: "0", day30: "52" },
		});
	});
	it("omits a temporary crossing and rejects a reversed grant", () => {
		const trial = {
			...move,
			serviceDay: "1.5",
			credit: { asset: "USD", amount: "40", starts: 100, expires: 110 },
		};
		const estimates = comparePlacementCosts({
			...request,
			terms: [trial, incumbent],
		});
		expect(estimates.options[0]).toMatchObject({
			breakEvenByDay90: null,
			totals: { today: "12", day90: "332" },
		});
		expect(estimates.lowestEstimated90DayIds).toEqual(["source"]);
		const malformed = { ...trial, credit: { ...trial.credit, starts: 111 } };
		expect(
			comparePlacementCosts({ ...request, terms: [incumbent, malformed] })
				.lowestEstimated90DayIds,
		).toEqual([]);
	});
	it("uses half-open credit dates, rounds only final totals, refuses ambiguous terms", () => {
		const result = comparePlacementCosts({
			...request,
			terms: [
				{
					...incumbent,
					serviceDay: "0.0025",
					credit: { asset: "USD", amount: "3", expires: 100 },
				},
			],
		});
		expect(result.options[0]).toMatchObject({
			totals: {
				today: "1.01",
				day30: "30.15",
				day90: "90.45",
				credit: { available: "0", applied30: "0" },
			},
		});
		expect(() =>
			comparePlacementCosts({ ...request, terms: [incumbent, incumbent] }),
		).toThrow("Duplicate");
		expect(() => comparePlacementCosts({ ...request, terms: [move] })).toThrow(
			"incumbent",
		);
	});
});

describe("application model costs", () => {
	const quote = {
		kind: "metered",
		source: "model-rates-v1",
		currency: "USD",
		quotedDay: 98,
		validUntilDay: 104,
		pricePerToken: "0.0025",
	} as const;

	it("estimates the model separately without spending the hosting grant on it", () => {
		const hosting = comparePlacementCosts(request);
		const { model, ...sameHosting } = comparePlacementCosts({
			...request,
			model: { ...quote, tokensPerDay: "3000" },
		});
		expect(sameHosting).toEqual(hosting);
		expect(model).toEqual({
			...quote,
			tokensPerDay: "3000",
			dailyEstimate: "7.5",
		});
		expect(
			comparePlacementCosts({
				...request,
				model: { ...quote, tokensPerDay: "4000" },
			}).model,
		).toMatchObject({ dailyEstimate: "10" });
	});

	it("discloses unknown usage, incomplete, stale and mixed-currency quotes", () => {
		for (const [model, reason] of [
			[quote, "missing-model-usage"],
			[{ kind: "metered" }, "missing-model-quote"],
			[{ ...quote, validUntilDay: 100 }, "model-quote-outside-validity"],
			[{ ...quote, currency: "EUR" }, "model-currency"],
		] as const) {
			expect(comparePlacementCosts({ ...request, model }).model).toEqual(
				expect.objectContaining({ kind: "metered", reason }),
			);
			expect(
				comparePlacementCosts({ ...request, model }).model,
			).not.toHaveProperty("dailyEstimate");
		}
		for (const kind of ["local", "user-managed-subscription"] as const) {
			expect(
				comparePlacementCosts({ ...request, model: { kind } }).model,
			).toEqual({
				kind,
			});
		}
	});
});

describe("capped hosting recommendation", () => {
	const { credit: _credit, ...unfundedMove } = move;
	const input: PlacementComparison = {
		...request,
		services: 1,
		retainedGib: "0",
		backupGib: "0",
		dailyEgressGib: "0",
		dailyBuildMinutes: "0",
		migrationGib: "0",
		maxFirstMonthCost: "5",
		terms: [
			{
				...incumbent,
				serviceDay: "0.266666666667",
				validUntilDay: 170,
				credit: { asset: "USD", amount: "8", expires: 130 },
			},
			{
				...unfundedMove,
				serviceDay: "0.1",
				overlap: "0",
				validUntilDay: 170,
			},
		],
	};

	it("recommends a quote under the cap and reevaluates after credit expiry", () => {
		const credited = comparePlacementCosts(input);
		expect(credited.recommendation).toMatchObject({
			selectedId: "source",
			reason: "lowest-estimated-first-month",
		});
		expect(credited.options).toContainEqual(
			expect.objectContaining({
				id: "source",
				totals: expect.objectContaining({ day30: "0" }),
			}),
		);
		const expired = { ...input, startDay: 130 };
		expect(comparePlacementCosts(expired).recommendation).toEqual({
			maxFirstMonthCost: "5",
			selectedId: "destination",
			reason: "lowest-estimated-first-month",
			overBudgetIds: ["source"],
		});
		expect(
			comparePlacementCosts({ ...expired, maxFirstMonthCost: "2" })
				.recommendation,
		).toMatchObject({
			selectedId: null,
			reason: "over-budget",
			overBudgetIds: ["destination", "source"],
		});
	});

	it("reports incompatible regions and incomplete rates without inventing a fit", () => {
		expect(
			comparePlacementCosts({ ...input, region: "elsewhere" }).recommendation,
		).toMatchObject({
			selectedId: null,
			reason: "no-compatible-hosting",
		});
		const [source, destination] = input.terms;
		if (!destination) throw new Error("missing fixture destination");
		const { serviceDay: _serviceDay, ...withoutRate } = destination;
		expect(
			comparePlacementCosts({
				...input,
				terms: [source, withoutRate],
			}).recommendation,
		).toMatchObject({ selectedId: null, reason: "unpriced-hosting" });
	});
});
