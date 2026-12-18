import type { IncomingMessage, ServerResponse } from "node:http";

const OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const LOOPBACK_NAME = new RegExp(
	`^(?:127(?:\\.${OCTET}){3}|\\[::1\\]|localhost)$`,
	"iu",
);
const PORT = /^[1-9][0-9]{0,4}$/u;

export type LoopbackRefusal = "host" | "origin";

export interface LoopbackRequest {
	readonly headers: {
		readonly host?: string | undefined;
		readonly origin?: string | undefined;
	};
	readonly socket: { readonly localPort?: number | undefined };
	readonly url?: string | undefined;
}

export interface LoopbackResponse {
	writeHead(
		status: number,
		headers: Readonly<Record<string, string>>,
	): LoopbackResponse;
	end(body: string): LoopbackResponse;
}

export type PublicOrigin = () => string | undefined;

function hostOf(origin: string | undefined): string | undefined {
	if (origin === undefined) return undefined;
	const url = URL.parse(origin);
	return url !== null && url.origin === origin ? url.host : undefined;
}

export function isLoopbackHost(
	host: string | undefined,
	port: number | undefined,
): boolean {
	if (host === undefined || port === undefined) return false;
	const separator = host.lastIndexOf(":");
	if (separator < 0) return false;
	const name = host.slice(0, separator);
	const given = host.slice(separator + 1);
	return LOOPBACK_NAME.test(name) && PORT.test(given) && Number(given) === port;
}

export function loopbackRequestRefusal(
	host: string | undefined,
	origin: string | undefined,
	port: number | undefined,
	publicOrigin?: string,
): LoopbackRefusal | undefined {
	const publicHost = hostOf(publicOrigin);
	if (publicHost !== undefined && host === publicHost)
		return origin === undefined || origin === publicOrigin
			? undefined
			: "origin";
	if (host === undefined || !isLoopbackHost(host, port)) return "host";
	if (origin === undefined) return undefined;
	return origin.toLowerCase() === `http://${host.toLowerCase()}`
		? undefined
		: "origin";
}

export function isSameOriginRedirect(target: string, origin: string): boolean {
	const own = URL.parse(origin);
	const resolved = URL.parse(target, origin);
	return (
		own !== null &&
		own.origin === origin &&
		resolved !== null &&
		resolved.origin === own.origin
	);
}

const REFUSALS = {
	host: { status: 421, body: "misdirected request" },
	origin: { status: 403, body: "cross-origin request refused" },
	target: { status: 400, body: "absolute-form request target required" },
} as const;

function refuse(response: LoopbackResponse, refusal: keyof typeof REFUSALS) {
	const { status, body } = REFUSALS[refusal];
	response
		.writeHead(status, {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			connection: "close",
		})
		.end(body);
}

export function isProxyRequestTarget(target: string | undefined): boolean {
	const url = URL.parse(target ?? "");
	return (
		url !== null &&
		(url.protocol === "http:" || url.protocol === "https:") &&
		target?.toLowerCase().startsWith(url.protocol) === true
	);
}

export function guardLoopbackRequests<
	Request extends LoopbackRequest = IncomingMessage,
	Response extends LoopbackResponse = ServerResponse,
	Answer extends void | Promise<void> = void,
>(
	handler: (request: Request, response: Response) => Answer,
	publicOrigin?: PublicOrigin,
): (request: Request, response: Response) => Answer | undefined {
	return (request, response) => {
		const refusal = loopbackRequestRefusal(
			request.headers.host,
			request.headers.origin,
			request.socket.localPort,
			publicOrigin?.(),
		);
		if (refusal === undefined) return handler(request, response);
		refuse(response, refusal);
		return undefined;
	};
}

export function guardLoopbackProxyRequests<
	Request extends LoopbackRequest = IncomingMessage,
	Response extends LoopbackResponse = ServerResponse,
	Answer extends void | Promise<void> = void,
>(
	handler: (request: Request, response: Response) => Answer,
): (request: Request, response: Response) => Answer | undefined {
	return (request, response) => {
		if (isProxyRequestTarget(request.url)) return handler(request, response);
		refuse(response, "target");
		return undefined;
	};
}
