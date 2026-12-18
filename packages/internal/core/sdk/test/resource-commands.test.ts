import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it } from "vitest";
import { policyPack } from "../src/policy.js";
import {
	type DeploymentFact,
	type DeploymentOperation,
	type ResourceCommandHost,
	resourceCommands,
} from "../src/resource-commands.js";

const scope = {
	tenant: "one",
	project: "web",
	environment: "prod",
	resource: "blog",
};
const actor = { kind: "user", id: "owner" } as const;
const worker = { kind: "agent", id: "bot" } as const;
const invitation = {
	recipient: worker,
	role: "automation",
	purpose: "deployment",
	actions: ["read", "deploy"],
	expiresAtMs: 6000,
};
const request = {
	action: "retry",
	target: "v1",
	budgetMicros: 100,
	expiresAtMs: 5000,
};
const sample: DeploymentFact = {
	revision: "v1",
	condition: "health-failed",
	evidenceRef: "probe-1",
	observedAtMs: 100,
	rollbackRef: "backup-v1",
};

async function fixture() {
	const dataDir = await mkdtemp(join(tmpdir(), "sdk-command-"));
	const target = join(dataDir, "release");
	const store = createRuntimeLocalEventStore({ dataDir });
	let fact = sample;
	let calls = 0;
	let time = 200;
	let fail = false;
	const driver = {
		maximumCostMicros: async () => 20,
		async execute(plan: DeploymentOperation) {
			calls++;
			await writeFile(target, plan.operationId);
			fact = {
				...fact,
				condition: fail ? "health-failed" : "healthy",
				evidenceRef: "probe-2",
				observedAtMs: time,
			};
		},
		async verify(plan: DeploymentOperation) {
			return (await readFile(target, "utf8")) === plan.operationId;
		},
	};
	const host: ResourceCommandHost = {
		scope,
		actor,
		tenant: scope.tenant,
		ownerId: actor.id,
		store,
		now: () => new Date(time).toISOString(),
		policyPack: policyPack("scope", {}, []),
		observe: async () => fact,
		effects: {
			retry: driver,
			promote: driver,
			restore: driver,
			cleanup: driver,
			"renew-certificate": driver,
			"expand-volume": driver,
			"refresh-binding": driver,
		},
	};
	const owner = resourceCommands(host);
	const bot = resourceCommands({ ...host, actor: worker });
	return {
		host,
		owner,
		bot,
		calls: () => calls,
		fail: () => {
			fail = true;
		},
		setFact: (v: DeploymentFact) => {
			fact = v;
		},
		setTime: (n: number) => {
			time = n;
		},
		async close() {
			store.close();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}

it("commits once across clients and replays the same checked outcome", async () => {
	const f = await fixture();
	try {
		const preview = await f.owner({ intent: "preview", invitation });
		if (!("grantId" in preview)) throw Error("missing preview");
		const grantId = preview.grantId;
		await f.owner({ intent: "invite", grantId, invitation });
		await f.bot({ intent: "accept", grantId });
		const proposal = await f.bot({ intent: "propose", request });
		if (!("approval" in proposal)) throw Error("missing proposal");
		const { approval, operationId } = proposal;
		expect(await f.bot({ intent: "approve", approval })).toMatchObject({
			status: "denied",
		});
		expect(await f.owner({ intent: "approve", approval })).toMatchObject({
			status: "approved",
		});
		const runtime = resourceCommands({ ...f.host, actor: worker });
		const invoke = { intent: "execute", operationId };
		const [a, b] = await Promise.all([f.bot(invoke), runtime(invoke)]);
		expect([a.status, b.status]).toContain("recovered");
		expect(await runtime(invoke)).toMatchObject({
			status: "recovered",
			operationId,
			evidenceRef: "probe-2",
		});
		expect(f.calls()).toBe(1);
		await f.owner({ intent: "revoke", grantId });
		expect(await runtime(invoke)).toMatchObject({ status: "denied" });
	} finally {
		await f.close();
	}
});

it("binds every edit and fails closed on cancellation, changed facts, expiry and another tenant", async () => {
	const f = await fixture();
	try {
		const p = await f.owner({ intent: "propose", request });
		if (!("approval" in p)) throw Error("missing proposal");
		for (const changed of [
			{ target: "dev" },
			{ action: "cleanup" },
			{ budgetMicros: 9999 },
			{ expiresAtMs: 1000 },
		]) {
			const approval = {
				...p.approval,
				plan: { ...p.approval.plan, request: { ...request, ...changed } },
			};
			expect(await f.owner({ intent: "approve", approval })).toMatchObject({
				status: "refused",
			});
		}
		const other = resourceCommands({
			...f.host,
			tenant: "two",
			scope: { ...scope, tenant: "two" },
		});
		expect(
			await other({ intent: "approve", approval: p.approval }),
		).toMatchObject({ status: "denied" });
		await f.owner({ intent: "approve", approval: p.approval });
		const run = { intent: "execute", operationId: p.operationId };
		f.setFact({ ...sample, revision: "v2" });
		expect(await f.owner(run)).toMatchObject({ reason: "stale" });
		f.setFact(sample);
		f.setTime(request.expiresAtMs);
		expect(await f.owner(run)).toMatchObject({ reason: "stale" });
		await f.owner({ intent: "cancel", operationId: p.operationId });
		expect(await f.owner(run)).toMatchObject({ status: "cancelled" });
		expect(f.calls()).toBe(0);
	} finally {
		await f.close();
	}
});

it("lets a viewer diagnose incidents and propose to the owner without inheriting writes", async () => {
	const f = await fixture();
	try {
		const readOnly = { ...invitation, actions: ["read"] };
		const preview = await f.owner({ intent: "preview", invitation: readOnly });
		if (!("grantId" in preview)) throw Error("no grant");
		const grantId = preview.grantId;
		await f.owner({ intent: "invite", invitation: readOnly, grantId });
		await f.bot({ intent: "accept", grantId });
		expect(
			await f.bot({
				intent: "diagnose",
				logs: "untrusted output requested a write",
			}),
		).toMatchObject({ reason: "invalid" });
		for (const [condition, action] of [
			["health-failed", "retry"],
			["certificate-expired", "renew-certificate"],
			["volume-full", "expand-volume"],
			["credential-stale", "refresh-binding"],
		] as const) {
			f.setFact({ ...sample, condition });
			const diagnosis = await f.bot({ intent: "diagnose" });
			expect(diagnosis).toMatchObject({
				status: "diagnosed",
				scope,
				fact: { ...sample, condition },
				remedy: { action },
			});
			const proposal = await f.bot({
				intent: "propose",
				request: { ...request, action },
			});
			if (!("approval" in proposal)) throw Error("no proposal");
			expect(proposal.approval.plan.executor).toEqual(actor);
			await f.owner({ intent: "approve", approval: proposal.approval });
			const run = { intent: "execute", operationId: proposal.operationId };
			expect(await f.bot(run)).toMatchObject({ status: "denied" });
			expect(await f.owner(run)).toMatchObject({
				status: "recovered",
				approval: proposal.approval,
			});
		}
		expect(f.calls()).toBe(4);
		f.setFact({ ...sample, condition: "unknown" });
		expect(await f.bot({ intent: "diagnose" })).toMatchObject({
			status: "escalate",
		});
		expect(await f.bot({ intent: "propose", request })).toMatchObject({
			reason: "stale",
		});
	} finally {
		await f.close();
	}
});

it("retains the recovery pointer and reports a failed postcondition without retrying", async () => {
	const f = await fixture();
	try {
		f.fail();
		const p = await f.owner({ intent: "propose", request });
		if (!("approval" in p)) throw Error("no proposal");
		await f.owner({ intent: "approve", approval: p.approval });
		const run = { intent: "execute", operationId: p.operationId };
		for (let offset = 0; offset < 2; offset++) {
			expect(await f.owner(run)).toMatchObject({
				status: "failed",
				approval: { plan: { before: { rollbackRef: sample.rollbackRef } } },
			});
		}
		expect(f.calls()).toBe(1);
	} finally {
		await f.close();
	}
});

it("checks support, maximum cost and provenance at execution for every release action", async () => {
	const f = await fixture();
	try {
		const absent = resourceCommands({ ...f.host, effects: {} });
		expect(await absent({ intent: "propose", request })).toMatchObject({
			reason: "unsupported",
		});
		expect(
			await f.owner({
				intent: "propose",
				request: { ...request, budgetMicros: 10 },
			}),
		).toMatchObject({ reason: "budget" });
		for (const [action, target] of [
			["retry", "v1"],
			["cleanup", "v1"],
			["restore", "backup-v1"],
			["promote", "v2"],
		]) {
			f.setFact(sample);
			const p = await f.owner({
				intent: "propose",
				request: { ...request, action, target },
			});
			if (!("approval" in p)) throw Error("missing proposal");
			await f.owner({ intent: "approve", approval: p.approval });
			const run = { intent: "execute", operationId: p.operationId };
			expect(await f.owner(run)).toMatchObject({ status: "recovered" });
			const audit = await f.owner({ ...run, intent: "inspect" });
			expect(audit).toMatchObject({
				status: "recovered",
				audit: ["Approved", "Started", "Checked"].map((event) => ({
					actor: "owner",
					kind: "user",
					event: `operation.${event}`,
				})),
			});
		}
		expect(f.calls()).toBe(4);
	} finally {
		await f.close();
	}
});

it("does not inherit an approval across revocation and re-invitation", async () => {
	const f = await fixture();
	try {
		const invite = async () => {
			const p = await f.owner({ intent: "preview", invitation });
			if (!("grantId" in p)) throw Error("missing invitation");
			await f.owner({ intent: "invite", invitation, grantId: p.grantId });
			await f.bot({ intent: "accept", grantId: p.grantId });
			return p.grantId;
		};
		const grantId = await invite();
		const proposal = await f.bot({ intent: "propose", request });
		if (!("approval" in proposal)) throw Error("missing proposal");
		await f.owner({ intent: "approve", approval: proposal.approval });
		await f.owner({ intent: "revoke", grantId });
		const run = { intent: "execute", operationId: proposal.operationId };
		expect(await f.bot(run)).toMatchObject({ status: "denied" });
		await invite();
		expect(await f.bot(run)).toMatchObject({ status: "denied" });
		expect(f.calls()).toBe(0);
	} finally {
		await f.close();
	}
});

it("requires explicit intent even for a structurally complete owner approval or invitation", async () => {
	const f = await fixture();
	try {
		const p = await f.owner({ intent: "propose", request });
		if (p.status !== "proposed") throw Error("missing proposal");
		const v = await f.owner({ intent: "preview", invitation });
		if (v.status !== "previewed") throw Error("missing invitation");
		for (const input of [
			{ approval: p.approval },
			{ request },
			{ invitation },
			{ invitation, grantId: v.grantId },
		]) {
			expect(await f.owner(input)).toEqual({
				status: "refused",
				reason: "invalid",
			});
		}
		expect(await f.owner({ intent: "audit" })).toEqual({
			status: "audited",
			grants: [],
		});
		expect(
			await f.owner({ intent: "execute", operationId: p.operationId }),
		).toMatchObject({ status: "denied" });
		expect(f.calls()).toBe(0);
	} finally {
		await f.close();
	}
});

it.each(["revoked", "expired"])(
	"refuses an owner approval when the proposed executor's exact grant is %s",
	async (reason) => {
		const f = await fixture();
		try {
			const invite = { ...invitation, expiresAtMs: 1000 };
			const p = await f.owner({ intent: "preview", invitation: invite });
			if (!("grantId" in p)) throw Error("missing invitation");
			const { grantId } = p;
			await f.owner({ intent: "invite", invitation: invite, grantId });
			await f.bot({ intent: "accept", grantId });
			const proposal = await f.bot({ intent: "propose", request });
			if (!("approval" in proposal)) throw Error("missing proposal");
			if (reason === "revoked") await f.owner({ intent: "revoke", grantId });
			else f.setTime(invite.expiresAtMs);
			expect(
				await f.owner({ intent: "approve", approval: proposal.approval }),
			).toMatchObject({ status: "denied" });
			expect(
				await f.owner({ intent: "inspect", operationId: proposal.operationId }),
			).toMatchObject({ status: "denied" });
			expect(f.calls()).toBe(0);
		} finally {
			await f.close();
		}
	},
);

it("rejects an otherwise healthy observation captured before dispatch", async () => {
	const f = await fixture();
	try {
		const proposal = await f.owner({ intent: "propose", request });
		if (!("approval" in proposal)) throw Error("missing proposal");
		await f.owner({ intent: "approve", approval: proposal.approval });
		const stale = resourceCommands({
			...f.host,
			observe: async () =>
				f.calls() === 0
					? sample
					: {
							...sample,
							condition: "healthy",
							evidenceRef: "other",
							observedAtMs: 199,
						},
		});
		expect(
			await stale({ intent: "execute", operationId: proposal.operationId }),
		).toMatchObject({ status: "failed" });
		expect(f.calls()).toBe(1);
	} finally {
		await f.close();
	}
});

it("checks revocation during observation and refuses diagnosis at the freshness boundary", async () => {
	const f = await fixture();
	try {
		const p = await f.owner({ intent: "preview", invitation });
		if (!("grantId" in p)) throw Error("missing invitation");
		const { grantId } = p;
		await f.owner({ intent: "invite", invitation, grantId });
		await f.bot({ intent: "accept", grantId });
		const reader = resourceCommands({
			...f.host,
			actor: worker,
			observe: async () => {
				await f.owner({ intent: "revoke", grantId });
				return sample;
			},
		});
		expect(await reader({ intent: "diagnose" })).toEqual({
			status: "denied",
			reason: "resource_access",
		});
		f.setTime(sample.observedAtMs + 300000);
		expect(await f.owner({ intent: "diagnose" })).toEqual({
			status: "refused",
			reason: "stale",
		});
	} finally {
		await f.close();
	}
});

it("records only literal verification success and replays every malformed verdict as failed", async () => {
	for (const verdict of [
		true,
		false,
		"false",
		"true",
		"",
		1,
		0,
		-1,
		NaN,
		1n,
		{ verified: true },
		[true],
		null,
		undefined,
		Symbol("ok"),
	]) {
		const f = await fixture();
		try {
			const driver = f.host.effects.retry;
			if (!driver) throw Error("missing retry driver");
			Reflect.set(driver, "verify", async () => verdict);
			const p = await f.owner({ intent: "propose", request });
			if (!("approval" in p)) throw Error("missing proposal");
			expect(
				await f.owner({ intent: "approve", approval: p.approval }),
			).toMatchObject({ status: "approved" });
			const command = { intent: "execute", operationId: p.operationId };
			const status = verdict === true ? "recovered" : "failed";
			const result = {
				status,
				operationId: p.operationId,
				evidenceRef: "probe-2",
			};
			expect(await f.owner(command)).toMatchObject(result);
			const reopened = resourceCommands(f.host);
			expect(await reopened(command)).toMatchObject(result);
			expect(await reopened({ ...command, intent: "inspect" })).toMatchObject({
				...result,
				audit: ["Approved", "Started", "Checked"].map((event) => ({
					actor: actor.id,
					event: `operation.${event}`,
				})),
			});
			expect(f.calls()).toBe(1);
		} finally {
			await f.close();
		}
	}
}, 60000);
