import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { assertAllowedEndpoint } from "@hobo/core";
import { SOURCE_HTTP_TIMEOUT_MS } from "../http.js";
import type {
	PrivateSourceOrigins,
	SourceNetworkPolicy,
} from "./private-origins.js";

export interface HttpsSourceTransport {
	resolve(host: string, signal: AbortSignal): Promise<readonly string[]>;
	get(
		input: Readonly<{
			url: string;
			address: string;
			headers: Readonly<Record<string, string>>;
			signal: AbortSignal;
		}>,
	): Promise<Response>;
}

const reserved = new BlockList();
for (const [network, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	reserved.addSubnet(network, bits, "ipv4");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

function publiclyRoutable(address: string) {
	if (isIP(address) === 4) return !reserved.check(address, "ipv4");
	return (
		!address.includes("%") &&
		isIP(address) === 6 &&
		globalIpv6.check(address, "ipv6") &&
		!reserved.check(address, "ipv6")
	);
}

function responseBody(message: IncomingMessage) {
	const iterator = message.iterator();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await iterator.next();
			if (next.done) controller.close();
			else if (next.value instanceof Uint8Array) controller.enqueue(next.value);
			else {
				message.destroy();
				controller.error(new Error("Expected binary HTTPS response"));
			}
		},
		cancel() {
			message.destroy();
		},
	});
}

type Read = Parameters<HttpsSourceTransport["get"]>[0];
type UploadPack = Read & { readonly body: Uint8Array };
export interface RegistrySourceTransport extends HttpsSourceTransport {
	uploadPack(input: UploadPack): Promise<Response>;
}

function send({ url, address, headers, signal }: Read, body?: Uint8Array) {
	const target = new URL(url);
	return new Promise<Response>((resolve, reject) => {
		const request = httpsRequest(
			{
				protocol: "https:",
				hostname: address,
				servername: target.hostname,
				port: target.port || 443,
				method: body === undefined ? "GET" : "POST",
				path: target.pathname + target.search,
				headers: {
					...headers,
					host: target.host,
					"accept-encoding": "identity",
				},
				agent: false,
				rejectUnauthorized: true,
				signal,
			},
			(message) => {
				try {
					const received = new Headers();
					for (let i = 0; i < message.rawHeaders.length; i += 2)
						received.append(
							message.rawHeaders[i] ?? "",
							message.rawHeaders[i + 1] ?? "",
						);
					const status = message.statusCode ?? 0;
					const body =
						status === 200 || status === 206 ? responseBody(message) : null;
					if (!body) message.destroy();
					resolve(new Response(body, { status, headers: received }));
				} catch (error) {
					message.destroy();
					reject(error);
				}
			},
		);
		request.once("error", reject);
		request.end(body);
	});
}

const nativeTransport: RegistrySourceTransport = {
	async resolve(host, signal) {
		signal.throwIfAborted();
		const answers = await lookup(host, { all: true, verbatim: true });
		return answers.map((answer) => answer.address);
	},

	get: (input) => send(input),
	uploadPack: (input) => send(input, input.body),
};

export function approvedEndpoint(
	value: string,
	bases: readonly string[],
	privateOrigins?: PrivateSourceOrigins,
): URL | undefined {
	try {
		if (/[?#\\]|%(?:25|2f|2e|5c)|\s/iu.test(value)) return undefined;
		const target = new URL(value);
		const enrolled = privateOrigins?.has(target.origin);
		if (
			target.href !== value ||
			!target.hostname.includes(".") ||
			isIP(target.hostname) ||
			(!enrolled &&
				(target.hostname.endsWith(".local") ||
					target.hostname.endsWith(".internal"))) ||
			target.hostname.endsWith(".localhost")
		)
			return undefined;
		for (const item of bases) {
			const base = new URL(item);
			if (
				base.origin !== target.origin ||
				base.username ||
				base.password ||
				base.search ||
				base.hash
			)
				continue;
			const path = base.pathname;
			if (
				path.endsWith("/")
					? !target.pathname.startsWith(path)
					: target.pathname !== path
			)
				continue;
			return assertAllowedEndpoint(value, {
				allowedHosts: [base.hostname],
				...(enrolled && target.port && { allowedPorts: [target.port] }),
				allowedPathPrefixes: [path],
				maxTimeoutMs: SOURCE_HTTP_TIMEOUT_MS,
				maxResponseBytes: 512 * 1024 * 1024,
			});
		}
	} catch {
		return undefined;
	}
	return undefined;
}

async function connect(
	endpoint: URL,
	headers: Readonly<Record<string, string>>,
	signal: AbortSignal,
	transport: HttpsSourceTransport,
	read: HttpsSourceTransport["get"],
	policy: SourceNetworkPolicy,
): Promise<Response | undefined> {
	const bounded = AbortSignal.any([
		signal,
		AbortSignal.timeout(SOURCE_HTTP_TIMEOUT_MS),
	]);
	bounded.throwIfAborted();
	const addresses = await transport.resolve(endpoint.hostname, bounded);
	const address = addresses[0];
	if (!address) return undefined;
	const { privateOrigins } = policy;
	if (privateOrigins?.has(endpoint.origin)) {
		if (
			!addresses.every((ip) => privateOrigins.allows(endpoint.origin, ip)) ||
			(policy.privateAccessValid && !(await policy.privateAccessValid()))
		)
			return undefined;
	} else if (!addresses.every(publiclyRoutable)) return undefined;
	bounded.throwIfAborted();
	const response = await read({
		url: endpoint.href,
		address,
		headers,
		signal: bounded,
	});
	if (
		response.redirected ||
		(response.status >= 300 && response.status < 400 && response.status !== 304)
	) {
		void response.body?.cancel().catch(() => {});
		return undefined;
	}
	return response;
}

export function openHttps(
	endpoint: URL,
	headers: Readonly<Record<string, string>>,
	signal: AbortSignal,
	transport: HttpsSourceTransport = nativeTransport,
	policy: SourceNetworkPolicy = {},
) {
	return connect(
		endpoint,
		headers,
		signal,
		transport,
		(input) => transport.get(input),
		policy,
	);
}

export function openRegistryHttps(
	endpoint: URL,
	headers: Readonly<Record<string, string>>,
	signal: AbortSignal,
	body: string | undefined,
	transport: RegistrySourceTransport = nativeTransport,
	policy: SourceNetworkPolicy = {},
) {
	if (body === undefined)
		return openHttps(endpoint, headers, signal, transport, policy);
	return connect(
		endpoint,
		headers,
		signal,
		transport,
		(input) =>
			transport.uploadPack({ ...input, body: Buffer.from(body, "latin1") }),
		policy,
	);
}
