import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	type ComparisonRequest,
	parseComparisonRequest,
} from "@hobo/economics-calculator";
import { certifyComparison } from "../../calculator/model/verify-comparison.mts";
import {
	type Network,
	parseNetwork,
	quoteNetwork,
	route,
} from "../dist/index.js";
import { verify } from "./certify.mts";
import { networkRejection } from "./network-admission.mts";

function fraction(s: string) {
	ok(/^\d+(\.\d+)?$/.test(s));
	const [whole, part = ""] = s.split(".");
	ok(whole);
	const factor = 1000000n;
	const numerator = BigInt(whole + part) * factor;
	const scale = 10n ** BigInt(part.length);
	return { numerator, scale };
}
export function micros(s: string) {
	const { numerator, scale } = fraction(s);
	strictEqual(numerator % scale, 0n, "fractional micro");
	return numerator / scale;
}
export function certifyPrices(
	input: { network: Network; pricing: ComparisonRequest },
	currency: string,
) {
	let network: Network;
	let request: ComparisonRequest;
	try {
		network = structuredClone(parseNetwork(input.network));
		request = parseComparisonRequest(input.pricing);
	} catch (error) {
		if (
			!(error instanceof TypeError) ||
			error.name !== "CueConstraintError" ||
			!("definition" in error)
		)
			throw error;
		return {
			pricing: 0,
			rejection: {
				name: error.name,
				definition: error.definition,
				message: error.message,
			},
		};
	}
	const invalid = (message: string) =>
		({ pricing: 0, rejection: { name: "RangeError", message } }) as const;
	if (
		request.at !== network.now ||
		request.offers.some((o) => o.currency !== currency)
	)
		return invalid("inconsistent quote time or currency");
	if (request.budget !== undefined) {
		const { numerator, scale } = fraction(request.budget);
		if (numerator !== BigInt(network.budgetMicros) * scale)
			return invalid("inconsistent budget");
	}
	if (request.offers.length !== network.resources.length)
		return invalid("price every reservation");
	const certificate = certifyComparison(request);
	const pricing = certificate.checks;
	const reject = (message: string) => {
		const rejection = { name: "RangeError", message };
		throws(() => quoteNetwork(input.network, request), rejection);
		return { pricing, rejection };
	};
	if ("rejection" in certificate) return reject(certificate.rejection.reason);
	const charges = new Map<string, string>();
	for (const price of certificate.report) {
		if (!network.resources.some((r) => r.id === price.id))
			return reject("unbound price");
		if (price.status !== "estimated")
			return reject(`uncertified price: ${price.status}`);
		strictEqual(price.currency, currency);
		const precision = "fixed price requires exact nonnegative micros";
		if (price.cash.startsWith("-")) return reject(precision);
		const { numerator, scale } = fraction(price.cash);
		if (numerator % scale !== 0n) return reject(precision);
		charges.set(price.id, String(numerator / scale));
	}
	for (const [index, resource] of network.resources.entries()) {
		const cash = charges.get(resource.id);
		ok(cash);
		if (cash.length > 40) {
			const rejection = {
				name: "CueConstraintError",
				definition: "Network",
				message: new RegExp(`^#Network: /resources/${index}/fixedMicros `),
			};
			throws(() => quoteNetwork(input.network, request), rejection);
			return { pricing, rejection };
		}
		resource.fixedMicros = cash;
	}
	deepStrictEqual(quoteNetwork(input.network, request), network);
	return { network, pricing };
}
export function certifyNetwork(
	input: Parameters<typeof certifyPrices>[0],
	currency: string,
) {
	const priced = certifyPrices(input, currency);
	if ("rejection" in priced) return priced;
	const rejection = networkRejection(priced.network);
	return rejection ? { pricing: priced.pricing, rejection } : priced;
}
export function verifyPrices(
	input: { network: Network; pricing: ComparisonRequest },
	currency: string,
) {
	const result = certifyPrices(input, currency);
	ok("network" in result && result.network !== undefined);
	return { network: result.network, pricing: result.pricing };
}
if (import.meta.main) {
	const [file, currency] = process.argv.slice(2);
	ok(file && currency);
	const result = certifyNetwork(
		JSON.parse(readFileSync(file, "utf8")),
		currency,
	);
	if ("rejection" in result) {
		console.log(result);
		process.exitCode = 1;
	} else {
		const { network, pricing } = result;
		const decision = route(network);
		console.log(
			JSON.stringify({
				pricing,
				routing: verify(network, decision),
				status: decision.status,
				decision,
			}),
		);
	}
}
