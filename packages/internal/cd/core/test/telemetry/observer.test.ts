import { parseEventEnvelope } from "@hobo/core";
import { expect, it } from "vitest";
import { createReleaseObserver } from "../../src/telemetry/observer.js";
import { createReleaseWatch } from "../../src/telemetry/watch.js";
import { createClock, createJournal } from "../journal.js";

const prior = {
	version: "1",
	revision: "old",
	promotionId: "p1",
	ciRun: "1",
	commit: "a".repeat(40),
	digest: `sha256:${"b".repeat(64)}`,
};
const target = {
	tenant: "one",
	service: "cart",
	environment: "production",
	project: "shipping",
	deployment: {
		stationId: "s",
		yardId: "y",
		campId: "c",
		provider: "aws",
		region: "east",
		baseline: prior,
		candidate: {
			...prior,
			revision: "new",
			promotionId: "p2",
			digest: `sha256:${"c".repeat(64)}`,
		},
	},
};
const policy = {
	limit: 0.1,
	subject: "sre",
	cwd: "/work",
	severity: "ticket",
	maintenance: () => false,
	notify: async () => {},
} as const;
const request = {
	tenant: "one",
	subject: "sre",
	cwd: "/work",
	camp: "c",
	after: 0,
	limit: 25,
	signal: new AbortController().signal,
};
function watches() {
	return [
		createReleaseWatch(
			{ ...target, layer: "application", metric: "errors" },
			policy,
		),
		createReleaseWatch(
			{ ...target, layer: "infrastructure", metric: "health" },
			{ ...policy, limit: 0.95 },
		),
		createReleaseWatch(
			{ ...target, layer: "control", metric: "reconciliation" },
			policy,
		),
	] as const;
}

it("replays a release, separates ambiguous pressure, and requests recovery verification once after sustained clean evidence", async () => {
	const sources = watches();
	const queue = new Map<string, string>();
	const observer = () =>
		createReleaseObserver(...sources, async (event) => {
			queue.set(event.key, `${event.transition}-${event.signal}`);
		});
	for (let minute = 1; minute <= 20; minute++) {
		const atMs = minute * 60000;
		const ctx = { tenant: "one", now: () => atMs };
		for (const source of sources) {
			const sample = {
				atMs,
				attributes: {},
				traffic: 100,
				unit: source.layer === "control" ? "s" : "1",
				value: source.layer === "infrastructure" ? 1 : 0,
			};
			await source.baseline(sample, ctx);
			const failed =
				(source.layer === "application" && minute >= 6 && minute <= 10) ||
				(source.layer === "infrastructure" && minute >= 8 && minute <= 10);
			await source.candidate(
				{ ...sample, value: failed ? 1 - sample.value : sample.value },
				ctx,
			);
			if (minute >= 5) await source.evaluate(ctx);
		}
	}
	const worker = observer();
	const release = await worker.releases({ ...request, limit: 1 });
	expect(release.more).toBe(true);
	expect(release.rows[0]?.state).toBe("healthy");
	const changes = await worker.incidents(request);
	expect(changes.rows.map((row) => row.state)).toEqual([
		"unhealthy",
		"unhealthy",
		"healthy",
	]);
	expect(queue.size).toBe(0);
	const checkpoint = await worker.dispatch(request);
	await observer().dispatch(request);
	expect([...queue.values()]).toEqual([
		"investigate-application",
		"escalate-mixed",
		"verify-recovery-mixed",
	]);
	expect(
		(await observer().dispatch({ ...request, after: checkpoint.after }))
			.delivered,
	).toBe(0);
	await expect(
		worker.incidents({ ...request, tenant: "other" }),
	).rejects.toThrow();
	await expect(
		worker.releases({ ...request, signal: AbortSignal.abort() }),
	).rejects.toThrow();
	const other = createReleaseWatch(
		{ ...target, environment: "stage", layer: "application", metric: "errors" },
		policy,
	);
	expect(() =>
		createReleaseObserver(other, sources[1], sources[2], async () => {}),
	).toThrow("Incompatible");
});

it("resumes an incident across worker replacement, lost acknowledgements and history eviction", async () => {
	const sources = watches();
	const events: string[] = [];
	const store = createJournal(createClock(), "reconcile");
	const commit = store.commit;
	let lost = true;
	store.commit = async (input) => {
		const result = await commit(input);
		for (const event of result.appended) parseEventEnvelope(event);
		const effects = (input.effects ?? []).map((effect) => {
			if (effect.kind !== "queue") throw Error("unexpected destination");
			events.push(JSON.stringify(effect.body));
			return {
				kind: effect.kind,
				id: String(events.length),
				idempotencyKey: effect.idempotencyKey,
				deduped: false,
			};
		});
		if (lost) {
			lost = false;
			throw Error("ack lost");
		}
		return { ...result, effects };
	};
	const worker = () =>
		createReleaseObserver(...sources, {
			store,
			actor: { kind: "service", id: "operator" },
			queueName: "sre",
		});
	for (let minute = 1; minute <= 82; minute++) {
		const atMs = minute * 60000;
		const clock = { tenant: "one", now: () => atMs };
		for (const source of sources) {
			if (minute >= 67 && minute <= 81) {
				const sample = {
					atMs,
					attributes: {},
					traffic: 100,
					unit: source.layer === "control" ? "s" : "1",
					value: source.layer === "infrastructure" ? 1 : 0,
				};
				await source.baseline(sample, clock);
				await source.candidate(sample, clock);
			}
			await source.evaluate(clock);
		}
		if (minute === 1) {
			await expect(worker().dispatch(request)).rejects.toThrow("ack lost");
			expect(await worker().dispatch(request)).toEqual({
				after: 2,
				delivered: 0,
			});
			await expect(worker().dispatch({ ...request, after: 4 })).rejects.toThrow(
				"skip",
			);
		}
		if (minute === 55 || minute === 66)
			expect((await worker().dispatch(request)).delivered).toBe(0);
	}
	expect(await worker().dispatch({ ...request, limit: 1 })).toEqual({
		after: 76,
		delivered: 1,
	});
	expect(await worker().dispatch(request)).toEqual({ after: 83, delivered: 1 });
	expect((await worker().dispatch(request)).delivered).toBe(0);
	const transitions = events.map((body) => JSON.parse(body));
	expect(transitions.map((event) => event.transition)).toEqual([
		"escalate",
		"verify-recovery",
		"escalate",
	]);
	expect(transitions[0].incident).toBe(transitions[1].incident);
	expect(transitions[0].incident).not.toBe(transitions[2].incident);
	expect(await worker().incidents(request)).toBeDefined();
	await expect(
		worker().dispatch({ ...request, tenant: "other" }),
	).rejects.toThrow();
});
