import { compareJobHistory, type JobWindow } from "@hobo/ci-agent-core";
import { openSqlite } from "@hobo/core/sqlite";
import { z } from "zod";
import {
	checkBinding,
	digest,
	type Lease,
	type Proposal,
	PublicationDigest,
	type PublicationHost,
	request,
	Target,
} from "./publication.js";

const Scope = Target.extend({
	priorNumber: z.number().int().positive().optional(),
	priorDigest: PublicationDigest.optional(),
	workflow: z.string().min(1),
	job: z.string().min(1),
	problem: z.enum(["queue", "runtime"]),
	healthSignal: z.enum(["H1", "H2", "H3", "H6", "H8", "H11"]).optional(),
});
type Scope = z.infer<typeof Scope>;
export type Improvement = Readonly<
	Scope & {
		action: "ci.issue";
		target: string;
		title: string;
		body: string;
		marker: string;
		intentDigest: string;
		baselineDigest: string;
		observedUntil: number;
	}
>;
export interface ImprovementHost
	extends Pick<
		PublicationHost,
		"fetch" | "readToken" | "writeToken" | "nowMs"
	> {
	current(issue: Improvement): Promise<
		Scope & {
			mode: "observe" | "suggest" | "apply";
			allowIssues: boolean;
			visible: boolean;
			optedOut: boolean;
		}
	>;
	claimMutation: (key: string) => boolean;
	reserveWindow(
		installation: number,
		repository: string,
		operationDigest: string,
	): Promise<boolean>;
}

export function openIssueLedger(path: string) {
	const db = openSqlite(path);
	try {
		db.exec(
			"CREATE TABLE IF NOT EXISTS issue_mutations (key TEXT PRIMARY KEY)",
		);
		const insert = db.prepare(
			"INSERT OR IGNORE INTO issue_mutations(key) VALUES (?)",
		);
		return {
			claimMutation: (key: string) => insert.run(key).changes === 1,
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

const prepared = new WeakSet<Improvement>();

export function improvementProposal(
	input: Scope,
	before: JobWindow,
	after: JobWindow,
) {
	const scope = Scope.parse(input);
	const {
		installation,
		appId,
		botId,
		repository,
		visibility,
		workflow,
		job,
		problem,
		policy,
		revision,
		healthSignal,
	} = scope;
	if (
		![before.startMs, before.endMs, after.startMs, after.endMs].every(
			Number.isSafeInteger,
		)
	)
		return;
	const { cohorts } = compareJobHistory(repository, before, after);
	const [group] = cohorts;
	if (cohorts.length !== 1 || !group || group.uncertainty !== "descriptive")
		return;
	if (
		![...before.samples, ...after.samples].every(
			(sample) =>
				sample.available &&
				sample.conclusion === "success" &&
				sample.attempt === 1 &&
				!sample.fallback,
		)
	)
		return;
	const first = group.baseline;
	const last = group.current;
	const baseline = first[problem];
	const current = last[problem];
	if (
		baseline.p95 === null ||
		current.p95 === null ||
		baseline.p50 === null ||
		current.p50 === null ||
		baseline.count !== first.samples ||
		current.count !== last.samples
	)
		return;
	const key = digest([
		installation,
		repository.toLowerCase(),
		workflow,
		job,
		problem,
	]);
	const target = `github/improvement/${key}`;
	const marker = `<!-- hobo:ci-improvement:${key} -->`;
	const baselineDigest = digest([
		target,
		group.runner,
		group.route,
		group.cache,
		before.startMs,
		before.endMs,
		baseline.p50,
		baseline.p95,
		...first.links,
	]);
	if (
		current.p95 < baseline.p95 &&
		current.p50 <= baseline.p50 &&
		last.failures + last.flaky + last.infrastructure + last.cancelled === 0
	)
		return {
			status: "verify-closure",
			target,
			marker,
			baselineDigest,
			baselineP95: baseline.p95,
			currentP95: current.p95,
			run: last.links[0],
		} as const;
	if (current.p95 <= baseline.p95 || current.p50 < baseline.p50) return;
	const title = `[HoBo CI] Investigate ${problem} regression · ${key.slice(0, 12)}`;
	const body = [
		`Matched ${problem} latency increased for the same runner, routing and cache cohort.`,
		`Baseline window [${before.startMs}, ${before.endMs}) ms UTC · n=${baseline.count} · p50 ${baseline.p50} ms · p95 ${baseline.p95} ms`,
		`Current window [${after.startMs}, ${after.endMs}) ms UTC · n=${current.count} · p50 ${current.p50} ms · p95 ${current.p95} ms`,
		`[Baseline run](${first.links[0]}) · [Current run](${last.links[0]})`,
		problem === "queue"
			? "Check runner availability and concurrency before changing capacity."
			: "Compare slow steps and cache behavior before changing workflow definitions.",
		"Repeat the comparison with the same window duration and cohort. Restore p95 to baseline or better without increasing failures. Descriptive measurements only.",
		marker,
	].join("\n\n");
	const intentDigest = digest([
		baselineDigest,
		scope.priorNumber ?? 0,
		scope.priorDigest ?? "",
		target,
		appId,
		botId,
		policy,
		visibility,
		revision,
		title,
		body,
		healthSignal ?? "",
	]);
	const issue: Improvement = Object.freeze({
		...scope,
		baselineDigest,
		observedUntil: after.endMs,
		action: "ci.issue",
		target,
		title,
		body,
		marker,
		intentDigest,
	});
	prepared.add(issue);
	return { status: "proposed", issue, bodyDigest: digest([body]) } as const;
}

const Issue = z.object({
	performed_via_github_app: z
		.object({ id: z.int().positive() })
		.nullable()
		.optional(),
	number: z.number().int().positive(),
	title: z.string(),
	body: z.string().nullable(),
	user: z.object({ type: z.string(), id: z.number().int() }).nullable(),
	state: z.enum(["open", "closed"]),
	locked: z.boolean(),
	pull_request: z.object({}).optional(),
});
type Issue = z.infer<typeof Issue>;
async function history(host: ImprovementHost, p: Improvement) {
	const token = await host.readToken(p.installation);
	let found: Issue | undefined;
	for (let page = 1; page <= 20; page++) {
		const rows = Issue.array()
			.max(100)
			.parse(
				await request(
					host,
					p,
					`issues?state=all&per_page=100&page=${page}`,
					token,
					"GET",
				),
			);
		for (const item of rows) {
			if (item.pull_request) continue;
			if (
				p.healthSignal &&
				item.title.startsWith(`[ci-health] ${p.healthSignal}:`)
			)
				throw new Error("defer to deterministic CI health issue");
			if (!item.body?.includes(p.marker) && item.title !== p.title) continue;
			if (found || !item.body?.includes(p.marker) || !owned(p, item))
				throw new Error("ambiguous or owner-managed issue");
			found = item;
		}
		if (rows.length < 100) return found;
	}
	throw new Error("incomplete issue history");
}
function owned(p: Improvement, item: Issue) {
	return (
		item.user?.id === p.botId &&
		item.user.type === "Bot" &&
		(!item.performed_via_github_app ||
			item.performed_via_github_app.id === p.appId) &&
		item.title === p.title
	);
}

async function check(host: ImprovementHost, p: Improvement) {
	const current = await host.current(p);
	if (
		current.mode !== "suggest" ||
		current.allowIssues !== true ||
		current.optedOut !== false ||
		current.visible !== true ||
		JSON.stringify(Scope.parse(current)) !== JSON.stringify(Scope.parse(p))
	)
		throw new Error("improvement denied by current policy");
}

export async function verifyImprovementClosure(
	host: ImprovementHost,
	prior: Improvement,
	input: Scope,
	before: JobWindow,
	after: JobWindow,
	implementedAt: number,
) {
	const scope = Scope.parse(input);
	if (
		!prepared.has(prior) ||
		!scope.priorNumber ||
		scope.priorDigest !== digest([prior.body]) ||
		prior.appId !== scope.appId ||
		prior.botId !== scope.botId ||
		prior.policy !== scope.policy ||
		prior.visibility !== scope.visibility ||
		prior.healthSignal !== scope.healthSignal ||
		scope.revision === prior.revision ||
		!Number.isSafeInteger(implementedAt) ||
		implementedAt < prior.observedUntil ||
		implementedAt > after.startMs ||
		!Number.isSafeInteger(host.nowMs()) ||
		after.endMs > host.nowMs()
	)
		return;
	const result = improvementProposal(scope, before, after);
	if (
		result?.status !== "verify-closure" ||
		result.baselineDigest !== prior.baselineDigest
	)
		return;
	const expected = Object.freeze({ ...prior, ...scope });
	await check(host, expected);
	const row = await history(host, expected);
	if (
		!row ||
		row.number !== scope.priorNumber ||
		row.state !== "open" ||
		row.locked ||
		row.body !== prior.body
	)
		return;
	await check(host, expected);
	return Object.freeze({
		number: row.number,
		target: result.target,
		baselineP95: result.baselineP95,
		currentP95: result.currentP95,
		run: result.run,
		revision: scope.revision,
	});
}

export function createImprovementPorts(host: ImprovementHost, p: Improvement) {
	if (!prepared.has(p)) throw new Error("improvement not prepared");
	const receipt = (lease: Lease, row: Issue) => ({
		operationDigest: lease.operationDigest,
		proposalDigest: lease.proposalDigest,
		receiptDigest: digest([p.intentDigest, row.number]),
		recordedAt: host.nowMs(),
	});
	return {
		async lookup(input: Proposal, lease: Lease) {
			checkBinding(p, input);
			const row = await history(host, p);
			return row && row.body === p.body ? receipt(lease, row) : undefined;
		},
		async dispatch(input: Proposal, lease: Lease) {
			checkBinding(p, input);
			await check(host, p);
			const row = await history(host, p);
			if (row) {
				if (row.body === p.body) return receipt(lease, row);
				if (
					row.state !== "open" ||
					row.locked ||
					row.number !== p.priorNumber ||
					digest([row.body ?? ""]) !== p.priorDigest
				)
					throw new Error("existing issue requires owner review");
			} else if (p.priorNumber || p.priorDigest)
				throw new Error("prior issue missing");
			if (
				!(await host.reserveWindow(
					p.installation,
					p.repository,
					lease.operationDigest,
				))
			)
				throw new Error("issue window exhausted");
			const token = await host.writeToken(p.installation, "issues");
			await check(host, p);
			const now = host.nowMs();
			if (
				!(
					now > 0 &&
					now <
						Math.min(
							lease.leaseUntil,
							input.decision.expiresAt,
							input.proposal.expiresAt,
						)
				)
			)
				throw new Error("expired improvement");
			if (
				host.claimMutation(
					digest([p.target, p.priorNumber ?? 0, p.priorDigest ?? ""]),
				) !== true
			)
				throw new Error("issue requires reconciliation");
			const created = Issue.parse(
				await request(
					host,
					p,
					row ? `issues/${row.number}` : "issues",
					token,
					row ? "PATCH" : "POST",
					JSON.stringify(
						row ? { body: p.body } : { title: p.title, body: p.body },
					),
				),
			);
			if (
				(row && created.number !== row.number) ||
				!owned(p, created) ||
				created.body !== p.body ||
				created.state !== "open" ||
				created.pull_request
			)
				throw new Error("unverified issue receipt");
			return receipt(lease, created);
		},
	};
}
