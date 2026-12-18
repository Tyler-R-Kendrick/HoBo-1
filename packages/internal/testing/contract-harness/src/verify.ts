import { firstHeaderMismatch } from "./headers.js";
import { isJsonObject, type JsonObject } from "./json.js";
import type { PactDocument, PactRequest, PactResponse } from "./pact.js";
import { matchesPactBody } from "./subset.js";

export interface ProviderStub {
	readonly name: string;
	handle(request: PactRequest): PactResponse | Promise<PactResponse>;
}

// domain-view: readonly verification outcome; data-models/contract-harness.proto InteractionFailure is its wire form.
export interface InteractionFailure {
	readonly description: string;
	readonly reason: string;
}

// domain-view: readonly verification outcome aggregate; data-models/contract-harness.proto VerificationReport is its wire form.
export interface VerificationReport {
	readonly providerName: string;
	readonly ok: boolean;
	readonly failures: readonly InteractionFailure[];
}

export async function verifyPact(
	pact: PactDocument,
	provider: ProviderStub,
): Promise<VerificationReport> {
	const failures: InteractionFailure[] = [];

	if (provider.name !== pact.provider.name) {
		failures.push({
			description: "provider identity",
			reason: `provider expected ${pact.provider.name} but got ${provider.name}`,
		});
	}

	for (const interaction of pact.interactions) {
		const actual = await provider.handle(interaction.request);
		const expected = interaction.response;

		if (actual.status !== expected.status) {
			failures.push({
				description: interaction.description,
				reason: `status expected ${expected.status} but got ${actual.status}`,
			});
			continue;
		}

		const headerMismatch = firstHeaderMismatch(
			expected.headers,
			actual.headers,
		);
		if (headerMismatch) {
			failures.push({
				description: interaction.description,
				reason: `header ${headerMismatch.name} expected ${JSON.stringify(headerMismatch.expected)} but got ${JSON.stringify(headerMismatch.actual)}`,
			});
			continue;
		}

		if (expected.body !== undefined) {
			if (!matchesPactBody(expected.body, actual.body)) {
				const mismatch = findBodyMismatch(expected.body, actual.body);
				failures.push({
					description: interaction.description,
					reason:
						mismatch ??
						"response body is not a superset of pact-declared fields",
				});
			}
		}
	}

	return {
		providerName: provider.name,
		ok: failures.length === 0,
		failures,
	};
}

function findBodyMismatch<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path = "$",
): string | undefined {
	if (matchesPactBody(expected, actual, path)) {
		return undefined;
	}

	if (!isJsonObject(expected)) {
		return `body field ${path} does not match`;
	}

	if (!isJsonObject(actual)) {
		return `body field ${path} is missing`;
	}

	const expectedRecord: JsonObject = expected;
	const actualRecord: JsonObject = actual;

	for (const key of Object.keys(expectedRecord)) {
		const childPath = `${path}.${key}`;
		if (!Object.hasOwn(actualRecord, key)) {
			return `body field ${childPath} is missing`;
		}
		const nested = findBodyMismatch(
			expectedRecord[key],
			actualRecord[key],
			childPath,
		);
		if (nested) {
			return nested;
		}
	}

	return `body field ${path} does not match`;
}
