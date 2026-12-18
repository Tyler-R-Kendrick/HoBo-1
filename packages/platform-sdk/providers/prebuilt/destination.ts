import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	canonicalJson,
	type HttpTransport,
	type ResolveRequest,
	type ResourceResolver,
} from "@hobo/core";
import { cloneAsJson, isJsonObject, parseJsonObject } from "@hobo/core/json";
import { nativeWorkload } from "./catalog.js";

type Call = Parameters<HttpTransport>[0];
export const NATIVE_ROUTE_PROBE = "hobo-destination-probe";

function route(call: Call) {
	const url = new URL(call.url);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.hash ||
		url.href.includes(NATIVE_ROUTE_PROBE)
	)
		throw new Error("Invalid native destination.");
	return url;
}

function digest(request: ResolveRequest, call: Call) {
	if (call.method !== "GET" && call.method !== "HEAD")
		throw new Error("Native observation cannot mutate a resource.");
	return sha256Digest(
		Buffer.from(
			canonicalJson(
				cloneAsJson({ request, method: call.method, url: route(call).href }),
			),
		),
	);
}

export async function nativeProjectionDigest(
	request: ResolveRequest,
	read: NonNullable<ResourceResolver["read"]>,
) {
	const stop = new Error("Native destination resolved.");
	let pin: string | undefined;
	try {
		await read(request, async (call) => {
			pin = digest(request, call);
			throw stop;
		});
	} catch (error) {
		if (error === stop && pin) return pin;
	}
	throw new Error("Cannot establish the native resolver destination.");
}

function workerRequest(read: URL, method: Call["method"], url: URL) {
	if (
		url.origin !== read.origin ||
		url.search ||
		read.search ||
		!read.pathname.endsWith("/settings")
	)
		return false;
	const worker = read.pathname.slice(0, -"/settings".length);
	if (url.pathname === worker) return method === "GET" || method === "PUT";
	if (url.pathname === `${worker}/subdomain`)
		return method === "GET" || method === "POST";
	const scripts = worker.lastIndexOf("/scripts/");
	return (
		method === "GET" &&
		(url.href === read.href ||
			(scripts > 0 && url.pathname === `${worker.slice(0, scripts)}/subdomain`))
	);
}

function allowedRequest(
	request: ResolveRequest,
	read: URL,
	call: Call,
	submitted: boolean,
) {
	const url = route(call);
	if (url.origin !== read.origin || call.method === "DELETE") return false;
	const workload = nativeWorkload(request.ref.productId);
	if (workload === "worker") return workerRequest(read, call.method, url);
	if (workload === "lambda") {
		if (url.search || read.search) return false;
		const name = read.pathname.match(
			/^\/2015-03-31\/functions\/([A-Za-z0-9_-]+)$/u,
		)?.[1];
		if (!name || name !== request.ref.logicalId) return false;
		if (call.method === "GET") return url.href === read.href;
		const body = parseJsonObject(call.body ?? "");
		if (call.method === "POST")
			return (
				url.pathname === "/2015-03-31/functions" &&
				!submitted &&
				body.FunctionName === name &&
				body.PackageType === "Image" &&
				isJsonObject(body.Code) &&
				body.Code.ImageUri === request.desired?.image
			);

		return (
			call.method === "PUT" &&
			submitted &&
			body.ReservedConcurrentExecutions ===
				request.desired?.reservedConcurrency &&
			url.pathname === `/2017-10-31/functions/${name}/concurrency`
		);
	}
	if (url.href === read.href) return true;
	const collection = read.pathname.slice(0, read.pathname.lastIndexOf("/"));
	const name = read.pathname.slice(collection.length + 1);
	if (workload === "deployment")
		return (
			call.method === "POST" &&
			url.pathname === collection &&
			!url.search &&
			!read.search
		);
	if (workload === "serviceId" || workload === "jobId") {
		if (call.method === "POST")
			return (
				url.pathname === collection && url.search === `?${workload}=${name}`
			);
		if (call.method === "PATCH")
			return (
				url.pathname === read.pathname &&
				url.searchParams.size === 1 &&
				url.searchParams.has("updateMask")
			);
		const location = collection.slice(0, collection.lastIndexOf("/"));
		return (
			submitted &&
			call.method === "GET" &&
			url.pathname.startsWith(`${location}/operations/`)
		);
	}
	return (
		workload === "containerApp" &&
		submitted &&
		call.method === "GET" &&
		url.pathname.startsWith(`${read.pathname.split("/resourceGroups/")[0]}/`) &&
		/\/operations?(?:statuses|results)?\//iu.test(url.pathname)
	);
}

export function nativeDestination(request: ResolveRequest, expected?: string) {
	let read: URL | undefined;
	let submitted = false;
	return {
		beginRead() {
			read = undefined;
			submitted = false;
		},
		confirmRead() {
			if (expected !== undefined && !read)
				throw new Error("Native resolver did not observe its destination.");
		},
		authorize(call: Call, readOnly: boolean) {
			if (expected === undefined) return;
			if (readOnly) {
				if (
					read &&
					nativeWorkload(request.ref.productId) === "worker" &&
					call.method === "GET" &&
					workerRequest(read, call.method, route(call))
				)
					return;
				if (digest(request, call) !== expected)
					throw new Error("Native resolver destination or request changed.");
				read = route(call);
				return;
			}
			if (!read || !allowedRequest(request, read, call, submitted))
				throw new Error("Native resolver left the approved destination.");
			if (call.method !== "GET" && call.method !== "HEAD") submitted = true;
		},
	};
}
