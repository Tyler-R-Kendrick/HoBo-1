import type { CommandModule, YardRuntime } from "@hobo/commands";
import { DEFAULT_TENANT } from "@hobo/commands";
import {
	approveProviderFact,
	collectStream,
	foldRegistryStream,
	type RegistrableProvider,
	registerProviderFact,
} from "@hobo/control-plane";
import { type PrincipalRef, parseProviderTerms } from "@hobo-labs/core";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { installRuntime } from "./installed-runtimes.js";
import { createLocalProvider } from "./local-provider.js";
import {
	RUNTIME_INSTALL_IDS,
	type RuntimeInstallId,
	runtimeInstallIdToHost,
} from "./runtime-catalog.js";

// The durable stream the registry catalog is projected from — `hobo add` appends
// `provider.Registered` (+ `provider.Approved`) facts here; the Registry folds
// them and the event-backed PlannerRegistry makes approved providers matchable.
// public-contract: provider registration and planning share this stream identifier.
export const REGISTRY_STREAM = "registry:default";

const ADD_ACTOR: PrincipalRef = { kind: "system", id: "yard/registry" };

// The catalog of installable providers/listings. Each entry is a REAL
// Capability-Manifest-bearing provider that ships with HoBo — installing it
// records its manifest into the registry so the Planner can match against it.
// Adapter slices extend this catalog via `registerInstallable` (M1–M4 of the
// default-providers plan) instead of editing this map.
export interface InstallableEntry {
	readonly factory: () => RegistrableProvider;
	// Register WITHOUT approval on first install (the operator approves with a
	// second `hobo add <id>`). Used for postures like the Lakebed deploy target
	// (ADR-0127) where participation must be an explicit decision.
	readonly defaultHold?: boolean;
}

const INSTALLABLE = new Map<string, InstallableEntry>([
	["local", { factory: createLocalProvider }],
]);

// Extend the installable catalog with a new provider entry (idempotent per id;
// the last registration wins). This is the seam each default-provider adapter
// package uses to make itself `hobo add`-able.
export function registerInstallable(
	id: string,
	factory: () => RegistrableProvider,
	options: { defaultHold?: boolean } = {},
): void {
	INSTALLABLE.set(id, {
		factory,
		...(options.defaultHold !== undefined
			? { defaultHold: options.defaultHold }
			: undefined),
	});
}

export function installableProviders(): string[] {
	return [...INSTALLABLE.keys()].sort();
}

/**
 * Installable providers that advertise `port`: what `hobo up`'s ceremony
 * offers for a resource no registered provider can serve. Each catalog entry
 * is built once to read its capability ports.
 */
export function installableProvidersFor(port: string): string[] {
	const able: string[] = [];
	for (const [id, entry] of INSTALLABLE) {
		try {
			if (
				entry
					.factory()
					.capabilities.some((capability) => capability.port === port)
			)
				able.push(id);
		} catch {
			// An entry that cannot be built is not offered.
		}
	}
	return able.sort();
}

export interface AddCommandDeps {
	// The shared Yard runtime whose durable log records the installed provider.
	readonly runtime?: YardRuntime;
	// Override the installable catalog (tests).
	readonly catalog?: Record<string, () => RegistrableProvider>;
}

// `hobo add <provider>` — install a provider or listing into the registry. It
// records the provider's Capability Manifest as a durable `provider.Registered`
// fact plus, by default, a `provider.Approved` fact — approval is what makes
// the provider matchable (walkthrough Part 0/2 "default providers approved").
// `--hold` registers WITHOUT approval (registered-but-unmatchable); re-running
// `hobo add <provider>` on a held provider records the approval. Reads/writes
// only the local event store — no cloud call, no credential.
export function createAddCommand(deps: AddCommandDeps = {}): CommandModule {
	return {
		run: async ({ args, flags, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo add has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "add" },
				};
			}

			const catalog: Map<string, InstallableEntry> = deps.catalog
				? new Map(
						Object.entries(deps.catalog).map(([key, factory]) => [
							key,
							{ factory },
						]),
					)
				: INSTALLABLE;
			const id = args[0];
			const available = [...catalog.keys()].sort();
			if (!id) {
				return {
					ok: false,
					status: "usage",
					code: "HOBO_ADD_NO_PROVIDER",
					message: `hobo add needs a provider: \`hobo add <provider>\`. Available: ${available.join(", ")}.`,
					remediation: [
						`Try: ${available.map((a) => `hobo add ${a}`).join(", ")}.`,
					],
					data: { command: "add", available },
				};
			}

			const entry = catalog.get(id);
			if (!entry) {
				return {
					ok: false,
					status: "unknown_provider",
					code: "HOBO_ADD_UNKNOWN",
					message: `hobo add: no installable provider "${id}". Available: ${available.join(", ")}.`,
					remediation: [`Available providers: ${available.join(", ")}.`],
					data: { command: "add", provider: id, available },
				};
			}

			// The catalog key (e.g. "aws") and the provider's durable id (e.g.
			// "@hobo/provider-aws") may differ — the stream folds by provider id,
			// so every check and fact below uses provider.id, never the key.
			const provider = entry.factory();
			const events = await collectStream(runtime.store, REGISTRY_STREAM);
			const fold = foldRegistryStream(events);
			const installed = fold.installed.has(provider.id);
			const approved = fold.approved.has(provider.id);
			// --hold always holds; a defaultHold catalog posture holds the FIRST
			// install only — re-running `hobo add <id>` on a held provider is the
			// explicit approval step.
			const hold =
				// SAFETY: assertion required at this I/O or test boundary.
				Boolean((flags as { hold?: boolean }).hold) ||
				(!installed && entry.defaultHold === true);
			const lastSeq = events.at(-1)?.seq ?? 0;

			if (installed && approved) {
				// Re-run still ensures durable runtime enablement for runtime-*.
				// SAFETY: assertion required at this I/O or test boundary.
				if ((RUNTIME_INSTALL_IDS as readonly string[]).includes(id)) {
					installRuntime(
						// SAFETY: assertion required at this I/O or test boundary.
						id as RuntimeInstallId,
						defaultHoboHome(),
					);
				}
				return {
					ok: true,
					status: "already_installed",
					code: "HOBO_OK",
					message: `hobo add: provider "${id}" is already installed and approved.`,
					data: { command: "add", provider: id, approved: true },
				};
			}

			if (installed && !approved && hold) {
				return {
					ok: true,
					status: "already_installed",
					code: "HOBO_OK",
					message: `hobo add: provider "${id}" is already installed (held — run \`hobo add ${id}\` to approve).`,
					data: { command: "add", provider: id, approved: false },
				};
			}

			if (installed && !approved) {
				// Approval of a previously-held provider.
				await runtime.store.append(
					REGISTRY_STREAM,
					[approveProviderFact(provider.id, ADD_ACTOR.id)],
					{ expectedSeq: lastSeq, actor: ADD_ACTOR, tenant: DEFAULT_TENANT },
				);
				await runtime.registry.refresh?.();
				emitProgress(`approved ${id}`);
				return {
					ok: true,
					status: "approved",
					code: "HOBO_OK",
					message: `hobo add: approved provider "${id}" — it is now matchable.`,
					data: { command: "add", provider: id, approved: true },
				};
			}

			const terms = parseProviderTerms(
				provider.capabilityManifest().capabilities.terms,
			);
			if (terms)
				emitProgress(
					`The operator's vendor agreement governs this provider. Terms: ${terms.url} (reviewed ${terms.reviewedOn}).`,
				);
			const facts = [registerProviderFact(provider)];
			if (!hold) facts.push(approveProviderFact(provider.id, ADD_ACTOR.id));
			await runtime.store.append(REGISTRY_STREAM, facts, {
				expectedSeq: lastSeq,
				actor: ADD_ACTOR,
				tenant: DEFAULT_TENANT,
			});
			await runtime.registry.refresh?.();
			const ports = provider.capabilities.map((c) => c.port).sort();

			// Camp host runtimes also update the durable installed-runtimes set
			// used by broker hard-fail for wasm/oci dependencies.
			let runtimeHost: string | undefined;
			// SAFETY: assertion required at this I/O or test boundary.
			if ((RUNTIME_INSTALL_IDS as readonly string[]).includes(id) && !hold) {
				const installed = installRuntime(
					// SAFETY: assertion required at this I/O or test boundary.
					id as RuntimeInstallId,
					defaultHoboHome(),
				);
				runtimeHost = runtimeInstallIdToHost(id);
				emitProgress(
					`enabled camp host runtime ${id} (hosts: ${installed.runtimes.join(", ")})`,
				);
			}

			emitProgress(
				`installed ${id}: ${ports.join(", ")}${hold ? " (held)" : ""}`,
			);

			return {
				ok: true,
				status: "installed",
				code: "HOBO_OK",
				message: hold
					? `hobo add: installed provider "${id}" (${ports.join(", ")}) — held; run \`hobo add ${id}\` to approve.`
					: runtimeHost
						? `hobo add: installed runtime "${id}" (componentHost=${runtimeHost}). \`hobo up\` prepares the required tools.`
						: `hobo add: installed provider "${id}" (${ports.join(", ")}).`,
				data: {
					command: "add",
					provider: id,
					ports,
					regions: [...provider.regions],
					approved: !hold,
					...(terms === undefined ? undefined : { terms: { ...terms } }),
					...(runtimeHost !== undefined
						? { componentHost: runtimeHost }
						: undefined),
				},
			};
		},
	};
}
