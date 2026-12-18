import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CdContext } from "@hobo/cd-core";
import {
	parseReleaseActionRequest,
	type ReleaseActionRequest,
} from "@hobo/cd-core/service";
import type { CdHost, CdReleaseSession } from "@hobo/cli/cd-platform";
import { z } from "zod";
import { reviewPage } from "./review-page.js";

export const REVIEW_PATH = "/v1/cd/dashboard/review";

type Draft<T> = T extends ReleaseActionRequest
	? Omit<T, "reason" | "idempotencyKey">
	: never;
type Operator = Extract<CdReleaseSession, { kind: "cookie" }>;
export type DashboardHost = Pick<
	CdHost,
	"handle" | "actions" | "authenticateOperator" | "handleOperatorAction"
>;
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const safe = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9.+:_/-]{0,255}$/u)
	.refine(
		(s) =>
			!s.includes("://") &&
			!/^(gh[pousr]_|github_pat_|eyJ[\w-]+\.eyJ)/u.test(s),
	);
const selection = z.object({
	version: safe,
	members: z
		.array(z.object({ key: safe, revision: safe }))
		.min(1)
		.max(128),
	targets: z
		.array(
			z.object({
				targetId: digest,
				member: safe,
				destination: safe,
				unit: z.enum([
					"devices",
					"requests",
					"users",
					"assignments",
					"unknown",
				]),
				percent: z.number().int().min(0).max(100),
				recovery: safe,
			}),
		)
		.max(128),
	costMinor: z.number().int().nonnegative(),
	currency: z.string().regex(/^[A-Z]{3}$/u),
	evidenceRefs: z.array(digest).max(64),
});
type Choice = Readonly<{
	command: Draft<ReleaseActionRequest>;
	selection: z.infer<typeof selection>;
}>;
const pending = z.object({ app: safe, operationId: digest });
export type DashboardReview = (
	session: Operator,
	signal: AbortSignal,
) => Promise<
	Readonly<{
		csrf: string;
		choices: readonly Choice[];
		pending: readonly z.infer<typeof pending>[];
	}>
>;

function choiceFor(
	choice: Choice,
	session: Operator,
): {
	request: Omit<ReleaseActionRequest, "reason">;
	selection: Choice["selection"];
}[] {
	const { command } = choice;
	if (!session.apps.includes(command.app)) return [];
	const review = selection.parse(choice.selection);
	if (new Set(review.members.map((m) => m.key)).size !== review.members.length)
		return [];
	if (
		review.targets.some((t) => !review.members.some((m) => m.key === t.member))
	)
		return [];
	if (
		command.verb === "propose" &&
		!review.targets.some((t) => t.targetId === command.params.targetId)
	)
		return [];
	if (
		"planDigest" in command.params &&
		(!review.targets.length || !review.evidenceRefs.length)
	)
		return [];
	if (command.verb === "inspect-source") {
		const request = parseReleaseActionRequest(command);
		return request ? [{ request, selection: review }] : [];
	}
	const actors = [];
	for (
		let actor: CdContext["principal"] | undefined = session.principal;
		actor;
		actor = actor.delegatedBy
	) {
		if (actors.length >= 16 || !actor.id.trim()) return [];
		actors.push([actor.kind, actor.id]);
	}
	const key = createHash("sha256")
		.update(
			JSON.stringify([
				"cd.dashboard.v1",
				session.tenant,
				actors,
				command.verb,
				command.app,
				command.subjectId,
				command.expectedVersion,
				Object.entries(command.params).sort(([a], [b]) =>
					a < b ? -1 : a > b ? 1 : 0,
				),
			]),
		)
		.digest("hex");
	const request = parseReleaseActionRequest({
		...command,
		idempotencyKey: key,
		reason: "Review",
	});
	if (!request || !("reason" in request)) return [];
	const { reason, ...draft } = request;
	return [{ request: draft, selection: review }];
}
function end(res: ServerResponse, status: number) {
	res.writeHead(status, {
		"cache-control": "no-store",
		"content-type": "text/plain; charset=utf-8",
	});
	res.end("This review is unavailable. Check your operator session.");
}
export async function routeDashboardCommands(
	host: DashboardHost,
	review: DashboardReview | undefined,
	req: IncomingMessage,
	res: ServerResponse,
	path: string,
	signal: AbortSignal,
) {
	const url = new URL(req.url ?? "/", "http://cd.local");
	if (
		review &&
		host.actions?.origin &&
		host.authenticateOperator &&
		host.handleOperatorAction &&
		url.pathname === path &&
		(await host.handleOperatorAction(req, res, url.pathname))
	)
		return true;
	if (
		path.startsWith("/v1/cd/actions") ||
		url.pathname.startsWith("/v1/cd/actions")
	) {
		end(res, 404);
		return true;
	}
	if (path !== REVIEW_PATH && path !== `${REVIEW_PATH}/choices`) return false;
	if (
		!review ||
		!host.actions?.origin ||
		!host.authenticateOperator ||
		!host.handleOperatorAction
	) {
		end(res, 404);
		return true;
	}
	const shell = path === REVIEW_PATH;
	const origin = host.actions.origin;
	if (req.method !== "GET" && req.method !== "HEAD") {
		end(res, 405);
		return true;
	}
	if (
		!req.headers.cookie ||
		req.headers.authorization ||
		req.headersDistinct.cookie?.length !== 1 ||
		req.headers.host !== new URL(origin).host ||
		(req.headers.origin && req.headers.origin !== origin) ||
		url.pathname !== path ||
		url.search ||
		req.url !== path ||
		(!shell &&
			(req.headers["x-requested-with"] !== "HoBo-CD" ||
				req.headers["sec-fetch-site"] !== "same-origin"))
	) {
		end(res, 403);
		return true;
	}
	const session = await host.authenticateOperator(
		{ kind: "cookie", value: req.headers.cookie },
		signal,
	);
	if (
		session?.kind !== "cookie" ||
		session.audience !== "cd-operator" ||
		!session.tenant ||
		session.tenant !== host.actions.tenant ||
		!session.principal.id.trim() ||
		session.principal.kind === "system" ||
		!session.apps.length
	) {
		end(res, 401);
		return true;
	}
	if (shell) {
		reviewPage(res, req.method === "HEAD");
		return true;
	}
	const data = await review(session, signal);
	if (
		data.choices.length > 64 ||
		data.pending.length > 32 ||
		!/^[-A-Za-z0-9._~+/=]{16,512}$/u.test(data.csrf) ||
		!(await session.verifyCsrf(data.csrf, signal))
	) {
		end(res, 403);
		return true;
	}
	const choices = data.choices.flatMap((item) => choiceFor(item, session));
	const identities = new Set(
		choices.map((choice) => JSON.stringify(choice.request)),
	);
	if (choices.length !== identities.size) {
		end(res, 503);
		return true;
	}
	const operations = data.pending.flatMap((item) =>
		session.apps.includes(item.app) ? [pending.parse(item)] : [],
	);
	const body = JSON.stringify({ choices, operations, csrf: data.csrf });
	if (Buffer.byteLength(body) > 1024 * 1024) {
		end(res, 503);
		return true;
	}
	res.writeHead(200, {
		"content-type": "application/json",
		"cache-control": "private, no-store",
		"x-content-type-options": "nosniff",
		"cross-origin-resource-policy": "same-origin",
	});
	res.end(req.method === "HEAD" ? undefined : body);
	return true;
}
