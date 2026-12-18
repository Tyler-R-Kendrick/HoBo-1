export interface CloudSource {
	source: string;
	bookings?: boolean;
	wasmModule?: Uint8Array;
	consent: boolean;
}

export interface CloudReceipt {
	claimUrl: string;
	expiresAt: string;
	expirySource: "provider" | "estimate";
	deploymentId?: string;
	url?: string;
	error?: string;
}

export function requireConsent(input: CloudSource) {
	if (input.consent !== true) {
		throw new Error(
			"Accept the provider terms and privacy policy before publishing.",
		);
	}
}
