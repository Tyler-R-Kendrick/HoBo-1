export const PREFIXED_ACCESS_TOKEN =
	/(?<![\u017F\u212AA-Za-z0-9_-])(?:[A-Za-z0-9_]*[-\u017F\u212A])*?(?:sk|pk|ghp|gho|ghs|glpat|github_pat|xox[abprs])[-_][\u017F\u212AA-Za-z0-9_-]{8,}/gi;

export const DATABASE_CREDENTIAL_URL = /(?:prisma\+)?postgres(?:ql)?:\/\/\S+/gi;

export const PUBLIC_ACCESS_KEY_RULE = Object.freeze({
	id: "aws-access-key",
	pattern: /\bAKIA[0-9A-Z]{16}\b/g,
	description: "AWS access key id",
});

const PROVIDER_CREDENTIALS = [
	/\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
	/\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
	/\bglpat-[A-Za-z0-9_-]{20,}\b/,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
	/\bAKIA[0-9A-Z]{16}\b/,
];

export function containsProviderCredential(value: string): boolean {
	return PROVIDER_CREDENTIALS.some((pattern) => pattern.test(value));
}

export function hasProviderCredentialPrefix(value: string): boolean {
	return /(?:^|[^A-Za-z0-9_])(?:npm_|ghp_|ghu_|ghs_|ghr_|github_pat_)/u.test(
		value,
	);
}

export const EMBEDDED_ACCESS_CREDENTIAL =
	/(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{35}/i;
