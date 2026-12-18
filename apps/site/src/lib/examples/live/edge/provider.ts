import {
	CLOUDFLARE_PRIVACY_URL,
	CLOUDFLARE_TERMS_URL,
	createCloudflareTemporaryAccountTransport,
	parsePreviewAccountResponse,
} from "@hobo/cloud-cloudflare";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import {
	type CloudReceipt,
	type CloudSource,
	requireConsent,
} from "../cloud/contract.js";

export function requestChallenge(send: typeof fetch) {
	return createCloudflareTemporaryAccountTransport(send).requestChallenge();
}

export async function deployPreview(
	input: CloudSource,
	proof: JsonObject,
	send: typeof fetch,
): Promise<CloudReceipt> {
	requireConsent(input);
	const challengeToken = proof.challengeToken;
	const solution = proof.solution;
	if (
		!isJsonString(challengeToken) ||
		challengeToken.length > 8192 ||
		!isJsonObject(solution) ||
		!isJsonString(solution.checkpoints) ||
		!/^[a-zA-Z0-9+/]{42,350000}={0,2}$/.test(solution.checkpoints)
	)
		throw new Error("Redo the Cloudflare verification.");
	const transport = createCloudflareTemporaryAccountTransport(send);
	const account = await createAccount(
		{ challengeToken, solution: { checkpoints: solution.checkpoints } },
		send,
	);
	const claim = new URL(account.claimUrl);
	if (
		claim.origin !== "https://dash.cloudflare.com" ||
		claim.username ||
		claim.password ||
		claim.pathname !== "/claim-preview" ||
		!claim.searchParams.get("claimToken")
	)
		throw new Error("Cloudflare did not return a claim link.");
	const receipt: CloudReceipt = {
		claimUrl: claim.href,
		expiresAt: new Date(
			Math.min(account.accountExpiresAtMs, account.claimExpiresAtMs),
		).toISOString(),
		expirySource: "provider",
	};
	try {
		const scriptName = "hobo-" + crypto.randomUUID();
		const upload: Parameters<typeof transport.deployWorkerScript>[0] = {
			accountId: account.accountId,
			apiToken: account.apiToken,
			scriptName,
			moduleSource: input.source,
		};
		if (input.bookings)
			upload.initialSqliteObject = { binding: "SHOWS", className: "Show" };
		if (input.wasmModule) upload.wasmModule = input.wasmModule;
		const result = await transport.deployWorkerScript(upload);
		return { ...receipt, url: result.workersDevUrl, deploymentId: scriptName };
	} catch {
		return {
			...receipt,
			error:
				"The account was created but the upload is unconfirmed. Use the claim link to inspect it.",
		};
	}
}

async function createAccount(proof: JsonObject, send: typeof fetch) {
	const response = await send(
		"https://api.cloudflare.com/client/v4/provisioning/previews",
		{
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(25000),
			headers: {
				"content-type": "application/json",
				"idempotency-key": crypto.randomUUID(),
			},
			body: JSON.stringify({
				...proof,
				termsOfService: CLOUDFLARE_TERMS_URL,
				privacyPolicy: CLOUDFLARE_PRIVACY_URL,
				acceptTermsOfService: "yes",
			}),
		},
	).catch(() => {
		throw Error(
			"Cloudflare didn’t acknowledge the account request. Check the dashboard before retrying.",
		);
	});
	if (response.status === 429)
		throw new Error(
			"Cloudflare’s temporary account limit was reached. Try later.",
		);
	if (response.status === 403)
		throw Error(
			"Cloudflare declined a temporary account from this host. Use the desktop companion.",
		);
	if (!response.ok)
		throw Error(
			"Cloudflare declined this preview (HTTP " + response.status + ").",
		);
	const body = parseJsonTree(await response.text());
	if (
		!isJsonObject(body) ||
		body.success !== true ||
		!isJsonObject(body.result)
	)
		throw new Error(
			"Cloudflare did not confirm account creation. Check for an existing account before retrying.",
		);
	try {
		return parsePreviewAccountResponse(body.result);
	} catch {
		throw Error(
			"Cloudflare returned an unexpected account format. Check the dashboard before retrying.",
		);
	}
}
