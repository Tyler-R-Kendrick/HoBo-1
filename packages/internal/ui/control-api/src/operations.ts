import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject } from "@hobo/core/json";
import type { ApplicationStackHost } from "@hobo-labs/platform-sdk/operators";
import { operationPage } from "./operations-page.js";
import { html, type ProjectReader, projectOverview } from "./projects.js";

type Argument =
	| string
	| number
	| boolean
	| null
	| Argument[]
	| { readonly [key: string]: Argument };
type Handler = ((
	input: Argument,
) => Promise<{ readonly status: string; readonly reason?: string }>) & {
	readonly stack?: ApplicationStackHost;
};
export interface OperationsMount {
	readonly origin?: string;
	resolve(req: IncomingMessage): Promise<Handler | undefined>;
}

function json(
	res: ServerResponse,
	status: number,
	body: Awaited<ReturnType<Handler>>,
) {
	const encoded = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(encoded);
}

async function parse(req: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > 32768) return { oversized: true };
		chunks.push(bytes);
	}
	const body: Argument = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
	);
	return { body };
}

export function observation(result: Awaited<ReturnType<Handler>>) {
	if (
		!("scope" in result) ||
		!("fact" in result) ||
		!isJsonObject(result.scope) ||
		!isJsonObject(result.fact)
	)
		return;
	return { scope: result.scope, fact: result.fact };
}

async function overview(
	req: IncomingMessage,
	projects: ProjectReader,
	mount: OperationsMount,
	result: Awaited<ReturnType<Handler>>,
) {
	const initial = observation(result);
	if (!initial) return;
	const { scope, fact } = initial;
	const project = await projectOverview(projects, req, scope, fact).catch(
		() => undefined,
	);
	const check = await mount.resolve(req);
	if (!check) return 403;
	const verified = await check({ intent: "status" });
	const current = observation(verified);
	if (
		verified.status !== "observed" ||
		!current ||
		!isDeepStrictEqual(current.scope, scope)
	)
		return 403;
	if (
		current.fact.revision !== fact.revision ||
		current.fact.condition !== fact.condition ||
		current.fact.evidenceRef !== fact.evidenceRef ||
		current.fact.rollbackRef !== fact.rollbackRef
	)
		return 409;
	return project?.();
}

export async function operationRoute(
	req: IncomingMessage,
	res: ServerResponse,
	mount: OperationsMount | undefined,
	projects?: ProjectReader,
) {
	res.setHeader("cache-control", "private, no-store");
	res.setHeader("x-content-type-options", "nosniff");
	res.setHeader("referrer-policy", "no-referrer");
	res.setHeader("cross-origin-resource-policy", "same-origin");
	if (!mount)
		return json(res, 404, { status: "refused", reason: "unsupported" });
	const page = req.url === "/operations";
	if (req.method !== (page ? "GET" : "POST"))
		return json(res, 405, { status: "refused", reason: "method" });
	const denied = { status: "denied", reason: "resource_access" };
	try {
		const origin = new URL(
			mount.origin ?? `http://127.0.0.1:${req.socket.localPort}`,
		);
		if (
			req.headers.host !== origin.host ||
			(req.headers.origin !== undefined &&
				req.headers.origin !== origin.origin) ||
			(!page &&
				req.headers.cookie !== undefined &&
				req.headers.origin !== origin.origin) ||
			(req.headers["sec-fetch-site"] !== undefined &&
				!["none", "same-origin"].includes(req.headers["sec-fetch-site"]))
		)
			return json(res, 403, denied);
		if (page) {
			if (!(await mount.resolve(req))) return json(res, 403, denied);
			return operationPage(res);
		}
		if (
			req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
			"application/json"
		)
			return json(res, 415, { status: "refused", reason: "content_type" });
		const parsed = await parse(req).catch(() => null);
		if (!parsed)
			return json(res, 400, { status: "refused", reason: "invalid" });
		if (!("body" in parsed) || parsed.body === undefined)
			return json(res, 413, { status: "refused", reason: "size" });
		const run = await mount.resolve(req);
		if (!run) return json(res, 403, denied);
		if (req.url === "/v1/operations/stack") {
			const { stackOperation } = await import("./stack.js");
			const response = await stackOperation(req, mount, run, parsed.body);
			return json(res, response.code, response.body);
		}
		const result = await run(parsed.body);
		const status =
			result.status === "denied"
				? 403
				: result.status === "unavailable"
					? 503
					: result.status === "refused"
						? result.reason === "invalid"
							? 400
							: 409
						: 200;
		if (
			req.headers.accept === "text/html" &&
			isJsonObject(parsed.body) &&
			(parsed.body.intent === "diagnose" || parsed.body.intent === "status") &&
			["observed", "diagnosed", "escalate"].includes(result.status)
		) {
			const project = projects
				? await overview(req, projects, mount, result)
				: undefined;
			if (project === 403) return json(res, 403, denied);
			if (project === 409)
				return json(res, 409, { status: "refused", reason: "stale" });
			if (run.stack) res.setHeader("x-hobo-application-stack", "available");
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy":
					"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
			});
			return res.end(
				`<section data-observation="${html(JSON.stringify(result))}">${project ?? "<h2>Project activity unavailable</h2><p>Check project access and refresh the Yard inventory for this revision.</p>"}</section>`,
			);
		}
		return json(res, status, result);
	} catch {
		return json(res, 503, {
			status: "unavailable",
			reason: "refresh_before_retry",
		});
	}
}
