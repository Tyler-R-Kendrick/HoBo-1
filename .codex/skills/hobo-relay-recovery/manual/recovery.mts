import { accountKey, appKeys, controlKey } from "../scripts/managed.mts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { broker, form } from "../scripts/forms.mts";
import { Fault, type Observation, observe } from "../scripts/observe.mts";
import {
	journal,
	type Mode,
	type Result,
	recovery,
} from "../scripts/recover.mts";

const revision = "9".repeat(40),
	previous = "0".repeat(40);
const missing = ["HOBO_CI_GITHUB_APP_ID"];
const remote = (ready = false, commit = previous): Observation => ({
	ready,
	commit,
	missing: ready ? [] : missing,
	invalid: [],
	writer: false,
	verifiedAt: 100,
});
const result = (
	status: Result["status"],
	session = true,
	code = "CHECK",
): Result => ({ status, session, code, missing: [], invalid: [] });
const gap = () => ({
	...result("blocked", true, "HOBO_CI_RELAY_CONFIG_INCOMPLETE"),
	missing,
});
test("verify the actual readiness contract and reject contradictory reports", async () => {
	const fake =
		(body: object, status: number): typeof fetch =>
		async (url) =>
			String(url).endsWith("/healthz")
				? Response.json({ ok: true, commit: revision })
				: String(url).endsWith("/readyz")
					? Response.json(body, { status })
					: new Response(null, { status: 403 });
	const signal = AbortSignal.timeout(20000);
	assert(
		(
			await observe(
				signal,
				fake(
					{
						ready: true,
						configService: true,
						cache: true,
						workers: "ready",
						executionHost: true,
					},
					200,
				),
			)
		).ready,
	);
	assert.equal(
		(
			await observe(
				signal,
				fake(
					{ ready: false, state: "not-configured", missing, invalid: [] },
					503,
				),
			)
		).writer,
		null,
	);
	await fc.assert(
		fc.asyncProperty(fc.jsonValue(), async (value) => {
			await assert.rejects(
				observe(signal, fake({ ready: true, missing: [value] }, 200)),
				Fault,
			);
		}),
		{ numRuns: 500, seed: 1513 },
	);
	for (const [report, code] of [
		[{ ready: true }, 503],
		[{ ready: false, state: "not-configured", missing, invalid: missing }, 503],
		[{ ready: false }, 200],
	] as const)
		await assert.rejects(observe(signal, fake(report, code)), Fault);
});
test("every ten-entry mask and failed post-repair preflight blocks dispatch", async () => {
	await using folder = await mkdtempDisposable(join(tmpdir(), "proof-"));
	const log = journal(join(folder.path, "write"));
	for (let mask = 1; mask < 1024; mask++) {
		const fields = Array.from({ length: 10 }, (_, i) => "field" + i).filter(
			(_, i) => mask & (1 << i),
		);
		for (const key of ["missing", "invalid"]) {
			let reads = 0;
			const calls: Mode[] = [];
			const t = recovery({
				revision,
				log,
				inspect: async () => remote(),
				run: async (mode, _, begin) => {
					calls.push(mode);
					if (mode === "repair") {
						begin();
						return result("repaired");
					}
					return reads++ ? { ...result("ready"), [key]: fields } : gap();
				},
			});
			await t.check();
			assert.deepEqual(calls, ["probe", "repair", "probe"]);
			assert.equal(t.view().phase, "waiting");
			t.close();
		}
	}
});
test("simultaneous wakeups coalesce, a receipt survives restart and pins the release", async () => {
	await using folder = await mkdtempDisposable(join(tmpdir(), "receipt-"));
	const log = journal(join(folder.path, "write"));
	const calls: Mode[] = [];
	let live = remote(),
		repaired = false;
	const start = () =>
		recovery({
			revision,
			log,
			inspect: async () => live,
			run: async (mode, _, begin) => {
				calls.push(mode);
				if (mode === "probe") return repaired ? result("ready") : gap();
				begin();
				if (mode === "repair") {
					repaired = true;
					return result("repaired");
				}
				begin();
				return result("deployed");
			},
		});
	const t = start();
	await Promise.all(Array.from({ length: 65 }, () => t.check(true)));
	assert.equal(t.view().phase, "verifying");
	t.close();
	const resumed = start();
	live = remote(true);
	await resumed.check();
	assert.equal(resumed.view().phase, "verifying");
	live = remote(true, revision);
	await resumed.check(true);
	assert.equal(resumed.view().phase, "ready");
	assert.deepEqual(calls, ["probe", "repair", "probe", "deploy"]);
	resumed.close();
});
test("lost responses, torn records and denied repair cannot replay a write", async () => {
	await using folder = await mkdtempDisposable(join(tmpdir(), "lost-"));
	for (const mode of ["repair", "deploy", "torn", "decline"]) {
		const file = join(folder.path, mode);
		if (mode === "torn") writeFileSync(file, "");
		let calls = 0,
			time = 0;
		const start = () =>
			recovery({
				revision,
				now: () => time,
				log: journal(file),
				inspect: async () => remote(),
				run: async (op, _, begin) => {
					if (op === "probe")
						return mode === "repair" ? gap() : result("ready");
					calls++;
					if (mode === "decline")
						return result("blocked", true, "HOBO_OWNER_CONSENT_DECLINED");
					begin();
					throw new Error("connection lost");
				},
			});
		const t = start();
		await t.check();
		time += 100000;
		await t.check();
		if (mode !== "decline") {
			t.close();
			const next = start();
			await next.check(true);
			assert.equal(next.view().phase, "reconcile");
			next.close();
		}
		assert.equal(calls, mode === "torn" ? 0 : 1);
		t.close();
	}
});
test("bounded retries, restored service, no session, no mutation", async () => {
	let offline = true,
		time = 0;
	const t = recovery({
		revision,
		now: () => time,
		log: journal("/unused-for-read"),
		inspect: async () => {
			if (offline) throw new Fault("RELAY_UNAVAILABLE");
			return remote();
		},
		run: async (op) => {
			assert.equal(op, "probe");
			return result("blocked", false);
		},
	});
	for (let i = 0; i < 11; i++) {
		await t.check();
		assert.equal(t.view().next - time, Math.min(3000 * 2 ** i, 120000));
		await t.check();
		assert.equal(t.view().checks, i + 1);
		time = t.view().next;
	}
	offline = false;
	await t.check(true);
	assert.equal(t.view().phase, "waiting");
	t.close();
});
test("only the setup schema can open the private form, expiry cancels", async () => {
	const schema = (key: string) => ({
		mode: "form",
		requestedSchema: {
			type: "object",
			properties: { [key]: { type: "string" } },
			required: [key],
		},
	});
	for (const key of [
		"writerClientSecret",
		"username",
		"password",
		"__proto__",
		"approved",
		"INFISICAL_TOKEN",
		accountKey,
		...appKeys,
		controlKey,
	])
		assert.equal(form(schema(key)), undefined);
	let clock = 0;
	const b = broker(revision, new AbortController().signal, () => clock);
	const waiting = b.request(
		"elicitation/create",
		schema("HOBO_CI_CONFIG_JSON"),
	);
	assert(b.state(true)?.code);
	assert(!b.state(false)?.code);
	clock += 600001;
	b.tick();
	assert.deepEqual(await waiting, { action: "cancel" });
	assert(!b.state(true));
	b.close();
});
