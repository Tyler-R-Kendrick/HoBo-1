import { provisionAppishCrane } from "./appish-crane.mts";
import { provisionClawdship } from "./clawdship.mts";
import {
	isRateLimitMessage,
	readHostCooldown,
	writeHostCooldown,
} from "./cooldown.mts";
import { provisionOpenpouchHttp } from "./openpouch-http.mts";
import {
	type AnonContainerDeployInput,
	AnonContainerHostError,
	type AnonContainerHostId,
	type AnonContainerHostResult,
} from "./types.mts";
import { provisionZerodeployDrop } from "./zerodeploy.mts";

export type AnonHostChainKind = "node-dynamic" | "docker-source" | "oci-image";

export type RunAnonHostChainInput = AnonContainerDeployInput & {
	readonly chainKind: AnonHostChainKind;
	readonly sourceImage?: string;
	readonly hosts?: readonly AnonContainerHostId[];
};

const NODE_DYNAMIC_DEFAULT: readonly AnonContainerHostId[] = [
	"openpouch-http",
	"clawdship",
];

const DOCKER_SOURCE_DEFAULT: readonly AnonContainerHostId[] = [
	"clawdship",
	"openpouch-http",
];

const OCI_IMAGE_DEFAULT: readonly AnonContainerHostId[] = [
	"appish-crane",
	"clawdship",
];

function defaultHosts(kind: AnonHostChainKind): readonly AnonContainerHostId[] {
	switch (kind) {
		case "node-dynamic":
			return NODE_DYNAMIC_DEFAULT;
		case "docker-source":
			return DOCKER_SOURCE_DEFAULT;
		case "oci-image":
			return OCI_IMAGE_DEFAULT;
		default:
			return NODE_DYNAMIC_DEFAULT;
	}
}

async function tryHost(
	host: AnonContainerHostId,
	input: RunAnonHostChainInput,
): Promise<AnonContainerHostResult> {
	switch (host) {
		case "openpouch-http":
			return provisionOpenpouchHttp(input);
		case "clawdship":
			return provisionClawdship({
				...input,
				type: input.chainKind === "node-dynamic" ? "docker" : "docker",
			});
		case "zerodeploy":
			if (input.chainKind !== "node-dynamic") {
				throw new AnonContainerHostError(
					"zerodeploy",
					"ZeroDeploy Drop is static/tar only — skipped for docker/oci kinds",
				);
			}
			return provisionZerodeployDrop(input);
		case "appish-crane": {
			if (!input.sourceImage?.trim()) {
				throw new AnonContainerHostError(
					"appish-crane",
					"APPISH requires sourceImage (OCI ref)",
				);
			}
			return provisionAppishCrane({
				...input,
				sourceImage: input.sourceImage,
			});
		}
		case "lakebed-anon":
			throw new AnonContainerHostError(
				"lakebed-anon",
				"Lakebed anon is capsule IR — not wired in this chain (use lakebed CLI path)",
			);
		default: {
			const _exhaustive: never = host;
			throw new Error(`unknown anon host: ${_exhaustive}`);
		}
	}
}

export type AnonHostChainFailure = {
	readonly host: AnonContainerHostId;
	readonly message: string;
	readonly cooledDown?: boolean;
	readonly skippedCooldown?: boolean;
};

export type AnonHostChainOutcome =
	| (AnonContainerHostResult & {
			readonly fallbackFrom?: string;
			readonly attempts: readonly AnonHostChainFailure[];
	  })
	| {
			readonly ok: false;
			readonly attempts: readonly AnonHostChainFailure[];
			readonly error: string;
	  };

export async function runAnonHostChain(
	input: RunAnonHostChainInput,
): Promise<AnonHostChainOutcome> {
	const hosts = input.hosts ?? defaultHosts(input.chainKind);
	const attempts: AnonHostChainFailure[] = [];

	for (const host of hosts) {
		const cooldown = input.mock ? null : await readHostCooldown(host);
		if (cooldown) {
			attempts.push({
				host,
				message: `cooldown until ${new Date(cooldown.until).toISOString()}: ${cooldown.reason}`,
				skippedCooldown: true,
			});
			continue;
		}

		try {
			const result = await tryHost(host, input);
			return {
				...result,
				fallbackFrom:
					attempts.length > 0
						? attempts.map((a) => a.host).join(",")
						: undefined,
				attempts,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const rateLimited = isRateLimitMessage(message);
			if (rateLimited && !input.mock) {
				await writeHostCooldown(host, message);
			}
			attempts.push({
				host,
				message: message.slice(0, 400),
				cooledDown: rateLimited,
			});
		}
	}

	const error = `Anon host chain exhausted (${input.chainKind}): ${attempts
		.map((a) => `${a.host}: ${a.message}`)
		.join(" | ")}`;
	return { ok: false, attempts, error };
}
