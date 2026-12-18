import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { parseOperationName } from "../_generated/cue/management/parse.js";

export type ProjectScope = Readonly<{ tenant: string; environment: string }>;
export type RouteRule = ProjectScope &
	Readonly<{
		id: string;
		host: string;
		path: string;
		service: string;
		change: string;
		visibility: "public" | "private";
		requestsPerMinute: number;
	}>;
export type NetworkEvidence = Readonly<{
	verifiedHosts: ReadonlySet<string>;
	privateNetwork: boolean;
	tunnel: boolean;
}>;

function sameScope(a: ProjectScope, b: ProjectScope) {
	return a.tenant === b.tenant && a.environment === b.environment;
}
export function canonicalDomain(value: string) {
	if (!value || /[\s%#?@:/\\]/u.test(value))
		throw new Error("Use a hostname without a scheme, path or credentials");
	const name = domainToASCII(value).toLowerCase().replace(/\.$/u, "");
	if (
		name.length > 253 ||
		isIP(name) ||
		!name.includes(".") ||
		!name
			.split(".")
			.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
	)
		throw new Error("Invalid hostname");
	return name;
}

function prefix(path: string) {
	if (
		!path.startsWith("/") ||
		/[\p{Cc}\s\\#?%]/u.test(path) ||
		path.includes("//") ||
		path.split("/").some((item) => item === "." || item === "..")
	)
		throw new Error(
			"Use an unencoded absolute path without traversal or empty segments",
		);
	return path === "/" ? path : path.replace(/\/$/u, "");
}

function check(rule: RouteRule) {
	if (
		!(
			Number.isSafeInteger(rule.requestsPerMinute) && rule.requestsPerMinute > 0
		)
	)
		throw new Error("Invalid rate limit");
	if (rule.visibility !== "public" && rule.visibility !== "private")
		throw new Error("Invalid visibility");
	return {
		tenant: parseOperationName(rule.tenant),
		environment: parseOperationName(rule.environment),
		id: parseOperationName(rule.id),
		host: canonicalDomain(rule.host),
		path: prefix(rule.path),
		service: parseOperationName(rule.service),
		change: parseOperationName(rule.change),
		visibility: rule.visibility,
		requestsPerMinute: rule.requestsPerMinute,
	};
}

export function routeTable(
	scope: ProjectScope,
	rules: readonly RouteRule[],
	network: NetworkEvidence,
) {
	const ids = new Set<string>();
	const owned = rules.filter((r) => sameScope(scope, r)).map(check);
	return owned
		.map((route) => {
			if (ids.has(route.id)) throw new Error("Duplicate route identity");
			ids.add(route.id);
			const conflict = rules.some(
				(other) =>
					!sameScope(scope, other) &&
					canonicalDomain(other.host) === route.host,
			);
			const tie = owned.some(
				(other) =>
					other.id !== route.id &&
					route.host === other.host &&
					route.path === other.path,
			);
			const block = conflict
				? "hostname-in-use"
				: tie
					? "ambiguous"
					: route.visibility === "private"
						? network.privateNetwork !== true
							? "private-network-required"
							: undefined
						: network.verifiedHosts.has(route.host) !== true
							? "verify-domain"
							: undefined;
			const alternatives: string[] = [];
			if (network.privateNetwork === true) alternatives.push("private");
			if (network.tunnel === true) alternatives.push("tunnel");
			return {
				...route,
				block,
				alternatives,
				changeLink: `/projects/changes/${encodeURIComponent(route.change)}`,
			};
		})
		.sort((a, b) => b.path.length - a.path.length || (a.id < b.id ? -1 : 1));
}

export function previewRoute(
	scope: ProjectScope,
	rules: readonly RouteRule[],
	network: NetworkEvidence,
	sampleUrl: string,
) {
	if (!/^https:\/\/[^/?#]+(?:\/|$)/iu.test(sampleUrl))
		throw new Error("Expected an HTTPS sample URL");
	const raw = sampleUrl.split(/[?#]/u)[0] ?? "";
	if (/[\\%\s]/u.test(raw) || /\/\.{1,2}(?:\/|$)/u.test(raw))
		throw new Error("Ambiguous sample URL");
	const url = new URL(sampleUrl);
	if (url.username || url.password || url.port)
		throw new Error("Use a hostname and path without credentials or port");
	const path = prefix(url.pathname);
	const host = canonicalDomain(url.hostname);
	const match = routeTable(scope, rules, network).find(
		(r) =>
			r.host === host &&
			(r.path === "/" || path === r.path || path.startsWith(`${r.path}/`)),
	);
	if (!match) return { status: "blocked", reason: "no-route" } as const;
	if (match.block || match.visibility === "private")
		return {
			status: "blocked",
			reason: match.block ?? "private-only",
			alternatives: match.alternatives,
		} as const;
	return { status: "matched", route: match } as const;
}

export function routeChanges(
	scope: ProjectScope,
	before: readonly RouteRule[],
	after: readonly RouteRule[],
	network: NetworkEvidence,
) {
	const rows = (rules: readonly RouteRule[]) =>
		new Map(routeTable(scope, rules, network).map((row) => [row.id, row]));
	const old = rows(before),
		next = rows(after);
	return [...new Set([...old.keys(), ...next.keys()])].sort().flatMap((id) => {
		const prior = old.get(id),
			current = next.get(id);
		return JSON.stringify(prior) === JSON.stringify(current)
			? []
			: [
					{
						id,
						before: prior,
						after: current,
						changeLink: (current ?? prior)?.changeLink,
					},
				];
	});
}

export type DnsTarget = Readonly<{ target: string; ttlSeconds: number }>;
export type DomainObservation = Readonly<{
	record: DnsTarget | null;
	revision: string;
	ownership: "owned" | "vacant" | "foreign";
	challengeMatched: boolean;
	certificate: "pending" | "valid" | "renewal-failed";
	httpsHealthy: boolean;
	routeRevision: string;
}>;
export type DomainIntent = ProjectScope &
	Readonly<{
		host: string;
		fallback: string;
		desired: DnsTarget;
		routeRevision: string;
		proof: string;
		challengeExpiresMs: number;
	}>;
export interface DomainAuthority {
	observe: (intent: DomainIntent) => Promise<DomainObservation>;
	authorize: (review: DomainReview) => Promise<boolean>;
	replaceOwned: (change: DomainReview) => Promise<DomainObservation>;
	switchVerified: (
		change: DomainReview,
		evidence: DomainObservation,
	) => Promise<void>;
}

function record(value: DnsTarget | null) {
	if (value === null) return null;
	if (
		!Number.isSafeInteger(value.ttlSeconds) ||
		value.ttlSeconds < 1 ||
		value.ttlSeconds > 2147483647
	)
		throw new Error("Invalid TTL");
	return {
		target: canonicalDomain(value.target),
		ttlSeconds: value.ttlSeconds,
	};
}
function challengeCurrent(intent: DomainIntent, now: number) {
	return (
		Number.isSafeInteger(now) &&
		now >= 0 &&
		Number.isSafeInteger(intent.challengeExpiresMs) &&
		now < intent.challengeExpiresMs
	);
}
function proposal(
	input: DomainIntent,
	current: DomainObservation,
	now: number,
) {
	const host = canonicalDomain(input.host),
		desired = record(input.desired);
	const before = record(current.record);
	const intent = {
		tenant: parseOperationName(input.tenant),
		environment: parseOperationName(input.environment),
		host,
		fallback: canonicalDomain(input.fallback),
		desired: input.desired,
		routeRevision: parseOperationName(input.routeRevision),
		proof: parseOperationName(input.proof),
		challengeExpiresMs: input.challengeExpiresMs,
	};
	if (!desired || desired.target === host || host === intent.fallback)
		throw new Error("Invalid self-referencing destination");
	intent.desired = desired;
	const revision = parseOperationName(current.revision);
	const ownershipMatches = before
		? current.ownership === "owned"
		: current.ownership === "vacant";
	const reason = !ownershipMatches
		? "Hostname occupied. Verify the owner before retrying."
		: !challengeCurrent(intent, now)
			? "Expired challenge. Request a fresh TXT record."
			: current.challengeMatched !== true
				? "Wait for TXT validation and check the authoritative name server."
				: current.routeRevision !== intent.routeRevision
					? "Route changed. Review the latest release."
					: current.certificate !== "valid" && current.certificate !== "pending"
						? "Renew the certificate and verify HTTPS again."
						: undefined;
	const unchanged =
		before?.target === desired.target &&
		before.ttlSeconds === desired.ttlSeconds;
	const recovery =
		reason ??
		(!unchanged
			? "Apply the reviewed record or follow the manual instructions."
			: current.certificate !== "valid"
				? "Wait for certificate issuance."
				: current.httpsHealthy !== true
					? "Retry the HTTPS probe and verify the response body."
					: undefined);
	const requirement = before
		? `still has only the CNAME ${before.target} with TTL ${before.ttlSeconds} seconds`
		: "still has no records";
	const manual =
		reason || unchanged
			? undefined
			: `After owner approval, verify that ${host} ${requirement}. Stop and review again if anything changed or the challenge expired. Set only the CNAME at ${host} to ${desired.target} with TTL ${desired.ttlSeconds} seconds.`;
	const digest = createHash("sha256")
		.update(JSON.stringify([intent, revision, current.ownership, before]))
		.digest("hex");
	return {
		intent,
		revision,
		before,
		after: desired,
		digest,
		challenge: { name: `_hobo.${host}`, type: "TXT", value: intent.proof },
		manual,
		rollback: { host, restore: before },
		certificate: current.certificate,
		reason,
		recovery,
		unchanged,
	};
}
export type DomainReview = ReturnType<typeof proposal>;

export class DomainChange {
	constructor(
		private readonly authority: DomainAuthority,
		private readonly now = Date.now,
	) {}
	async review(input: DomainIntent) {
		const intent = structuredClone(input);
		const observation = await this.authority.observe(structuredClone(intent));
		return proposal(intent, observation, this.now());
	}
	async apply(input: DomainIntent, approvedDigest: string) {
		const plan = await this.review(input);
		if (
			plan.reason ||
			plan.digest !== approvedDigest ||
			(await this.authority.authorize(structuredClone(plan))) !== true
		)
			throw new Error(plan.reason ?? "Review changed or unauthorized");
		const current = await this.review(plan.intent);
		if (current.reason || current.digest !== approvedDigest)
			throw new Error("Review changed");
		const hold = (action: string) =>
			({
				status: "held",
				action,
				fallback: plan.intent.fallback,
				rollback: plan.rollback,
			}) as const;
		let written = current;
		if (!current.unchanged) {
			if (
				(await this.authority.authorize(structuredClone(current))) !== true ||
				!challengeCurrent(current.intent, this.now())
			)
				throw new Error("Approval withdrawn or challenge expired");
			const receipt = await this.authority.replaceOwned(
				structuredClone(current),
			);
			try {
				written = proposal(current.intent, receipt, this.now());
			} catch {
				return hold("Verify the invalid provider receipt before continuing.");
			}
			if (written.reason || !written.unchanged)
				return hold(
					written.reason ??
						"Verify the provider receipt and review the current record.",
				);
		}
		let fresh: DomainObservation;
		try {
			fresh = structuredClone(
				await this.authority.observe(structuredClone(current.intent)),
			);
			const checked = proposal(current.intent, fresh, this.now());
			if (
				checked.digest !== written.digest ||
				checked.recovery ||
				fresh.ownership !== "owned"
			)
				return hold(
					checked.recovery ??
						"Verify authoritative DNS and review the current record.",
				);
			if (
				(await this.authority.authorize(structuredClone(current))) !== true ||
				!challengeCurrent(current.intent, this.now())
			)
				return hold(
					"Renew the owner approval and challenge before switching traffic.",
				);
		} catch {
			return hold(
				"Recheck DNS, HTTPS and owner approval before switching traffic.",
			);
		}
		await this.authority.switchVerified(current, fresh);
		return {
			status: "active",
			host: current.intent.host,
			rollback: plan.rollback,
		} as const;
	}
}
