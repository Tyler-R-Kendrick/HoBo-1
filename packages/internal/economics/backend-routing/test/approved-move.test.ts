import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJsonString } from "@hobo/core/json";
import { afterEach, describe, expect, it } from "vitest";
import {
	type MoveCandidate,
	type MoveSnapshot,
	moveAuthorization,
	openApprovedGateway,
	routeEndpointDigest,
} from "../src/index.js";

const teardown: (() => void)[] = [];
afterEach(() => {
	for (const close of teardown.splice(0).reverse()) close();
});

function setup(
	publicUrl = "https://checkout.example/",
	endpointFor = (id: string) => `https://${id}.example/`,
) {
	const temp = mkdtempSync(join(tmpdir(), "hobo-switch-"));
	teardown.push(() => rmSync(temp, { recursive: true, force: true }));
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const source: MoveCandidate = {
		id: "east",
		verified: true,
		healthy: true,
		estimatedMonthlyCostMicros: 100,
		remainingCreditsMicros: 30,
		creditExpiresAtMs: 100,
		observedAtMs: 70,
		validUntilMs: 200,
		endpointDigest: routeEndpointDigest(endpointFor("east")),
		quoteDigest: "a".repeat(64),
		evidenceDigest: "b".repeat(64),
		capabilities: ["static", "job"],
	};
	const destination: MoveCandidate = {
		...source,
		id: "west",
		estimatedMonthlyCostMicros: 80,
		remainingCreditsMicros: 0,
		endpointDigest: routeEndpointDigest(endpointFor("west")),
		capabilities: ["static"],
	};
	const snapshot: MoveSnapshot = {
		workload: "checkout",
		stateful: false,
		snapshotDigest: "c".repeat(64),
		policyDigest: "d".repeat(64),
		budgetCeilingMicros: 100,
		minimumSavingMicros: 10,
		holdMs: 20,
		maxAgeMs: 80,
		required: ["static"],
		offers: [source, destination],
	};
	let now = 100;
	function connect() {
		const gate = openApprovedGateway(join(temp, "gateway.db"), {
			workload: snapshot.workload,
			publicUrl,
			initialTarget: source.id,
			initialEndpointDigest: source.endpointDigest,
			initialSinceMs: 10,
			ownerPublicKey: publicKey,
			observe: () => snapshot,
			clock: () => now,
			endpointFor,
		});
		teardown.push(() => gate.close());
		return gate;
	}
	const gate = connect();
	function approve(proposal = gate.review(), expiresAtMs = 140) {
		if (!proposal.transition) throw new Error("Expected proposal");
		return {
			decisionDigest: proposal.decisionDigest,
			expiresAtMs,
			signature: sign(
				null,
				moveAuthorization(proposal.transition, expiresAtMs),
				privateKey,
			).toString("hex"),
		};
	}
	return {
		gate,
		connect,
		source,
		destination,
		snapshot,
		approve,
		setNow: (at: number) => {
			now = at;
		},
	};
}

async function serve(listener: RequestListener) {
	const server = createServer(listener);
	await new Promise<void>((accept, reject) =>
		server.once("error", reject).listen(0, "127.0.0.1", accept),
	);
	teardown.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	if (!address || isJsonString(address))
		throw new Error("No loopback listener");
	return `http://127.0.0.1:${address.port}/`;
}

describe("approved budget gateway", () => {
	it("uses expiry, current health, capability loss, hold and exact thresholds deterministically", () => {
		const { gate, source, destination, snapshot, setNow } = setup();
		setNow(99);
		expect(gate.review().status).toBe("stay");
		setNow(100);
		const proposal = gate.review();
		expect(proposal).toMatchObject({
			status: "approval-required",
			selected: "west",
			cause: "lower-estimate",
			alternatives: [
				{ id: "east", monthlyEstimateMicros: 100 },
				{ id: "west", lost: ["job"] },
			],
		});
		snapshot.offers.reverse();
		expect(gate.review()).toEqual(proposal);
		destination.estimatedMonthlyCostMicros = 91;
		expect(gate.review().status).toBe("minimum-saving");
		destination.estimatedMonthlyCostMicros = 90;
		expect(gate.review().selected).toBe("west");
		snapshot.budgetCeilingMicros = 95;
		expect(gate.review().cause).toBe("budget");
		snapshot.budgetCeilingMicros = 89;
		expect(gate.review().status).toBe("no-eligible-target");
		snapshot.budgetCeilingMicros = 100;
		source.healthy = false;
		expect(gate.review().cause).toBe("health");
		destination.capabilities = [];
		expect(gate.review().alternatives[1]?.missing).toEqual(["static"]);
		destination.capabilities = ["static"];
		setNow(150);
		expect(gate.review().status).toBe("incumbent-evidence-required");
		expect(gate.history()).toEqual([]);
	});
	it("checks every combination of nine safety and pricing conditions against the signed decision", () => {
		const { gate, approve, snapshot, destination, source } = setup();
		const initial = approve();
		for (let mask = 0; mask < 512; mask++) {
			const enabled = (bit: number) => (mask & bit) !== 0;
			snapshot.stateful = enabled(1);
			source.healthy = !enabled(2);
			destination.verified = !enabled(4);
			destination.validUntilMs = enabled(8) ? 100 : 200;
			snapshot.holdMs = enabled(16) ? 91 : 20;
			destination.capabilities = enabled(32) ? [] : ["static"];
			destination.healthy = !enabled(64);
			destination.estimatedMonthlyCostMicros = enabled(128) ? 95 : 80;
			snapshot.budgetCeilingMicros = enabled(256) ? 79 : 100;

			const canSwitch = mask === 0 || mask === 2 || mask === 130;
			expect(gate.review().selected, `case ${mask}`).toBe(
				canSwitch ? "west" : undefined,
			);
			if (mask !== 0)
				expect(() => gate.apply(initial), `case ${mask}`).toThrow("Fresh");
		}
		expect(gate.history()).toEqual([]);
	});
	it("rechecks expiry and credit boundaries after endpoint resolution", () => {
		let advance = () => {};
		const { gate, approve, destination, setNow } = setup(
			"https://shop.example/",
			(id) => {
				advance();
				return `https://${id}.example/`;
			},
		);
		const authorization = approve();
		advance = () => setNow(140);
		expect(() => gate.apply(authorization)).toThrow("Fresh");
		advance = () => {};
		setNow(100);
		destination.creditExpiresAtMs = 110;
		destination.remainingCreditsMicros = 8;
		const withCredit = approve();
		advance = () => setNow(110);
		expect(() => gate.apply(withCredit)).toThrow("Fresh");
		expect(gate.history()).toEqual([]);
	});
	it("rejects stale, changed or unauthorized decisions transactionally", () => {
		const { gate, approve, snapshot, destination, source, setNow } = setup();
		const approval = approve();
		for (const patch of [
			{ stateful: true },
			{ policyDigest: "a".repeat(64) },
			{ snapshotDigest: "b".repeat(64) },
			{ holdMs: 21 },
			{ budgetCeilingMicros: 101 },
		]) {
			const original = { ...snapshot };
			Object.assign(snapshot, patch);
			expect(() => gate.apply(approval)).toThrow("Fresh");
			Object.assign(snapshot, original);
		}
		for (const patch of [
			{ verified: false },
			{ observedAtMs: 10 },
			{ validUntilMs: 100 },
			{ estimatedMonthlyCostMicros: 81 },
			{ quoteDigest: "c".repeat(64) },
			{ evidenceDigest: "a".repeat(64) },
			{ healthy: false },
		]) {
			const original = { ...destination };
			Object.assign(destination, patch);
			expect(() => gate.apply(approval)).toThrow("Fresh");
			Object.assign(destination, original);
		}
		expect(() => gate.apply({ ...approval, expiresAtMs: 145 })).toThrow(
			"Fresh",
		);
		expect(() =>
			gate.apply({ ...approval, signature: "f".repeat(128) }),
		).toThrow("Fresh");
		setNow(140);
		expect(() => gate.apply(approval)).toThrow("Fresh");
		source.endpointDigest = "0".repeat(64);
		expect(() => gate.apply(approval)).toThrow("endpoint");
		expect(gate.history()).toEqual([]);
	});
	it("serves through one URL across a signed switch, replay, hold and approved undo", async () => {
		const east = await serve((_req, res) => res.end("east"));
		const west = await serve((_req, res) => res.end("west"));
		let active = () => east;
		const publicUrl = await serve(async (_req, res) =>
			res.end(await (await fetch(active())).text()),
		);
		const { gate, approve, connect, source, setNow } = setup(publicUrl, (id) =>
			id === "east" ? east : west,
		);
		active = gate.resolve;
		const other = connect();
		async function checkout() {
			return (await fetch(publicUrl)).text();
		}
		expect(await checkout()).toBe("east");
		const permit = approve();
		const event = gate.apply(permit);
		expect(event).toMatchObject({
			revision: 1,
			previous: "east",
			target: "west",
			cause: "lower-estimate",
			changedAtMs: 100,
			undoAction: "review-previous-target",
		});
		expect(other.history()).toEqual([event]);
		expect(() => other.apply(permit)).toThrow("Fresh");
		expect(await checkout()).toBe("west");
		source.estimatedMonthlyCostMicros = 5;
		setNow(119);
		expect(other.review().status).toBe("hold");
		setNow(120);
		const rollback = approve(other.review("undo"));
		expect(() => gate.apply(rollback)).toThrow("Fresh");
		expect(other.apply(rollback, "undo").cause).toBe("undo");
		expect(await checkout()).toBe("east");
		expect(gate.history()).toHaveLength(2);
		expect(JSON.stringify(gate.history())).not.toContain("127.0.0.1");
	});
});
