import type {
	MarketSample,
	MarketScenario,
	Measurement,
	Valuation,
} from "./_generated/cue/data_models/types.js";
import {
	addDecimal as add,
	compareDecimal as cmp,
	type Decimal,
	decimalFromBigInt,
	maxDecimal,
	multiplyDecimal as mul,
	roundDecimalToMultiple,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { recent } from "./kernel.js";
import { amount } from "./rates.js";

const COEFFICIENT_LIMIT = 10n ** 1024n;

export function bounded(value: Decimal) {
	if (
		value.scale > 512 ||
		value.coefficient <= -COEFFICIENT_LIMIT ||
		value.coefficient >= COEFFICIENT_LIMIT
	)
		throw new RangeError("commercial arithmetic precision exceeded");
	return value;
}

export function quantize(value: Decimal, spec: Measurement | Valuation) {
	if (spec.multiple === undefined) {
		if (spec.rounding !== undefined)
			throw new RangeError("rounding requires a multiple");
		return bounded(value);
	}
	const result = roundDecimalToMultiple(
		value,
		amount(spec.multiple),
		spec.rounding ?? "ceil",
	);
	if (!result) throw new RangeError("invalid rounding multiple");
	return bounded(result);
}

function* ordered(
	runs: Decimal[][],
	lo: number,
	hi: number,
): Generator<Decimal, void> {
	if (lo === hi) return;
	if (hi - lo === 1) {
		yield* runs[lo] ?? [];
		return;
	}
	const mid = Math.floor((lo + hi) / 2);
	const left = ordered(runs, lo, mid);
	const right = ordered(runs, mid, hi);
	let a = left.next();
	let b = right.next();
	while (!a.done || !b.done) {
		if (b.done || (!a.done && cmp(a.value, b.value) <= 0)) {
			if (a.done) break;
			yield a.value;
			a = left.next();
		} else {
			yield b.value;
			b = right.next();
		}
	}
}

function percentile(runs: Decimal[][], index: bigint) {
	for (const run of runs) run.sort(cmp);
	for (const value of ordered(runs, 0, runs.length)) {
		if (index === 0n) return value;
		index--;
	}
	return undefined;
}

type Batch = { at: number; samples: MarketSample[] };

function measure(spec: Measurement, batches: Batch[]) {
	const p = spec.percentileBps;
	if ((p !== undefined) !== (spec.aggregation === "percentile"))
		throw new RangeError(
			"percentile requires a rank and only applies to percentile meters",
		);
	let size = 0n;
	const values = batches.map(({ samples }) => {
		size += BigInt(samples.length);
		return samples.map((s) =>
			quantize(mul(amount(s.value), amount(s.multiplier ?? "1")), spec),
		);
	});
	switch (spec.aggregation) {
		case "count":
			return decimalFromBigInt(size);
		case "unique": {
			const keys = new Set<string>();
			let count = 0n;
			for (const { samples } of batches) {
				for (const s of samples) {
					if (s.key === undefined)
						throw new RangeError("missing identity for unique meter");
					if (!keys.has(s.key)) {
						keys.add(s.key);
						count++;
					}
				}
			}
			return decimalFromBigInt(count);
		}
		case "peak":
			return values.reduce((acc, run) => run.reduce(maxDecimal, acc), zero);
		case "sum":
			return values.reduce((acc, run) => run.reduce(add, acc), zero);
		case "latest": {
			const result = values.at(-1)?.at(-1);
			if (!result)
				throw new RangeError("missing market observation", {
					cause: spec.source,
				});
			return result;
		}
		case "percentile": {
			const result = percentile(
				values,
				(BigInt(p ?? 0) * size + 9999n) / 10000n - 1n,
			);
			if (!result) throw new RangeError("empty percentile sample");
			return result;
		}
	}
}
export function observations(scenario: MarketScenario, meters: Measurement[]) {
	const history = new Map<string, Batch[]>();
	let last = -1;
	return scenario.frames.map((frame) => {
		if (frame.at <= last)
			throw new RangeError("frames must be strictly chronological");
		last = frame.at;
		for (const sample of frame.samples ?? []) {
			const observations = history.get(sample.name) ?? [];
			let batch = observations.at(-1);
			if (!batch || batch.at !== frame.at) {
				batch = { at: frame.at, samples: [] };
				observations.push(batch);
			}
			batch.samples.push(sample);
			history.set(sample.name, observations);
		}
		const measured = new Map<string, Decimal>();
		for (const meter of meters) {
			const span = BigInt(meter.seconds ?? 1);
			const events = history.get(meter.source) ?? [];
			let start = events.length;
			while (start > 0) {
				const event = events[start - 1];
				if (!event || !recent(BigInt(event.at), BigInt(frame.at), span)) break;
				start--;
			}
			measured.set(meter.id, measure(meter, events.slice(start)));
		}
		return { at: frame.at, signal: frame.signal ?? null, measured };
	});
}
