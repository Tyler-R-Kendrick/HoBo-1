import type { CdContext, CredentialResolver, Digest } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	canonicalJson,
	type DurableEventStore,
	guardTransport,
	type HttpTransport,
} from "@hobo-labs/core";
import { z } from "zod";
import type { StoreRequest } from "./cd-native.js";
import type { PlayBindings } from "./cd-play-version-adoption.js";
import {
	inspectStoreTransition,
	type PublicStoreObservation,
	type PublicStoreTarget,
	publicStoreTarget,
	type StoreAction,
	type StoreTransition,
	storeActions,
} from "./cd-store-transitions.js";
import { cloneAsJson, parseJsonValue } from "./json.js";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const territories = z
	.array(z.string().regex(/^[A-Z]{2,3}$/u))
	.min(1)
	.max(250);
const locales = z
	.array(z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u))
	.min(1)
	.max(250);
export const storeExposure = z.strictObject({
	target: publicStoreTarget,
	targetId: digest,
	stepId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
	credentialRef: z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]{1,96}$/u),
	territories,
	locales,
	scheduledAt: z.number().int().nonnegative(),
	action: z.union([z.literal("inspect"), z.enum(storeActions)]),
	expectedState: digest.optional(),
	fraction: z.number().gt(0).lt(1).optional(),
	correctionFor: digest.optional(),
});
export type StoreExposure = z.infer<typeof storeExposure>;
const hash = <T>(input: T) =>
	sha256Digest(Buffer.from(canonicalJson(cloneAsJson(input))));
const fingerprint = (value: string): Digest => {
	if (!digest.safeParse(value).success) throw new Error("Invalid fingerprint");
	return `sha256:${value.slice(7)}`;
};
type Capability = Readonly<{
	tenant: string;
	store: PublicStoreTarget["store"];
	account: string;
	app: string;
	build: string;
	credentialRef: string;
	locales: readonly string[];
	territories: readonly string[];
	actions: readonly StoreAction[];
	firstRelease: boolean;
	observedAt: number;
	expiresAt: number;
	inspectionEdit?: string;
	playReview?: "waiting" | "approved" | "manual" | "rejected";
	health: "healthy" | "unhealthy" | "unknown";
	exposedClients: number;
	exposureEvidence: Digest;
	signed: Readonly<{
		serial: number;
		evidenceDigest: Digest;
		expiresAt: number;
		verified: boolean;
	}>;
}>;
type Grant = Readonly<{
	audience: "public";
	requestDigest: Digest;
	decisionId: Digest;
	independent: boolean;
	issuedAt: number;
	expiresAt: number;
}>;
export type StoreExposureHost = Pick<
	PlayBindings,
	"perform" | "plan" | "lease" | "ctx"
> &
	Readonly<{
		publicEnabled?: boolean;
		http: HttpTransport;
		credentials: CredentialResolver;
		store: DurableEventStore;
		capabilities(t: PublicStoreTarget, ctx: CdContext): Promise<Capability>;
		authorize(
			input: StoreExposure,
			requestDigest: Digest,
			ctx: CdContext,
		): Promise<Grant | undefined>;
	}>;
type Result =
	| {
			state:
				| "observed"
				| "manual"
				| "pending"
				| "confirmed"
				| "uncertain"
				| "corrective-pending";
			observation: PublicStoreObservation;
			actions: readonly StoreAction[];
			fingerprint: Digest;
			installedClients: "unchanged";
			databaseRestored: false;
			exposedClients: number;
	  }
	| {
			state: "blocked";
			reason:
				| "WRONG_TARGET"
				| "STALE_PLAN"
				| "APPROVAL_REQUIRED"
				| "INCOMPATIBLE"
				| "INSUFFICIENT_EVIDENCE";
	  };

function equalSet(left: readonly string[], right: readonly string[]) {
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		new Set(right).size === right.length &&
		left.every((value) => right.includes(value))
	);
}
function bound(t: StoreExposure, c: Capability, ctx: CdContext) {
	const now = ctx.now();
	return (
		c.tenant === ctx.tenant &&
		c.app === t.target.app &&
		c.store === t.target.store &&
		c.account === t.target.account &&
		c.build === t.target.build &&
		c.credentialRef === t.credentialRef &&
		(c.firstRelease === true || c.firstRelease === false) &&
		Number.isSafeInteger(c.observedAt) &&
		Number.isSafeInteger(c.expiresAt) &&
		(t.target.store !== "play" || c.signed.serial === Number(t.target.build)) &&
		equalSet(t.locales, c.locales) &&
		equalSet(t.territories, c.territories) &&
		c.observedAt <= now &&
		now - c.observedAt < 90000 &&
		now < c.expiresAt &&
		Number.isSafeInteger(c.exposedClients) &&
		c.exposedClients >= 0 &&
		digest.safeParse(c.exposureEvidence).success &&
		Number.isSafeInteger(c.signed.serial) &&
		c.signed.serial > 0 &&
		digest.safeParse(c.signed.evidenceDigest).success
	);
}
function session(
	t: StoreExposure,
	host: StoreExposureHost,
	write?: () => Promise<boolean>,
): StoreRequest {
	const domain =
		t.target.store === "apple"
			? "api.appstoreconnect.apple.com"
			: "androidpublisher.googleapis.com";
	const prefix =
		t.target.store === "apple"
			? "/v1/"
			: `/androidpublisher/v3/applications/${t.target.app}/edits/`;
	const transport = guardTransport(host.http, {
		allowedHosts: [domain],
		allowedPathPrefixes: [prefix],
		maxTimeoutMs: 15000,
		maxResponseBytes: 4194304,
	});
	return async (method, path, body) => {
		const { ctx } = host;
		ctx.signal?.throwIfAborted();
		const { token } = await host.credentials.resolve(
			t.credentialRef,
			`cd-public:${host.lease.campId}`,
		);
		if (!token || /[\r\n]/u.test(token) || !path.startsWith(prefix))
			throw new Error("Invalid public store session");
		if (method !== "GET" && (!write || !(await write())))
			throw new Error("Stale public grant");
		ctx.signal?.throwIfAborted();
		const result = await transport({
			url: `https://${domain}${path}`,
			method,
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			...(body === undefined ? undefined : { body: JSON.stringify(body) }),
			timeoutMs: 15000,
			maxResponseBytes: 4194304,
		});
		if (result.status < 200 || result.status >= 300)
			throw new Error("Public operation unconfirmed");
		return result.status === 204 ? null : parseJsonValue(result.body);
	};
}
const incident = z.strictObject({
	planDigest: digest,
	serial: z.number().int().positive(),
	signedEvidence: digest,
	build: z.string(),
	exposedClients: z.number().int().nonnegative(),
	exposureEvidence: digest,
	reason: z.enum(["rejected", "unhealthy"]),
});
async function holds(
	host: StoreExposureHost,
	t: StoreExposure,
	c: Capability,
	observation: PublicStoreObservation,
) {
	const { ctx, store, plan } = host;
	const streamId = `cd-store-hold-${hash([ctx.tenant, t.target.store, t.target.account, t.target.app])}`;
	let active: z.infer<typeof incident> | undefined;
	let seq = 0;
	for await (const event of store.read(streamId)) {
		if (
			event.tenant !== ctx.tenant ||
			event.seq !== ++seq ||
			event.v !== 1 ||
			event.type !== "release.StoreExposureFrozen"
		)
			throw new Error("Invalid exposure history");
		const row = incident.parse(event.data);
		if (!active || row.serial >= active.serial) active = row;
	}
	const rejected = observation.review === "rejected";
	if (rejected || c.health === "unhealthy") {
		const row = incident.parse({
			planDigest: plan.planDigest,
			build: t.target.build,
			signedEvidence: c.signed.evidenceDigest,
			serial: c.signed.serial,
			exposedClients: Math.max(c.exposedClients, active?.exposedClients ?? 0),
			exposureEvidence: c.exposureEvidence,
			reason: rejected ? "rejected" : "unhealthy",
		});
		if (
			!active ||
			row.serial > active.serial ||
			(row.serial === active.serial &&
				row.exposedClients > active.exposedClients)
		) {
			await store.append(
				streamId,
				[
					{
						type: "release.StoreExposureFrozen",
						data: cloneAsJson(row),
						meta: { idempotencyKey: hash(row) },
					},
				],
				{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: seq },
			);
			active = row;
		}
	}
	const corrective =
		active &&
		t.correctionFor === active.planDigest &&
		plan.planDigest !== active.planDigest &&
		t.target.build !== active.build &&
		c.signed.serial > active.serial &&
		c.signed.evidenceDigest !== active.signedEvidence &&
		c.signed.verified === true &&
		c.signed.expiresAt > ctx.now();
	return {
		frozen: !!active && !corrective,
		exposedClients: Math.max(active?.exposedClients ?? 0, c.exposedClients),
	};
}
function applied(
	action: StoreAction,
	seen: PublicStoreObservation,
	fraction?: number,
) {
	switch (action) {
		case "submit":
			return seen.review === "waiting" || seen.review === "approved";
		case "release":
			return seen.available;
		case "phase":
			return seen.phase === "inactive" || seen.phase === "active";
		case "promote":
			return seen.review === "draft";
		case "rollout":
			return seen.available && seen.eligibleFraction === fraction;
		case "pause":
		case "halt":
			return seen.paused;
		case "resume":
			return !seen.paused && (seen.phase === "active" || seen.available);
		case "complete":
			return (
				seen.available &&
				(seen.phase === "complete" || seen.eligibleFraction === 1)
			);
	}
}
function allowed(t: StoreTransition, c: Capability, frozen: boolean) {
	return t.actions.filter(
		(a) =>
			c.actions.includes(a) &&
			(t.observation.review !== "waiting" || a === "halt") &&
			((!frozen && c.health === "healthy") || a === "pause" || a === "halt"),
	);
}
export async function reconcileStoreExposure(
	input: StoreExposure,
	host: StoreExposureHost,
): Promise<Result> {
	let dispatched = false;
	let prior: Result | undefined;
	try {
		const { ctx, plan, lease } = host;
		const parsed = storeExposure.safeParse(input);
		if (
			!parsed.success ||
			!ctx.tenant ||
			ctx.tenant !== plan.tenant ||
			ctx.signal?.aborted
		)
			return { state: "blocked", reason: "WRONG_TARGET" };
		const t = parsed.data;
		const { target, action, fraction } = t;
		if ((action === "rollout") !== (fraction !== undefined))
			return { state: "blocked", reason: "INCOMPATIBLE" };
		async function read() {
			const c = await host.capabilities(target, ctx);
			if (!bound(t, c, ctx)) throw new Error("Wrong scope");
			const transition = await inspectStoreTransition(
				target,
				session(t, host),
				c.firstRelease,
				c.inspectionEdit,
				c.playReview,
			);
			const hold = await holds(host, t, c, transition.observation);
			const result: Result = {
				state: hold.frozen ? "corrective-pending" : "observed",
				observation: transition.observation,
				actions: allowed(transition, c, hold.frozen),
				fingerprint: transition.fingerprint,
				installedClients: "unchanged",
				databaseRestored: false,
				exposedClients: hold.exposedClients,
			};
			return { result, c };
		}
		const { result, c } = await read();
		prior = result;
		if (action === "inspect") return result;
		if (
			result.state === "corrective-pending" &&
			!result.actions.includes(action)
		)
			return result;
		if (
			!host.publicEnabled ||
			!c.actions.includes(action) ||
			result.observation.review === "manual"
		)
			return { ...result, state: "manual" };
		if (
			!result.actions.includes(action) ||
			(fraction !== undefined &&
				fraction <= (result.observation.eligibleFraction ?? 0))
		)
			return { state: "blocked", reason: "INCOMPATIBLE" };
		if (t.expectedState !== result.fingerprint)
			return { state: "blocked", reason: "STALE_PLAN" };
		const requestDigest = hash([
			plan.tenant,
			plan.planDigest,
			plan.generation,
			plan.expiresAt,
			t,
			c.signed.evidenceDigest,
		]);
		const valid = async () => {
			const account = await host.capabilities(target, ctx);
			if (
				!bound(t, account, ctx) ||
				account.firstRelease !== c.firstRelease ||
				!account.actions.includes(action) ||
				account.signed.evidenceDigest !== c.signed.evidenceDigest ||
				account.signed.verified !== true ||
				account.signed.expiresAt <= ctx.now() ||
				(account.health !== "healthy" &&
					action !== "pause" &&
					action !== "halt") ||
				(account.playReview !== c.playReview && target.store === "play")
			)
				return false;
			const grant = await host.authorize(t, requestDigest, ctx);
			const now = ctx.now();
			return (
				grant?.audience === "public" &&
				grant.independent === true &&
				digest.safeParse(grant.decisionId).success &&
				grant.requestDigest === requestDigest &&
				Number.isSafeInteger(grant.issuedAt) &&
				Number.isSafeInteger(grant.expiresAt) &&
				grant.issuedAt <= now &&
				now - grant.issuedAt < 90000 &&
				now < grant.expiresAt &&
				t.scheduledAt <= now &&
				now < plan.expiresAt &&
				lease.fence > 0n &&
				now < lease.expiresAtMs &&
				host.publicEnabled === true &&
				bound(t, c, ctx) &&
				bound(t, account, ctx) &&
				account.signed.expiresAt > now &&
				!ctx.signal?.aborted &&
				c.signed.verified === true &&
				now < c.signed.expiresAt
			);
		};
		if (!(await valid()))
			return { state: "blocked", reason: "APPROVAL_REQUIRED" };
		const operation = {
			plan,
			targetId: fingerprint(t.targetId),
			stepId: t.stepId,
			action,
			requestDigest,
			idempotencyKey: hash([
				plan.tenant,
				plan.planDigest,
				t.targetId,
				t.stepId,
				action,
				plan.generation,
			]),
		};
		dispatched = true;
		const done = await host.perform(
			operation,
			lease,
			{
				idempotent: false,
				async observe() {
					const { result: fresh } = await read();
					return applied(action, fresh.observation, fraction)
						? { status: "accepted", evidenceDigest: fresh.fingerprint }
						: { status: "unknown" };
				},
				async send() {
					const fresh = await host.capabilities(target, ctx);
					if (
						!bound(t, fresh, ctx) ||
						fresh.signed.evidenceDigest !== c.signed.evidenceDigest ||
						!fresh.signed.verified ||
						fresh.signed.expiresAt <= ctx.now()
					)
						throw new Error("Invalid evidence");
					const current = await inspectStoreTransition(
						target,
						session(t, host, valid),
						fresh.firstRelease,
						fresh.inspectionEdit,
						fresh.playReview,
					);
					const guard = await holds(host, t, fresh, current.observation);
					if (
						current.fingerprint !== t.expectedState ||
						!allowed(current, fresh, guard.frozen).includes(action)
					)
						throw new Error("Stale public transition");
					await current.apply(action, fraction);
					return requestDigest;
				},
			},
			ctx,
		);
		const { result: observed } = await read();
		if (observed.state === "corrective-pending") return observed;
		if (!done.ok || done.value.status !== "accepted")
			return { ...observed, state: "uncertain" };
		return {
			...observed,
			state: applied(action, observed.observation, fraction)
				? "confirmed"
				: "pending",
		};
	} catch {
		if (dispatched && prior && prior.state !== "blocked")
			return { ...prior, state: "uncertain" };
		return { state: "blocked", reason: "INSUFFICIENT_EVIDENCE" };
	}
}
