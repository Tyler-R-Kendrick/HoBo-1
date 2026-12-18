import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assessMove, rehearseMove } from "../src/recovery/rehearsal.js";
import { receiptStore } from "./support/receipt-store.js";

it("rehearses a priced copy without fencing or modifying the original and invalidates drift", async ({
	onTestFinished,
}) => {
	const { home, input, verify, capture, db, insert } = receiptStore();
	onTestFinished(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	const plan = assessMove(input);
	expect(plan.blockers).toEqual([]);
	expect(plan.actions.map((row) => row.action)).toEqual([
		"copy",
		"copy",
		"reuse",
		"recreate",
		"recreate",
	]);
	expect(plan.cost).toEqual({ egress: 1, overlap: 300, total: 301 });
	expect(
		assessMove({ ...input, resources: [...input.resources].reverse() }),
	).toEqual(plan);
	const unpriced = assessMove({
		...input,
		source: "unknown",
		egressMicrosPerGB: null,
	});
	expect(unpriced.cost.total).toBeNull();
	expect(unpriced.blockers).not.toHaveLength(0);
	const incompatible = assessMove({
		...input,
		source: "other",
		supportedSchemas: ["v2"],
	});
	expect(incompatible.actions[0].action).toBe("blocked");
	const execute = (request: typeof input) =>
		rehearseMove(
			request,
			plan.digest,
			async () => capture(),
			join(home, "isolated"),
			{ verify, now: () => Math.floor(performance.now()) },
		);
	const result = await execute(input);
	expect(result.withinFreeze).toBe(true);
	expect(result.downtime.upperMs - result.elapsedMs).toBe(400);
	for (const delta of [
		{ applicationDigest: "a".repeat(64) },
		{ budgetMicros: 599 },
		{ snapshotDigest: "b".repeat(64) },
		{ routeDigest: "c".repeat(64) },
		{ sourceSchema: "v2" },
	]) {
		await expect(execute({ ...input, ...delta })).rejects.toThrow("approve");
	}
	insert(2);
	await expect(execute(input)).rejects.toThrow("changed");
	expect(db.prepare("SELECT id FROM receipt ORDER BY id").all()).toEqual([
		{ id: 1 },
		{ id: 2 },
	]);
});
