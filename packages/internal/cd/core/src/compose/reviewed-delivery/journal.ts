import { isDeepStrictEqual } from "node:util";
import { parseDigest } from "../../artifacts/digest.js";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	objectAt,
	stringAt,
} from "../../freight/json.js";
import type { CdContext } from "../../ports.js";
import {
	planIdentity,
	type ReviewedPlan,
	releaseGenerationStream,
} from "../../promotion/release-plan.js";
import type { DeliveryHost, DeliveryInput } from "./contracts.js";
export function unavailable(): never {
	throw new Error("Release authority unavailable");
}
export function digest(value: string) {
	return parseDigest(value) ?? unavailable();
}

type ReviewedIdentity = Pick<
	ReviewedPlan,
	"tenant" | "releaseId" | "planDigest"
>;
export const reviewStream = (p: ReviewedIdentity) =>
	`cd-release-controller-${p.planDigest}`;
export async function reviewed(runtime: DeliveryHost, p: ReviewedIdentity) {
	let version = 0;
	let proposer: CdContext["principal"] | undefined;
	let approver: CdContext["principal"] | undefined;
	let decision: "approved" | "rejected" | undefined;
	for await (const event of runtime.store.read(reviewStream(p))) {
		if (
			event.tenant !== p.tenant ||
			event.v !== 1 ||
			event.seq !== ++version ||
			!isJsonObject(event.data) ||
			event.data.planDigest !== p.planDigest ||
			event.data.releaseId !== p.releaseId ||
			!isDeepStrictEqual(event.data.plan, p) ||
			!isJsonString(event.data.operationId) ||
			!parseDigest(event.data.operationId) ||
			!isJsonString(event.data.requestDigest) ||
			!parseDigest(event.data.requestDigest)
		)
			return unavailable();
		if (version === 1 && event.type === "release.PlanProposed")
			proposer = event.actor;
		else if (version === 2 && event.type === "release.PlanApproved") {
			decision = "approved";
			approver = event.actor;
		} else if (version === 2 && event.type === "release.PlanRejected")
			decision = "rejected";
		else return unavailable();
	}
	return { version, proposer, approver, decision };
}

export async function precedingAssignments(
	host: DeliveryHost,
	input: DeliveryInput,
) {
	const { tenant, target, generation } = input;
	const stream = releaseGenerationStream(tenant, target.app);
	const lane = [];
	let seq = 0;
	for await (const event of host.store.read(stream)) {
		if (event.seq > generation) break;
		const data = event.data;
		if (
			event.tenant !== tenant ||
			event.v !== 1 ||
			event.type !== "release.PlanAccepted" ||
			event.seq !== ++seq ||
			!isJsonObject(data) ||
			data.generation !== seq
		)
			return unavailable();
		const { planDigest: identity, ...snapshot } =
			objectAt(data, "plan") ?? unavailable();
		if (
			snapshot.generation !== seq - 1 ||
			snapshot.tenant !== tenant ||
			snapshot.app !== target.app ||
			!isJsonArray(snapshot.assignments)
		)
			return unavailable();
		const steps = snapshot.assignments.filter(
			(s) => isJsonObject(s) && isDeepStrictEqual(s.target, target),
		);
		if (!steps.length) continue;
		const step = steps[0];
		const releaseId = stringAt(data, "releaseId");
		const planDigest = planIdentity(snapshot);
		if (
			!releaseId ||
			data.planDigest !== planDigest ||
			identity !== planDigest ||
			snapshot.releaseId !== releaseId ||
			steps.length !== 1 ||
			!isJsonObject(step) ||
			!isJsonNumber(snapshot.expiresAt)
		)
			return unavailable();
		const plan = {
			...snapshot,
			tenant,
			releaseId,
			planDigest,
			generation: seq - 1,
			expiresAt: snapshot.expiresAt,
		};
		lane.push({ step, plan });
		if (lane.length > 2) lane.shift();
	}
	if (seq !== generation || lane.length !== 2) return unavailable();
	return lane;
}
