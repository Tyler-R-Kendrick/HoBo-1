import {
	presentAuthMdCredential,
	recordAuthMdDeployment,
} from "./auth-md-command.js";
/**
 * `hobo up` composition: deploy through embedded or remote broker.
 *
 * Flow:
 *   resolve target (flag > env > profile > local)
 *   if local: existing embedded path
 *   if remote: discover → anonymous|auth → place
 *
 * Explicit `.with({ provider })` pins hard-fail when that provider is absent
 * from the local broker junction catalog.
 *
 * Remote place uses a mock-capable HTTP client; live multi-broker hosts plug in
 * without changing CLI control flow. Client credentials use real ES256 DPoP +
 * audience-bound JWT-SVID mint/verify. Remaining follow-ons: broker **server**
 * DPoP enforcement and SPIRE Workload API fetch (replace local SVID mint).
 */

import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import {
	CliError,
	type CommandModule,
	createUpCommand,
	deploymentIdFor,
	externalBoundaryRefusal,
	hasHostingCustody,
	loadBindleDefinition,
	loadProjectManifest,
	type YardRuntime,
} from "@hobo/commands";
import { collectStream, manifestHostingPolicy } from "@hobo/control-plane";
import {
	type ComponentHostKind,
	DEFAULT_BARE_METAL_YARD_NAME,
	defaultHoboHome,
	loadBareMetalYardConfig,
} from "./bare-metal-yard.js";
import {
	type BrokerDiscoveryClient,
	type BrokerDiscoveryDocument,
	BrokerDiscoveryError,
	createBrokerDiscoveryClient,
} from "./broker-discovery.js";
import {
	createMockRemoteBrokerState,
	createRemoteBrokerClient,
	type MockRemoteBrokerState,
	type RemoteBrokerClient,
	RemoteBrokerClientError,
} from "./broker-remote-client.js";
import {
	resolveBindlePlacement,
	resolveEmbeddedBindlePlacement,
} from "./broker-runtime.js";
import { resolveBrokerTarget, wantsAnonymousMode } from "./broker-target.js";
import {
	type CredentialPresenter,
	createCredentialPresenter,
} from "./credential-presenter.js";
import { embeddedExecutionYard } from "./embedded-execution-yard.js";
import { getRuntimeHost } from "./host-registry.js";
import { isJsonString, type JsonObject } from "./json.js";
import { resolveLocalContainerSecrets } from "./local-containers.js";
import { startLocalDeployment } from "./local-deployment.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	materializeLocalDeploymentSnapshot,
} from "./local-deployment-fingerprint.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";
import {
	inspectStaticSite,
	outputSelectionRefusal,
	type StaticSite,
	UnsafeStaticSite,
} from "./static-site.js";
import { staticSiteBindle, staticSiteName } from "./static-site-bindle.js";
import { importTypeScriptModule } from "./typescript-module-import.js";
import { serveProjectOnLocalYard } from "./wasm-host.js";

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || isJsonString(addr)) {
				server.close();
				reject(new Error("failed to allocate port"));
				return;
			}
			const port = addr.port;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
		server.once("error", reject);
	});
}

async function importApprovedBindleModule(path: string): Promise<object> {
	const url = pathToFileURL(path).href;
	if (/\.(?:ts|mts)$/u.test(path)) {
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: an ESM namespace loaded from the verified execution tree.
		return (await importTypeScriptModule(path)) as object;
	}
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: an ESM namespace loaded from the verified execution tree.
	return (await import(url)) as object;
}

async function loadApprovedBindleDefinition(projectDir: string) {
	return loadBindleDefinition(projectDir, {
		importModule: importApprovedBindleModule,
	});
}

export interface BrokerAwareUpCommandDeps {
	readonly authMdFetch?: typeof fetch;
	readonly discovery?: BrokerDiscoveryClient;
	readonly presenter?: CredentialPresenter;
	/** Inject remote client factory (tests). */
	readonly createRemoteClient?: (brokerUri: string) => RemoteBrokerClient;
	/** Shared mock state for in-process remote lane tests. */
	readonly mockRemote?: MockRemoteBrokerState;
	readonly env?: NodeJS.ProcessEnv;
	/**
	 * Shared Yard runtime for the local event-sourced deploy lane (claim/inspect).
	 * When set, local `hobo up` prefers the cloud mock orchestrator path so
	 * deployments land on the durable log; broker placement+serve remains the
	 * offline bindle-source path when no runtime is wired.
	 */
	readonly runtime?: YardRuntime;

	readonly localYardReady?: boolean;
	/** Product composition keeps the self-hosted process running beyond CLI exit. */
	readonly persistentLocal?: boolean;
	/** Starts the persistent local deployment (default: the real worker process). */
	readonly startLocalDeployment?: typeof startLocalDeployment;
	readonly ownerEntries?: ((cwd: string) => OwnerStoreEntries) | undefined;
	readonly allocateLocalPort?: () => Promise<number>;
}

export function createBrokerAwareUpCommand(
	deps: BrokerAwareUpCommandDeps = {},
): CommandModule {
	const presenter = deps.presenter ?? createCredentialPresenter();
	const yardUp =
		deps.runtime !== undefined && deps.localYardReady !== false
			? createUpCommand({ runtime: deps.runtime })
			: null;

	return {
		implemented: true,
		run: async (input) => {
			const { context, flags, emitProgress } = input;
			const env =
				// SAFETY: assertion required at this I/O or test boundary.
				deps.env ?? (context as { env?: NodeJS.ProcessEnv }).env ?? process.env;
			const projectDir =
				// SAFETY: assertion required at this I/O or test boundary.
				(context as { projectDir?: string }).projectDir ??
				(isJsonString(flags.cwd) ? flags.cwd : context.cwd);
			const hoboHome =
				isJsonString(flags.home) && flags.home.length > 0
					? flags.home
					: defaultHoboHome(env);

			try {
				const selection = outputSelectionRefusal(context.cwd, projectDir);
				if (selection) return selection;
				const target = resolveBrokerTarget({
					flags: {
						broker: flags.broker,
						brokerUri: flags.brokerUri,
						anonymous: flags.anonymous,
						temporary: flags.temporary,
					},
					env,
					hoboHome,
				});
				const site = await inspectStaticSite(projectDir);
				if (
					site &&
					(target.kind !== "local" ||
						(loadBareMetalYardConfig(hoboHome)?.componentHost ?? "local") !==
							"local")
				)
					return {
						ok: false,
						status: "refused",
						code: "HOBO_STATIC_SITE_LOCAL_ONLY",
						message:
							"A prebuilt folder requires a local Yard with the local component host.",
						remediation: [
							"Use a local broker and Yard, or deliver a pinned package through a registered Yard with `hobo deploy`.",
						],
					};
				let localInputsHash: `sha256:${string}` | undefined;
				if (target.kind === "local") {
					try {
						localInputsHash = await fingerprintLocalDeployment(
							projectDir,
							hoboHome,
							site,
						);
					} catch {}
				}
				const boundary = site
					? undefined
					: await externalBoundaryRefusal(projectDir, "up");
				if (boundary !== undefined) return boundary;
				const financialManifest = site
					? null
					: await loadProjectManifest(projectDir);
				const recorded =
					deps.runtime &&
					hasHostingCustody(
						await collectStream(
							deps.runtime.store,
							`deployment:${deploymentIdFor(projectDir)}`,
						),
					);
				const financialRequired = Boolean(
					recorded ||
						deps.runtime?.hostingBudgetRequired ||
						flags.budgetId ||
						deps.runtime?.defaultHostingBudgetId ||
						(financialManifest &&
							manifestHostingPolicy(financialManifest).required),
				);
				const budgetRequiredNow = () =>
					financialRequired ||
					Boolean(
						deps.runtime?.hostingBudgetRequired ||
							deps.runtime?.defaultHostingBudgetId ||
							flags.budgetId,
					);
				if (
					budgetRequiredNow() &&
					(target.kind !== "local" || !yardUp || !financialManifest)
				)
					return refuseBudgetFallback();
				const localInputsCurrent = async () => {
					if (!localInputsHash) return false;
					try {
						return (
							(await fingerprintLocalDeployment(projectDir, hoboHome, site)) ===
							localInputsHash
						);
					} catch {
						return false;
					}
				};
				const checkFallbackInputs = async () => {
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					const currentBoundary = site
						? undefined
						: await externalBoundaryRefusal(projectDir, "up");
					if (currentBoundary !== undefined) return currentBoundary;
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					if (budgetRequiredNow()) return refuseBudgetFallback();
					return undefined;
				};
				const unsupportedMode = () => ({
					ok: false,
					status: "rejected",
					code: "HOBO_DEPLOYMENT_MODE_UNSUPPORTED",
					message: "This broker placement does not support --mode.",
					remediation: [
						"Omit --mode, or use a Yard with desired-state delivery.",
					],
					data: { command: "up" },
				});
				if (flags.mode && target.kind !== "local") return unsupportedMode();

				// Local zero-config: prefer event-sourced Yard lane when runtime is wired
				// (preserves claim/inspect). Fall back to broker-runtime placement+serve
				// when a bindle() source is present without a cloud runtime.
				// `up --what-if`: the change set, never applied. The Yard lane
				// computes it from the durable log; the local lane only names what
				// it would place; a remote broker cannot answer it without placing.
				if (flags.whatIf) {
					if (target.kind !== "local")
						return {
							ok: false,
							status: "usage_error",
							code: "HOBO_USAGE",
							message:
								"hobo up --what-if is answered by the local Yard; a remote broker has no side-effect-free preview",
							remediation: ["Run `hobo plan` against the local Yard instead."],
							data: { command: "up", whatIf: true },
						};
					if (yardUp && !site) {
						const planned = await yardUp.run(input);
						if (planned.code !== "HOBO_CLI_STUB") return planned;
					}
					if (budgetRequiredNow()) return refuseBudgetFallback();
					const inputFailure = await checkFallbackInputs();
					if (inputFailure) return inputFailure;
					if (flags.mode) return unsupportedMode();
					const definition = site
						? { name: staticSiteName(projectDir) }
						: await loadBindleDefinition(projectDir);
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					if (budgetRequiredNow()) return refuseBudgetFallback();
					return definition === null
						? {
								ok: false,
								status: "no_bindle",
								code: "HOBO_UP_NO_BINDLE",
								message: `hobo up --what-if: no loadable bindle in ${projectDir}`,
								data: { command: "up", whatIf: true, projectDir },
							}
						: {
								ok: true,
								status: "ok",
								code: "HOBO_OK",
								message: site
									? `Would serve ${site.summary.files} files (${site.summary.bytes} bytes) on the local Yard at a loopback URL. Run hobo up with the same --cwd to start.`
									: `hobo up --what-if would place bindle ${definition.name} on the local Yard`,
								data: {
									command: "up",
									whatIf: true,
									mode: "local",
									projectDir,
									bindle: definition.name,
									...(site && {
										staticSite: site.summary,
										contentFingerprint: localInputsHash,
									}),
								},
							};
				}

				if (target.kind === "local") {
					// Event-sourced Yard lane when runtime is wired (claim/inspect).
					if (yardUp && !site) {
						const yardResult = await yardUp.run(input);
						// Only fall through when the Yard path is a pure stub (no manifest).
						if (yardResult.code !== "HOBO_CLI_STUB") {
							return {
								...yardResult,
								data: {
									// SAFETY: assertion required at this I/O or test boundary.
									...(yardResult.data as JsonObject),
									mode: "local",
								},
							};
						}
					}
					if (budgetRequiredNow()) return refuseBudgetFallback();
					const inputFailure = await checkFallbackInputs();
					if (inputFailure) return inputFailure;
					if (flags.mode) return unsupportedMode();

					const definition = site
						? { name: staticSiteName(projectDir) }
						: await loadBindleDefinition(projectDir);
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					if (budgetRequiredNow()) return refuseBudgetFallback();
					if (definition === null) {
						return {
							ok: false,
							status: "no_bindle",
							code: "HOBO_UP_NO_BINDLE",
							message: `hobo up: no loadable bindle in ${projectDir}`,
							remediation: [
								"Add src/bindle.ts (or dist/bindle.js) exporting a default bindle.",
								"Or hobo.bindle.json for the local Yard event-sourced lane.",
								"See examples/hello-bindle for the minimal shape.",
							],
							data: { command: "up", projectDir, mode: "local" },
						};
					}
					if (!localInputsHash) return refuseChangedInputs();
					return await runLocalUp({
						projectDir,
						workloadDigest: localInputsHash,
						...(site && { site }),
						inputsCurrent: localInputsCurrent,
						hoboHome,
						emitProgress,
						budgetRequired: budgetRequiredNow,
						persistent: deps.persistentLocal === true,
						ownerEntries: deps.ownerEntries,
						start: deps.startLocalDeployment ?? startLocalDeployment,
						allocatePort: deps.allocateLocalPort ?? freePort,
						ttlSeconds: wantsAnonymousMode(flags)
							? localTtlSeconds(env.HOBO_LOCAL_DEPLOYMENT_TTL_SECONDS)
							: 0,
					});
				}

				const definition = await loadBindleDefinition(projectDir);
				if (definition === null) {
					return {
						ok: false,
						status: "no_bindle",
						code: "HOBO_UP_NO_BINDLE",
						message: `hobo up: no loadable bindle in ${projectDir}`,
						remediation: [
							"Add src/bindle.ts (or dist/bindle.js) exporting a default bindle.",
							"See examples/hello-bindle for the minimal shape.",
						],
						data: { command: "up", projectDir },
					};
				}

				// Remote path
				emitProgress(
					`hobo up: remote broker ${target.uri} (mode=${target.mode}, source=${target.source})`,
				);

				const client =
					deps.createRemoteClient?.(target.uri) ??
					createRemoteBrokerClient({
						brokerUri: target.uri,
						...(deps.authMdFetch === undefined
							? undefined
							: { fetchImpl: deps.authMdFetch }),
						...(deps.discovery ? { discovery: deps.discovery } : undefined),
						...(deps.mockRemote
							? { mock: deps.mockRemote }
							: deps.createRemoteClient
								? undefined
								: // HONEST SCOPE: without a live broker, unit tests inject mockRemote;
									// composed CLI without mock fails discovery closed against real URI.
									{}),
					});

				let discovery: BrokerDiscoveryDocument;
				try {
					discovery = await client.discover();
				} catch (error) {
					if (error instanceof BrokerDiscoveryError) {
						return {
							ok: false,
							status: "discovery_failed",
							code: error.code,
							message: `hobo up: ${error.message}`,
							remediation: [
								"Verify the broker URI is reachable and serves /.well-known/hobo-broker.",
								"Run `hobo up` without --broker for the local embedded path.",
								`Try \`hobo login --broker ${target.uri}\` for authenticated remote use.`,
							],
							data: {
								command: "up",
								projectDir,
								brokerUri: target.uri,
							},
						};
					}
					throw error;
				}

				const agentCredential =
					discovery.resourceMetadataUrl === undefined
						? null
						: await presentAuthMdCredential({
								hoboHome,
								resource: target.uri,
								metadataUrl: discovery.resourceMetadataUrl,
								project: env.HOBO_PROJECT ?? definition.name,
								...(env.HOBO_TENANT === undefined
									? undefined
									: { tenant: env.HOBO_TENANT }),
								...(deps.authMdFetch === undefined
									? undefined
									: { fetchImpl: deps.authMdFetch }),
								operationUrl: new URL(
									discovery.placeEndpoint,
									`${target.uri}/`,
								).toString(),
							});
				const wantAnonymous = target.mode === "anonymous";
				// Also enter anonymous when auth has no principal and broker allows it
				// only if explicitly requested via --anonymous/--temporary (product: opt-in).
				if (wantAnonymous) {
					if (!discovery.supportsAnonymous) {
						return {
							ok: false,
							status: "anonymous_not_supported",
							code: "HOBO_ANON_NOT_SUPPORTED",
							message: `hobo up: broker ${discovery.brokerId} does not advertise anonymous/temporary deploy`,
							remediation: [
								`Run \`hobo login --broker ${target.uri}\` then \`hobo up --broker ${target.uri}\`.`,
								"Pick a broker that advertises supportsAnonymous in discovery.",
								"Fall back to local: `hobo up` with no --broker flags.",
							],
							data: {
								command: "up",
								projectDir,
								brokerUri: target.uri,
								brokerId: discovery.brokerId,
								authMethods: discovery.authMethods,
								supportsAnonymous: false,
							},
						};
					}

					emitProgress(
						"hobo up: requesting anonymous/temporary session (discovery allows)",
					);
					const session = await client.createAnonymousSession({
						bindleName: definition.name,
					});
					const credential =
						agentCredential ??
						presenter.presentAnonymous({
							audience: discovery.issuer,
							ephemeralPrincipal: session.ephemeralPrincipal,
							accessToken: session.accessToken,
							expiresAt: session.expiresAt,
						});
					const placed = await client.place({
						bindleName: definition.name,
						projectDir,
						camp: flags.camp,
						credential,
						anonymous: true,
						claimToken: session.claimToken,
					});

					await recordAuthMdDeployment(
						hoboHome,
						credential,
						placed.deploymentId,
					);

					const claimHint = `hobo claim <account> --broker ${target.uri} --token ${session.claimToken}`;
					emitProgress(
						`hobo up: temporary deployment ${placed.primaryUrl} — claim before ${session.expiresAt}`,
					);
					emitProgress(`hobo up: claim with: ${claimHint}`);

					return {
						ok: true,
						status: "deployed_anonymous",
						code: "HOBO_OK",
						message: `hobo up: anonymous deploy of ${definition.name} at ${placed.primaryUrl} (claim by ${session.expiresAt})`,
						data: {
							command: "up",
							projectDir,
							bindleName: definition.name,
							brokerUri: target.uri,
							brokerId: discovery.brokerId,
							mode: "anonymous",
							deploymentId: placed.deploymentId,
							primaryUrl: placed.primaryUrl,
							claimToken: session.claimToken,
							claimUrl: session.claimUrl,
							expiresAt: session.expiresAt,
							ttlSeconds: session.ttlSeconds,
							restrictions: session.restrictions,
							principal: credential.principal,
							principalKind: credential.principal.kind,
							credentialScheme: credential.scheme,
							resources: placed.resources,
							claimHint,
						},
					};
				}

				// Authenticated remote
				const credential =
					agentCredential ??
					(await presenter.presentAuthenticated({
						audience: discovery.issuer,
						hoboHome,
						env,
						requirePrincipal: true,
					}));
				if (credential === null) {
					return {
						ok: false,
						status: "no_principal",
						code: "HOBO_UP_NO_PRINCIPAL",
						message:
							"hobo up: authenticated remote deploy needs a principal (login or agent SVID)",
						remediation: [
							`Run \`hobo login --broker ${target.uri}\`.`,
							"Or set HOBO_AGENT_SVID / HOBO_AGENT_ID for a workload principal.",
							"Or use `--anonymous` / `--temporary` if the broker advertises support.",
							"Local fallback: `hobo up` with no --broker flags.",
						],
						data: {
							command: "up",
							projectDir,
							brokerUri: target.uri,
							brokerId: discovery.brokerId,
						},
					};
				}

				emitProgress(
					`hobo up: authenticated as ${credential.principal.kind}:${credential.principal.id} (${credential.scheme})`,
				);
				const placed = await client.place({
					bindleName: definition.name,
					projectDir,
					camp: flags.camp,
					credential,
					anonymous: false,
				});

				await recordAuthMdDeployment(hoboHome, credential, placed.deploymentId);

				return {
					ok: true,
					status: "deployed",
					code: "HOBO_OK",
					message: `hobo up: placed ${definition.name} on remote broker ${discovery.brokerId} as ${credential.principal.id}`,
					data: {
						command: "up",
						projectDir,
						bindleName: definition.name,
						brokerUri: target.uri,
						brokerId: discovery.brokerId,
						mode: "auth",
						deploymentId: placed.deploymentId,
						primaryUrl: placed.primaryUrl,
						principal: credential.principal,
						principalKind: credential.principal.kind,
						...(credential.humanPrincipal
							? {
									humanPrincipal: credential.humanPrincipal,
									humanPrincipalKind: credential.humanPrincipal.kind,
								}
							: undefined),
						credentialScheme: credential.scheme,
						resources: placed.resources,
						// Dual principal is explicit in data — agents are never collapsed into human.
						dualPrincipal: credential.humanPrincipal !== undefined,
					},
				};
			} catch (error) {
				if (error instanceof UnsafeStaticSite) return error.refusal();
				if (error instanceof CliError) throw error;
				if (error instanceof RemoteBrokerClientError) {
					return {
						ok: false,
						status: "remote_error",
						code: error.code,
						message: `hobo up: ${error.message}`,
						remediation: [
							`Run \`hobo login --broker <uri>\` for authenticated remote use.`,
							"Check discovery/anonymous support on the target broker.",
							"Local fallback: `hobo up` with no --broker flags.",
						],
						data: {
							command: "up",
							projectDir,
							hoboHome,
							...error.data,
						},
					};
				}
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					status: "error",
					code: "HOBO_UP_FAILED",
					message: `hobo up: ${message}`,
					remediation: [
						"Run `hobo doctor` to check local hosting and runtime tools.",
						"Use `hobo dev` for a long-lived serve on a free port.",
						"Re-run with --verbose for progress lines.",
					],
					data: { command: "up", projectDir, hoboHome, error: message },
				};
			}
		},
	};
}

function refuseChangedInputs(stage?: string) {
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_UP_INPUTS_CHANGED",
		message:
			"Local project inputs changed or became unavailable during placement; retry the deployment.",
		data: { command: "up", ...(stage ? { stage } : undefined) },
	};
}

function refuseBudgetFallback() {
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
		message:
			"budgeted hosting requires a configured authoritative hosting runtime; placement and local fallback cannot waive financial admission",
		data: { command: "up", budgetRequired: true },
	};
}

function localTtlSeconds(raw: string | undefined): number {
	const value = raw === undefined ? 3600 : Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > 604800)
		throw new Error(
			"HOBO_LOCAL_DEPLOYMENT_TTL_SECONDS must be an integer from 1 to 604800",
		);
	return value;
}

async function runLocalUp(input: {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly persistent?: boolean;
	readonly site?: StaticSite;
	readonly start: typeof startLocalDeployment;
	readonly ownerEntries?: ((cwd: string) => OwnerStoreEntries) | undefined;
	readonly allocatePort: () => Promise<number>;
	readonly ttlSeconds?: number;
	readonly emitProgress: (message: string) => void;
	readonly budgetRequired: () => boolean;
	readonly workloadDigest: `sha256:${string}`;
	readonly inputsCurrent: () => Promise<boolean>;
}) {
	const { projectDir, hoboHome, emitProgress } = input;
	if (input.budgetRequired()) return refuseBudgetFallback();

	if (!(await input.inputsCurrent())) return refuseChangedInputs("before-copy");
	if (input.budgetRequired()) return refuseBudgetFallback();
	let executionProjectDir: string;
	try {
		executionProjectDir = await materializeLocalDeploymentSnapshot(
			projectDir,
			hoboHome,
			input.workloadDigest,
		);
	} catch {
		return refuseChangedInputs("copy");
	}
	const executionBoundary = input.site
		? undefined
		: await externalBoundaryRefusal(executionProjectDir, "up", {
				importModule: importApprovedBindleModule,
			});
	if (executionBoundary !== undefined) return executionBoundary;
	const executionManifest = input.site
		? null
		: await loadProjectManifest(executionProjectDir);
	if (executionManifest && manifestHostingPolicy(executionManifest).required)
		return refuseBudgetFallback();
	const siteBindle = input.site
		? await staticSiteBindle(
				projectDir,
				executionProjectDir,
				hoboHome,
				input.workloadDigest,
			)
		: undefined;
	const definition = siteBindle
		? siteBindle.definition
		: await loadApprovedBindleDefinition(executionProjectDir);
	if (definition === null) return refuseChangedInputs("load-approved-bindle");
	const executionInputsCurrent = async () => {
		try {
			return (
				(await fingerprintLocalDeployment(
					executionProjectDir,
					hoboHome,
					input.site,
				)) === input.workloadDigest
			);
		} catch {
			return false;
		}
	};
	if (!(await executionInputsCurrent()))
		return refuseChangedInputs("approved-copy-before-placement");

	const placementRequest = {
		projectDir,
		definition,
		hoboHome,
		workloadDigest: input.workloadDigest,
		emitProgress,
	};
	const placement = input.site
		? await resolveBindlePlacement({
				...placementRequest,
				yard: embeddedExecutionYard(
					loadBareMetalYardConfig(hoboHome)?.name ??
						DEFAULT_BARE_METAL_YARD_NAME,
					"local",
					projectDir,
					hoboHome,
				),
				selectionMode: "exact",
			})
		: await resolveEmbeddedBindlePlacement(placementRequest);
	if (placement.outcome === "rejected") {
		return {
			ok: false,
			status: "broker_rejected",
			code: "HOBO_UP_BROKER_REJECTED",
			message: `hobo up: ${placement.message}`,
			...(placement.remediation
				? { remediation: [...placement.remediation] }
				: undefined),
			data: {
				command: "up",
				projectDir,
				mode: "local",
				brokerId: placement.brokerId,
				rejection: placement.resolution.rejection,
			},
		};
	}

	if (input.site && placement.componentHost !== "local")
		return refuseChangedInputs("static-site-host");
	if (placement.workloadDigest !== input.workloadDigest)
		return refuseChangedInputs("placement-digest");
	if (!(await executionInputsCurrent()))
		return refuseChangedInputs("approved-copy-after-placement");
	emitProgress(`hobo up: ${placement.message}`);
	if (!(await input.inputsCurrent()))
		return refuseChangedInputs("source-after-placement");
	if (input.budgetRequired()) return refuseBudgetFallback();

	const digest = placement.localContainerDigest;
	let localContainers: Parameters<
		typeof serveProjectOnLocalYard
	>[0]["localContainers"];
	if (digest !== undefined) {
		if (
			placement.componentHost !== "oci" ||
			!isLocalDeploymentFingerprint(digest)
		)
			throw new Error("Invalid local container placement");
		try {
			const secrets = await resolveLocalContainerSecrets({
				projectDir,
				hoboHome,
				digest,
				ownerEntries: input.ownerEntries?.(projectDir),
			});
			localContainers = {
				digest,
				projectDir,
				workloadDigest: input.workloadDigest,
				secrets,
			};
		} catch {
			throw new Error(
				"Could not resolve local container credentials. Check the owner store and required entries.",
			);
		}
	}
	if (placement.componentHost === "local") {
		const local = await getRuntimeHost("local").ensure({
			hoboHome,
			emitProgress,
		});
		if (!local.ready)
			throw new Error("Local runtime unavailable. Run `hobo doctor`.");
	}
	const port = await input.allocatePort();
	if (!(await input.inputsCurrent()))
		return refuseChangedInputs("source-after-port");
	if (input.budgetRequired()) return refuseBudgetFallback();
	if (input.persistent) {
		const { receipt, reused } = await input.start({
			projectDir,
			hoboHome,
			expectedContentFingerprint: input.workloadDigest,
			...(input.site && { staticSite: true }),
			...(localContainers && {
				localContainerDigest: localContainers.digest,
				localContainerSecrets: localContainers.secrets,
			}),
			componentHost: placement.componentHost,
			port,
			ttlSeconds: input.ttlSeconds ?? 0,
			bindleName: definition.name,
			brokerId: placement.brokerId,
			campId: placement.campId,
			providerId: placement.providerId,
		});
		return {
			ok: true,
			status: "deployed",
			code: "HOBO_OK",
			message: input.site
				? `${reused ? "Reusing" : "Serving"} ${input.site.summary.files} files at ${receipt.primaryUrl} on local Yard ${placement.yardName} (HTTP ${receipt.probeStatus}). From the same folder run hobo up to refresh or hobo down to stop.`
				: `hobo up: ${reused ? "reusing" : "running"} ${definition.name} at ${receipt.primaryUrl}`,
			data: {
				command: "up",
				projectDir,
				mode: "local",
				bindleName: definition.name,
				brokerId: receipt.brokerId,
				campId: receipt.campId,
				providerId: receipt.providerId,
				componentHost: receipt.componentHost,
				primaryUrl: receipt.primaryUrl,
				deploymentId: receipt.leaseId,
				pid: receipt.pid,
				persistent: true,
				reused,
				...(receipt.expiresAt ? { expiresAt: receipt.expiresAt } : undefined),
				probe: { status: receipt.probeStatus },
				...(input.site && {
					staticSite: input.site.summary,
					contentFingerprint: receipt.contentFingerprint,
					yardName: placement.yardName,
				}),
			},
		};
	}
	if (!(await executionInputsCurrent()))
		return refuseChangedInputs("approved-copy-before-serve");
	const serve = await serveProjectOnLocalYard({
		projectDir: executionProjectDir,
		...(localContainers && { localContainers }),
		definition,
		hoboHome,
		componentHost: placement.componentHost,
		port,
		emitProgress,
	});
	const primaryUrl = serve.primaryUrl;
	const exposedEndpoints = serve.exposedEndpoints;
	const serviceDiscovery = serve.serviceDiscovery;
	const probe = serve.probe;
	try {
		if (siteBindle && !(await siteBindle.check(primaryUrl)))
			throw new Error("Static site did not serve the approved index.html.");
	} finally {
		await serve.close();
	}

	return {
		ok: true,
		status: "deployed",
		code: "HOBO_OK",
		message: `hobo up: placed ${definition.name} via broker on ${placement.providerId} (camp ${placement.campId}, host ${placement.componentHost})`,
		data: {
			command: "up",
			projectDir,
			mode: "local",
			bindleName: definition.name,
			brokerId: placement.brokerId,
			campId: placement.campId,
			yardName: placement.yardName,
			providerId: placement.providerId,
			componentHost: placement.componentHost,
			placements: placement.resolution.receipt?.placements ?? [],
			...(input.site && {
				staticSite: input.site.summary,
				contentFingerprint: input.workloadDigest,
			}),
			primaryUrl,
			exposedEndpoints,
			serviceDiscovery,
			probe,
		},
	};
}

/** Test helper: build up command with shared mock remote broker. */
export function createBrokerAwareUpCommandWithMock(options?: {
	readonly supportsAnonymous?: boolean;
	readonly brokerUri?: string;
}) {
	const mock = createMockRemoteBrokerState({
		brokerUri: options?.brokerUri ?? "https://public.example.com",
		...(options?.supportsAnonymous !== undefined
			? { supportsAnonymous: options.supportsAnonymous }
			: undefined),
	});
	const discovery = createBrokerDiscoveryClient({
		fixed: new Map([
			[mock.discovery.issuer.replace(/\/+$/, ""), mock.discovery],
		]),
	});
	return {
		mock,
		command: createBrokerAwareUpCommand({
			mockRemote: mock,
			discovery,
		}),
	};
}

export async function deployEmbeddedService(
	input: {
		readonly projectDir: string;
		readonly hoboHome: string;
		readonly bindleName: string;
		readonly componentHost: ComponentHostKind;
		readonly workloadDigest: `sha256:${string}`;
	},
	expectedLeaseId: string | null,
) {
	const { projectDir, hoboHome, workloadDigest } = input;
	const manifest = await loadProjectManifest(projectDir);
	const requiresBudget = Boolean(
		manifest && manifestHostingPolicy(manifest).required,
	);
	let lease: { leaseId: string; primaryUrl: string } | undefined;
	const result = await runLocalUp({
		projectDir,
		hoboHome,
		workloadDigest,
		persistent: true,
		budgetRequired: () => requiresBudget,
		inputsCurrent: async () =>
			(await fingerprintLocalDeployment(projectDir, hoboHome)) ===
			workloadDigest,
		allocatePort: freePort,
		emitProgress: () => {},
		start: async (launch) => {
			if (
				launch.bindleName !== input.bindleName ||
				launch.componentHost !== input.componentHost
			)
				throw new Error(
					"Local placement did not match the mapped Bindle and runtime",
				);
			const result = await startLocalDeployment({ ...launch, expectedLeaseId });
			lease = {
				leaseId: result.receipt.leaseId,
				primaryUrl: result.receipt.primaryUrl,
			};
			return result;
		},
	});
	if (!lease || !result.ok) throw new Error(result.message);
	return lease;
}
