import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { alchemySourceFor } from "@hobo/iac-alchemy/adapter-support";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { cadence } from "../../../../core/bindles/src/cadence.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	cloudflareBindleMappers,
	describeCloudflarePrimitiveSupport,
} from "../src/cloudflare.js";
import { cloudflareStaticScheduleMapper } from "../src/cloudflare-static-schedule.js";
import {
	application,
	multipleApplication,
} from "./fixtures/cloudflare-scheduled-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

const webMain = fileURLToPath(
	new URL("./fixtures/cloudflare-scheduled-app.ts", import.meta.url),
);
const scheduleMain = fileURLToPath(
	new URL("./fixtures/cloudflare-scheduled-worker.mjs", import.meta.url),
);
const fence = {
	sourceDigest: `sha256:${"a".repeat(64)}`,
	environmentDigest: `sha256:${"b".repeat(64)}`,
	proofRef: "host:schedule",
	verify: () => true,
};
const stack = () => ({
	name: "Shop",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
});
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};

function mappers(verifyTarget: () => boolean = () => true) {
	return {
		...cloudflareBindleMappers({
			workerModules: { web: webMain },
			sourceFence: fence,
		}),
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: scheduleMain },
			sourceFence: fence,
			verifyTarget,
		}),
	};
}

it("reports the static Worker mapping and its limits", () => {
	const [support] = describeCloudflarePrimitiveSupport(
		[{ factory: "schedule", allowVerbs: [] }],
		mappers(),
	);
	expect(support).toMatchObject({
		status: "partial",
		resourceTypes: ["Cloudflare.Worker"],
	});
	expect(support?.reason).toContain(
		"dynamic scheduler operations are unsupported",
	);
});

it("rejects hidden module declarations rather than silently ignoring them", () => {
	const workerModules = Object.defineProperty({}, "tick", {
		value: scheduleMain,
	});
	expect(() =>
		cloudflareStaticScheduleMapper({
			workerModules,
			sourceFence: fence,
			verifyTarget: () => true,
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	const extra = {
		...mappers(),
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: scheduleMain, unknown: scheduleMain },
			sourceFence: fence,
			verifyTarget: () => true,
		}),
	};
	expect(() => mapBindleToAlchemy(application, extra, requirements)).toThrow(
		"PRIMITIVE_UNSUPPORTED",
	);
});

it("creates separate cron Workers for schedules sharing a target", async () => {
	const mapperSet = {
		...cloudflareBindleMappers({
			workerModules: { web: webMain },
			sourceFence: fence,
		}),
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: scheduleMain, daily: scheduleMain },
			sourceFence: fence,
			verifyTarget: () => true,
		}),
	};
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(multipleApplication, mapperSet, requirements).pipe(
			Effect.provideService(StackContext, stack()),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(mapped.resources).toHaveLength(3);
	expect(mapped.primary.tick?.Props).toMatchObject({
		crons: ["*/15 * * * *"],
		env: { HOBO_SCHEDULE_TARGET: mapped.primary.web },
	});
	expect(mapped.primary.daily?.Props).toMatchObject({
		crons: ["0 0 * * *"],
		env: { HOBO_SCHEDULE_TARGET: mapped.primary.web },
	});
	expect(mapped.primary.tick?.FQN).not.toBe(mapped.primary.daily?.FQN);
});

it("maps a static schedule to a Worker cron and invokes its declared Worker in workerd", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-scheduled-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(application, mappers(), requirements).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const web = mapped.primary.web,
			tick = mapped.primary.tick;
		expect(mapped.resources).toHaveLength(2);
		expect(tick).toMatchObject({
			Type: "Cloudflare.Worker",
			Props: {
				crons: ["*/15 * * * *"],
				workersDev: false,
				env: { HOBO_SCHEDULE_TARGET: web },
				compatibility: { date: "2026-01-01", flags: ["nodejs_compat"] },
			},
		});
		if (!web?.FQN || !tick?.FQN) throw new Error("mapped Workers missing");
		const binding = alchemySourceFor(tick);
		if (!binding) throw new Error("schedule source is not registered");
		expect(binding.verify(binding.claim)).toBe(true);
		tick.Props.crons[0] = "* * * * *";
		expect(binding.verify(binding.claim)).toBe(false);
		tick.Props.crons[0] = "*/15 * * * *";
		tick.Props.env.HOBO_SCHEDULE_TARGET = tick;
		expect(binding.verify(binding.claim)).toBe(false);
		tick.Props.env.HOBO_SCHEDULE_TARGET = web;
		const originalTargetFqn = web.FQN;
		web.FQN = "changed-target";
		expect(binding.verify(binding.claim)).toBe(false);
		web.FQN = originalTargetFqn;
		expect(binding.verify(binding.claim)).toBe(true);
		await bundleWorker(webMain, directory, "main.js");
		const compatibility = tick.Props.compatibility;
		simulator = createWorkerd({
			compatibilityDate: compatibility.date,
			unsafeTriggerHandlers: true,
			workers: [
				{
					name: tick.FQN,
					compatibilityDate: compatibility.date,
					compatibilityFlags: compatibility.flags,
					unsafeTriggerHandlers: true,
					modules: [
						{
							type: "ESModule",
							path: "schedule.mjs",
							contents: await readFile(scheduleMain, "utf8"),
						},
					],
					serviceBindings: { HOBO_SCHEDULE_TARGET: web.FQN },
				},
				{
					name: web.FQN,
					compatibilityDate: compatibility.date,
					compatibilityFlags: compatibility.flags,
					modules: [
						{
							type: "ESModule",
							path: "main.js",
							contents: await readFile(join(directory, "main.js"), "utf8"),
						},
					],
				},
			],
		});
		expect(
			(
				await simulator.dispatchFetch(
					"https://test/cdn-cgi/local/scheduled?cron=*/15%20*%20*%20*%20*",
				)
			).status,
		).toBe(200);
		const target = await simulator.getWorker(web.FQN);
		expect(
			await (await target.fetch("https://test/", { method: "GET" })).json(),
		).toEqual({ calls: 1 });
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);

it("rejects unverified targets and unsupported cadence or dependencies", async () => {
	const sideEffectMain = fileURLToPath(
		new URL("./fixtures/cloudflare-scheduled-side-effect.mjs", import.meta.url),
	);
	Reflect.deleteProperty(globalThis, "__hoboScheduleLoaded");
	const denied = {
		...cloudflareBindleMappers({
			workerModules: { web: webMain },
			sourceFence: fence,
		}),
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: sideEffectMain },
			sourceFence: fence,
			verifyTarget: () => false,
		}),
	};
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(application, denied, requirements).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		),
	).rejects.toThrow("SOURCE_FENCE_UNVERIFIED");
	expect(Object.hasOwn(globalThis, "__hoboScheduleLoaded")).toBe(false);
	const throwing = {
		...denied,
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: sideEffectMain },
			sourceFence: fence,
			verifyTarget: () => {
				throw new Error("verification failed");
			},
		}),
	};
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(application, throwing, requirements).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		),
	).rejects.toThrow("SOURCE_FENCE_UNVERIFIED");
	expect(Object.hasOwn(globalThis, "__hoboScheduleLoaded")).toBe(false);
	const asynchronous = {
		...denied,
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: sideEffectMain },
			sourceFence: fence,
			verifyTarget: () => Promise.resolve(true) as never,
		}),
	};
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(application, asynchronous, requirements).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		),
	).rejects.toThrow("SOURCE_FENCE_UNVERIFIED");
	expect(Object.hasOwn(globalThis, "__hoboScheduleLoaded")).toBe(false);
	for (const expression of [
		"0 0 1 * *",
		"60 * * * *",
		"* * * 0 *",
		"*/0 * * * *",
	]) {
		const app = bindle("shop", (b) => {
			const web = b
				.web(() => async () => new Response())
				.with(sessionReplay({ enabled: false }));
			return {
				web,
				tick: b.schedule().dependsOn(web).with(cadence(expression)),
			};
		});
		expect(() => mapBindleToAlchemy(app, mappers(), requirements)).toThrow(
			"PRIMITIVE_UNSUPPORTED",
		);
	}
	const wrongTarget = bindle("shop", (b) => {
		const data = b.kv();
		return {
			data,
			tick: b.schedule().dependsOn(data).with(cadence("* * * * *")),
		};
	});
	expect(() =>
		mapBindleToAlchemy(wrongTarget, mappers(), requirements),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	const unscheduledMain = fileURLToPath(
		new URL("./fixtures/cloudflare-unscheduled-worker.mjs", import.meta.url),
	);
	const missingHandler = {
		...mappers(),
		schedule: cloudflareStaticScheduleMapper({
			workerModules: { tick: unscheduledMain },
			sourceFence: fence,
			verifyTarget: () => true,
		}),
	};
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(application, missingHandler, requirements).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		),
	).rejects.toThrow("ENTRYPOINT_UNSUPPORTED");
});

it("rejects a target whose attestation is withdrawn while the module loads", async () => {
	let calls = 0;
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(
				application,
				mappers(() => ++calls === 1),
				requirements,
			).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		),
	).rejects.toThrow("SOURCE_FENCE_UNVERIFIED");
	expect(calls).toBe(2);
});
