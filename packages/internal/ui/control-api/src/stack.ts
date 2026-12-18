import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { isJsonNumber, isJsonObject, isJsonString } from "@hobo/core/json";
import {
	type ApplicationStackHost,
	type ApplicationStackRecovery,
	createApplicationStack,
	planCompose,
} from "@hobo-labs/platform-sdk/operators";
import { type OperationsMount, observation } from "./operations.js";

type Session = NonNullable<Awaited<ReturnType<OperationsMount["resolve"]>>>;
type Input = Parameters<Session>[0];
type Command =
	| { intent: "status" }
	| { intent: "apply" | "backup" | "drill"; digest: string };

function command(body: Input): Command | undefined {
	if (!isJsonObject(body)) return;
	const { intent } = body;
	if (intent === "status" && Object.keys(body).length === 1) return { intent };
	if (intent !== "apply" && intent !== "backup" && intent !== "drill") return;
	const { confirm, digest } = body;
	if (
		Object.keys(body).length !== 3 ||
		confirm !== true ||
		!isJsonString(digest) ||
		!/^[a-f0-9]{64}$/u.test(digest)
	)
		return;
	return { intent, digest };
}

const denied = {
	code: 403,
	body: { status: "denied", reason: "resource_access" },
};
const stale = { code: 409, body: { status: "refused", reason: "stale" } };
const unavailable = {
	code: 503,
	body: { status: "unavailable", reason: "refresh_before_retry" },
};

function binding(host: ApplicationStackHost) {
	const {
		actor,
		authority,
		source,
		generation,
		domain,
		schedule,
		predecessor,
	} = host;
	return {
		actor,
		scope: authority.scope,
		catalogHash: authority.registry.catalogHash,
		source,
		generation,
		domain,
		schedule,
		predecessor,
		profile: host.database.profile,
	};
}

async function observed(session: Session, host: ApplicationStackHost) {
	const result = await session({ intent: "status" });
	const current = observation(result);
	if (result.status !== "observed" || !current)
		return { error: result.status === "unavailable" ? unavailable : denied };
	const { scope, fact } = current;
	const { tenant, project, environment } = host.authority.scope;
	if (
		scope.tenant !== tenant ||
		scope.project !== project ||
		scope.environment !== environment ||
		!isJsonString(scope.resource)
	)
		return { error: denied };
	const { condition, evidenceRef, rollbackRef, revision, observedAtMs } = fact;
	const now = Date.parse(host.clock.now());
	if (
		revision !== host.generation ||
		!isJsonString(condition) ||
		!isJsonString(evidenceRef) ||
		!isJsonString(rollbackRef) ||
		!isJsonNumber(observedAtMs) ||
		!Number.isSafeInteger(observedAtMs) ||
		!Number.isSafeInteger(now) ||
		observedAtMs < 0 ||
		observedAtMs > now ||
		now - observedAtMs >= 300000
	)
		return { error: stale };
	return {
		resource: scope.resource,
		fact: { revision, condition, evidenceRef, rollbackRef },
	};
}

export async function stackOperation(
	req: IncomingMessage,
	mount: OperationsMount,
	session: Session,
	body: Input,
) {
	const input = command(body);
	if (!input)
		return { code: 400, body: { status: "refused", reason: "invalid" } };
	const host = session.stack;
	if (!host)
		return { code: 404, body: { status: "refused", reason: "unsupported" } };
	const expected = structuredClone(binding(host));
	const initial = await observed(session, host);
	if (initial.error) return initial.error;
	if ((await host.authorize("inspect")) !== true) return denied;
	const plan = planCompose(host.source, host.authority);
	const spec = plan.plan.resources.find(
		(resource) => resource.name === initial.resource,
	)?.realizationParameters?.release;
	if (!isJsonObject(spec) || spec.role !== "web" || !isJsonObject(spec.route))
		return denied;
	let blocked: typeof denied | undefined;
	const authorize: ApplicationStackHost["authorize"] = async (
		action,
		digest,
	) => {
		const latest = await mount.resolve(req);
		const candidate = latest?.stack;
		if (
			!latest ||
			!candidate ||
			!isDeepStrictEqual(expected, binding(candidate)) ||
			!isDeepStrictEqual(expected, binding(host)) ||
			(await candidate.authorize(action, digest)) !== true
		) {
			blocked = denied;
			return false;
		}
		const current = await observed(latest, candidate);
		if (current.error) blocked = current.error;
		else if (
			current.resource !== initial.resource ||
			!isDeepStrictEqual(expected, binding(host)) ||
			!isDeepStrictEqual(expected, binding(candidate))
		)
			blocked = denied;
		else if (!isDeepStrictEqual(current.fact, initial.fact)) blocked = stale;
		return !blocked;
	};
	const stack = createApplicationStack({
		...host,
		authorize,
		bind: (consumer, ref) => host.bind(consumer, ref),
		capture: () => host.capture(),
	});
	try {
		let recovery: ApplicationStackRecovery | null = null;
		if (input.intent === "apply") {
			const review = await stack.review();
			if (
				review.service !== initial.resource ||
				review.planHash !== plan.planHash
			)
				return denied;
			if (review.digest !== input.digest || review.hold) return stale;
			recovery = (await stack.apply(input.digest)).recovery;
		} else if (input.intent !== "status") {
			try {
				recovery = await stack[input.intent](input.digest);
			} catch {
				if (blocked) return blocked;
				return (await stack.review()).digest !== input.digest
					? stale
					: unavailable;
			}
		}
		const { review, active, receipt } = await stack.status();
		if (!(await authorize("inspect"))) return blocked ?? denied;
		if (
			review.service !== initial.resource ||
			review.planHash !== plan.planHash
		)
			return denied;
		if (input.intent !== "status" && input.digest !== review.digest)
			return stale;
		if (input.intent === "apply" && (!active || !receipt)) return unavailable;
		const statuses = {
			status: "observed",
			apply: "applied",
			backup: "backed-up",
			drill: "drilled",
		};
		return {
			code: 200,
			body: {
				status: statuses[input.intent],
				review,
				active,
				receipt,
				recovery: recovery ?? receipt?.recovery ?? null,
			},
		};
	} catch {
		return blocked ?? unavailable;
	}
}
