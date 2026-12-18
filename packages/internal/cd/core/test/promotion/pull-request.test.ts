import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { SourceRefSchema } from "../../src/_generated/cd_pb.js";
import {
	createPreviewHost,
	type PreviewAllocation,
	type PreviewProvider,
	reconcilePullRequest,
} from "../../src/promotion/index.js";
import { harness } from "./harness.js";
import { camp, fid, HOUR, TENANT } from "./store.js";

function station() {
	const reservations = {
		sweep: async (activeCamps: ReadonlySet<string>) => {
			await createPreviewHost(h.store, provider, h.ctx()).sweep(activeCamps);
		},
	};
	const h = harness({ previewReservations: reservations });
	const policy = {
		tenant: TENANT,
		repository: "acme/shop",
		sourceCampId: camp("sandbox"),
		zone: "preview.hobo.test",
		ttlMs: HOUR,
		limitMicros: 300,
		maximumPerLaunchMicros: 100,
	};
	const live = new Map<string, PreviewAllocation>();
	const commits = new Map<number, string>();
	const ready = new Set<string>();
	const links = new Set<string>();
	const closed = new Set<number>();
	const retry = new Set<number>();
	const provider: PreviewProvider = {
		async head({ pull }) {
			return {
				state: closed.has(pull) ? "closed" : "open",
				trusted: true,
				commit: commits.get(pull) ?? "",
			};
		},
		async bindSynthetic(a) {
			live.set(a.campId, a);
		},
		async observe(a) {
			return {
				state: retry.has(a.pull)
					? "draining"
					: ready.has(a.commit)
						? "ready"
						: "pending",
				residualMicros: live.has(a.campId) ? 37 : 0,
				published: links.has(a.campId),
			};
		},
		async publishIfCurrent(a) {
			if (
				commits.get(a.pull) !== a.commit ||
				closed.has(a.pull) ||
				h.clock.now() >= a.expiresAtMs
			)
				return false;
			links.add(a.campId);
			return true;
		},
		async release(a) {
			links.delete(a.campId);
			if (retry.has(a.pull)) return "draining";
			live.delete(a.campId);
			return "released";
		},
	};
	const submit = (change: Parameters<typeof reconcilePullRequest>[2]) =>
		reconcilePullRequest(
			{
				promotions: h.restart(),
				authorizer: h.authorizer,
				host: createPreviewHost(h.store, provider, h.ctx()),
				freight: h.freight,
			},
			policy,
			change,
			h.ctx(),
		);
	const push = (pull: number, c: string, isReady = true) => {
		const commit = c.repeat(40);
		commits.set(pull, commit);
		const freightId = fid(`f${c}`);
		const freight = h.freight.add(freightId);
		if (!freight.manifest) throw new Error("Expected fixture");
		freight.manifest.source = create(SourceRefSchema, {
			repository: policy.repository,
			commit,
			ref: `refs/pull/${pull}/head`,
		});
		if (isReady) ready.add(commit);
		return submit({ pull, build: { commit, freightId } });
	};
	return {
		h,
		live,
		ready,
		closed,
		retry,
		links,
		policy,
		push,
		submit,
		provider,
	};
}

it("reserves before provisioning, publishes after readiness and retains the previous route on failure", async () => {
	const s = station();
	const results = await Promise.all([s.push(1, "a"), s.push(2, "b")]);
	expect(results.map((r) => r.reason)).toEqual(["ready", "ready"]);
	for (const field of [
		"hostname",
		"dataNamespace",
		"credentialNamespace",
		"campId",
	] as const)
		expect(new Set([...s.live.values()].map((a) => a[field])).size).toBe(2);
	expect(
		(await s.submit({ pull: 1, build: { failed: true } })).previews[0]?.url,
	).toEqual(results[0]?.previews[0]?.url);
	s.policy.limitMicros = 200;
	expect((await s.push(1, "c")).reason).toBe("over-budget");
	expect(s.live.size).toBe(2);
	s.policy.limitMicros = 300;
	const pending = await s.push(1, "d", false);
	expect(pending.reason).toBe("provisioning");
	expect(pending.previews.map((p) => p.url)).toEqual([
		results[0]?.previews[0]?.url,
		null,
	]);
	s.ready.add("d".repeat(40));
	const done = await s.submit({ pull: 1 });
	expect(done.previews).toHaveLength(1);
	expect(done.previews[0]?.commit).toBe("d".repeat(40));
	expect(s.links.size).toBe(2);
	s.closed.add(1);
	s.retry.add(1);
	expect((await s.submit({ pull: 1 })).previews).toMatchObject([
		{ url: null, cleanup: "retry", residualMicros: 37 },
	]);
	s.retry.clear();
	expect((await s.submit({ pull: 1 })).released).toHaveLength(1);
	expect((await s.submit({ pull: 1 })).released).toEqual([]);
	s.h.clock.advance(HOUR);
	await s.h.service.expirePreviews(s.h.ctx());
	expect(s.live.size).toBe(0);
	expect(await s.h.service.listPreviews()).toEqual([]);
});

it("serializes budget claims and reclaims allocations that expire during provisioning", async () => {
	const s = station();
	s.policy.limitMicros = 100;
	const results = await Promise.all([
		s.push(1, "a", false),
		s.push(2, "b", false),
	]);
	expect(results.map((r) => r.reason).sort()).toEqual([
		"over-budget",
		"provisioning",
	]);
	expect(s.live.size).toBe(1);
	s.h.clock.advance(HOUR);
	await Promise.all([s.submit({ pull: 1 }), s.submit({ pull: 2 })]);
	expect(s.live.size).toBe(0);
	expect(s.links.size).toBe(0);
	s.provider.bindSynthetic = async (a) => {
		s.live.set(a.campId, a);
		s.h.clock.advance(HOUR);
	};
	expect((await s.push(3, "c")).reason).toBe("expired");
	expect(s.live.size).toBe(0);
	expect((await s.push(3, "c")).reason).toBe("conflict");
});

it("retires the exact previous route even when the next TTL shortens", async () => {
	const s = station();
	expect((await s.push(1, "a")).reason).toBe("ready");
	s.policy.ttlMs = HOUR / 2;
	const result = await s.push(1, "b");
	expect(result.reason).toBe("ready");
	expect(result.previews).toHaveLength(1);
	expect(result.previews[0]?.commit).toBe("b".repeat(40));
	expect(s.live.size).toBe(1);
});
it("compensates a late synthetic binding after expiry has fenced the reservation", async () => {
	const s = station();
	s.provider.bindSynthetic = async (a) => {
		s.h.clock.advance(HOUR);
		await s.h.service.expirePreviews(s.h.ctx());
		s.live.set(a.campId, a);
	};
	const result = await s.push(1, "a");
	expect(result.reason).toBe("conflict");
	expect(s.live.size).toBe(0);
	expect(result.previews).toHaveLength(0);
});

it("requires an explicit grant and verified Freight before reserving a preview", async () => {
	for (const grant of [
		{ ok: "false", value: { proposalOnly: false, decisionId: "bad" } },
		{ ok: true, value: { decisionId: "bad" } },
	]) {
		const s = station();
		Object.defineProperty(s.h.authorizer, "authorize", {
			value: async () => grant,
		});
		await expect(s.push(1, "a")).rejects.toThrow("Preview control refused");
		expect(s.live.size).toBe(0);
	}
	const s = station();
	Object.defineProperty(s.h.freight, "isUsable", {
		value: async () => "false",
	});
	expect((await s.push(1, "a")).reason).toBe("unverified-freight");
	expect(s.live.size).toBe(0);
});

it("rejects malformed head or publication evidence before it can retire a preview", async () => {
	const s = station();
	const first = await s.push(1, "a");
	const original = s.provider.head;
	Object.defineProperty(s.provider, "head", {
		value: async () => ({
			state: "open",
			commit: "b".repeat(40),
			trusted: "false",
		}),
	});
	await expect(s.push(1, "b")).rejects.toThrow();
	s.provider.head = original;
	Object.defineProperty(s.provider, "observe", {
		value: async () => ({
			state: "ready",
			published: "false",
			residualMicros: 0,
		}),
	});
	await expect(s.push(1, "b")).rejects.toThrow();
	expect([...s.links]).toEqual([first.previews[0]?.campId]);
	expect(s.live.size).toBe(1);
});

it("reclaims an expired publication without retiring the working route", async () => {
	const s = station();
	const first = await s.push(1, "a");
	s.policy.ttlMs = HOUR / 2;
	const publish = s.provider.publishIfCurrent;
	s.provider.publishIfCurrent = async (allocation) => {
		const result = await publish(allocation);
		s.h.clock.advance(HOUR / 2);
		return result;
	};
	const expired = await s.push(1, "b");
	expect(expired.reason).toBe("expired");
	expect([...s.links]).toEqual([first.previews[0]?.campId]);
	expect(s.live.size).toBe(1);
});

it("waits for observable publication before retiring the working predecessor", async () => {
	const s = station();
	const first = await s.push(1, "a");
	const publish = s.provider.publishIfCurrent;
	Object.defineProperty(s.provider, "publishIfCurrent", {
		value: async () => "false",
	});
	expect((await s.push(1, "b")).reason).toBe("superseded");
	s.provider.publishIfCurrent = async () => true;
	const refused = await s.submit({ pull: 1 });
	expect(refused.reason).toBe("publication-unconfirmed");
	expect(refused.released).toEqual([]);
	expect([...s.links]).toEqual([first.previews[0]?.campId]);
	expect(refused.previews.map((row) => row.url)).toEqual([
		first.previews[0]?.url,
		null,
	]);
	s.provider.publishIfCurrent = publish;
	const recovered = await s.submit({ pull: 1 });
	expect(recovered.reason).toBe("ready");
	expect(recovered.released).toEqual([first.previews[0]?.campId]);
	expect(recovered.previews[0]?.commit).toBe("b".repeat(40));
});
