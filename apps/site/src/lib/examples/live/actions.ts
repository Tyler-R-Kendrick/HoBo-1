import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	jsonStringField,
	parseJsonTree,
} from "../../json-inspect.js";
import { campBinary } from "./build-worker.js";
import { artifact } from "./bundle.js";
import type { CloudReceipt, CloudSource } from "./cloud/contract.js";

import { runLocalGateway } from "./gateway/index.js";

import { authorize } from "./policy.js";
import type { Provider } from "./types.js";
import { type Copy, hasList, isApp, isProvider, trustedURL } from "./types.js";
import { question, runWorkload } from "./worker.js";

export interface Deployment {
	copy: Copy;
	token: string;
	claim: string;
}

function privateCall(
	record: Deployment,
	action: string,
	body: JsonObject,
	send: typeof fetch,
) {
	return send(new URL("/" + action, record.copy.url), {
		method: "POST",
		redirect: "error",
		cache: "no-store",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer " + record.token,
		},
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(action === "health" ? 5000 : 150000),
	});
}

async function verify(record: Deployment, send: typeof fetch) {
	const { id, kind, url } = record.copy;
	if (!url) return false;
	for (const delay of [0, 500, 1500, 3000, 5000]) {
		if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
		try {
			if (isApp(kind)) {
				const response = await send(url, {
					redirect: "error",
					cache: "no-store",
					signal: AbortSignal.timeout(5000),
				});
				if (
					response.ok &&
					(await response.text()).includes(`name="hobo-build" content="${id}"`)
				)
					return true;
			} else {
				const response = await privateCall(record, "health", {}, send);
				if (response.ok) {
					const health = parseJsonTree(await response.text());
					if (isJsonObject(health) && health.id === id && health.kind === kind)
						return true;
				}
			}
		} catch {}
	}
	return false;
}

export function deploymentActions(
	records: Map<string, Deployment>,
	deploy: (
		request: CloudSource & { provider: Provider },
	) => Promise<CloudReceipt>,
	send: typeof fetch,
) {
	return async function action(
		path: string,
		body: JsonObject,
	): Promise<Response> {
		const id = jsonStringField(body, "id") ?? "";
		const kind = body.kind;
		const provider = body.provider;
		const record = records.get(id);
		if (path === "list")
			return Response.json({
				copies: Array.from(records.values(), (r) => r.copy),
			});
		if (path === "claim" && record) return Response.json({ url: record.claim });
		if (
			path === "access" &&
			record &&
			!isApp(record.copy.kind) &&
			record.copy.verified
		)
			return Response.json({ token: record.token });
		if (path === "verify" && record) {
			record.copy.verified = await verify(record, send);
			return Response.json(record.copy);
		}
		if (
			path === "deploy" &&
			(isApp(kind) || kind === "gateway" || kind === "sandbox") &&
			isProvider(provider)
		) {
			if (records.size >= 8)
				throw new Error("This session already has eight deployments.");
			authorize(kind, provider, body.consent === true);
			const tag = crypto.randomUUID();
			const token = btoa(
				String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
			)
				.replaceAll("+", "-")
				.replaceAll("/", "_")
				.replaceAll("=", "");
			const snapshot = body.snapshot;
			if (snapshot !== undefined && (!hasList(kind) || !isJsonString(snapshot)))
				throw new Error("Invalid task file.");
			const seed = body.seed ?? [];
			if (!isJsonArray(seed) || seed.length > 2 || !seed.every(isJsonNumber))
				throw new Error("Invalid app data.");
			const source = await artifact(
				kind,
				provider,
				tag,
				token,
				snapshot,
				body.packing === true,
				seed,
			);
			const request: CloudSource & { provider: Provider } = {
				provider,
				source,
				consent: true,
			};
			if (kind === "workerd") request.bookings = true;
			if (kind === "native" && provider === "cloudflare")
				request.wasmModule = campBinary();
			const receipt = await deploy(request);
			const copy: Copy = {
				id: tag,
				kind,
				provider,
				verified: false,

				expiresAt: receipt.expiresAt,
			};
			if (snapshot) copy.encrypted = true;
			const entry = {
				copy,
				token,
				claim: trustedURL(receipt.claimUrl, provider, true),
			};
			records.set(tag, entry);
			if (receipt.url) copy.url = trustedURL(receipt.url, provider, false);
			if (receipt.error) copy.error = receipt.error;
			return Response.json(copy);
		}
		if (path === "local-model") {
			const input = question(body);
			if (!id) return Response.json(await runLocalGateway(input, send));
			if (!record?.copy.verified || record.copy.kind !== "gateway")
				throw new Error("Verify the gateway first.");
			return Response.json(
				await runLocalGateway(input, send, async (sizes) => {
					for (const delay of [0, 750, 2000, 4500]) {
						if (delay)
							await new Promise((resolve) => setTimeout(resolve, delay));
						try {
							const response = await privateCall(
								record,
								"run",
								{ sizes, preference: input.preference },
								send,
							);
							if (!response.ok) continue;
							const data = parseJsonTree(await response.text());
							if (
								isJsonObject(data) &&
								isJsonNumber(data.index) &&
								Number.isInteger(data.index)
							)
								return data.index;
						} catch {}
					}
					throw new Error(
						"Your Cloudflare relay didn’t answer yet. Try again in a moment.",
					);
				}),
			);
		}
		if (
			path === "run" &&
			(kind === "gateway" || kind === "sandbox") &&
			isJsonObject(body.input)
		) {
			if (!id) return Response.json(await runWorkload(kind, body.input, send));
			if (!record?.copy.verified || record.copy.kind !== kind)
				throw new Error("Verify this relay first.");
			try {
				const response = await privateCall(record, "run", body.input, send);
				const data = parseJsonTree(await response.text());
				if (isJsonObject(data))
					return Response.json(data, { status: response.status });
			} catch {}
			throw new Error(
				"The relay did not confirm the result. Check your provider before retrying.",
			);
		}
		throw new Error("This action expired or belongs to a different session.");
	};
}
