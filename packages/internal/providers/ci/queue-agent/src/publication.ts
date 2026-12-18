import { createHash } from "node:crypto";
import type { assessReadiness, reviewChanges } from "@hobo/ci-agent-core";
import { z } from "zod";

export const PublicationDigest = z
	.string()
	.length(64)
	.regex(/^[0-9a-f]+$/);

export const Target = z.object({
	installation: z.number().int().positive(),
	botId: z.number().int().positive(),
	appId: z.number().int().positive(),
	repository: z
		.string()
		.regex(/^[a-z0-9_-][a-z0-9_.-]*\/[a-z0-9_-][a-z0-9_.-]*$/i),
	visibility: z.enum(["private", "internal", "public"]),
	policy: z.string().min(1),
	revision: z.string().regex(/^[a-f0-9]{40}$/),
});
const Pull = Target.extend({
	number: z.number().int().positive(),
	authorId: z.number().int().positive(),
	baseSha: z.string().regex(/^[a-f0-9]{40}$/),
});
export type PullTarget = z.infer<typeof Pull>;
export type Proposal = {
	task: { tenant: string; policy: string; target: string; revision: string };
	proposal: { action: string; intentDigest: string; expiresAt: number };
	decision: { decision: string; expiresAt: number };
};
export type Lease = {
	proposalDigest: string;
	operationDigest: string;
	leaseUntil: number;
};
type Review = {
	action: "ci.review";
	path: string;
	line: number;
	evidence: string;
};
type Summary = { action: "ci.readiness" };
export type Publication = Readonly<
	PullTarget &
		(Review | Summary) & {
			target: string;
			body: string;
			marker: string;
			intentDigest: string;
		}
>;
type PublicationState = PullTarget & {
	mode: "observe" | "suggest" | "apply";
	allowed: ReadonlySet<Publication["action"]>;
	open: boolean;
	optedOut: boolean;
	cooldown: boolean;
	visible: boolean;
	anchorVerified: boolean;
};
export interface PublicationHost {
	nowMs(): number;
	current(publication: Publication): Promise<PublicationState>;
	readToken(installation: number): Promise<string>;
	writeToken(
		installation: number,
		permission: "pull_requests" | "issues",
	): Promise<string>;
	fetch?: typeof fetch;
}

export function digest(parts: readonly (number | string)[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const prepared = new WeakSet<Publication>();
function publication(
	input: PullTarget,
	kind: Review | Summary,
	id: string,
	body: string,
): Publication {
	const pull = Pull.parse(input);
	const {
		installation,
		repository,
		number,
		revision,
		appId,
		botId,
		visibility,
		policy,
		authorId,
		baseSha,
	} = pull;
	const target = `github/${repository}/pull/${number}`;
	const marker = `<!-- hobo:${digest([installation, target, kind.action, id])} -->`;
	const content = `${body}\n\n${marker}`;
	const intentDigest = digest([
		installation,
		target,
		appId,
		botId,
		visibility,
		policy,
		revision,
		baseSha,
		authorId,
		JSON.stringify(kind),
		content,
	]);
	const planned = Object.freeze({
		...pull,
		...kind,
		body: content,
		target,
		marker,
		intentDigest,
	});
	prepared.add(planned);
	return planned;
}

export function reviewPublications(
	pull: PullTarget,
	result: Awaited<ReturnType<typeof reviewChanges>>,
) {
	if (
		result.status !== "reviewed" ||
		result.repository !== pull.repository ||
		result.number !== pull.number ||
		result.headSha !== pull.revision ||
		result.baseSha !== pull.baseSha
	)
		return [];
	return result.findings.map((finding) => {
		const {
			path,
			line,
			evidence,
			id,
			severity,
			category,
			confidence,
			observed,
			expected,
			impact,
			fix,
		} = finding;
		const body = [
			`HoBo advisory · ${severity} · ${category} · ${confidence}%`,
			"",
			`    Observed  ${observed}`,
			`    Expected  ${expected}`,
			`    Impact    ${impact}`,
			`    Fix       ${fix}`,
		].join("\n");
		return publication(
			pull,
			{ action: "ci.review", path, line, evidence },
			id,
			body,
		);
	});
}

export function readinessPublication(
	pull: PullTarget,
	result: ReturnType<typeof assessReadiness>,
) {
	if (
		result.status !== "assessed" ||
		!result.remind ||
		result.headSha !== pull.revision ||
		result.key !== `ci-readiness:${pull.repository}#${pull.number}`
	)
		return;
	return publication(
		pull,
		{ action: "ci.readiness" },
		result.key,
		[
			`HoBo readiness · ${pull.revision.slice(0, 12)}`,
			"",
			...result.actions.map((action) => `- ${action.replaceAll("-", " ")}`),
		].join("\n"),
	);
}

const Posted = z.object({
	id: z.number().int().positive(),
	body: z.string(),
	performed_via_github_app: z
		.object({ id: z.number().int() })
		.nullable()
		.optional(),
	user: z.object({ id: z.number().int(), type: z.string() }),
	path: z.string().optional(),
	line: z.number().nullable().optional(),
	commit_id: z.string().optional(),
});
type Posted = z.infer<typeof Posted>;

function existingPaths(p: Publication) {
	return p.action === "ci.review"
		? { collection: `pulls/${p.number}/comments`, item: "pulls/comments" }
		: { collection: `issues/${p.number}/comments`, item: "issues/comments" };
}

export async function request(
	host: Pick<PublicationHost, "fetch">,
	p: Pick<Publication, "repository">,
	path: string,
	token: string,
	method: "GET" | "POST" | "PATCH",
	body?: string,
) {
	const response = await (host.fetch ?? fetch)(
		`https://api.github.com/repos/${p.repository}/${path}`,
		{
			method,
			redirect: "error",
			signal: AbortSignal.timeout(10000),
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"Content-Type": "application/json",
			},
			body: body ?? null,
		},
	);
	if (!response.ok)
		throw new Error(`GitHub publication failed (${response.status})`);
	return response.json();
}

function matchingAuthor(p: Publication, item: Posted) {
	return (
		item.user.id === p.botId &&
		item.user.type === "Bot" &&
		(!item.performed_via_github_app ||
			item.performed_via_github_app.id === p.appId)
	);
}

async function find(host: PublicationHost, p: Publication) {
	const token = await host.readToken(p.installation);
	const { collection } = existingPaths(p);
	let found: Posted | undefined;
	for (let page = 1; page <= 20; page++) {
		const rows = Posted.array().parse(
			await request(
				host,
				p,
				`${collection}?per_page=100&page=${page}`,
				token,
				"GET",
			),
		);
		for (const item of rows) {
			if (!item.body.includes(p.marker)) continue;
			if (found || !matchingAuthor(p, item))
				throw new Error("ambiguous publication marker");
			found = item;
		}
		if (rows.length < 100) return found;
	}
	throw new Error("incomplete publication history");
}

function confirmed(p: Publication, item: Posted) {
	return (
		matchingAuthor(p, item) &&
		item.body === p.body &&
		(p.action === "ci.readiness" ||
			(item.path === p.path &&
				item.line === p.line &&
				item.commit_id === p.revision))
	);
}

export function checkBinding(
	p: {
		installation: number;
		target: string;
		revision: string;
		policy: string;
		action: string;
		intentDigest: string;
	},
	input: Proposal,
) {
	const { task, proposal, decision } = input;
	if (
		task.tenant !== String(p.installation) ||
		task.target !== p.target ||
		task.revision !== p.revision ||
		task.policy !== p.policy ||
		proposal.action !== p.action ||
		proposal.intentDigest !== p.intentDigest ||
		decision.decision !== "approve"
	)
		throw new Error("publication does not match approval");
}

function checkCurrent(p: Publication, state: PublicationState) {
	if (
		state.installation !== p.installation ||
		state.appId !== p.appId ||
		state.botId !== p.botId ||
		state.repository !== p.repository ||
		state.number !== p.number ||
		state.authorId !== p.authorId ||
		state.revision !== p.revision ||
		state.baseSha !== p.baseSha ||
		state.visibility !== p.visibility ||
		state.policy !== p.policy
	)
		throw new Error("stale publication target");
	if (
		state.mode !== "suggest" ||
		!state.allowed.has(p.action) ||
		!state.open ||
		state.optedOut !== false ||
		state.cooldown !== false ||
		!state.visible ||
		(p.action === "ci.review" && !state.anchorVerified)
	)
		throw new Error("publication denied by current policy");
}

export function createPublicationPorts(host: PublicationHost, p: Publication) {
	if (!prepared.has(p)) throw new Error("publication not prepared");
	const receipt = (lease: Lease, row: Posted) => ({
		operationDigest: lease.operationDigest,
		proposalDigest: lease.proposalDigest,
		receiptDigest: digest([p.intentDigest, row.id]),
		recordedAt: host.nowMs(),
	});
	return {
		async lookup(input: Proposal, lease: Lease) {
			checkBinding(p, input);
			const row = await find(host, p);
			return row && confirmed(p, row) ? receipt(lease, row) : undefined;
		},
		async dispatch(input: Proposal, lease: Lease) {
			checkBinding(p, input);
			checkCurrent(p, await host.current(p));
			const prior = await find(host, p);
			if (prior && confirmed(p, prior)) return receipt(lease, prior);
			if (prior && p.action === "ci.review")
				throw new Error("existing finding requires human reconciliation");
			const paths = existingPaths(p);
			const token = await host.writeToken(
				p.installation,
				p.action === "ci.review" ? "pull_requests" : "issues",
			);
			checkCurrent(p, await host.current(p));
			const now = host.nowMs();
			if (
				!(
					now > 0 &&
					now <
						Math.min(
							input.proposal.expiresAt,
							input.decision.expiresAt,
							lease.leaseUntil,
						)
				)
			)
				throw new Error("expired publication");
			const body =
				p.action === "ci.review"
					? {
							body: p.body,
							commit_id: p.revision,
							path: p.path,
							line: p.line,
							side: "RIGHT",
						}
					: { body: p.body };
			const row = Posted.parse(
				await request(
					host,
					p,
					prior ? `${paths.item}/${prior.id}` : paths.collection,
					token,
					prior ? "PATCH" : "POST",
					JSON.stringify(body),
				),
			);
			if (!confirmed(p, row) || (prior && row.id !== prior.id))
				throw new Error("unverified GitHub receipt");
			return receipt(lease, row);
		},
	};
}
