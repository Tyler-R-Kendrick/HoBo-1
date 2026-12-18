import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type ActiveSvidRecord,
	createInMemoryVault,
	type IdentityService,
	type ScopedTokenGrant,
	TokenBroker,
} from "../src/index.js";
import {
	FIXTURE_NOW,
	fixtureIdentityService,
	issueFixtureSvid,
	sharedKeyKms,
} from "./support/issued-svid.js";

const TENANTS = ["tenant-a", "tenant-b"] as const;
const AGENTS = ["deployer", "auditor"] as const;
const NAMESPACES = ["hobo-broker", "hobo-gateway"] as const;
const VERBS = ["read", "write"] as const;
type Verb = (typeof VERBS)[number];
type Standing = "live" | "renewed" | "retired";

type ModelSvid = {
	real: ActiveSvidRecord;
	tenant: string;
	subject: string;
	namespace: string;
	verbs: ReadonlySet<Verb>;
	standing: Standing;
};

type ModelGrant = {
	real: ScopedTokenGrant;
	source: ModelSvid;
	verb: Verb;
	revoked: boolean;
};

type Model = { svids: ModelSvid[]; grants: ModelGrant[]; next: number };

type Real = { identity: IdentityService; broker: TokenBroker };

const usable = (svid: ModelSvid) => svid.standing !== "retired";

const scopeOf = (verbs: readonly Verb[]) => ({
	port: "database",
	resource: "shop.db",
	verbs: [...verbs],
});

function pick<T>(items: readonly T[], index: number): T | undefined {
	return items.length === 0 ? undefined : items[index % items.length];
}

class Issue implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly tenant: number,
		readonly agent: number,
		readonly namespace: number,
		readonly verbs: readonly Verb[],
	) {}
	check() {
		return true;
	}
	async run(model: Model, real: Real) {
		const tenant = TENANTS[this.tenant] ?? "tenant-a";
		const svid = await issueFixtureSvid(real.identity, {
			tenant,
			agentName: AGENTS[this.agent] ?? "deployer",
			scope: scopeOf(this.verbs),
			audience: NAMESPACES[this.namespace] ?? "hobo-broker",
			runId: `run-${model.next}`,
		});
		model.next += 1;
		model.svids.push({
			real: svid,
			tenant,
			subject: svid.subject,
			namespace: svid.authority.namespace,
			verbs: new Set(this.verbs),
			standing: "live",
		});
	}
	toString() {
		return `issue(${this.tenant},${this.agent},${this.namespace},${this.verbs})`;
	}
}

class Rotate implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly svid: number,
		readonly verbs: readonly Verb[],
	) {}
	check(model: Readonly<Model>) {
		return model.svids.length > 0;
	}
	async run(model: Model, real: Real) {
		const current = pick(model.svids, this.svid);
		if (!current) return;
		const result = await real.identity.rotateSvidWithScope({
			identityId: current.real.identityId,
			requestedScope: scopeOf(this.verbs),
			now: FIXTURE_NOW,
		});
		const narrows = this.verbs.every((verb) => current.verbs.has(verb));
		const allowed = current.standing === "live" && narrows;
		expect(result.status).toBe(allowed ? "rotated" : "denied");
		if (result.status !== "rotated") return;
		const verbs = new Set(this.verbs);
		expect([...verbs].every((verb) => current.verbs.has(verb))).toBe(true);
		current.standing =
			verbs.size === current.verbs.size ? "renewed" : "retired";
		model.svids.push({
			real: result.svid,
			tenant: current.tenant,
			subject: current.subject,
			namespace: current.namespace,
			verbs,
			standing: "live",
		});
	}
	toString() {
		return `rotate(${this.svid},${this.verbs})`;
	}
}

class RevokeSvid implements fc.AsyncCommand<Model, Real> {
	constructor(readonly svid: number) {}
	check(model: Readonly<Model>) {
		return model.svids.length > 0;
	}
	async run(model: Model, real: Real) {
		const current = pick(model.svids, this.svid);
		if (!current) return;
		const result = real.identity.revokeSvid({
			identityId: current.real.identityId,
			reason: "role-removed",
			now: FIXTURE_NOW,
		});
		expect(result.status).toBe("revoked");
		current.standing = "retired";
	}
	toString() {
		return `revokeSvid(${this.svid})`;
	}
}

class Grant implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly svid: number,
		readonly verb: Verb,
	) {}
	check(model: Readonly<Model>) {
		return model.svids.length > 0;
	}
	async run(model: Model, real: Real) {
		const source = pick(model.svids, this.svid);
		if (!source) return;
		const result = real.broker.grantForDeploy({
			svid: source.real,
			scope: { port: "database", resource: "shop.db", action: this.verb },
			deployId: `deploy-${model.next}`,
			now: FIXTURE_NOW,
		});
		model.next += 1;
		const allowed = usable(source) && source.verbs.has(this.verb);
		expect(result.status).toBe(allowed ? "granted" : "denied");
		if (result.status !== "granted") return;
		expect(result.grant.authority).toMatchObject({
			subject: source.subject,
			tenant: source.tenant,
			namespace: source.namespace,
		});
		expect(Object.isFrozen(result.grant.authority.scope)).toBe(true);
		model.grants.push({
			real: result.grant,
			source,
			verb: this.verb,
			revoked: false,
		});
	}
	toString() {
		return `grant(${this.svid},${this.verb})`;
	}
}

class RevokeGrant implements fc.AsyncCommand<Model, Real> {
	constructor(readonly grant: number) {}
	check(model: Readonly<Model>) {
		return model.grants.length > 0;
	}
	async run(model: Model, real: Real) {
		const grant = pick(model.grants, this.grant);
		if (!grant) return;
		real.broker.revokeToken({
			grantId: grant.real.grantId,
			reason: "operator",
			now: FIXTURE_NOW,
		});
		grant.revoked = true;
	}
	toString() {
		return `revokeGrant(${this.grant})`;
	}
}

class Use implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly grant: number,
		readonly principal: number,
	) {}
	check(model: Readonly<Model>) {
		return model.grants.length > 0;
	}
	async run(model: Model, real: Real) {
		const grant = pick(model.grants, this.grant);
		const principal = pick(model.svids, this.principal);
		if (!grant || !principal) return;
		const result = real.broker.useToken({
			grant: grant.real,
			principal: principal.real,
			now: FIXTURE_NOW,
		});
		const allowed =
			!grant.revoked &&
			usable(grant.source) &&
			usable(principal) &&
			principal.subject === grant.source.subject &&
			principal.tenant === grant.source.tenant &&
			principal.namespace === grant.source.namespace &&
			principal.verbs.has(grant.verb);
		expect(result.status).toBe(allowed ? "used" : "denied");
		if (result.status !== "used") return;
		expect(principal.tenant).toBe(grant.source.tenant);
		expect(principal.verbs.has(grant.verb)).toBe(true);
		expect(result.events[0]?.tenant).toBe(principal.tenant);
	}
	toString() {
		return `use(${this.grant},${this.principal})`;
	}
}

class Authenticate implements fc.AsyncCommand<Model, Real> {
	constructor(readonly svid: number) {}
	check(model: Readonly<Model>) {
		return model.svids.length > 0;
	}
	async run(model: Model, real: Real) {
		const current = pick(model.svids, this.svid);
		if (!current) return;
		const result = await real.identity.authenticateAtGateway({
			token: current.real.token,
			audience: current.namespace,
			now: FIXTURE_NOW,
		});
		expect(result.status).toBe(usable(current) ? "authenticated" : "denied");
		if (result.status !== "authenticated") return;
		expect(result.principal).toBe(current.real);
		expect(result.tenant).toBe(current.tenant);
	}
	toString() {
		return `authenticate(${this.svid})`;
	}
}

const verbs = fc.subarray([...VERBS], { minLength: 1 });
const index = fc.nat({ max: 5 });
const commands = [
	fc
		.tuple(fc.nat({ max: 1 }), fc.nat({ max: 1 }), fc.nat({ max: 1 }), verbs)
		.map(([t, a, n, v]) => new Issue(t, a, n, v)),
	fc
		.tuple(fc.nat({ max: 1 }), fc.nat({ max: 1 }), verbs)
		.map(([t, n, v]) => new Issue(t, 0, n, v)),
	fc.tuple(index, verbs).map(([s, v]) => new Rotate(s, v)),
	index.map((s) => new RevokeSvid(s)),
	fc.tuple(index, fc.constantFrom(...VERBS)).map(([s, v]) => new Grant(s, v)),
	index.map((g) => new RevokeGrant(g)),
	fc.tuple(index, index).map(([g, p]) => new Use(g, p)),
	index.map((s) => new Authenticate(s)),
];

describe("identity-core authority follows the issue/rotate/revoke/use model", () => {
	it("never uses authority across tenants, after revocation or beyond the current role", async () => {
		const kms = sharedKeyKms;
		await fc.assert(
			fc.asyncProperty(
				fc.commands(commands, { maxCommands: 40, size: "max" }),
				(cmds) => {
					const identity = fixtureIdentityService({
						kms: kms(),
						ttlSeconds: 900,
						renewalGraceSeconds: 900,
					});
					const broker = new TokenBroker({
						vault: createInMemoryVault({
							reference: "tokenref://vault/model",
							rootSecret: "fixture-model-root-DO-NOT-SHIP",
						}),
						identity,
						audience: "provider-sts",
					});
					return fc.asyncModelRun(
						() => ({
							model: { svids: [], grants: [], next: 0 },
							real: { identity, broker },
						}),
						cmds,
					);
				},
			),
			{ numRuns: 200, seed: 1217 },
		);
	}, 120_000);
});
