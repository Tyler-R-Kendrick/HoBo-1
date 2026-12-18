import { expect, it } from "vitest";
import { sha256Digest } from "../../src/artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { DRIVER_ONLY_PREFIX, promotionIdFor } from "../../src/promotion/ids.js";
import { recordYardObservation } from "../../src/service/index.js";
import { get, json, text } from "./harness.js";
import { releaseWorld } from "./release-world.js";

it("replays only scoped Yard decisions, authority and failures and streams no raw receipts", async () => {
	const { api, deploy, accessState, ctx, store } = releaseWorld();
	const ids = await deploy(false, "yard");
	const promotionId = promotionIdFor(ctx.tenant, ids.planId);
	const freightId = sha256Digest(Buffer.from("freight"));
	const request = {
		promotionId,
		freightId,
		targetCampIds: ["eu"],
		idempotencyKey: DRIVER_ONLY_PREFIX + ids.planId,
		requestedBy: "private-requester",
	};
	const append = (type: string, expectedSeq: number) =>
		store.append(
			CD_STREAMS.promotion(promotionId),
			[
				{
					type,
					data: {
						...request,
						reasons: [{ code: "data-unavailable", message: "private-message" }],
					},
				},
			],
			{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq },
		);
	const held = {
		promotionId,
		freightId,
		camp: "eu",
		migration: sha256Digest(Buffer.from("migration")),
		state: "data.held",
		authority: "source",
		generation: 1,
	} as const;
	await append(CD_EVENTS.EnvPromoteRequested, 0);
	await recordYardObservation(store, ctx, {
		...held,
		promotionId: "private-foreign",
	});
	await recordYardObservation(store, ctx, held);
	await recordYardObservation(store, ctx, held);
	await recordYardObservation(store, ctx, {
		...held,
		state: "data.transferred",
		authority: "target",
		generation: 2,
	});
	await append(CD_EVENTS.EnvPromoteRejected, 1);
	await store.append(
		"cd-yard-observation:forged",
		[{ type: "cd.YardAuthorityObserved", data: { ...held, generation: 3 } }],
		{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
	);
	const read = (path: string) =>
		api.handle(get("/v1/cd/" + path), new AbortController().signal);
	for (const path of [
		`releases/${ids.releaseId}`,
		`plans/${ids.planId}`,
		`operations/${ids.operationId}`,
	]) {
		const body = await json(await read(path));
		expect(body.value.trails).toMatchObject([
			{
				type: "promotion.requested",
				planId: ids.planId,
				targetId: ids.targetId,
				station: "team-a",
				junction: "front",
			},
			{ type: "data.held", generation: 1, authority: "source" },
			{ type: "data.transferred", generation: 2, authority: "target" },
			{ type: "promotion.failed", reason: "data-unavailable" },
		]);
		expect(JSON.stringify(body)).not.toContain("private-");
	}
	const scoped = await text(await read("stream?scope=releases"));
	expect(scoped).toContain("event: cd.YardAuthorityObserved");
	expect(scoped).not.toMatch(
		/private-|cd-yard-observation|idempotencyKey|migration/u,
	);
	expect(await text(await read("stream"))).not.toContain(
		"cd.YardAuthorityObserved",
	);
	accessState.apps = ["not-shop"];
	expect(await text(await read("stream?scope=releases"))).not.toContain(
		"cd.YardAuthorityObserved",
	);
	expect((await read(`releases/${ids.releaseId}`)).status).toBe(404);
});
