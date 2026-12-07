import { isJsonString, type JsonValue } from "./json.js";

interface CloudflareFetchInit {
	readonly method?: string;
	readonly headers?: { readonly [header: string]: string };
	readonly body?: FormData | string;
}

const DEFAULT_COMPATIBILITY_DATE = "2025-01-01";
const DEFAULT_MODULE_FILE_NAME = "worker.mjs";
const DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";

export interface UploadWorkerInput {
	readonly scriptName: string;

	readonly moduleContent: string;

	readonly enableSubdomain?: boolean;

	readonly moduleFileName?: string;

	readonly compatibilityDate?: string;
}

export interface UploadWorkerResult {
	readonly url: string;

	readonly scriptName: string;
}

export interface CloudflareFetchResponse {
	readonly ok: boolean;
	readonly status: number;
	text(): Promise<string>;
	json(): Promise<JsonValue>;
}

export type CloudflareFetch = (
	url: string,
	init: {
		readonly method: string;
		readonly headers: Record<string, string>;
		readonly body?: FormData | string;
	},
) => Promise<CloudflareFetchResponse>;

export interface CloudflareClientOptions {
	readonly token: string;

	readonly accountId: string;

	readonly fetch?: CloudflareFetch;

	readonly baseUrl?: string;
}

export interface CloudflareClient {
	deleteWorker(scriptName: string): Promise<void>;
	uploadWorker(input: UploadWorkerInput): Promise<UploadWorkerResult>;

	scriptExists(scriptName: string): Promise<boolean>;
}

const globalFetch: CloudflareFetch = (url, init) => {
	const fetchImpl =
		// SAFETY: assertion required at this I/O or test boundary.
		(
			globalThis as {
				fetch?: (
					input: string,
					init: CloudflareFetchInit,
				) => Promise<CloudflareFetchResponse>;
			}
		).fetch;
	if (!(fetchImpl instanceof Function)) {
		throw new Error(
			"cloudflare-client: no global fetch available; inject one via createCloudflareClient({ fetch })",
		);
	}
	return fetchImpl(url, init);
};

async function assertOk(
	response: CloudflareFetchResponse,
	what: string,
): Promise<void> {
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(
			`cloudflare-client: ${what} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
		);
	}
}

export function createCloudflareClient(
	options: CloudflareClientOptions,
): CloudflareClient {
	const { token, accountId } = options;
	if (!token) {
		throw new TypeError("createCloudflareClient: token is required");
	}
	if (!accountId) {
		throw new TypeError("createCloudflareClient: accountId is required");
	}
	const fetchImpl = options.fetch ?? globalFetch;
	const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
	const accountBase = `${baseUrl}/accounts/${encodeURIComponent(accountId)}`;

	return {
		async uploadWorker(input: UploadWorkerInput): Promise<UploadWorkerResult> {
			const moduleFileName = input.moduleFileName ?? DEFAULT_MODULE_FILE_NAME;
			const compatibilityDate =
				input.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE;
			const enableSubdomain = input.enableSubdomain ?? true;

			const metadata = {
				main_module: moduleFileName,
				compatibility_date: compatibilityDate,
			};
			const form = new FormData();
			form.append(
				"metadata",
				new Blob([JSON.stringify(metadata)], { type: "application/json" }),
			);
			form.append(
				moduleFileName,
				new Blob([input.moduleContent], {
					type: "application/javascript+module",
				}),
				moduleFileName,
			);

			const uploadResponse = await fetchImpl(
				`${accountBase}/workers/scripts/${encodeURIComponent(input.scriptName)}`,
				{
					method: "PUT",
					headers: { Authorization: `Bearer ${token}` },
					body: form,
				},
			);
			await assertOk(uploadResponse, "upload worker");

			if (!enableSubdomain) {
				return { url: "", scriptName: input.scriptName };
			}

			const enableResponse = await fetchImpl(
				`${accountBase}/workers/scripts/${encodeURIComponent(input.scriptName)}/subdomain`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ enabled: true }),
				},
			);
			await assertOk(enableResponse, "enable workers.dev subdomain");

			const subdomainResponse = await fetchImpl(
				`${accountBase}/workers/subdomain`,
				{ method: "GET", headers: { Authorization: `Bearer ${token}` } },
			);
			await assertOk(subdomainResponse, "get account subdomain");
			// SAFETY: assertion required at this I/O or test boundary.
			const parsed = (await subdomainResponse.json()) as {
				result?: { subdomain?: unknown };
			};
			const subdomain = isJsonString(parsed.result?.subdomain)
				? parsed.result.subdomain
				: "";
			const url =
				subdomain.length > 0
					? `https://${input.scriptName}.${subdomain}.workers.dev`
					: "";
			return { url, scriptName: input.scriptName };
		},
		async deleteWorker(scriptName: string): Promise<void> {
			const path = `${accountBase}/workers/scripts/${encodeURIComponent(scriptName)}`;
			const response = await fetchImpl(path, {
				method: "DELETE",
				headers: { Authorization: `Bearer ${token}` },
			});
			if (response.status !== 404)
				await assertOk(response, "delete worker script");
			const observed = await fetchImpl(path, {
				method: "GET",
				headers: { Authorization: `Bearer ${token}` },
			});
			if (observed.status !== 404) {
				await assertOk(observed, "confirm worker deletion");
				throw new Error(
					"cloudflare-client: worker deletion remains unconfirmed",
				);
			}
		},
		async scriptExists(scriptName: string): Promise<boolean> {
			const response = await fetchImpl(
				`${accountBase}/workers/scripts/${encodeURIComponent(scriptName)}`,
				{ method: "GET", headers: { Authorization: `Bearer ${token}` } },
			);
			if (response.ok) {
				return true;
			}
			if (response.status === 404) {
				return false;
			}
			await assertOk(response, "get worker script");
			return false;
		},
	};
}
