import type {
	CloudNativeHostProvider,
	FetchHandler,
	HoboRuntimeHost,
	RuntimeEnsureContext,
	RuntimeEnsureResult,
} from "@hobo/core";

export type { CloudNativeHostProvider } from "@hobo/core";
export type CloudNativeProviderId = string;

export interface CloudNativeRuntimeHostOptions {
	readonly providers?: readonly CloudNativeHostProvider[];
	readonly defaultProvider?: CloudNativeProviderId;
}

type BindleEnvOverlay = Readonly<Record<string, string>>;

const envBaseline = new Map<string, string | undefined>();
const envOverlays: BindleEnvOverlay[] = [];

function applyEnvOverlays(keys: readonly string[]): void {
	for (const key of keys) {
		const overlay = [...envOverlays]
			.reverse()
			.find((candidate) => Object.hasOwn(candidate, key));
		const value = overlay === undefined ? envBaseline.get(key) : overlay[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function pushEnvOverlay(overlay: BindleEnvOverlay): void {
	const keys = Object.keys(overlay);
	for (const key of keys) {
		if (!envBaseline.has(key)) envBaseline.set(key, process.env[key]);
	}
	envOverlays.push(overlay);
	applyEnvOverlays(keys);
}

function removeEnvOverlay(overlay: BindleEnvOverlay): void {
	const index = envOverlays.indexOf(overlay);
	if (index === -1) return;
	envOverlays.splice(index, 1);
	const keys = Object.keys(overlay);
	applyEnvOverlays(keys);
	for (const key of keys) {
		if (!envOverlays.some((candidate) => Object.hasOwn(candidate, key))) {
			envBaseline.delete(key);
		}
	}
}

export function createMockCloudNativeProvider(): CloudNativeHostProvider {
	return {
		id: "mock",
		async ensure(ctx) {
			ctx.emitProgress?.("hobo: cloud-native mock provider ready");
			return {
				kind: "cloud-native",
				ready: true,
				notes: ["cloud-native mock provider ready (in-process handlers)"],
				details: { provider: "mock" },
			};
		},
		async servePrivate(ctx) {
			const handlers = new Map<string, FetchHandler>();
			for (const component of ctx.privateComponents) {
				if (!component.handler) {
					throw new Error(
						`cloud-native mock: private '${component.resourceName}' requires handler`,
					);
				}
				handlers.set(component.resourceName, component.handler);
			}
			const overlay = { ...ctx.bindleEnv };
			pushEnvOverlay(overlay);
			return {
				kind: "cloud-native",
				handlers,
				isolation: {
					isolateBoundary: "cloud_native",
					privateSandboxes: handlers.size,
					details: { provider: "mock" },
				},
				close: async () => {
					removeEnvOverlay(overlay);
				},
			};
		},
	};
}

export function defaultCloudNativeProviders(): CloudNativeHostProvider[] {
	return [createMockCloudNativeProvider()];
}

export function createCloudNativeRuntimeHost(
	options: CloudNativeRuntimeHostOptions = {},
): HoboRuntimeHost {
	const providers = [...(options.providers ?? defaultCloudNativeProviders())];
	const byId = new Map<string, CloudNativeHostProvider>();
	for (const provider of providers) {
		if (!provider.id.trim() || byId.has(provider.id)) {
			throw new Error(
				`cloud-native: empty or duplicate provider ID '${provider.id}'`,
			);
		}
		byId.set(provider.id, provider);
	}
	const defaultProvider = options.defaultProvider ?? "mock";

	function pick(): CloudNativeHostProvider {
		const selected = byId.get(defaultProvider);
		if (!selected) {
			throw new Error(
				`cloud-native: unknown default provider '${defaultProvider}' (known: ${[...byId.keys()].join(", ")})`,
			);
		}
		return selected;
	}

	return {
		kind: "cloud-native",
		async ensure(ctx) {
			const emit = ctx.emitProgress ?? (() => {});
			const notes: string[] = [];
			let ready = byId.has(defaultProvider);
			for (const provider of providers) {
				const result = await provider.ensure(ctx);
				notes.push(...result.notes.map((n) => `[${provider.id}] ${n}`));
				// Credential-gated providers fail closed at the provider level, but do
				// not block registry readiness: the registry's default serving path is
				// `mock`, and the gate is surfaced honestly in notes + provider details.
				if (
					!result.ready &&
					(provider.id === defaultProvider ||
						result.details?.credentialGated !== true)
				)
					ready = false;
			}
			emit(
				`hobo: cloud-native registry ready providers=[${providers.map((p) => p.id).join(",")}] default=${defaultProvider}`,
			);
			return {
				kind: "cloud-native",
				ready,
				notes,
				details: {
					providers: providers.map((p) => p.id),
					defaultProvider,
				},
			};
		},
		async servePrivate(ctx) {
			return pick().servePrivate(ctx);
		},
	};
}

export async function ensureCloudNativeRuntime(
	ctx: RuntimeEnsureContext,
	options?: CloudNativeRuntimeHostOptions,
): Promise<RuntimeEnsureResult> {
	return createCloudNativeRuntimeHost(options).ensure(ctx);
}
