import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	parseJsonTree,
} from "../../../json-inspect.js";
import {
	type CloudReceipt,
	type CloudSource,
	requireConsent,
} from "./contract.js";

const api = "https://api.netlify.com/api/v1";
const identifier = /^[a-z0-9_-]{1,128}$/iu;
const siteName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

async function readDrop(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing response.");
	let bytes = 0;
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const part = await reader.read();
		if (part.done) break;
		bytes += part.value.byteLength;
		if (bytes > 256 * 1024) {
			await reader.cancel();
			throw new Error("Response too large.");
		}
		text += decoder.decode(part.value, { stream: true });
	}
	const json = parseJsonTree(text + decoder.decode());
	if (!isJsonObject(json)) throw new Error("Invalid response.");
	return json;
}

export async function deployNetlify(
	input: CloudSource,
	fetcher: typeof fetch = fetch,
): Promise<CloudReceipt> {
	requireConsent(input);
	if (!/^\s*(?:<!doctype html>|<html[\s>])/iu.test(input.source)) {
		throw new Error(
			"Netlify accepts only a standalone HTML page for this demo.",
		);
	}
	const bytes = new TextEncoder().encode(input.source);
	if (bytes.length > 2_097_152)
		throw new Error("This page exceeds the demo’s 2 MB limit.");
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
	const hash = Array.from(digest, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const deadline = AbortSignal.timeout(90_000);
	let limited = false;
	async function send(path: string, init: RequestInit) {
		const requestHeaders = new Headers(init.headers);
		requestHeaders.set("Referer", "https://app.netlify.com");
		requestHeaders.set("User-Agent", "HoBo Examples");
		const response = await fetcher(api + path, {
			...init,
			headers: requestHeaders,
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
			referrerPolicy: "strict-origin",
			signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]),
		});
		if (response.status === 404 && init.method === "GET") return response;
		if (!response.ok) {
			limited = response.status === 429;
			await response.body?.cancel();
			throw new Error("Drop request declined.");
		}
		return response;
	}
	const headers = { "content-type": "application/json" };
	let receipt: CloudReceipt | undefined;
	let creating = false;
	try {
		const { token } = await readDrop(
			await send("/drop/token", { method: "POST", headers }),
		);
		if (!isJsonString(token) || !/^[\x21-\x7e]{1,4096}$/u.test(token)) {
			throw new Error("Missing authorization.");
		}
		creating = true;
		const started = Date.now();
		const site = await readDrop(
			await send("/drop", {
				method: "POST",
				headers,
				body: JSON.stringify({
					files: { "index.html": hash },
					token,
					created_via: "hobo",
				}),
			}),
		);
		const { subdomain, id, deploy_id: deploymentId, required } = site;
		if (!isJsonString(subdomain) || !siteName.test(subdomain)) {
			throw new Error("Invalid site name.");
		}
		receipt = {
			claimUrl: `https://app.netlify.com/drop/${subdomain}#drop_token=${encodeURIComponent(token)}`,
			expiresAt: new Date(started + 3_600_000).toISOString(),
			expirySource: "estimate",
		};
		if (
			!isJsonString(id) ||
			!identifier.test(id) ||
			!isJsonString(deploymentId) ||
			!identifier.test(deploymentId) ||
			!isJsonArray(required) ||
			required.some((file) => file !== hash)
		) {
			throw new Error("Unexpected upload request.");
		}
		receipt.deploymentId = deploymentId;
		if (required.length) {
			const upload = await send(`/deploys/${deploymentId}/files/index.html`, {
				method: "PUT",
				headers: {
					"content-type": "application/octet-stream",
					authorization: `Bearer ${token}`,
				},
				body: bytes,
			});
			await upload.body?.cancel();
		}
		const url = `https://${subdomain}.netlify.app`;
		for (let poll = 0; !deadline.aborted; poll++) {
			if (poll) await new Promise((resolve) => setTimeout(resolve, 1000));
			const response = await send(`/sites/${id}/deploys/${deploymentId}`, {
				method: "GET",
			});
			if (response.status === 404) {
				await response.body?.cancel();
				if (poll < 5) continue;
				break;
			}
			const status = await readDrop(response);
			if (
				status.id !== deploymentId ||
				status.site_id !== id ||
				status.state === "error"
			)
				break;
			if (status.state === "ready") {
				const reported = status.ssl_url ?? status.url;
				if (
					reported != null &&
					(!isJsonString(reported) ||
						reported.replace(/^http:/u, "https:").replace(/\/$/u, "") !== url)
				)
					break;
				return { ...receipt, url };
			}
		}
		throw new Error("Readiness unconfirmed.");
	} catch {
		if (receipt)
			return {
				...receipt,
				error:
					"Netlify created your site, but the upload is unconfirmed. Claim it to inspect the deployment.",
			};
		if (limited)
			throw new Error(
				"Netlify’s anonymous deployment limit was reached. Try later.",
			);
		throw new Error(
			creating
				? "Netlify did not return a usable claim link. A site may have been created."
				: "Netlify did not authorize an anonymous deployment. Check your connection or use Cloudflare.",
		);
	}
}
