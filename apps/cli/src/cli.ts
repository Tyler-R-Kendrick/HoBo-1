import { type DeviceClock, prepareVercelConnection } from "@hobo/cd";
import {
	hoboToolsDir,
	infisicalOwnerSession,
	machineRunner,
	type OwnerChannel,
	type OwnerStoreDeps,
	prepareGithubConnection,
	whichOnPath,
} from "@hobo/ci";
import { AWS_REGION_JURISDICTIONS, createAwsProvider } from "@hobo/cloud-aws";
import { createDigitalOceanProvider } from "@hobo/cloud-digitalocean";
import { createHetznerProvider } from "@hobo/cloud-hetzner";
import { createHostingerProvider } from "@hobo/cloud-hostinger";
import { createLakebedProvider } from "@hobo/cloud-lakebed";
import {
	type CommandModule,
	createBuildCommand,
	createCollectCommand,
	createDevCommand,
	createDownCommand,
	createHoboCli,
	createLifecycleFamilyCommand,
	createPlanCommand,
	type DevRuntime,
	type HoboCli,
	type YardRuntime,
} from "@hobo/commands";
import type { SharedHostingBudgetAuthority } from "@hobo/control-plane";
import { createBlacksmithCatalogEntry } from "@hobo/runners-blacksmith";
import { createDepotCatalogEntry } from "@hobo/runners-depot";
import { createGithubRunnerCatalogEntry } from "@hobo/runners-github";
import {
	REGION_JURISDICTIONS,
	type RegionJurisdictionCatalog,
	withRegionJurisdictions,
} from "@hobo-labs/core";
import { createAzureProvider } from "@hobo-labs/platform-sdk/providers/azure";
import {
	createGcpProvider,
	GCP_REGION_JURISDICTIONS,
} from "@hobo-labs/platform-sdk/providers/gcp";
import { createKubernetesProvider } from "@hobo-labs/platform-sdk/runtimes/kubernetes";
import type { CollectionTarget } from "@hobo-labs/sdk";
import { createAccessCommand } from "./access-command.js";
import {
	createAddCommand,
	installableProvidersFor,
	registerInstallable,
} from "./add-command.js";
import { createAttestCommand } from "./attest-command.js";
import { createAuthMdIdentityCommand } from "./auth-md-command.js";
import { normalizeComponentHostKind } from "./bare-metal-yard.js";
import { createBrokerCommand } from "./broker-command.js";
import { createBrokerAwareUpCommand } from "./broker-up-command.js";
import { createCanDeployCommand } from "./can-deploy-command.js";
import { defaultJournalProvisioners } from "./cd-journal-provisioners.js";
import {
	type CdMcpDelegation,
	createCdAgentHost,
} from "./cd-mcp-delegation.js";
import {
	cdPlacementRuntime,
	createCdLifecycleCommand,
	createCdPlanCommand,
	createCdVercelUpCommand,
	retainPreparedOnDown,
} from "./cd-placement.js";
import { isCdReleaseCommand } from "./cd-release-command.js";
import type { CdReleaseClient } from "./cd-release-session.js";
import { createCiCommand } from "./ci-command.js";
import { openBrowser } from "./ci-github-connect.js";
import { secretStoreOwnershipVerifier } from "./ci-secret-store.js";
import {
	createCiRelayPlanCommand,
	createCiRelayUpCommand,
} from "./ci-up-relay.js";
import { createClaimCommand } from "./claim-command.js";
import {
	createDefaultYardRuntime,
	deployEnvironment,
	resolveProjectCollectionTarget,
	resolveProjectDevRuntime,
	toRegistrableProvider,
} from "./compose.js";
import { createConnectionCommand } from "./connection-command.js";
import { createDeployCommand } from "./deploy-command.js";
import { createDerivativeCommand } from "./derivative-command.js";
import { createDoctorCommand } from "./doctor-command.js";
import { createDriftCommand } from "./drift-command.js";
import { createEraseCommand } from "./erase-command.js";
import { resolveCdProject, resolveCiProject } from "./family-projects.js";
import { createFeatureCommand } from "./feature-command.js";
import { createFleetCommand } from "./fleet-command.js";
import { createFleetRuntime } from "./fleet-runtime.js";
import { createGenerateCommand } from "./generate-command.js";
import type { createProductionHostingExecution } from "./hosting-execution.js";
import { createIdentityCommand } from "./identity-command.js";
import { createImportCommand } from "./import-command.js";
import { createIncidentCommand } from "./incident-command.js";
import { createInspectCommand } from "./inspect-command.js";
import { createLocalDeploymentDownCommand } from "./local-deployment.js";
import { createLocalProvider } from "./local-provider.js";
import { createBrokerAwareLoginCommand } from "./login-command.js";
import { createLogsCommand } from "./logs-command.js";
import { createMessagingCommand } from "./messaging-command.js";
import { createOfferCommand } from "./offer-command.js";
import type { OperationsSession } from "./operations.js";
import type { OwnerStoreSessions } from "./owner-store-session.js";
import { createProviderCeremonyUp } from "./provider-ceremony.js";
import { createRecipesCommand } from "./recipes-command.js";
import { createRegistryCommand } from "./registry-command.js";
import type { RelayOwnerSessions } from "./relay-owner-session.js";
import { createReplayCommand } from "./replay-command.js";
import { createRunbookCommand } from "./runbook-command.js";
import {
	createRuntimeInstallableFactory,
	RUNTIME_INSTALL_IDS,
} from "./runtime-catalog.js";
import { createSandboxCommand } from "./sandbox-command.js";
import { createSecretStoreProvider } from "./secret-store-providers.js";
import {
	type ControlMounts,
	createServeControlCommand,
} from "./serve-control-command.js";
import { createStationCommand } from "./station-command.js";
import { createTrailsCommand } from "./trails-command.js";
import { createVerifyCommand } from "./verify-command.js";
import { serveProjectOnLocalYard } from "./wasm-host.js";

// For an entry point that composes this CLI in its own process (a shell that
// loads this module from another package): the directories the
// composition owns are removed on SIGTERM, SIGHUP, SIGINT and SIGQUIT too. A
// no-op in a worker thread; a library never calls it.
export { removeOwnedDirsOnSignals } from "./owned-temp-dir.js";

export interface ComposedHoboCliOptions {
	readonly operations?: OperationsSession;
	readonly controlMounts?: ControlMounts;
	readonly delegatedCd?: CdMcpDelegation;
	readonly cdOperator?: Pick<CdReleaseClient, "credentials" | "fetch">;
	readonly regionJurisdictions?: RegionJurisdictionCatalog;
	/**
	 * How a ceremony reaches an owner who is not at this machine (the HoBo MCP
	 * server's channel); without it, a remote run says where to run instead.
	 */
	readonly ownerChannel?: OwnerChannel;
	readonly ownerSession?: Pick<
		OwnerStoreSessions,
		"credentials" | "status" | "entries" | "agentVault"
	>;
	readonly relaySessions?: RelayOwnerSessions;
	readonly doctorHost?: import("./doctor-assistance.js").DoctorHost;
	readonly ciAgentHost?: import("./ci-serve.js").CiAgentHost;
	/**
	 * The clock steps that wait on a provider use (the Vercel device grant's
	 * polling, RFC 8628): the system's by default; a spec drives it virtually.
	 */
	readonly clock?: DeviceClock;
	readonly retrySleep?: (ms: number) => Promise<void>;
	/** The production host supplies trusted financial and provider wiring. */
	readonly hosting?: {
		readonly budgetId: string;
		readonly authority: SharedHostingBudgetAuthority;
		readonly supervisor: ReturnType<typeof createProductionHostingExecution>;
	};
	// Override the default local/mocked YardRuntime shared across plan/up/down.
	// Injecting one lets a caller (e.g. a test) hold the runtime so it can close
	// `runtime.store` afterward.
	readonly yardRuntime?: YardRuntime;
	/** Binaries set this even when injecting the assembled production runtime. */
	readonly requireRealExecution?: boolean;
	/** Host transport injection for agent-principal discovery and TLS trust. */
	readonly authMdFetch?: typeof fetch;
	// Override the default offline DevRuntime `hobo dev` boots.
	readonly devRuntime?: DevRuntime;
	// Override the default `hobo collect` target.
	readonly collectionTarget?: CollectionTarget;
}

// The composed `hobo` CLI. It reuses `createHoboCli` from @hobo/cli and injects
// the DEFAULT runtimes into the command factories that would otherwise fall back
// to shell stubs when un-injected. ONE YardRuntime is shared across plan/up/down
// so `up` then `down` operate on the same event store. `login`/`new`/`build`/
// `codegen` keep @hobo/cli's defaults — they already work un-injected.
// Default-provider catalog entries (M1+ adapter slices): each real provider
// registers itself as `hobo add`-able here at the composition root, keeping
// add-command free of adapter imports. Approval semantics stay with HOBO-710
// (`hobo add aws` registers + approves; `--hold` defers approval).
registerInstallable("aws", () => toRegistrableProvider(createAwsProvider()));
registerInstallable("azure", () =>
	toRegistrableProvider(createAzureProvider()),
);
registerInstallable("gcp", () => toRegistrableProvider(createGcpProvider()));
registerInstallable("digitalocean", () =>
	toRegistrableProvider(createDigitalOceanProvider()),
);
// Hetzner declares two capability ports rather than six, and Hostinger two as
// well: neither sells a managed database, cache or queue (Hostinger's MySQL
// aside), so Matching answers `none` for the rest instead of a near-miss.
registerInstallable("hetzner", () =>
	toRegistrableProvider(createHetznerProvider()),
);
registerInstallable("hostinger", () =>
	toRegistrableProvider(createHostingerProvider()),
);
// The cluster provider: `hobo add kubernetes` registers the compute port a
// Deployment satisfies. Everything else a cluster can host arrives through
// operators, which this adapter does not install or claim.
registerInstallable("kubernetes", () =>
	toRegistrableProvider(createKubernetesProvider()),
);
// The competitor deploy target registers HELD by default (ADR-0127): a second
// `hobo add lakebed` records the explicit approval.
registerInstallable(
	"lakebed",
	() => toRegistrableProvider(createLakebedProvider()),
	{ defaultHold: true },
);
// The GitHub Actions execution-host adapter (M3): both `hobo:runner` and
// `hobo:build-machine` ports register from one catalog entry so the
// Dispatcher can cost-route jobs/builds across registered hosts (ADR-0071).
registerInstallable("runner-github", () => createGithubRunnerCatalogEntry());
// The Blacksmith fast-runner sibling: same job model, cheaper runs-on
// substrate — registering both gives the Dispatcher a real price choice.
registerInstallable("runner-blacksmith", () => createBlacksmithCatalogEntry());
// The Depot remote-build specialist: shared-cache economics make its warm
// builds competitive with "free" cold options (HOBO-720).
registerInstallable("runner-depot", () => createDepotCatalogEntry());
// The owner's secret stores serve the `secretRef` port with references only,
// each in a Yard of its own: `hobo add infisical | bitwarden | 1password`.
registerInstallable("infisical", () => createSecretStoreProvider("infisical"));
registerInstallable("bitwarden", () => createSecretStoreProvider("bitwarden"));
registerInstallable("1password", () => createSecretStoreProvider("1password"));
registerInstallable("local", () => createLocalProvider());
// Camp component-host runtimes (installable; broker hard-fails when missing).
for (const id of RUNTIME_INSTALL_IDS) {
	registerInstallable(id, createRuntimeInstallableFactory(id));
}

export function ownerForFamily(
	owner: OwnerChannel | undefined,
	family: "ci" | "cd",
	cwd: string,
): OwnerChannel | undefined {
	if (!owner) return undefined;
	if (owner.bindScope) return owner.bindScope(family, cwd);
	const scoped = owner.forScope?.(family, cwd) ?? owner;
	return {
		...scoped,
		...(owner.vaultFor ? { vault: owner.vaultFor(family, cwd) } : undefined),
		...(owner.storeSettingsFor
			? { storeSettings: owner.storeSettingsFor(family, cwd) }
			: undefined),
	};
}

export function ownerPreparation(
	ownerChannel: OwnerChannel | undefined,
): Pick<OwnerStoreDeps, "ownerChannel" | "locator"> {
	if (!ownerChannel) return {};
	const locator = ownerChannel.storeSettings;
	return locator ? { ownerChannel, locator } : { ownerChannel };
}

export function createComposedHoboCli(
	options: ComposedHoboCliOptions = {},
): HoboCli & Readonly<{ delegatedCd?: ReturnType<typeof createCdAgentHost> }> {
	const baseRuntime = options.yardRuntime ?? createDefaultYardRuntime();
	const runtime: YardRuntime = options.hosting
		? {
				...baseRuntime,
				hostingBudgetAuthority: options.hosting.authority,
				defaultHostingBudgetId: options.hosting.budgetId,
				hostingBudgetRequired: true,
				hostingExecution: options.hosting.supervisor.execution,
			}
		: baseRuntime;
	const explicitFixture =
		options.yardRuntime !== undefined && options.requireRealExecution !== true;
	const deployEnv = deployEnvironment();
	const cloudConfigured =
		options.hosting !== undefined ||
		deployEnv.HOBO_PULUMI_LIVE === "1" ||
		Boolean(
			(deployEnv.CLOUDFLARE_API_TOKEN && deployEnv.CLOUDFLARE_ACCOUNT_ID) ||
				deployEnv.VERCEL_TOKEN,
		);
	const deployRuntime =
		explicitFixture || cloudConfigured || runtime.deployment.kind === "cd"
			? runtime
			: undefined;
	// `sandbox` and its `test` alias share one command; each run() boots its OWN
	// fresh runtime-local Camp (isolation), so no shared runtime is threaded here.
	const sandbox = createSandboxCommand();
	// The lifecycle engine every family shares (cli-spec.md "Lifecycle
	// Semantics"): `hobo up|down|plan` and `hobo ci|cd up|down|plan|status` are
	// the same three commands, pointed at a different project.
	// Always place through the embedded broker-runtime (prefer wasm-sandbox
	// yards). Remote --broker / --anonymous paths use discovery + credential
	// presenter. The cloud mock `createUpCommand` remains for tests that wire
	// it directly.
	const containerOwner = options.ownerSession;
	const add = createAddCommand({ runtime });
	// Every infra `up` holds a ceremony for what it is missing: a resource no
	// connected provider serves opens the setup page, offers the installable
	// providers for its port, connects the chosen ones and runs up again.
	const up = createProviderCeremonyUp(
		createBrokerAwareUpCommand({
			...(deployRuntime ? { runtime: deployRuntime } : undefined),
			persistentLocal: !explicitFixture,
			ownerEntries: containerOwner
				? (cwd) => containerOwner.entries(cwd, "cd")
				: undefined,
			authMdFetch: options.authMdFetch ?? fetch,
		}),
		{ add, candidates: installableProvidersFor },
	);
	const down = createLocalDeploymentDownCommand(
		runtime.store,
		deployRuntime ? createDownCommand({ runtime: deployRuntime }) : undefined,
	);
	// Delivery and hosting supervisors own their own executors, so wrapping the
	// local executor cannot prove that they retain the prepared journal and store.
	const cdUnavailableResult = (action: "up" | "down") => ({
		ok: false,
		status: "unavailable",
		code: "HOBO_CD_PREPARED_PLACEMENT_UNAVAILABLE",
		message: `hobo cd ${action} cannot safely manage prepared resources with this runtime.`,
		remediation: [
			"Use a runtime that can retain the CD journal and owner store during teardown.",
		],
	});
	const cdUnavailable = (action: "up" | "down"): CommandModule => ({
		implemented: true,
		run: async () => cdUnavailableResult(action),
	});
	const cdDownFallback =
		!deployRuntime ||
		deployRuntime.deployment.kind === "cd" ||
		deployRuntime.hostingExecution
			? cdUnavailable("down")
			: createDownCommand({
					runtime: {
						...cdPlacementRuntime(deployRuntime),
						executor: retainPreparedOnDown(deployRuntime.executor),
					},
				});
	const cdDown = createLocalDeploymentDownCommand(
		runtime.store,
		cdDownFallback,
	);
	// `plan` (and every `--what-if`) never opens a page, but a rejection for a
	// missing provider says which `hobo add` would satisfy each resource.
	const plan = createProviderCeremonyUp(createPlanCommand({ runtime }), {
		add,
		candidates: installableProvidersFor,
		interactive: false,
	});
	const familyOwner = (
		family: "ci" | "cd",
		cwd: string,
	): OwnerChannel | undefined =>
		ownerForFamily(options.ownerChannel, family, cwd);
	const ownerSession = options.ownerSession;
	const ci = createCiCommand({
		...(options.ciAgentHost && { agentHost: options.ciAgentHost }),
		runtime,
		ownerFor: (cwd) => familyOwner("ci", cwd),
		ownerInfisicalSessionFor: (cwd) => {
			const ownerChannel = familyOwner("ci", cwd);
			if (!ownerChannel) return undefined;
			return async () => {
				const outcome = await infisicalOwnerSession({
					family: "ci",
					run: machineRunner(),
					which: (bin) => whichOnPath(bin),
					toolsDir: hoboToolsDir(),
					emit: () => undefined,
					interactive: false,
					owner: ownerChannel,
				});
				return outcome.kind === "session"
					? { ok: true, session: outcome.jwt }
					: outcome.kind === "refused"
						? { ok: false, code: outcome.code, message: outcome.message }
						: {
								ok: false,
								code: "HOBO_CI_INFISICAL_SIGN_IN",
								message: "Infisical's sign-in did not complete.",
							};
			};
		},
		...(ownerSession !== undefined
			? {
					ownerCredentials: (cwd: string) =>
						ownerSession.credentials(cwd, "ci"),
					fleetAgentVault: (cwd: string) => ownerSession.agentVault(cwd, "ci"),
					ownerEntries: (cwd: string) => ownerSession.entries(cwd, "ci"),
				}
			: undefined),
	});
	const deploy = createDeployCommand({
		remoteOwner:
			options.ownerChannel !== undefined || options.delegatedCd !== undefined,
		hosting: options.hosting?.supervisor,
		...(options.ownerSession !== undefined
			? { credentialsFor: options.ownerSession.credentials }
			: undefined),
	});

	const cli = createHoboCli({
		commands: {
			// `hobo ci up|down|plan` converge the CI project; `hobo ci status`
			// keeps inspecting the relay connection; every other subcommand is
			// the existing CI surface.
			ci: createLifecycleFamilyCommand({
				family: "ci",
				resolveProject: resolveCiProject,
				up,
				down,
				// GitHub first: the App and its credentials in the owner's secret
				// store, via the generative connect page (idempotent).
				// The machine: install and run the chosen store's CLI.
				prepare: (input) => {
					const ciOwner = familyOwner("ci", input.run.context.cwd);
					return prepareGithubConnection(input, {
						runCommand: machineRunner(),
						cwd: input.run.context.cwd,
						...ownerPreparation(ciOwner),
						...(options.clock !== undefined
							? { now: options.clock.now, sleep: options.clock.sleep }
							: undefined),
						...(options.retrySleep !== undefined
							? { retrySleep: options.retrySleep }
							: undefined),
						which: (bin) => whichOnPath(bin),
					});
				},
				// The relay is placed through its own Yards (the Vercel project
				// hobo-ci and the Yards its junction joins), and `up` delivers it.
				plan: createCiRelayPlanCommand(runtime, plan),
				upWith: (credentials) => ({
					implemented: true,
					run: (input) => {
						const cdOwner = familyOwner("cd", input.context.cwd);
						const relayUpDeps: Parameters<typeof createCiRelayUpCommand>[2] = {
							...(ownerSession !== undefined
								? {
										owner: {
											credentials: (cwd: string) =>
												ownerSession.credentials(cwd, "ci"),
											channel: (cwd: string) => familyOwner("ci", cwd),
											entries: (cwd: string) => ownerSession.entries(cwd, "ci"),
										},
									}
								: undefined),
							...(cdOwner?.vault ? { ownerSession: cdOwner.vault } : undefined),
							...(cdOwner?.storeSettings
								? { ownerSettings: cdOwner.storeSettings }
								: undefined),
						};
						return createCiRelayUpCommand(credentials, up, relayUpDeps).run(
							input,
						);
					},
				}),
				status: ci,
				fallback: ci,
			}),
			// `hobo cd up|down|plan|status` converge the CD project; any other
			// subcommand is `hobo deploy` (freight, pipeline, promote, ...).
			cd: createCdLifecycleCommand({
				family: "cd",
				resolveProject: resolveCdProject,
				up,
				down: cdDown,
				// The journal and config are placed on the Yards cd up makes for
				// them (the journal's fleet, the owner's config service).
				plan: createCdPlanCommand(runtime, (placed) =>
					createProviderCeremonyUp(createPlanCommand({ runtime: placed }), {
						add,
						candidates: installableProvidersFor,
						interactive: false,
					}),
				),
				// Vercel first, then converge through the Vercel provider junction:
				// the same journal, registry and actor host (one writer), with an
				// executor whose IaC provider deploys with the junction's token,
				// resolved from the owner's secret store for this run only.
				// hobo cd up also provisions the CD journal's fleet.
				upUnavailable: () =>
					runtime.deployment.kind === "cd" || runtime.hostingExecution
						? cdUnavailableResult("up")
						: undefined,
				prepare: (input) => {
					const cdOwner = familyOwner("cd", input.run.context.cwd);
					return prepareVercelConnection(input, {
						journalProvisioners: defaultJournalProvisioners(),
						runCommand: machineRunner(),
						cwd: input.run.context.cwd,
						...ownerPreparation(cdOwner),
						...(options.clock !== undefined
							? { now: options.clock.now, sleep: options.clock.sleep }
							: undefined),
						...(options.retrySleep !== undefined
							? { retrySleep: options.retrySleep }
							: undefined),
						which: (bin) => whichOnPath(bin),
					});
				},
				upWith: (credentials, revision) =>
					runtime.deployment.kind === "cd" || runtime.hostingExecution
						? cdUnavailable("up")
						: createCdVercelUpCommand({
								credentials,
								runtime,
								revision,
								upWith: (placed) =>
									createBrokerAwareUpCommand({
										runtime: placed,
										persistentLocal: !explicitFixture,
										authMdFetch: options.authMdFetch ?? fetch,
									}),
							}),
				fallback: deploy,
			}),
			fleet: createFleetCommand((progress) =>
				createFleetRuntime({ env: process.env, progress }),
			),
			build: createBuildCommand({ requireRealComponentize: true }),
			// Local loop: open the Yard, place the Bindle into a Camp, run the Camp's
			// component host (services__* + bindle env + external-only TCP).
			dev: createDevCommand(
				options.devRuntime !== undefined
					? { runtime: options.devRuntime }
					: {
							resolveRuntime: resolveProjectDevRuntime,
							serveProject: async ({ projectDir, port, emitProgress }) => {
								const hostEnv = process.env.HOBO_YARD_HOST;
								const serve = await serveProjectOnLocalYard({
									projectDir,
									...(port !== undefined ? { port } : undefined),
									...(hostEnv !== undefined
										? { componentHost: normalizeComponentHostKind(hostEnv) }
										: undefined),
									emitProgress,
								});
								return {
									primaryUrl: serve.primaryUrl,
									bindleName: serve.bindleName,
									campId: serve.campId,
									yardName: serve.yard.name,
									providerId: serve.yard.providerId,
									endpoints: serve.endpoints,
									exposedEndpoints: serve.exposedEndpoints,
									serviceDiscovery: serve.serviceDiscovery,
									bindleEnv: serve.bindleEnv,
									...(serve.namedEndpoints !== undefined
										? { namedEndpoints: serve.namedEndpoints }
										: undefined),
									...(serve.primaryNamedUrl !== undefined
										? { primaryNamedUrl: serve.primaryNamedUrl }
										: undefined),
									probe: serve.probe,
									close: serve.close,
									waitUntilStopped: serve.waitUntilStopped,
									componentHost: serve.componentHost,
								};
							},
						},
			),
			collect: createCollectCommand(
				options.collectionTarget !== undefined
					? { target: options.collectionTarget }
					: { resolveTarget: resolveProjectCollectionTarget },
			),
			plan,
			up,
			// Identity plane: persist profile + optional default broker association.
			// The composition root injects the platform fetch — the login/grant
			// modules never reach for the global, so tests drive them offline.
			login: createBrokerAwareLoginCommand({
				fetchImpl: fetch,
				...(options.ownerChannel !== undefined
					? { relay: "owner-channel" as const }
					: options.relaySessions !== undefined
						? {
								relay: {
									sessions: options.relaySessions,
									...(process.stderr.isTTY ? { openBrowser } : undefined),
								},
								privateProgress: (message: string) =>
									process.stderr.write(`${message}\n`),
							}
						: undefined),
			}),
			// Durable Connections: authorize once, mint short-lived tokens thereafter.
			connection: createConnectionCommand(),
			// Continuous identity migration observe surface (Matching/policy-driven; zero Bindle config).
			identity: createAuthMdIdentityCommand({
				fallback: createIdentityCommand(),
				fetchImpl: options.authMdFetch ?? fetch,
				store: runtime.store,
			}),
			// Continuous migration Trails observe surface (identity hands-off + app-authored recipes).
			trails: createTrailsCommand(),
			// Elevated / cross-env access request + break-glass (short-lived capability).
			access: createAccessCommand(
				options.operations ? { operations: options.operations } : undefined,
			),
			// OpenFeature flags + canary/experiment observe (Harness ADR-0083).
			feature: createFeatureCommand(),
			// Continuous delivery observe / rollback (attested apply plane).
			deploy,
			// CD failure disposition (A2H default / sandboxed self-heal).
			incident: createIncidentCommand(),
			down,
			doctor: createDoctorCommand({
				...(options.doctorHost && { doctorHost: options.doctorHost }),
				...(options.ownerSession && {
					ownerSession: options.ownerSession.status,
				}),
			}),
			messaging: createMessagingCommand(),
			verify: createVerifyCommand(),
			"can-deploy": createCanDeployCommand({
				async checkConfiguration(cwd) {
					const { checkRelayDeployment } = await import(
						"./ci-relay-preflight.js"
					);
					return checkRelayDeployment(cwd, () =>
						ownerSession?.entries(cwd, "ci"),
					);
				},
			}),
			// The broker (the Conductor) resolves against the same live,
			// approval-gated registry the Planner matches over.
			broker: createBrokerCommand({ catalog: runtime.registry }),
			// Station occupancy setup/ops (main control-plane setup path; not lifecycle).
			station: createStationCommand(),
			// Session Replay (DOM/session reconstruction; distinct from event-log replay).
			replay: createReplayCommand(),
			serve: createServeControlCommand(
				options.controlMounts
					? { controlMounts: options.controlMounts }
					: undefined,
			),
			inspect: createInspectCommand({ runtime }),
			drift: createDriftCommand({ runtime }),
			attest: createAttestCommand({ runtime }),
			claim: createClaimCommand({
				runtime,
				fetchImpl: options.authMdFetch ?? fetch,
				// `hobo claim finalize secret-store` (ADR-0179 amendment).
				verifyOwnership: secretStoreOwnershipVerifier({ env: process.env }),
			}),
			// Anonymous-to-owned: what HoBo can deploy before a provider login,
			// and the proposal a human consents to before anything is created.
			recipes: createRecipesCommand(),
			offer: createOfferCommand({ runtime }),
			registry: createRegistryCommand({ runtime }),
			add,
			import: createImportCommand({ runtime }),
			generate: createGenerateCommand({ runtime }),
			derivative: createDerivativeCommand({ runtime }),
			logs: createLogsCommand(),
			runbook: createRunbookCommand({ runtime }),
			erase: createEraseCommand({ runtime }),
			sandbox,
			test: sandbox,
		},
	});
	const catalog = Object.freeze({
		...REGION_JURISDICTIONS,
		...AWS_REGION_JURISDICTIONS,
		...GCP_REGION_JURISDICTIONS,
		...options.regionJurisdictions,
	});
	return {
		...(options.delegatedCd
			? { delegatedCd: createCdAgentHost(options.delegatedCd) }
			: undefined),
		async run(argv, runOptions) {
			if (argv[0] === "cd" && isCdReleaseCommand(argv[1])) {
				const { runCdReleaseCommand } = await import("./cd-release-cli.js");
				const cwd = runOptions?.cwd ?? process.cwd();
				return runCdReleaseCommand(argv.slice(1), {
					cwd,
					env: runOptions?.env ?? process.env,
					...(ownerSession
						? { credentials: ownerSession.credentials(cwd, "cd") }
						: undefined),
					...options.cdOperator,
				});
			}
			return withRegionJurisdictions(catalog, () => cli.run(argv, runOptions));
		},
		dispatchCommand: (...args) =>
			withRegionJurisdictions(catalog, () => cli.dispatchCommand(...args)),
	};
}
