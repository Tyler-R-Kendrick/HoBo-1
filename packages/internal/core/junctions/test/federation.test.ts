import { describe, expect, it } from "vitest";

import {
	type AcceptTrust,
	acceptFederatedTrust,
	deriveConnectivityPlan,
	deriveFederationPlan,
	junction,
	planForYard,
} from "../src/index.js";
import { makeYard } from "./helpers.js";

type WitnessedTrust = Readonly<{ authority: string; sequence: number }>;
type PinnedTrust = Readonly<{ authority: string; sequence: number }>;

let issued = 0;

function trustOf(): WitnessedTrust {
	issued += 1;
	return { authority: `authority-${issued}`, sequence: 1 };
}

const acceptBySequence: AcceptTrust<WitnessedTrust, PinnedTrust> = (
	pinned,
	next,
) => {
	if (pinned !== undefined && next.authority !== pinned.authority)
		return {
			ok: false,
			error: { code: "proof-invalid", message: "another authority" },
		};
	if (pinned !== undefined && next.sequence <= pinned.sequence)
		return {
			ok: false,
			error: { code: "proof-invalid", message: "sequence not above pinned" },
		};
	return { ok: true, value: { ...next } };
};

describe("deriveFederationPlan()", () => {
	const definition = junction("fed", {
		yards: [makeYard("a", "aws"), makeYard("b", "azure"), makeYard("c", "gcp")],
	});

	it("exchanges each member Yard's fleet trust record with every other member", () => {
		const trust = { a: trustOf(), b: trustOf() };
		const plan = deriveFederationPlan(definition, trust);

		expect(plan.trustExchanges).toHaveLength(6);
		expect(plan.trustExchanges).toContainEqual({
			kind: "trust-anchor-exchange",
			fromYard: "a",
			toYard: "b",
			trust: trust.a,
		});
		expect(
			plan.trustExchanges.every((entry) => entry.fromYard !== entry.toYard),
		).toBe(true);
		expect(
			plan.trustExchanges
				.filter((entry) => entry.fromYard === "b")
				.every((entry) => entry.trust === trust.b),
		).toBe(true);
	});

	it("leaves a Yard's exchanges without trust until it publishes a trust record", () => {
		const plan = deriveFederationPlan(definition);

		expect(plan.trustExchanges).toHaveLength(6);
		expect(plan.trustExchanges.every((entry) => entry.trust === null)).toBe(
			true,
		);
		expect(plan.trustExchanges[0]).not.toHaveProperty("anchorRef");
	});

	it("distributes one signed policy pack per member", () => {
		const plan = deriveFederationPlan(definition);

		expect(plan.policyPacks).toEqual(
			["a", "b", "c"].map((toYard) => ({
				kind: "policy-pack-distribution",
				toYard,
				packRef: "policy-pack://fed/default",
				signed: true,
			})),
		);
	});

	it("distributes signed registry bundles between every ordered member pair", () => {
		const plan = deriveFederationPlan(definition);

		expect(plan.registryBundles).toHaveLength(6);
		expect(
			plan.registryBundles.every(
				(entry) => entry.signed === true && entry.fromYard !== entry.toYard,
			),
		).toBe(true);
		expect(plan.registryBundles).toContainEqual({
			kind: "registry-bundle-distribution",
			fromYard: "c",
			toYard: "a",
			bundleRef: "registry-bundle://c/fed",
			signed: true,
		});
	});

	it("carries the trust records through the connectivity plan and each Yard's half", () => {
		const trust = { a: trustOf() };
		const plan = deriveConnectivityPlan(definition, { trust });
		const half = planForYard(plan, "b");
		const fromA = half.trustExchanges.find((entry) => entry.fromYard === "a");

		expect(fromA?.trust).toBe(trust.a);
	});
});

describe("acceptFederatedTrust()", () => {
	const definition = junction("fed", {
		yards: [makeYard("a", "aws"), makeYard("b", "azure")],
	});

	function exchangeFromA(trust: WitnessedTrust) {
		const plan = deriveFederationPlan(definition, { a: trust });
		const exchange = plan.trustExchanges.find(
			(entry) => entry.fromYard === "a",
		);
		if (exchange === undefined) throw new Error("no exchange from a");
		return exchange;
	}

	it("pins a peer Yard's trust record through the injected rule on first sight", () => {
		const trust = trustOf();
		const seen: Array<[PinnedTrust | undefined, WitnessedTrust]> = [];

		const accepted = acceptFederatedTrust(
			exchangeFromA(trust),
			undefined,
			(pinned: PinnedTrust | undefined, next: WitnessedTrust) => {
				seen.push([pinned, next]);
				return acceptBySequence(pinned, next);
			},
		);

		expect(seen).toEqual([[undefined, trust]]);
		expect(accepted).toEqual({ ok: true, value: trust });
	});

	it("refuses an exchange whose Yard has not published a trust record without consulting the rule", () => {
		const plan = deriveFederationPlan<WitnessedTrust>(definition);
		const exchange = plan.trustExchanges[0];
		if (exchange === undefined) throw new Error("no exchange");

		const refused = acceptFederatedTrust(exchange, undefined, () => {
			throw new Error("rule consulted without a trust record");
		});

		expect(refused).toMatchObject({
			ok: false,
			error: { code: "invalid-request", detail: { check: "trust" } },
		});
	});

	it("returns the injected rule's refusal for a record that does not follow the pinned one", () => {
		const exchange = exchangeFromA(trustOf());
		const pinned = acceptFederatedTrust(exchange, undefined, acceptBySequence);
		if (!pinned.ok) throw new Error("first sight refused");

		const again = acceptFederatedTrust(
			exchange,
			pinned.value,
			acceptBySequence,
		);

		expect(again).toMatchObject({
			ok: false,
			error: { code: "proof-invalid" },
		});
	});
});
