import type { ParsedSecretRef, SecretRef, SecretValue } from "./secret-ref.js";

export type CustodyScope<Purpose extends string> = {
	readonly providerId: string;
	readonly resourceRef: string;
	readonly purpose: Purpose;
	readonly labels?: Readonly<Record<string, string>>;
};

export interface CustodyPort<Purpose extends string> {
	deposit(value: string, scope: CustodyScope<Purpose>): Promise<string>;
}

export interface SecretResolverPort {
	resolve(ref: SecretRef): Promise<SecretValue>;
}

export function custodyOperations<
	Purpose extends string,
	Invalid extends string,
>(
	parseSecretRef: (ref: string) => ParsedSecretRef,
	ProviderError: new (
		code: "SECRET_CUSTODY_UNAVAILABLE" | Invalid,
		message: string,
		options: {
			cause: Error;
			detail?: { purpose: string; resourceRef: string };
		},
	) => Error,
	invalidReference: Invalid,
) {
	async function depositSecret(
		custody: CustodyPort<Purpose>,
		value: string,
		scope: CustodyScope<Purpose>,
	): Promise<ParsedSecretRef> {
		let raw: string;
		try {
			raw = await custody.deposit(value, scope);
		} catch (cause) {
			throw new ProviderError(
				"SECRET_CUSTODY_UNAVAILABLE",
				`secret custody refused a ${scope.purpose} deposit for ${scope.resourceRef}`,
				{
					cause: cause instanceof Error ? cause : new Error(String(cause)),
					detail: { purpose: scope.purpose, resourceRef: scope.resourceRef },
				},
			);
		}
		try {
			return parseSecretRef(raw);
		} catch (cause) {
			throw new ProviderError(
				invalidReference,
				`secret custody returned something that is not a secret locator for ${scope.resourceRef}`,
				{
					cause: cause instanceof Error ? cause : new Error(String(cause)),
					detail: { purpose: scope.purpose, resourceRef: scope.resourceRef },
				},
			);
		}
	}

	async function resolveSecret(
		resolver: SecretResolverPort,
		ref: SecretRef,
	): Promise<SecretValue> {
		try {
			return await resolver.resolve(ref);
		} catch (cause) {
			throw new ProviderError(
				"SECRET_CUSTODY_UNAVAILABLE",
				"secret custody could not resolve a deposited credential",
				{ cause: cause instanceof Error ? cause : new Error(String(cause)) },
			);
		}
	}
	return { depositSecret, resolveSecret };
}
