/**
 * The ephemeral-Camp lane gate (ADR-0159 §2b).
 *
 * A Camp is provider-neutral until it is attached to a Yard, so this lane
 * cannot be inferred: it needs an explicit Yard *and* brokered credentials.
 * Both are checked here, in order, and each missing piece refuses with its own
 * code and remediation. The one behaviour this module must never exhibit is a
 * quiet downgrade to `in-process` — a suite that thinks it hit real providers
 * and actually hit a loopback stub is worse than a suite that failed.
 *
 * Credentials are located, never carried: the environment variable names a
 * `secretRef` locator (ADR-0113). A raw-looking value is refused rather than
 * used, because a pasted token in a test environment is exactly the CI secret
 * habit ADR-0159 §4 exists to end.
 */

import {
	type ParsedSecretRef,
	tryParseSecretRef,
} from "@hobo/manifest-bindings";
import { isProviderYard, type ProviderYard } from "@hobo/yards";
import { TestHarnessError } from "../errors.js";

/** Environment contract: names the brokered credential, never carries it. */
export const CAMP_CREDENTIAL_ENV_VAR = "HOBO_TESTING_CAMP_CREDENTIAL_REF"; // public-contract: env-var name the camp lane brokers credentials through

export interface EphemeralCampTarget<Y extends ProviderYard = ProviderYard> {
	readonly yard: Y;
	readonly yardName: string;
	readonly providerId: string;
	readonly credentialRef: string;
}

function invalidYard(): TestHarnessError {
	return new TestHarnessError(
		"HARNESS_YARD_INVALID",
		"the ephemeral-camp lane requires an executable provider Yard",
		"Import an executable Yard with primitive mappings and a provider layer, then pass that object as yard.",
	);
}

/**
 * Parse boundary for the lane's preconditions. Returns a frozen derived
 * domain type or throws; there is no partially-satisfied result.
 */
export function parseEphemeralCampTarget<Y extends ProviderYard>(
	yard: Y,
	env: Readonly<Record<string, string | undefined>> = process.env,
	resolveCredentialRef: (
		input: string,
	) => ParsedSecretRef | undefined = tryParseSecretRef,
): EphemeralCampTarget<Y> {
	if (yard === undefined || yard === null) {
		throw new TestHarnessError(
			"HARNESS_YARD_REQUIRED",
			"the ephemeral-camp lane was selected without a Yard",
			"Import the configured Yard from its provider package or your own Yard module and pass it to createTestHarness({ lane: 'ephemeral-camp', yard }).",
		);
	}
	if (!isProviderYard(yard)) throw invalidYard();

	const credentialRef = env[CAMP_CREDENTIAL_ENV_VAR];
	if (credentialRef === undefined || credentialRef.length === 0) {
		throw new TestHarnessError(
			"HARNESS_CREDENTIALS_REQUIRED",
			`the ephemeral-camp lane needs brokered credentials; ${CAMP_CREDENTIAL_ENV_VAR} is not set`,
			`set ${CAMP_CREDENTIAL_ENV_VAR} to a brokered secretRef locator (for example hobo-secret://tenant/yard/deploy) — the lane never degrades to in-process`,
		);
	}
	if (resolveCredentialRef(credentialRef) === undefined) {
		throw new TestHarnessError(
			"HARNESS_CREDENTIAL_NOT_A_REF",
			`${CAMP_CREDENTIAL_ENV_VAR} does not hold a secretRef locator`,
			"reference the credential through its configured secret store, for example hobo-secret://tenant/yard/deploy",
		);
	}

	return Object.freeze({
		yard,
		yardName: yard.name,
		providerId: yard.providerId,
		credentialRef,
	});
}

/**
 * HONEST SCOPE: provisioning is not implemented. The gate above is real; the
 * deploy path is declared and refused. Returning a stubbed graph here would be
 * the silent downgrade this lane exists to prevent.
 */
export async function deployEphemeralCamp(
	target: EphemeralCampTarget,
): Promise<never> {
	if (!isProviderYard(target.yard)) throw invalidYard();
	throw new TestHarnessError(
		"HARNESS_LANE_UNIMPLEMENTED",
		`Camp provisioning is unavailable in the test harness for Yard "${target.yard.name}"`,
		"Deploy the stage Camp with the CLI and point the suite at its endpoint, or choose the in-process lane to exercise local handlers.",
	);
}
