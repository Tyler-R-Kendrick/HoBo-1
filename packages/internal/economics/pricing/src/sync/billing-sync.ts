import { create } from "@bufbuild/protobuf";
import {
	type ActualCharge,
	type Money,
	MoneySchema,
	type ReconciliationRecorded,
	ReconciliationRecordedSchema,
} from "../_generated/pricing_pb.js";
import {
	addDecimal,
	compareDecimal,
	decimalFromBigInt,
	formatDecimal,
	multiplyDecimal,
	negateDecimal,
	parseDecimal,
	roundDecimalToMultiple,
	subtractDecimal,
} from "../decimal.js";
import { type JsonValue, stableHash } from "../json.js";
import { type FocusImportRejection, importFocusRow } from "./focus-import.js";
import type {
	FocusBillingRow,
	ProviderBillingFetchRequest,
	ProviderBillingPort,
	SyntheticProviderCredentials,
} from "./provider-port.js";

export type BillingSyncRejectionCode =
	| FocusImportRejection["code"]
	| "DUPLICATE_PROVIDER_CHARGE"
	| "SYNC_ALREADY_PARTIAL";

export type BillingSyncRejection = Readonly<{
	code: BillingSyncRejectionCode;
	message: string;
}>;

export type VarianceFact = Readonly<{
	kind:
		| "billed-vs-quoted"
		| "duplicate-suppressed"
		| "late-adjustment"
		| "negative-adjustment";
	providerChargeId: string;
	quotedDecimal?: string;
	actualDecimal?: string;
	deltaDecimal?: string;
	currency: string;
}>;

export type BillingSyncSnapshot = Readonly<{
	schema: "hobo.pricing.billing-sync.snapshot/v1";
	syncAt: string;
	snapshotHash: string;
	completeness: "complete" | "partial";
	period: Readonly<{ start: string; end: string }>;
	imported: readonly ActualCharge[];
	variances: readonly VarianceFact[];
	quoteComparison: ReturnType<typeof compareBilledQuote>;
	reconciliationHash: string;
	eventId: string;
	reservationId: string;
}>;

export type BillingSyncSuccess = Readonly<{
	snapshot: BillingSyncSnapshot;
	reconciliation: ReconciliationRecorded;
}>;

export type BillingSyncResult = BillingSyncSuccess | BillingSyncRejection;

export type BillingSyncInput = Readonly<{
	syncAt: string;
	periodStart: string;
	periodEnd: string;
	reservationId: string;
	eventId: string;
	quotedIncrementalBilled: Money;
	port: ProviderBillingPort;
	credentials: SyntheticProviderCredentials;
	knownActualIds?: ReadonlySet<string>;
	allowPartialSnapshot?: boolean;
	varianceThresholdBps?: number;
	currencyMinorDigits?: number;
}>;

function reject(
	code: BillingSyncRejectionCode,
	message: string,
): BillingSyncRejection {
	return { code, message };
}

function sumBilled(
	actuals: readonly ActualCharge[],
): Money | BillingSyncRejection {
	let currency: string | undefined;
	let total = parseDecimal("0");
	if (total === undefined) {
		return reject("INVALID_SYNC_INPUT", "decimal zero unavailable");
	}
	for (const charge of actuals) {
		const billed = charge.billedCost;
		if (billed === undefined || billed.decimal === undefined) {
			return reject(
				"INVALID_SYNC_INPUT",
				`actual ${charge.id} missing billed cost`,
			);
		}
		if (currency === undefined) currency = billed.currency;
		if (billed.currency !== currency) {
			return reject("CROSS_CURRENCY", "actual charges mix currencies");
		}
		const parsed = parseDecimal(billed.decimal);
		if (parsed === undefined) {
			return reject(
				"INVALID_SYNC_INPUT",
				`actual ${charge.id} has non-canonical billed decimal`,
			);
		}
		total = addDecimal(total, parsed);
	}
	return create(MoneySchema, {
		decimal: formatDecimal(total),
		currency: currency ?? "USD",
	});
}

function compareBilledQuote(
	actual: Money,
	quote: Money,
	unavailable:
		| "partial-window"
		| "prior-charges-missing"
		| "no-bill"
		| undefined,
	thresholdBps: number,
	minorDigits?: number,
) {
	if (unavailable) return { status: "unknown", reason: unavailable } as const;
	const quoted =
		quote.decimal === undefined ? undefined : parseDecimal(quote.decimal);
	const billed =
		actual.decimal === undefined ? undefined : parseDecimal(actual.decimal);
	if (quoted === undefined || billed === undefined) {
		return { status: "unknown", reason: "missing-or-invalid-amount" } as const;
	}
	if (quote.currency !== actual.currency) {
		return { status: "unknown", reason: "currency-mismatch" } as const;
	}
	const unit =
		minorDigits === undefined
			? undefined
			: { coefficient: 1n, scale: minorDigits };
	const roundedQuote =
		(unit && roundDecimalToMultiple(quoted, unit, "half-up")) ?? quoted;
	const roundedActual =
		(unit && roundDecimalToMultiple(billed, unit, "half-up")) ?? billed;
	const delta = subtractDecimal(roundedActual, roundedQuote);
	const absoluteDelta = delta.coefficient < 0n ? negateDecimal(delta) : delta;
	const absoluteQuote =
		roundedQuote.coefficient < 0n ? negateDecimal(roundedQuote) : roundedQuote;
	const material =
		compareDecimal(
			multiplyDecimal(absoluteDelta, decimalFromBigInt(10_000n)),
			multiplyDecimal(absoluteQuote, decimalFromBigInt(BigInt(thresholdBps))),
		) > 0;
	return {
		status: "compared",
		currency: quote.currency,
		quotedDecimal: formatDecimal(roundedQuote),
		actualDecimal: formatDecimal(roundedActual),
		deltaDecimal: formatDecimal(delta),
		thresholdBps,
		material,
	} as const;
}

function varianceFacts(
	comparison: ReturnType<typeof compareBilledQuote>,
	actuals: readonly ActualCharge[],
): VarianceFact[] {
	const facts: VarianceFact[] = [];
	if (comparison.status === "compared" && comparison.deltaDecimal !== "0") {
		facts.push({
			kind: "billed-vs-quoted",
			providerChargeId: "aggregate",
			quotedDecimal: comparison.quotedDecimal,
			actualDecimal: comparison.actualDecimal,
			deltaDecimal: comparison.deltaDecimal,
			currency: comparison.currency,
		});
	}
	for (const charge of actuals) {
		if (charge.category === "adjustment") {
			const billed = charge.billedCost?.decimal ?? "0";
			const parsed = parseDecimal(billed);
			facts.push({
				kind:
					parsed !== undefined && parsed.coefficient < 0n
						? "negative-adjustment"
						: "late-adjustment",
				providerChargeId: charge.id,
				actualDecimal: billed,
				currency: charge.billedCost?.currency ?? "",
			});
		}
	}
	return facts;
}

function billedChargeHash(row: FocusBillingRow): string {
	return stableHash({
		agreementId: row.agreementId,
		chargeId: row.chargeId,
		chargePeriodStart: row.chargePeriodStart,
		chargePeriodEnd: row.chargePeriodEnd,
		category: row.category,
		billedCostDecimal: row.billedCostDecimal,
		currency: row.currency,
	});
}

export async function runBillingSync(
	input: BillingSyncInput,
): Promise<BillingSyncResult> {
	const thresholdBps = input.varianceThresholdBps ?? 1000;
	if (
		!Number.isInteger(thresholdBps) ||
		thresholdBps < 0 ||
		thresholdBps > 10_000
	) {
		return reject(
			"INVALID_SYNC_INPUT",
			"variance threshold must be 0 to 10000 basis points",
		);
	}
	const minorDigits = input.currencyMinorDigits;
	if (
		minorDigits !== undefined &&
		(!Number.isInteger(minorDigits) || minorDigits < 0 || minorDigits > 4)
	) {
		return reject("INVALID_SYNC_INPUT", "currency minor digits must be 0 to 4");
	}
	const fetchRequest: ProviderBillingFetchRequest = {
		syncAt: input.syncAt,
		periodStart: input.periodStart,
		periodEnd: input.periodEnd,
		credentials: input.credentials,
	};
	const rows = await input.port.fetchFocusRows(fetchRequest);
	const imported: ActualCharge[] = [];
	const variances: VarianceFact[] = [];
	const seen = new Set(input.knownActualIds ?? []);
	const fetched = new Map<string, string>();
	let snapshotCompleteness: "complete" | "partial" = "complete";
	let missingPriorCharges = false;

	for (const row of rows) {
		if (row.completeness === "partial" && !input.allowPartialSnapshot) {
			return reject(
				"INCOMPLETE_PROVIDER_BILLING",
				`sync refused partial provider row ${row.providerChargeId}`,
			);
		}
		if (row.completeness === "partial") {
			snapshotCompleteness = "partial";
		}
		const rowHash = billedChargeHash(row);
		const earlier = fetched.get(row.providerChargeId);
		if (earlier !== undefined && earlier !== rowHash) {
			return reject(
				"DUPLICATE_PROVIDER_CHARGE",
				`provider charge ${row.providerChargeId} appears twice with different contents`,
			);
		}
		if (seen.has(row.providerChargeId)) {
			missingPriorCharges ||=
				input.knownActualIds?.has(row.providerChargeId) === true;
			variances.push({
				kind: "duplicate-suppressed",
				providerChargeId: row.providerChargeId,
				currency: row.currency,
			});
			continue;
		}
		const mapped = importFocusRow(row, input.syncAt);
		if ("code" in mapped) return mapped;
		seen.add(mapped.id);
		fetched.set(row.providerChargeId, rowHash);
		imported.push(mapped);
	}

	if (snapshotCompleteness === "partial" && !input.allowPartialSnapshot) {
		return reject(
			"INCOMPLETE_PROVIDER_BILLING",
			"snapshot completeness is partial",
		);
	}

	const total = sumBilled(imported);
	if ("code" in total) return total;

	const unavailable =
		snapshotCompleteness === "partial"
			? "partial-window"
			: missingPriorCharges
				? "prior-charges-missing"
				: imported.length === 0
					? "no-bill"
					: undefined;
	const quoteComparison = compareBilledQuote(
		total,
		input.quotedIncrementalBilled,
		unavailable,
		thresholdBps,
		minorDigits,
	);
	variances.push(...varianceFacts(quoteComparison, imported));

	const snapshotBody: JsonValue = {
		schema: "hobo.pricing.billing-sync.snapshot/v1",
		syncAt: input.syncAt,
		completeness: snapshotCompleteness,
		period: { start: input.periodStart, end: input.periodEnd },
		importedIds: imported.map((charge) => charge.id).sort(),
		variances,
		quoteComparison,
	};
	const snapshotHash = stableHash(snapshotBody);
	const reconciliationPayload: JsonValue = {
		eventId: input.eventId,
		occurredAt: input.syncAt,
		reservationId: input.reservationId,
		actualChargeIds: imported.map((charge) => charge.id).sort(),
	};
	const reconciliationHash = stableHash(reconciliationPayload);

	const reconciliation = create(ReconciliationRecordedSchema, {
		eventId: input.eventId,
		occurredAt: input.syncAt,
		reservationId: input.reservationId,
		actualCharges: [...imported],
		reconciliationHash,
	});

	return {
		snapshot: {
			schema: "hobo.pricing.billing-sync.snapshot/v1",
			syncAt: input.syncAt,
			snapshotHash,
			completeness: snapshotCompleteness,
			period: { start: input.periodStart, end: input.periodEnd },
			imported,
			variances,
			quoteComparison,
			reconciliationHash,
			eventId: input.eventId,
			reservationId: input.reservationId,
		},
		reconciliation,
	};
}

export function fixtureProviderPort(
	rows: readonly FocusBillingRow[],
): ProviderBillingPort {
	return {
		async fetchFocusRows() {
			return rows;
		},
	};
}
