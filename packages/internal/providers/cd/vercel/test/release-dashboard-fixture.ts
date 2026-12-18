import type { FeedRequest } from "@hobo/cd-core";

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
export const releaseId = digest(1);
const planId = digest(2);
const recordedAt = "2026-10-07T17:29:00Z";
const cursor = `11.${releaseId}.${"B".repeat(43)}`;
const selection = {
	releaseId,
	app: "checkout",
	version: "2.4.0",
	recordedAt,
	withdrawn: false,
};
const destinations = [
	["api", "east/shop", "requests", "Kubernetes", "unhealthy"],
	["ios", "publish", "users", "Apple", "unknown"],
	["android", "play", "devices", "Android", "healthy"],
	["web", "confirm", "requests", "Vercel", "unknown"],
	["worker", "verify", "assignments", "Workers", "stale"],
	["desktop", "restore", "devices", "Desktop", "healthy"],
];
const desired = destinations.map(
	([memberKey, stepId, unit, provider], index) => ({
		memberKey,
		stepId,
		provider,
		unit,
		campId: "east/shop",
		targetId: digest(index + 10),
		revision: digest(index + 20),
		predecessorId: "2.3.0",
		dependencyIds: index ? ["east/shop"] : [],
		percent: index === 2 ? 25 : 100,
		evidenceRefs: [digest(index + 30)],
		assurance: "identical-bytes",
		recovery: "restore",
	}),
);
const timeline = desired.map((_, index) => ({
	releaseId,
	planId,
	position: String(index + 3),
	operationId: digest(index + 40),
	type: "release.OperationAccepted",
	at: recordedAt,
}));
const route = {
	at: recordedAt,
	releaseId,
	planId,
	stepId: "east/shop",
	targetId: digest(10),
	memberKey: "api",
	service: "orders",
	provider: "kubernetes",
	productId: "kubernetes.deployment/v1",
	station: "team",
	junction: "express",
	camp: "east/shop",
	yard: "east",
	freightId: digest(60),
};
const trails = [
	{
		...route,
		type: "trail.Validated",
		position: "10",
		camp: "west/shop",
		yard: "west",
		setId: "set_11111111",
		physicalIdHash: digest(61),
	},
	{
		...route,
		type: "trail.Planned",
		position: "11",
		sourceSetId: "set_11111111",
		sourceCamp: "west/shop",
		setId: "set_22222222",
		dependsOn: ["inventory"],
	},
	{ ...route, type: "traffic.observed", position: "12", percent: 25 },
	{
		...route,
		type: "data.transferred",
		position: "13",
		authority: "target",
		generation: 2,
	},
];
const snapshot = {
	v: 1,
	...selection,
	assurance: "identical-bytes",
	desired,
	timeline,
	reasons: [],
	nextActions: [],
	health: "unknown",
};
function reply<T>(value: T, status = 200) {
	return {
		status,
		headers: {},
		body: new TextEncoder().encode(JSON.stringify({ ok: true, value })),
	};
}
export function releaseFixture() {
	const paths: string[] = [];
	async function handle({ headers, path, method }: FeedRequest) {
		paths.push(path);
		if (headers.cookie !== "session=north" || method !== "GET")
			return reply("private session diagnostic", 401);
		if (path === "/v1/cd/releases?limit=20")
			return reply({ v: 1, items: [selection], nextCursor: cursor });
		if (
			path === `/v1/cd/releases?limit=20&cursor=${encodeURIComponent(cursor)}`
		)
			return reply({ v: 1, items: [] });
		if (path === `/v1/cd/releases/${releaseId}`)
			return reply({ ...snapshot, trails });
		if (path === `/v1/cd/plans/${planId}`)
			return reply({ ...snapshot, planId });
		const index = timeline.findIndex(
			(event) => path === `/v1/cd/operations/${event.operationId}`,
		);
		const step = desired[index];
		if (!step) return reply("south tenant record", 404);
		const observed = {
			targetId: step.targetId,
			revision: step.revision,
			currentVersion: index === 5 ? "2.3.0" : "2.4.0",
			previousVersion: "2.3.0",
			observedAt: Date.parse(recordedAt),
			exposure: {
				unit: step.unit,
				numerator: index === 2 ? 23 : 100,
				denominator: 100,
			},
		};
		return reply({
			...snapshot,
			...timeline[index],
			desired: [step],
			stepId: step.stepId,
			targetId: step.targetId,
			state: "accepted",
			action: index === 5 ? "restore" : "deploy",
			health: destinations[index]?.[4],
			observed: index === 1 ? undefined : observed,
			reasons: index === 1 ? ["SOURCE_PENDING"] : [],
			pendingApprovals: index === 3 ? 1 : 0,
			nextActions: index === 0 ? ["recover"] : [],
		});
	}
	return { handle, paths };
}
