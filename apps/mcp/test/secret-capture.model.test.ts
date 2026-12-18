import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	CAPTURE_SECRET_TOOL,
	createSecretCaptureApp,
	END_SECRET_CAPTURE_TOOL,
	SECRET_CAPTURE_STATUS_TOOL,
	type SecretCaptureApp,
	type SecretCaptureOutcome,
	SUBMIT_SECRET_VALUE_TOOL,
} from "../src/index.js";
import {
	memoryConnector,
	SPECS,
	sealAsTheFormDoes,
	synthetic,
} from "./secret-capture-support.js";

const APPS = { apps: true, formElicitation: false, urlElicitation: false };
const NAME = "DEPLOY_TOKEN";
const TTL_MS = 60_000;
const TERMINAL = new Set(["stored", "authorized", "closed", "expired"]);

type CaptureView = {
	ticketId: string;
	name: string;
	state: string;
	key: { kty: "EC"; crv: "P-256"; x: string; y: string };
};

type CaptureModel = {
	readonly observed: Map<string, string>;
	readonly deliveries: Map<string, number>;
	readonly endedBeforeSubmit: Set<string>;
};

type CaptureHarness = {
	readonly app: SecretCaptureApp;
	readonly clock: { at: number };
	readonly gates: (() => void)[];
	readonly views: Map<string, CaptureView>;
	readonly inFlight: Promise<SecretCaptureOutcome>[];
	storeCalls: number;
};

type ModelRunSetup = { model: CaptureModel; real: CaptureHarness };

const settle = async () => {
	for (let turn = 0; turn < 8; turn++)
		await new Promise<void>((resolve) => setImmediate(resolve));
};

function structured(outcome: SecretCaptureOutcome): CaptureView {
	if (outcome.kind !== "result") throw new Error("expected a tool result");
	return JSON.parse(JSON.stringify(outcome.result.structuredContent));
}

async function stateOf(real: CaptureHarness, ticketId: string) {
	return structured(
		await real.app.callTool(SECRET_CAPTURE_STATUS_TOOL, { ticketId }, APPS),
	).state;
}

async function checkInvariants(
	model: CaptureModel,
	real: CaptureHarness,
): Promise<void> {
	for (const ticketId of real.views.keys()) {
		const state = await stateOf(real, ticketId);
		const before = model.observed.get(ticketId);
		if (before !== undefined && TERMINAL.has(before))
			expect(state, `${ticketId} left ${before}`).toBe(before);
		model.observed.set(ticketId, state);
		expect(model.deliveries.get(ticketId) ?? 0).toBeLessThanOrEqual(1);
		if (model.endedBeforeSubmit.has(ticketId))
			expect(model.deliveries.get(ticketId) ?? 0).toBe(0);
	}
	const ended = new Set<string>();
	for (const event of real.app.events()) {
		const id = event.ticketId;
		if (id === undefined) continue;
		if (
			event.type === "secret.CaptureClosed" ||
			event.type === "secret.CaptureExpired"
		) {
			expect(ended.has(id), `${id} ended twice`).toBe(false);
			ended.add(id);
		}
		if (
			event.type === "secret.CaptureStored" ||
			event.type === "secret.CaptureAuthorized"
		) {
			expect(ended.has(id), `${id} delivered after it ended`).toBe(false);
			ended.add(id);
		}
	}
}

class Capture implements fc.AsyncCommand<CaptureModel, CaptureHarness> {
	constructor(readonly replace: boolean) {}
	check = () => true;
	async run(model: CaptureModel, real: CaptureHarness) {
		const outcome = await real.app.callTool(
			CAPTURE_SECRET_TOOL,
			{ name: NAME, replace: this.replace },
			APPS,
		);
		if (outcome.kind === "result" && !outcome.result.isError) {
			const view = structured(outcome);
			if (!real.views.has(view.ticketId)) real.views.set(view.ticketId, view);
		}
		await checkInvariants(model, real);
	}
	toString = () => `capture(replace=${this.replace})`;
}

class Submit implements fc.AsyncCommand<CaptureModel, CaptureHarness> {
	constructor(readonly pick: number) {}
	check = (_model: Readonly<CaptureModel>) => true;
	async run(model: CaptureModel, real: CaptureHarness) {
		const views = [...real.views.values()];
		const view = views[this.pick % Math.max(views.length, 1)];
		if (view === undefined) return;
		if (TERMINAL.has(await stateOf(real, view.ticketId)))
			model.endedBeforeSubmit.add(view.ticketId);
		const sealed = await sealAsTheFormDoes(view, synthetic("deploy", 12));
		const calls = real.storeCalls;
		real.inFlight.push(
			real.app.callTool(
				SUBMIT_SECRET_VALUE_TOOL,
				{ ticketId: view.ticketId, sealed },
				APPS,
			),
		);
		await settle();
		if (real.storeCalls > calls)
			model.deliveries.set(
				view.ticketId,
				(model.deliveries.get(view.ticketId) ?? 0) + real.storeCalls - calls,
			);
		await checkInvariants(model, real);
	}
	toString = () => `submit(#${this.pick})`;
}

class FinishDelivery implements fc.AsyncCommand<CaptureModel, CaptureHarness> {
	check = () => true;
	async run(model: CaptureModel, real: CaptureHarness) {
		real.gates.shift()?.();
		await settle();
		await checkInvariants(model, real);
	}
	toString = () => "finishDelivery()";
}

class End implements fc.AsyncCommand<CaptureModel, CaptureHarness> {
	check = () => true;
	async run(model: CaptureModel, real: CaptureHarness) {
		const open: string[] = [];
		for (const ticketId of real.views.keys())
			if ((await stateOf(real, ticketId)) === "awaiting-owner")
				open.push(ticketId);
		await real.app.callTool(END_SECRET_CAPTURE_TOOL, {}, APPS);
		for (const ticketId of open)
			expect(await stateOf(real, ticketId)).toBe("closed");
		await checkInvariants(model, real);
	}
	toString = () => "end()";
}

class Expire implements fc.AsyncCommand<CaptureModel, CaptureHarness> {
	check = () => true;
	async run(model: CaptureModel, real: CaptureHarness) {
		real.clock.at += TTL_MS + 1;
		await checkInvariants(model, real);
	}
	toString = () => "expire()";
}

function setup(): ModelRunSetup {
	const store = memoryConnector();
	const clock = { at: Date.parse("2026-12-17T10:00:00Z") };
	const real = {
		clock,
		gates: [] as (() => void)[],
		views: new Map<string, CaptureView>(),
		inFlight: [] as Promise<SecretCaptureOutcome>[],
		storeCalls: 0,
	};
	const store$ = store.connector.store.bind(store.connector);
	const app = createSecretCaptureApp({
		specs: SPECS,
		connector: {
			...store.connector,
			async store(target, secret) {
				real.storeCalls += 1;
				await new Promise<void>((resolve) => real.gates.push(resolve));
				return store$(target, secret);
			},
		},
		now: () => clock.at,
		ttlMs: TTL_MS,
	});
	return {
		model: {
			observed: new Map(),
			deliveries: new Map(),
			endedBeforeSubmit: new Set(),
		},
		real: { ...real, app },
	};
}

async function drain(setupRun: ModelRunSetup) {
	const { model, real } = setupRun;
	while (real.gates.length > 0) {
		real.gates.shift()?.();
		await settle();
	}
	await Promise.all(real.inFlight);
	await checkInvariants(model, real);
	await real.app.close();
}

const commands = fc.commands(
	[
		fc.boolean().map((replace) => new Capture(replace)),
		fc.nat({ max: 7 }).map((pick) => new Submit(pick)),
		fc.constant(new FinishDelivery()),
		fc.constant(new End()),
		fc.constant(new Expire()),
	],
	{ maxCommands: 24 },
);

describe("secret capture against its model", () => {
	it("delivers each capture at most once and never leaves an ended state", async () => {
		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				const run = setup();
				await fc.asyncModelRun(() => run, cmds);
				await drain(run);
			}),
			{ numRuns: 150, seed: 5002 },
		);
	});

	it.each([
		["ended", new End()],
		["replaced", new Capture(true)],
		["expired", new Expire()],
	] as const)(
		"keeps a capture %s mid-delivery ended",
		async (_mode, ending) => {
			const run = setup();
			const { model, real } = run;
			await new Capture(false).run(model, real);
			await new Submit(0).run(model, real);
			await ending.run(model, real);
			await new FinishDelivery().run(model, real);
			await drain(run);
			const [ticketId] = real.views.keys();
			expect(await stateOf(real, ticketId ?? "")).not.toBe("stored");
		},
	);
});
