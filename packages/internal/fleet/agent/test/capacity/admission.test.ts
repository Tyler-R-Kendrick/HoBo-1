import { Refusal } from "@hobo/fleet-core";
import { expect, it } from "vitest";
import { createWorkerAdmission } from "../../src/capacity/admission.js";

it("bounds per-tenant admission, rotates eligible tenants and sheds expired work before provider calls", () => {
	const queue = createWorkerAdmission({ perTenant: 2, total: 4 });
	expect(queue.offer("a", "one", 0, 10)).toBe("queued");
	expect(queue.offer("a", "one", 0, 10)).toBe("duplicate");
	expect(queue.offer("a", "two", 0, 20)).toBe("queued");
	expect(queue.offer("a", "three", 0, 20)).toBe("saturated");
	expect(queue.offer("b", "one", 0, 20)).toBe("queued");
	expect(
		queue.next(2, Refusal.PRESSURE, () => {
			throw new Error("must not run");
		}).selected,
	).toBeUndefined();
	expect(queue.next(3, Refusal.NONE, () => true).selected?.tenant).toBe("a");
	expect(queue.next(4, Refusal.NONE, () => true).selected?.tenant).toBe("b");
	expect(queue.next(20, Refusal.NONE, () => true).expired).toHaveLength(1);
	expect(queue.depth()).toBe(0);
});

it.each([1, 2])(
	"replays seeded traffic at %ix including a throttled provider and a store interruption",
	(load) => {
		const queue = createWorkerAdmission({ perTenant: 32, total: 80 });
		let seed = 149;
		let now = 0;
		let rejected = 0;
		const waits: number[] = [];
		const responses: number[] = [];
		const alerts: number[] = [];
		let submitted = 0;
		function consume() {
			const { selected, expired } = queue.next(
				now,
				now >= 400 && now < 420 ? Refusal.STORAGE : Refusal.NONE,
				(ticket) => ticket.tenant !== "batch" || now >= 200,
			);
			expect(expired).toHaveLength(0);
			if (!selected) return;
			const wait = now - selected.queuedAt;
			const provider = selected.tenant === "alerts" ? 3 : 10;
			if (selected.tenant === "alerts") alerts.push(wait);
			waits.push(wait);
			responses.push(wait + provider);
		}
		for (; now < 1000; now++) {
			seed = (1664525 * seed + 1013904223) >>> 0;
			for (let j = 0; j < load; j++) {
				const tenant =
					now % 10 === 0 && j === 0
						? "alerts"
						: seed % 5 === 0
							? "batch"
							: "reviews";
				if (
					queue.offer(tenant, String(submitted++), now, now + 400) ===
					"saturated"
				)
					rejected++;
			}
			consume();
		}
		while (queue.depth() && now < 1400) {
			consume();
			now++;
		}
		expect(queue.depth()).toBe(0);
		expect(waits.length + rejected).toBe(submitted);
		expect(alerts).toHaveLength(100);
		expect(Math.max(...alerts)).toBeLessThan(30);
		const pct = (v: number[], p: number) =>
			v.sort((a, b) => a - b)[Math.ceil(p * v.length) - 1];
		expect({
			load,
			accepted: waits.length,
			rejected,
			wait95: pct(waits, 0.95),
			wait99: pct(waits, 0.99),
			response99: pct(responses, 0.99),
		}).toEqual(
			load === 1
				? {
						load: 1,
						accepted: 978,
						rejected: 22,
						wait95: 74,
						wait99: 146,
						response99: 156,
					}
				: {
						load: 2,
						accepted: 1017,
						rejected: 983,
						wait95: 92,
						wait99: 189,
						response99: 199,
					},
		);
	},
);
