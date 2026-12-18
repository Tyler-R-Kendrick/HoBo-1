import { createHash } from "node:crypto";
import { types } from "node:util";
import type { Message } from "@bufbuild/protobuf";
import type { BindleExternalClaim } from "@hobo/runtime-core/bindle-external-host";
import type { ExternalEnvironment } from "./_generated/external_environment_pb.js";

export function rivetExternalEnvironmentKey(
	claim: BindleExternalClaim,
): string {
	return `HOBO_EXTERNAL_${createHash("sha256")
		.update(
			JSON.stringify([
				claim.bindleName,
				claim.applicationName,
				claim.grant.resourceName,
			]),
		)
		.digest("hex")
		.toUpperCase()}`;
}

export function encodeExternalEnvironment(
	claim: BindleExternalClaim,
	reachable: boolean,
): string {
	const manager = claim.managedBy;
	const endpoints = Object.keys(claim.endpoints)
		.sort()
		.map((name) => [name, claim.endpoints[name]]);
	const digest = createHash("sha256")
		.update(
			JSON.stringify([
				claim.bindleName,
				claim.applicationName,
				claim.grant.resourceName,
				endpoints,
				manager === undefined ? null : [manager.provider, manager.via],
			]),
		)
		.digest("hex");
	const evidence: Omit<ExternalEnvironment, keyof Message> = {
		reachable: reachable === true,
		claimDigest: `sha256:${digest}`,
	};
	return JSON.stringify(evidence);
}

export function verifyRivetExternalEnvironment(
	claim: BindleExternalClaim,
	environment: Readonly<Record<string, string | undefined>>,
): boolean {
	try {
		if (types.isProxy(environment)) return false;
		const field = Object.getOwnPropertyDescriptor(
			environment,
			rivetExternalEnvironmentKey(claim),
		);
		return (
			field?.enumerable === true &&
			Object.hasOwn(field, "value") &&
			field.value === encodeExternalEnvironment(claim, true)
		);
	} catch {
		return false;
	}
}
