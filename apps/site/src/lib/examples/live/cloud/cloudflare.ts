import {
	CLOUDFLARE_PRIVACY_URL,
	CLOUDFLARE_TERMS_URL,
	createCloudflareTemporaryAccountTransport,
	createInMemoryConsentLedger,
	createInMemoryOneTimeActionVault,
	createInMemorySecretCustody,
	guardedCloudflareTransport,
	provisionTemporaryAccountYard,
	redeemClaimAction,
	TemporaryAccountError,
} from "@hobo/cloud-cloudflare";
import { createBoundedFetchTransport } from "@hobo/core";
import {
	type CloudReceipt,
	type CloudSource,
	requireConsent,
} from "./contract.ts";

export async function deployCloudflare(
	input: CloudSource,
	fetchImpl: typeof fetch = fetch,
): Promise<CloudReceipt> {
	requireConsent(input);
	if (!input.source.trim() || Buffer.byteLength(input.source) > 1_040_000) {
		throw new Error("Choose a valid Worker under 1 MB before deploying.");
	}
	const audienceRef = crypto.randomUUID();
	const actionVault = createInMemoryOneTimeActionVault();
	const custody = createInMemorySecretCustody();
	const nowMs = Date.now();
	let apiToken = "";
	let receipt: CloudReceipt | undefined;
	try {
		const account = await provisionTemporaryAccountYard({
			audienceRef,
			nowMs,
			consent: {
				acceptanceMethod: "explicit-checkbox",
				subjectRef: audienceRef,
				acceptedAtMs: nowMs,
				termsUrl: CLOUDFLARE_TERMS_URL,
				privacyUrl: CLOUDFLARE_PRIVACY_URL,
			},
			consentLedger: createInMemoryConsentLedger(),
			actionVault,
			custody: {
				...custody,
				async deposit(secret) {
					const ref = await custody.deposit(secret);
					apiToken = secret.value;
					return ref;
				},
			},
			transport: {
				send: guardedCloudflareTransport(
					createBoundedFetchTransport({ fetchImpl }),
				),
			},
		});
		try {
			const expiresMs = Math.min(
				account.lease.accountExpiresAtMs,
				account.lease.claimExpiresAtMs,
			);
			const claimUrl = await redeemClaimAction({
				receipt: account,
				actionVault,
				audienceRef,
				nowMs: Date.now(),
			});
			const claim = new URL(claimUrl);
			if (
				claim.origin !== "https://dash.cloudflare.com" ||
				claim.username ||
				claim.password ||
				claim.pathname !== "/claim-preview" ||
				!claim.searchParams.get("claimToken") ||
				expiresMs <= Date.now()
			) {
				throw new Error("Unexpected claim action.");
			}
			receipt = {
				claimUrl,
				expiresAt: new Date(expiresMs).toISOString(),
				expirySource: "provider",
			};
			const scriptName = "hobo-" + audienceRef;
			const transport = createCloudflareTemporaryAccountTransport(fetchImpl);
			const upload: Parameters<typeof transport.deployWorkerScript>[0] = {
				accountId: account.accountId,
				apiToken,
				scriptName,
				moduleSource: input.source,
			};
			if (input.bookings)
				upload.initialSqliteObject = { binding: "SHOWS", className: "Show" };
			if (input.wasmModule) upload.wasmModule = input.wasmModule;
			const deployed = await transport.deployWorkerScript(upload);
			return {
				...receipt,
				deploymentId: scriptName,
				url: deployed.workersDevUrl,
			};
		} finally {
			await custody.destroy(account.apiTokenRef);
			await actionVault.revoke(account.claimActionRef);
		}
	} catch (error) {
		if (receipt)
			return {
				...receipt,
				error:
					"Cloudflare created your account. The Worker upload is unconfirmed. Claim the account to inspect it.",
			};
		if (
			error instanceof TemporaryAccountError &&
			error.code === "PROVIDER_RATE_LIMITED"
		) {
			throw new Error(
				"Cloudflare’s temporary account limit was reached. Try later.",
			);
		}
		throw new Error(
			"Cloudflare did not confirm a usable temporary account. An account may already exist.",
		);
	} finally {
		apiToken = "";
	}
}
