import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { STATION_EVENTS } from "../src/events.js";
import { createRail } from "../src/rail.js";
import { StationService } from "../src/station-service.js";
import type { RailActivationStatus } from "../src/types.js";

const STATION_ID = "station:rail-lifecycle-model";
const BODIES = ["1.0.0", "1.1.0", "2.0.0"] as const;
const RANK = {
	draft: 0,
	approved: 1,
	active: 2,
	retired: 3,
} as const satisfies Record<RailActivationStatus, number>;

type Body = (typeof BODIES)[number];
type ModelStatus = RailActivationStatus | "absent";

type RailModel = {
	readonly status: Record<Body, ModelStatus>;
	readonly retiredEver: Set<Body>;
	activeBody: Body | undefined;
	closed: boolean;
};

type Real = {
	svc: StationService;
	readonly hashOf: Readonly<Record<Body, string>>;
};

const railInput = (version: Body) => ({
	id: "rail:model",
	name: "model rail",
	version,
});

function bodyOf(real: Real, hash: string): Body | undefined {
	return BODIES.find((body) => real.hashOf[body] === hash);
}

function realStatus(real: Real, body: Body): ModelStatus {
	return (
		real.svc.snapshot()?.rails[real.hashOf[body]]?.activationStatus ?? "absent"
	);
}

function foldInto(model: RailModel, type: string, body: Body): void {
	const current = model.status[body];
	switch (type) {
		case STATION_EVENTS.RailPublished:
			if (current === "absent")
				model.status[body] = model.retiredEver.has(body) ? "retired" : "draft";
			return;
		case STATION_EVENTS.RailApproved:
			if (current === "absent")
				model.status[body] = model.retiredEver.has(body)
					? "retired"
					: "approved";
			else if (current === "draft") model.status[body] = "approved";
			return;
		case STATION_EVENTS.RailActivated:
			if (current === "absent" || current === "retired") return;
			for (const other of BODIES)
				if (other !== body && model.status[other] === "active")
					model.status[other] = "approved";
			model.status[body] = "active";
			model.activeBody = body;
			return;
		case STATION_EVENTS.RailDeactivated:
			if (current !== "absent" && current !== "retired")
				model.status[body] = "approved";
			if (model.activeBody === body) model.activeBody = undefined;
			return;
		case STATION_EVENTS.RailRetired:
			model.retiredEver.add(body);
			if (current !== "absent") model.status[body] = "retired";
			if (model.activeBody === body) model.activeBody = undefined;
			return;
	}
}

function assertAgrees(model: RailModel, real: Real): void {
	for (const body of BODIES) {
		const status = realStatus(real, body);
		expect(status, `status of ${body}`).toBe(model.status[body]);
		if (model.retiredEver.has(body) && status !== "absent")
			expect(status, `${body} was retired`).toBe("retired");
	}
	const occupancy = real.svc.snapshot()?.occupancy;
	expect(occupancy?.status).toBe(model.closed ? "closed" : "open");
	const active = occupancy?.activeRailHash;
	const activeBody = active === undefined ? undefined : bodyOf(real, active);
	expect(activeBody).toBe(model.activeBody);
	if (activeBody !== undefined)
		expect(model.retiredEver.has(activeBody)).toBe(false);
}

function rankOf(status: ModelStatus): number {
	return status === "absent" ? -1 : RANK[status];
}

class Publish implements fc.Command<RailModel, Real> {
	constructor(readonly body: Body) {}
	check = () => true;
	run(model: RailModel, real: Real): void {
		const before = rankOf(realStatus(real, this.body));
		const rail = real.svc.publishRail(railInput(this.body));
		foldInto(model, STATION_EVENTS.RailPublished, this.body);
		expect(rail.activationStatus).toBe(model.status[this.body]);
		expect(rankOf(realStatus(real, this.body))).toBeGreaterThanOrEqual(before);
		assertAgrees(model, real);
	}
	toString = () => `publish(${this.body})`;
}

class Approve implements fc.Command<RailModel, Real> {
	constructor(readonly body: Body) {}
	check = () => true;
	run(model: RailModel, real: Real): void {
		const current = model.status[this.body];
		const approve = () => real.svc.approveRail(real.hashOf[this.body]);
		if (current === "absent") expect(approve).toThrowError(/not found/u);
		else if (current === "retired") expect(approve).toThrowError(/retired/u);
		else {
			approve();
			foldInto(model, STATION_EVENTS.RailApproved, this.body);
		}
		assertAgrees(model, real);
	}
	toString = () => `approve(${this.body})`;
}

class Activate implements fc.Command<RailModel, Real> {
	constructor(readonly body: Body) {}
	check = () => true;
	run(model: RailModel, real: Real): void {
		const current = model.status[this.body];
		const activate = () => real.svc.activateRail(real.hashOf[this.body]);
		if (current === "absent") expect(activate).toThrowError(/not found/u);
		else if (current === "retired") expect(activate).toThrowError(/retired/u);
		else {
			activate();
			foldInto(model, STATION_EVENTS.RailActivated, this.body);
		}
		assertAgrees(model, real);
	}
	toString = () => `activate(${this.body})`;
}

class Retire implements fc.Command<RailModel, Real> {
	constructor(readonly body: Body) {}
	check = () => true;
	run(model: RailModel, real: Real): void {
		real.svc.retireRail(real.hashOf[this.body]);
		foldInto(model, STATION_EVENTS.RailRetired, this.body);
		assertAgrees(model, real);
	}
	toString = () => `retire(${this.body})`;
}

class Redeliver implements fc.Command<RailModel, Real> {
	constructor(readonly pick: number) {}
	check = () => true;
	run(model: RailModel, real: Real): void {
		const events = real.svc.events;
		const event = events[this.pick % events.length];
		if (event === undefined) return;
		const hash =
			(event.data.contentHash as string | undefined) ??
			((event.data.rail as { contentHash?: string } | undefined)?.contentHash as
				| string
				| undefined);
		const body = hash === undefined ? undefined : bodyOf(real, hash);
		const seq = (events.at(-1)?.seq ?? 0) + 1;
		real.svc = StationService.fromEvents([...events, { ...event, seq }], {
			stationId: STATION_ID,
		});
		if (event.type === STATION_EVENTS.Closed) model.closed = true;
		if (body !== undefined) foldInto(model, event.type, body);
		assertAgrees(model, real);
	}
	toString = () => `redeliver(#${this.pick})`;
}

class Close implements fc.Command<RailModel, Real> {
	check = () => true;
	run(model: RailModel, real: Real): void {
		real.svc.close();
		model.closed = true;
		assertAgrees(model, real);
	}
	toString = () => "close()";
}

class Deactivate implements fc.Command<RailModel, Real> {
	constructor(readonly body: Body) {}
	check = () => true;
	run(model: RailModel, real: Real): void {
		const events = real.svc.events;
		const seq = (events.at(-1)?.seq ?? 0) + 1;
		const deactivation = {
			...events[0],
			type: STATION_EVENTS.RailDeactivated,
			seq,
			data: { contentHash: real.hashOf[this.body] },
		} as (typeof events)[number];
		real.svc = StationService.fromEvents([...events, deactivation], {
			stationId: STATION_ID,
		});
		foldInto(model, STATION_EVENTS.RailDeactivated, this.body);
		assertAgrees(model, real);
	}
	toString = () => `deactivate(${this.body})`;
}

const body = fc.constantFrom(...BODIES);
const commands = fc.commands(
	[
		body.map((b) => new Publish(b)),
		body.map((b) => new Approve(b)),
		body.map((b) => new Activate(b)),
		body.map((b) => new Retire(b)),
		body.map((b) => new Deactivate(b)),
		fc.constant(new Close()),
		fc.nat({ max: 63 }).map((n) => new Redeliver(n)),
	],
	{ maxCommands: 40 },
);

type ModelRunSetup = { model: RailModel; real: Real };

function setup(): ModelRunSetup {
	let tick = 0;
	const svc = new StationService({
		stationId: STATION_ID,
		now: () => new Date(Date.UTC(2026, 11, 17, 0, 0, tick++)).toISOString(),
	});
	svc.create({
		name: "model",
		isolation: {
			tenant: "acme",
			residency: "local",
			airgap: false,
			trustDomain: "acme.hobo.local",
		},
		dataDir: "/station",
	});
	const hashOf = Object.fromEntries(
		BODIES.map((version) => [
			version,
			createRail({ ...railInput(version), stationId: STATION_ID }).contentHash,
		]),
	) as Record<Body, string>;
	return {
		model: {
			status: { "1.0.0": "absent", "1.1.0": "absent", "2.0.0": "absent" },
			retiredEver: new Set(),
			activeBody: undefined,
			closed: false,
		},
		real: { svc, hashOf },
	};
}

describe("rail lifecycle against its model", () => {
	it("keeps retired rails retired and never downgrades a republished rail", () => {
		fc.assert(
			fc.property(commands, (cmds) => {
				fc.modelRun(setup, cmds);
			}),
			{ numRuns: 300, seed: 4972 },
		);
	});

	it("ignores an activation redelivered after retirement", () => {
		const { model, real } = setup();
		new Publish("1.0.0").run(model, real);
		new Activate("1.0.0").run(model, real);
		const activation = real.svc.events.length - 1;
		new Retire("1.0.0").run(model, real);
		new Redeliver(activation).run(model, real);
		expect(realStatus(real, "1.0.0")).toBe("retired");
		expect(real.svc.activeRail()).toBeNull();
	});

	it("keeps a closed station closed when its creation is redelivered", () => {
		const { model, real } = setup();
		new Publish("1.0.0").run(model, real);
		new Activate("1.0.0").run(model, real);
		new Close().run(model, real);
		new Redeliver(0).run(model, real);
		expect(real.svc.snapshot()?.occupancy.status).toBe("closed");
		expect(real.svc.activeRail()?.contentHash).toBe(real.hashOf["1.0.0"]);
	});

	it("keeps a retired rail retired when a deactivation arrives late", () => {
		const { model, real } = setup();
		new Publish("1.0.0").run(model, real);
		new Retire("1.0.0").run(model, real);
		new Deactivate("1.0.0").run(model, real);
		expect(realStatus(real, "1.0.0")).toBe("retired");
	});
});
