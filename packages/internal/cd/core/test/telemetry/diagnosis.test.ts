import { expect, it } from "vitest";
import { createIncidentDiagnosis } from "../../src/telemetry/index.js";

const release = {
	version: "1.0",
	revision: "old",
	digest: `sha256:${"a".repeat(64)}`,
	commit: "b".repeat(40),
	ciRun: "42",
	promotionId: "pilot",
};
const service = {
	tenant: "one",
	project: "billing",
	service: "checkout",
	environment: "production",
	layer: "application",
	metric: "errors",
} as const;
const deployment = {
	stationId: "station",
	yardId: "yard",
	campId: "camp",
	provider: "aws",
	region: "us-west-1",
	baseline: release,
	candidate: {
		...release,
		revision: "new",
		version: "2.0",
		promotionId: "promotion",
	},
};
type Row = NonNullable<
	ReturnType<Parameters<typeof createIncidentDiagnosis>[2]>
>;
type Fact = Row extends infer T
	? T extends Row
		? Pick<T, "source" | "condition">
		: never
	: never;
const ctx = { tenant: "one", subject: "operator", now: () => 400000 };
const scope = { incident: "incident-1", subject: ctx.subject, owner: "oncall" };
function fixture(facts: Fact[]) {
	const rows: Row[] = [
		{ source: "release" as const, condition: "deployed" as const },
		...facts,
	].map((fact, i) => ({
		...fact,
		atMs: 390000 + i,
		evidence: String(i + 1).padStart(64, "0"),
		message: "customer-secret",
	}));
	const api = createIncidentDiagnosis(
		{ ...service, deployment },
		scope,
		(digest, key, subject) => {
			if (key !== api.scope || subject !== ctx.subject) return;
			return rows.find((r) => r.evidence === digest);
		},
	);
	const refs = rows.map((r) => r.evidence);
	return { api, rows, refs, run: () => api.diagnose(refs, ctx) };
}
const database: Fact[] = [
	{ source: "dependency", condition: "slow" },
	{ source: "trace", condition: "database-wait" },
];
const provider: Fact[] = [
	{ source: "traffic", condition: "errors" },
	{ source: "provider", condition: "saturated" },
];
const scenarios: [Fact[], string][] = [
	[database, "compare-database-spans"],
	[provider, "inspect-provider-quotas"],
	[
		[
			{ source: "certificate", condition: "expired" },
			{ source: "probe", condition: "expired" },
		],
		"verify-served-certificate",
	],
	[
		[
			{ source: "credential", condition: "outdated" },
			{ source: "log", condition: "auth-denied" },
		],
		"compare-credential-versions",
	],
	[
		[
			{ source: "disk", condition: "full" },
			{ source: "application", condition: "errors" },
		],
		"inspect-storage-growth",
	],
];
it.each(scenarios)(
	"limits paired signals to one read-only investigation %j",
	(facts, next) => {
		const { api, refs, run } = fixture(facts);
		const result = run();
		expect(result).toMatchObject({
			incident: scope.incident,
			owner: scope.owner,
			status: "investigate",
			causality: "unconfirmed",
			blastRadius: "read-only",
			next,
			prerequisites: refs.slice(1),
		});
		expect(JSON.stringify(result)).not.toContain("customer-secret");
		expect(api.diagnose([...refs.reverse(), ...refs], ctx)).toEqual(result);
	},
);
it("escalates gaps, conflicting readings and simultaneous failures", () => {
	for (const facts of [
		[],
		database.slice(0, 1),
		[...database, ...provider],
		[...database, { source: "dependency", condition: "healthy" } as const],
	]) {
		expect(fixture(facts).run()).toMatchObject({
			status: "escalate",
			next: "page-owner",
		});
	}
	const { api, refs, rows, run } = fixture(database);
	expect(api.diagnose(refs.slice(1), ctx).status).toBe("escalate");
	const second = rows.at(1);
	if (!second) throw Error();
	second.atMs = 360000;
	expect(run().status).toBe("escalate");
	second.atMs = 410000;
	expect(run().status).toBe("escalate");
});
it("rejects cross-scope, inaccessible, cancelled and over-budget reads", () => {
	const { api, refs } = fixture(provider);
	for (const patch of [
		{ subject: "unknown" },
		{ tenant: "other" },
		{ signal: AbortSignal.abort() },
	])
		expect(api.diagnose(refs, { ...ctx, ...patch })).toEqual({
			status: "denied",
		});
	expect(api.diagnose(["d".repeat(64)], ctx)).toEqual({ status: "denied" });
	expect(api.diagnose(Array(65).fill(refs[0]), ctx)).toEqual({
		status: "invalid",
	});
});

it("keeps secondary symptoms in the timeline without promoting them to independent diagnoses", () => {
	const traffic = { source: "traffic", condition: "errors" } as const;
	const app = { source: "application", condition: "errors" } as const;
	for (const [facts, next] of scenarios) {
		const extra: Fact[] = [traffic];
		if (next === "compare-database-spans") extra.push(app);
		if (next === "compare-credential-versions")
			extra.push({ source: "trace", condition: "auth-denied" });
		const { rows, run } = fixture([...facts, ...extra]);
		const report = run();
		expect(report).toMatchObject({
			next,
			blastRadius: "read-only",
			causality: "unconfirmed",
		});
		if (report.status !== "investigate") throw Error();
		expect(report.timeline).toHaveLength(rows.length);
	}
	expect(fixture([traffic, app]).run()).toMatchObject({ next: "page-owner" });
	expect(
		fixture([
			...database,
			traffic,
			{ source: "disk", condition: "full" },
		]).run(),
	).toMatchObject({ next: "page-owner" });
	expect(
		fixture([
			...database,
			traffic,
			{ source: "trace", condition: "auth-denied" },
		]).run(),
	).toMatchObject({ next: "page-owner" });
});

it("accepts an access denial from trace or log only with credential evidence", () => {
	const trace = { source: "trace", condition: "auth-denied" } as const;
	const log = { source: "log", condition: "auth-denied" } as const;
	const credential = { source: "credential", condition: "outdated" } as const;
	expect(fixture([trace, credential]).run()).toMatchObject({
		next: "compare-credential-versions",
		candidates: [{ pair: ["credential", "trace"], strength: 2 }],
	});
	expect(
		fixture([
			trace,
			credential,
			{ source: "trace", condition: "healthy" },
		]).run(),
	).toMatchObject({ next: "page-owner" });
	expect(fixture([trace, log]).run()).toMatchObject({ next: "page-owner" });
	expect(
		fixture([trace, credential, { source: "log", condition: "healthy" }]).run(),
	).toMatchObject({ next: "page-owner" });
});
