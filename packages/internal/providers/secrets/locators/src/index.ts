import {
	type ParsedSecretRef,
	parseSecretRef as parseLocator,
	redactSecretRef as redactLocator,
	type SecretRef,
	tryParseSecretRef as tryParseLocator,
} from "@hobo/manifest-bindings";

const schemes: ReadonlyMap<string, boolean> = new Map<string, boolean>([
	["hobo-secret", true],
	["hobo-token", false],
	["vault", true],
	["azure-kv", false],
	["aws-sm", false],
	["gcp-sm", false],
	["op", true],
	["infisical", true],
]);

export function providerSecretLocatorSchemes(): Map<string, boolean> {
	return new Map(schemes);
}

export function parseSecretRef(input: string): ParsedSecretRef {
	return parseLocator(input, schemes);
}

export function tryParseSecretRef(input: string): ParsedSecretRef | undefined {
	return tryParseLocator(input, schemes);
}

export function redactSecretRef(
	input: ParsedSecretRef | SecretRef | string,
): string {
	return redactLocator(input, schemes);
}
