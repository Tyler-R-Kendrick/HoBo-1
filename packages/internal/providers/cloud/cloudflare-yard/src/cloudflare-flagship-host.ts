import {
	type AsyncFlagWitHost,
	type BindleFlagClaim,
	createBindleFlagScope,
} from "@hobo/runtime-core/bindle-flag-host";

interface FlagshipEvaluation {
	value: boolean;
	variant?: string;
	reason?: string;
	errorCode?: string;
}

export interface CloudflareFlagshipClaim extends BindleFlagClaim {
	readonly native: object;
}
export interface CloudflareFlagshipScopeInput {
	readonly native: object;
	readonly resourceName: string;
	readonly bindleName: string;
	readonly applicationName: string;
	readonly allow: readonly string[];
	readonly current: () => boolean;
}
export interface CloudflareFlagshipHostOptions {
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verify: (claim: CloudflareFlagshipClaim) => boolean;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, anti-slop/no-reflect-apply */
export function createCloudflareFlagshipHost(
	options: CloudflareFlagshipHostOptions,
) {
	const verify = options.verify;
	const maxInFlight = options.maxInFlight;
	const timeoutMs = options.timeoutMs;
	if (typeof verify !== "function")
		throw new Error("Flagship verifier is required");
	return Object.freeze({
		createFlagScope(input: CloudflareFlagshipScopeInput) {
			const resourceName = input.resourceName;
			const current = input.current;
			const graph = {
				bindleName: input.bindleName,
				applicationName: input.applicationName,
				resources: {
					[input.applicationName]: {
						kind: "web",
						name: input.applicationName,
						declaredAllow: [],
						dependsOn: ["flag"],
					},
					[input.resourceName]: {
						kind: "flag",
						name: input.resourceName,
						declaredAllow: input.allow,
						dependsOn: [],
					},
				},
				edges: [{ from: input.applicationName, to: input.resourceName }],
			};
			const native = input.native;
			const evaluate = Reflect.get(native, "getBooleanDetails");
			if (typeof evaluate !== "function")
				throw new Error("Flagship evaluation is unavailable");
			const port: AsyncFlagWitHost = {
				async evaluateBoolean(request) {
					const context: Record<string, string> = {};
					for (const attribute of request.context.attributes) {
						if (attribute.key === "targetingKey")
							return { tag: "denied", val: "invalid-argument" };
						Object.defineProperty(context, attribute.key, {
							value: attribute.value,
							enumerable: true,
						});
					}
					if (request.context.targetingKey !== undefined)
						Object.defineProperty(context, "targetingKey", {
							value: request.context.targetingKey,
							enumerable: true,
						});
					const details: unknown = await Reflect.apply(evaluate, native, [
						resourceName,
						request.fallback,
						context,
					]);
					if (typeof details !== "object" || details === null)
						return { tag: "denied", val: "unavailable" };
					const fields = Object.getOwnPropertyDescriptors(details);
					const flagKey =
						fields.flagKey && "value" in fields.flagKey
							? fields.flagKey.value
							: undefined;
					const value =
						fields.value && "value" in fields.value
							? fields.value.value
							: undefined;
					const variant =
						fields.variant && "value" in fields.variant
							? fields.variant.value
							: undefined;
					const reason =
						fields.reason && "value" in fields.reason
							? fields.reason.value
							: undefined;
					const errorCode =
						fields.errorCode && "value" in fields.errorCode
							? fields.errorCode.value
							: undefined;
					if (
						flagKey !== resourceName ||
						typeof value !== "boolean" ||
						(variant !== undefined && typeof variant !== "string") ||
						(reason !== undefined && typeof reason !== "string") ||
						(errorCode !== undefined && typeof errorCode !== "string")
					)
						return { tag: "denied", val: "unavailable" };
					const metadata: FlagshipEvaluation = { value };
					if (variant !== undefined) metadata.variant = variant;
					if (reason !== undefined) metadata.reason = reason;
					if (errorCode !== undefined) metadata.errorCode = errorCode;
					return errorCode === undefined
						? { tag: "evaluated", val: metadata }
						: { tag: "fallback", val: metadata };
				},
			};
			return createBindleFlagScope(graph, resourceName, port, {
				maxInFlight,
				timeoutMs,
				verify: (claim) =>
					current() === true && verify(Object.freeze({ ...claim, native })),
			});
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, anti-slop/no-reflect-apply */
