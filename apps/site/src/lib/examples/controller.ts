import {
	isAnonSameOriginProvider,
	provisionAnonStationViaSameOrigin,
} from "./anon-host-client.js";
import { stationClaim, termsForDeployment } from "./app-recipe-terms.js";
import {
	type ExampleCatalogEntry,
	type ExampleYard,
	parseExamplesCatalog,
} from "./catalog-contract.js";
import {
	DEMO_POLICY_PRESETS,
	type DemoPolicyPresetId,
	isDemoPolicyPresetId,
	resolveDemoPolicy,
} from "./demo-policies.js";
import { provisionLakebedStationViaBroker } from "./lakebed-broker-client.js";
import {
	applyLocalBridgeUrlOverride,
	probeLocalBridge,
	provisionStationViaLocalBridge,
} from "./local-bridge-client.js";
import {
	type BudgetPolicy,
	type DeploymentRole,
	type DeployPlan,
	mergeBudgetPolicy,
	resolveDeployPlan,
	type StationTarget,
} from "./policy-planner.js";
import {
	isProviderTempId,
	PROVIDER_TEMP_API_HEADER,
	PROVIDER_TEMP_API_VERSION,
	provisionProviderTempStation,
} from "./provider-temp-client.js";
import {
	type BrowserWitStationHost,
	browserWitRuntimeAvailable,
	createBrowserWitStationHost,
	waitForStation,
} from "./runtime/browser-station.js";
import {
	applyStationBrokerUrlOverride,
	isLocalWebsiteHost,
	provisionCloudflareStationViaBroker,
} from "./station-broker-client.js";
import {
	type DeployedStation,
	emptyStationRegistry,
	loadStationRegistry,
	type StationRegistry,
	saveStationRegistry,
} from "./station-registry.js";
import {
	TARGET_CAPABILITY_PACKS,
	type TargetCapabilityPack,
} from "./target-capability-packs.js";
import { composePoolDeploySource } from "./yard-deploy-source-contract.js";

export {
	composePoolDeploySource,
	type YardDeploySource,
	yardDeployByTarget,
} from "./yard-deploy-source-contract.js";

interface StationHostRuntime {
	readonly url: string;
	revoke(): void;
}

interface LiveHost {
	readonly station: DeployedStation;
	readonly role: DeploymentRole;
	readonly stationId: string;
	readonly exampleId: string;
	readonly exampleTitle: string;
	readonly runtime: StationHostRuntime;
	readonly frame: HTMLIFrameElement;
}

export const HOST_SANDBOX_TOKENS = ["allow-scripts"] as const;

export const SHIP_LOCKED_DEPLOY_LABEL = "Locked — deploy stations first";
export const SHIP_GATE_PLAN_LINE = "Deploy at least one station in Pool first.";
export const SHIP_RUNTIME_MISSING_LABEL = "Browser runtime unavailable";
export const SHIP_RUNTIME_MISSING_LINE =
	"Browser WIT runtime unavailable. Run `pnpm --filter @hobo/site run examples:runtime` and start the development server.";

export function shipStationsReady(stationCount: number): boolean {
	return stationCount > 0;
}

export const IN_PAGE_STATION_TARGETS = ["browser-wasm"] as const;

export function canHostStationInPage(
	targetId: string,
	witRuntimeAvailable: boolean,
): boolean {
	return isInPageStationTarget(targetId) && witRuntimeAvailable;
}

function isInPageStationTarget(targetId: string): boolean {
	return IN_PAGE_STATION_TARGETS.some((id) => id === targetId);
}

export type PoolDeployOutcome = {
	readonly state: "stations-ready" | "failed";
	readonly line: string;
};

export function poolDeployOutcome(
	provisionedCount: number,
	failedTargetIds: readonly string[],
): PoolDeployOutcome {
	if (provisionedCount === 0) {
		return {
			state: "failed",
			line: `✗ no Environment Stations provisioned (${failedTargetIds.length} target(s) failed) — see remediation above`,
		};
	}
	if (failedTargetIds.length === 0) {
		return {
			state: "stations-ready",
			line: `✓ ${provisionedCount} Environment Station(s) ready · ship apps next`,
		};
	}
	return {
		state: "stations-ready",
		line: `✓ ${provisionedCount} Environment Station(s) ready · ${failedTargetIds.length} target(s) unavailable on this host (${failedTargetIds.join(", ")}) · ship apps next`,
	};
}

export function preferShipExampleId(
	catalog: readonly { readonly id: string; readonly deployKind: string }[],
	_witRuntimeReady: boolean | null,
): string | undefined {
	return catalog[0]?.id;
}

const packsByTarget: Readonly<Record<string, TargetCapabilityPack>> =
	TARGET_CAPABILITY_PACKS;

export async function bootExamplesConsole(): Promise<void> {
	let witRuntimeReady: boolean | null = null;
	const root = document.querySelector<HTMLElement>("[data-examples-console]");
	if (!root) return;
	const ui = requiredElements(root);
	const base = normalizeBase(root.dataset.base);
	let storage: Storage | null;
	try {
		storage = globalThis.localStorage ?? null;
	} catch {
		storage = null;
	}
	const homeStationId = `station:browser:${crypto.randomUUID()}`;
	const page = new URL(window.location.href);
	const bridgeOverride =
		page.searchParams.get("bridge") ?? root.dataset.bridgeUrl ?? null;
	applyLocalBridgeUrlOverride(bridgeOverride);
	const brokerOverride =
		page.searchParams.get("stationBroker") ??
		(root.dataset.stationBroker?.trim() ? root.dataset.stationBroker : null) ??
		null;
	applyStationBrokerUrlOverride(brokerOverride);

	const response = await fetch(`${base}examples/index.json`);
	if (!response.ok)
		throw new Error(`Examples catalog unavailable (${response.status})`);
	const catalog = parseExamplesCatalog(await response.json());
	const [firstExample] = catalog;
	if (!firstExample) throw new Error("Examples catalog is empty");

	const poolYards = availablePoolYards(firstExample.topology.yards, {
		temporaryApi:
			response.headers.get(PROVIDER_TEMP_API_HEADER) ===
			PROVIDER_TEMP_API_VERSION,
		localWebsite: isLocalWebsiteHost(page.hostname),
		bridge: Boolean(bridgeOverride?.trim()),
		broker: Boolean(brokerOverride?.trim()),
	});
	let current = firstExample;
	let registry = loadStationRegistry(storage, homeStationId);
	ui.stationId.textContent = registry.homeStationId;

	let poolSelected = defaultPoolTargetIds(poolYards);
	let demoPreset: DemoPolicyPresetId = "local-only";
	let appSelectedId: string | null = null;
	let stageHostId: string | null = null;
	let stationPlan = resolveStationDeployPlan(
		poolYards,
		poolSelected,
		demoPreset,
	);
	let live: LiveHost[] = [];
	let busy = false;

	let expiryTimer: number | undefined;

	const activeStageHost = () =>
		live.find((host) => host.stationId === stageHostId) ?? live[0] ?? null;

	const shipExample = () => {
		const id = appSelectedId ?? firstExample.id;
		return catalog.find((example) => example.id === id) ?? firstExample;
	};

	const paintPoolSource = () => {
		const composed = composePoolDeploySource({
			provision: stationPlan.provision,
			yards: poolYards,
		});
		ui.poolSourcePath.textContent = composed.pathLabel;
		ui.poolSource.textContent = composed.source;
	};

	const paintShipSource = () => {
		if (!appSelectedId) {
			ui.shipSourcePath.textContent = "select an app";
			ui.shipSource.textContent = "// Pick an app to inspect Bindle source.";
			return;
		}
		const example = shipExample();
		current = example;
		ui.shipSourcePath.textContent = example.sourcePath;
		ui.shipSource.textContent = example.source;
	};

	const setStageView = (view: "preview" | "logs") => {
		for (const button of root.querySelectorAll<HTMLButtonElement>(
			"[data-view]",
		)) {
			button.setAttribute(
				"aria-selected",
				String(button.dataset.view === view),
			);
		}
		for (const panel of root.querySelectorAll<HTMLElement>(
			"[data-view-panel]",
		)) {
			panel.hidden = panel.dataset.viewPanel !== view;
		}
	};

	const setPoolView = (view: "policy" | "code") => {
		for (const button of root.querySelectorAll<HTMLButtonElement>(
			"[data-pool-view]",
		)) {
			button.setAttribute(
				"aria-selected",
				String(button.dataset.poolView === view),
			);
		}
		for (const panel of root.querySelectorAll<HTMLElement>(
			"[data-pool-panel]",
		)) {
			panel.hidden = panel.dataset.poolPanel !== view;
		}
	};

	const gateBoards = (stationsReady: boolean, hasLive: boolean) => {
		const ship = root.querySelector<HTMLElement>('[data-board="ship"]');
		const liveBoard = root.querySelector<HTMLElement>('[data-board="live"]');
		const shipGate = root.querySelector<HTMLElement>("[data-ship-gate]");
		const shipBody = root.querySelector<HTMLElement>("[data-ship-body]");
		if (ship) {
			ship.toggleAttribute("inert", !stationsReady);
			ship.setAttribute("aria-disabled", String(!stationsReady));
			ship.dataset.locked = String(!stationsReady);
		}
		if (shipGate) shipGate.hidden = stationsReady;
		if (shipBody) shipBody.hidden = !stationsReady;
		if (liveBoard) {
			const lockLive = !stationsReady;
			liveBoard.toggleAttribute("inert", lockLive);
			liveBoard.setAttribute("aria-disabled", String(lockLive));
			liveBoard.dataset.locked = String(lockLive);
			liveBoard.dataset.hasHosts = String(hasLive);
		}
	};

	const selectedDeployment = () => {
		const example = catalog.find((entry) => entry.id === appSelectedId);
		if (!example) return null;
		const stations = registry.stations;
		const plan = resolveExampleStationPlan(example, stations);
		const terms = termsForDeployment(example.topology.yards, plan, stations);
		return { example, stations, plan, terms };
	};

	const paintLiveClaim = bindStationClaim(ui.claimUrl, () => {
		const host = activeStageHost();
		if (!host || busy || !registry.stations.includes(host.station))
			return undefined;
		const selected = selectedDeployment();
		if (
			selected?.terms.status !== "active" ||
			host.exampleId !== selected.example.id
		)
			return undefined;
		return selected.plan.provision.some(
			({ target }) => target.id === host.station.targetId,
		)
			? host.station
			: undefined;
	});
	const paintPoolClaim = bindStationClaim(ui.poolClaimUrl, () =>
		busy
			? undefined
			: registry.stations.find(
					(station) => station.id === ui.stationSelect.value,
				),
	);

	const clearLive = () => {
		for (const host of live) {
			host.frame.remove();
			host.runtime.revoke();
		}
		live = [];
		stageHostId = null;
	};

	const persist = () => {
		saveStationRegistry(storage, registry);
	};

	const render = () => {
		stationPlan = resolveStationDeployPlan(poolYards, poolSelected, demoPreset);
		const stations = stationsInPool(stationPlan, registry.stations);
		if (stations.length !== registry.stations.length) {
			registry = { ...registry, stations };
			ui.terminal.replaceChildren(
				line("system", "Showing stations in the current pool."),
			);
			if (live.some(({ station }) => !stations.includes(station))) {
				clearLive();
				resetHostFrames(ui);
			}
			if (live.length === 0) ui.deployState.textContent = "idle";
		}
		const focus = shipExample();
		current = focus;
		const stationsReady = shipStationsReady(registry.stations.length);
		const phase: "pool" | "ship" | "live" = !stationsReady
			? "pool"
			: live.length === 0
				? "ship"
				: "live";
		ui.strip.dataset.phase = phase;
		gateBoards(stationsReady, live.length > 0);
		ui.stage.dataset.claimed = "false";
		const active = activeStageHost();
		ui.exampleTitle.textContent = active
			? `${active.exampleTitle} · ${active.station.label}`
			: live.length > 0
				? "Live hosts"
				: phase === "pool"
					? "Stage"
					: focus.title;
		ui.emptyTitle.textContent =
			phase === "pool"
				? "Pool stations first"
				: phase === "ship"
					? "Ship an app next"
					: "Preview a host";
		paintPoolSource();
		paintShipSource();
		window.clearTimeout(expiryTimer);
		const shipLead = root.querySelector<HTMLElement>(
			'[data-board="ship"] .ex-board-lead',
		);
		if (shipLead) {
			shipLead.textContent = stationsReady
				? "Pick one app Bindle. Source stays on this board."
				: "Loads one catalog app onto every pooled station.";
		}
		if (!stationsReady) appSelectedId = null;

		ui.demoPolicy.disabled = busy;
		ui.yardSelect.closest("[data-yard-picker]")?.toggleAttribute("inert", busy);
		renderDemoPresets(ui.demoPolicy, demoPreset, (id) => {
			if (busy) return;
			demoPreset = id;
			if (id === "local-only") poolSelected = defaultPoolTargetIds(poolYards);
			render();
		});
		renderYardSelect(
			ui.yardSelect,
			yardsForPreset(poolYards, demoPreset),
			poolSelected,
			stationPlan,
			(next, focusedTargetId) => {
				if (busy) return;
				poolSelected = next;
				if (focusedTargetId) {
					setPoolView("code");
				}
				render();
			},
		);
		renderStationSelect(ui.stationSelect, registry.stations);
		const selectedExpiry = paintPoolClaim();
		ui.poolClaimNote.hidden = selectedExpiry === null;
		ui.removeStation.disabled = busy || ui.stationSelect.value === "";

		if (stationsReady) {
			if (!appSelectedId) {
				appSelectedId = preferShipExampleId(catalog, witRuntimeReady) ?? null;
			}
			renderAppSelect(ui.appSelect, catalog, appSelectedId, !busy, (id) => {
				if (busy || registry.stations.length === 0) return;
				if (live.length > 0) {
					clearLive();
					resetHostFrames(ui);
					ui.deployState.textContent = "idle";
					ui.terminal.replaceChildren(
						line("system", "App selection changed. Deploy apps again."),
					);
				}
				appSelectedId = id;
				paintShipSource();
				render();
			});
			const deployment = selectedDeployment();
			const shipSlots = deployment?.plan.provision.length ?? 0;
			renderAppsPolicy(ui.examplePolicy, deployment?.example, shipSlots);
			const terms = deployment?.terms;
			renderClaimTerms(ui, terms);
			ui.claimCodes.hidden = paintLiveClaim() === null;
			const expiresAt = Math.min(
				terms?.expiresAt ?? Number.POSITIVE_INFINITY,
				selectedExpiry ?? Number.POSITIVE_INFINITY,
			);
			if (Number.isFinite(expiresAt)) {
				expiryTimer = window.setTimeout(
					render,
					Math.min(expiresAt - Date.now(), 2_147_483_647),
				);
			}
			ui.examplePlanLine.textContent = deployment
				? deployment.terms.status === "active"
					? `${deployment.example.title} · ${shipSlots} host slot(s)`
					: deployment.terms.lead
				: "Pick an app from the list.";
			const witMissing = deployment !== null && witRuntimeReady === false;
			ui.deployApps.disabled = busy || terms?.status !== "active" || witMissing;
			ui.deployAppsLabel.textContent = witMissing
				? SHIP_RUNTIME_MISSING_LABEL
				: appSelectedId
					? `Deploy app (${shipSlots} host)`
					: "Deploy app";
			if (witMissing) {
				ui.examplePlanLine.textContent = SHIP_RUNTIME_MISSING_LINE;
			}
		} else {
			ui.appSelect.replaceChildren();
			const placeholder = document.createElement("option");
			placeholder.value = "";
			placeholder.textContent = "Select an app…";
			ui.appSelect.append(placeholder);
			ui.examplePolicy.replaceChildren();
			renderClaimTerms(ui, undefined);
			ui.claimCodes.hidden = true;
			paintLiveClaim();
			ui.examplePlanLine.textContent = SHIP_GATE_PLAN_LINE;
			ui.deployApps.disabled = true;
			ui.deployAppsLabel.textContent = SHIP_LOCKED_DEPLOY_LABEL;
		}

		renderPolicy(ui.stationPolicy, stationPlan);
		ui.stationPlanLine.textContent =
			demoPreset === "local-only" && witRuntimeReady === false
				? SHIP_RUNTIME_MISSING_LINE
				: `station plan: ${stationPlan.summary}`;
		ui.provisionPreview.textContent =
			phase === "pool"
				? "Pool stamps stations. Ship loads a Bindle. Preview lands here."
				: phase === "ship"
					? "Pick an app, then Deploy onto your stations."
					: "Toggle Preview ↔ Logs.";
		ui.deployStations.disabled = busy || stationPlan.provision.length === 0;
		ui.deployStationsLabel.textContent = `Deploy stations (${stationPlan.provision.length})`;

		renderLiveSelect(ui, live, stageHostId);
		const activePreview = activeStageHost();
		if (ui.openPreview) {
			if (activePreview) {
				ui.openPreview.hidden = false;
				ui.openPreview.href = activePreview.runtime.url;
				ui.openPreview.textContent = "Open";
			} else {
				ui.openPreview.hidden = true;
				ui.openPreview.removeAttribute("href");
			}
		}
	};

	void browserWitRuntimeAvailable(`${base}examples/runtime`).then((ok) => {
		witRuntimeReady ??= ok;
		render();
	});

	for (const button of root.querySelectorAll<HTMLButtonElement>(
		"[data-view]",
	)) {
		button.addEventListener("click", () => {
			const view = button.dataset.view === "logs" ? "logs" : "preview";
			const host = activeStageHost();
			if (host) stageHostId = host.stationId;
			setStageView(view);
		});
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>(
		"[data-pool-view]",
	)) {
		button.addEventListener("click", () => {
			const view = button.dataset.poolView === "code" ? "code" : "policy";
			setPoolView(view);
			if (view === "code") paintPoolSource();
		});
	}

	ui.liveSelect.addEventListener("change", () => {
		const host = live.find((entry) => entry.stationId === ui.liveSelect.value);
		if (!host) return;
		stageHostId = host.stationId;
		render();
	});
	ui.stationSelect.addEventListener("change", render);
	ui.removeStation.addEventListener("click", () => {
		if (busy) return;
		const id = ui.stationSelect.value;
		if (!id) return;
		clearLive();
		resetHostFrames(ui);
		registry = {
			...registry,
			stations: registry.stations.filter((station) => station.id !== id),
		};
		if (registry.stations.length === 0) appSelectedId = null;
		persist();
		ui.deployState.textContent = "idle";
		ui.terminal.replaceChildren(
			line("system", "Station removed. Redeploy apps onto remaining stations."),
		);
		render();
	});

	ui.clearStations.addEventListener("click", () => {
		if (busy) return;
		clearLive();
		resetHostFrames(ui);
		registry = emptyStationRegistry(registry.homeStationId);
		appSelectedId = null;
		persist();
		ui.deployState.textContent = "idle";
		ui.terminal.replaceChildren(line("system", "Cleared deployed stations."));
		render();
	});

	ui.deployStations.addEventListener("click", async () => {
		if (busy) return;
		busy = true;
		clearLive();
		resetHostFrames(ui);
		ui.terminal.replaceChildren();
		ui.deployState.textContent = "deploying-stations";
		setStageView("logs");
		render();
		try {
			await writeTerminal(
				ui.terminal,
				"command",
				"$ hobo station up --from-pool --anonymous",
			);
			await writeTerminal(ui.terminal, "system", policyCommand(stationPlan));
			await writeTerminal(ui.terminal, "system", `→ ${stationPlan.summary}`);
			for (const skipped of stationPlan.skipped) {
				await writeTerminal(
					ui.terminal,
					"skip",
					`· policy-skip ${skipped.target.id}: ${skipped.detail}`,
				);
			}
			const createdAt = new Date().toISOString();
			const nextStations: DeployedStation[] = [];
			const failedTargetIds: string[] = [];
			for (const { target } of stationPlan.provision) {
				const pack = packFor(target.id);
				const stationId =
					target.id === "browser-wasm"
						? `${registry.homeStationId}:${target.id}`
						: `${registry.homeStationId}:${target.id}:${crypto.randomUUID()}`;
				await writeTerminal(
					ui.terminal,
					"system",
					`→ operator station bootstrap target=${target.id} yard=${target.yardId} class=${pack.resourceClass}`,
				);
				let endpointUrl: string | undefined;
				let claimUrl: string | undefined;
				let expiresAt: string | undefined;
				try {
					if (isInPageStationTarget(target.id)) {
						if (!witRuntimeReady) {
							witRuntimeReady = await browserWitRuntimeAvailable(
								`${base}examples/runtime`,
							);
						}
						if (!canHostStationInPage(target.id, witRuntimeReady)) {
							throw new Error(SHIP_RUNTIME_MISSING_LINE);
						}
						await writeTerminal(
							ui.terminal,
							"success",
							`✓ in-page browser Environment Station ${stationId} · ${pack.label} (WIT runtime served by this site)`,
						);
					} else if (bridgeOverride?.trim() && isBridgeTarget(target.id)) {
						const health = await probeLocalBridge();
						if (!health.ok || !health.docker) {
							throw new Error(
								health.remediation ?? "Local bridge requires Docker.",
							);
						}
						const provisioned = await provisionStationViaLocalBridge({
							stationId,
							targetId: target.id,
							yardId: target.yardId,
							homeStationId: registry.homeStationId,
						});
						endpointUrl = provisioned.endpointUrl;
						await writeTerminal(
							ui.terminal,
							"success",
							`✓ local-bridge Environment Station ${stationId} · ${pack.label}`,
						);
					} else if (target.id === "cloudflare") {
						const provisioned = await provisionCloudflareStationViaBroker({
							stationId,
						});
						endpointUrl = provisioned.stationUrl;
						claimUrl = provisioned.claimUrl;
						expiresAt = provisioned.expiresAt;
						await writeTerminal(
							ui.terminal,
							"success",
							`✓ Cloudflare temporary Environment Station ${stationId}`,
						);
						await writeTerminal(
							ui.terminal,
							"system",
							`→ stationUrl ${endpointUrl}`,
						);
					} else if (target.id === "lakebed") {
						const provisioned = await provisionLakebedStationViaBroker({
							stationId,
							pageUrl: window.location.href,
							basePath: base,
						});
						endpointUrl = provisioned.stationUrl;
						claimUrl = provisioned.claimUrl;
						expiresAt = provisioned.expiresAt;
						await writeTerminal(
							ui.terminal,
							"success",
							`✓ Lakebed anonymous Environment Station ${stationId}`,
						);
						await writeTerminal(
							ui.terminal,
							"system",
							`→ stationUrl ${endpointUrl}`,
						);
					} else if (!pack.canHostNow) {
						await writeTerminal(
							ui.terminal,
							"skip",
							`· fail-closed ${target.id}: ${pack.unavailableReason ?? "no temporary/agent provision"}`,
						);
						continue;
					} else if (isProviderTempId(target.id)) {
						const provisioned = await provisionProviderTempStation({
							providerId: target.id,
							stationId,
							pageUrl: window.location.href,
							basePath: base,
						});
						endpointUrl = provisioned.stationUrl;
						claimUrl = provisioned.claimUrl;
						expiresAt = provisioned.expiresAt;
						await writeTerminal(
							ui.terminal,
							"success",
							`✓ temporary Environment Station ${stationId} · ${pack.label}`,
						);
						await writeTerminal(
							ui.terminal,
							"system",
							`→ stationUrl ${endpointUrl}`,
						);
					} else if (isAnonSameOriginProvider(target.id)) {
						const provisioned = await provisionAnonStationViaSameOrigin({
							providerId: target.id,
							stationId,
							pageUrl: window.location.href,
							basePath: base,
						});
						endpointUrl = provisioned.endpointUrl;
						claimUrl = provisioned.claimUrl;
						expiresAt = provisioned.expiresAt;
						await writeTerminal(
							ui.terminal,
							"success",
							`✓ anonymous station ${stationId} · ${pack.label} (same-origin agent)`,
						);
						await writeTerminal(
							ui.terminal,
							"system",
							`→ stationUrl ${endpointUrl}`,
						);
					} else {
						throw new Error(`No provisioning path for ${target.id}`);
					}
				} catch (error) {
					failedTargetIds.push(target.id);
					await writeTerminal(
						ui.terminal,
						"stderr",
						`✗ ${target.id}: ${error instanceof Error ? error.message : String(error)}`,
					);
					continue;
				}
				const nextStation: DeployedStation = {
					id: stationId,
					targetId: target.id,
					yardId: target.yardId,
					providerId: target.providerId,
					policy: stationPlan.policy,
					label: pack.label,
					createdAt,
				};
				nextStations.push(
					withOptionalStationFields(nextStation, {
						endpointUrl,
						claimUrl,
						expiresAt,
					}),
				);
			}
			registry = {
				homeStationId: registry.homeStationId,
				stations: nextStations,
			};
			persist();
			const outcome = poolDeployOutcome(nextStations.length, failedTargetIds);
			await writeTerminal(
				ui.terminal,
				outcome.state === "failed" ? "stderr" : "success",
				outcome.line,
			);
			ui.deployState.textContent = outcome.state;
		} catch (error) {
			await writeTerminal(
				ui.terminal,
				"stderr",
				`✗ ${error instanceof Error ? error.message : String(error)}`,
			);
			ui.deployState.textContent = "failed";
		} finally {
			busy = false;
			render();
		}
	});

	ui.deployApps.addEventListener("click", async () => {
		if (busy || ui.deployApps.disabled) return;
		const deployment = selectedDeployment();
		if (deployment?.terms.status !== "active") {
			render();
			return;
		}
		const { example, plan, stations, terms } = deployment;
		const assertCurrent = () => {
			if (
				appSelectedId !== example.id ||
				stations !== registry.stations ||
				(terms.expiresAt !== null && terms.expiresAt <= Date.now())
			) {
				throw new Error(
					"Station terms changed. Review the current deployment before trying again.",
				);
			}
		};
		busy = true;
		clearLive();
		resetHostFrames(ui);
		ui.terminal.replaceChildren();
		ui.deployState.textContent = "deploying";
		setStageView("logs");
		render();
		const opened: LiveHost[] = [];
		try {
			if (!(await browserWitRuntimeAvailable(`${base}examples/runtime`))) {
				throw new Error(SHIP_RUNTIME_MISSING_LINE);
			}
			assertCurrent();
			await writeTerminal(
				ui.terminal,
				"command",
				`$ browser-station invoke --example ${example.id}`,
			);
			await writeTerminal(ui.terminal, "system", policyCommand(plan));
			await writeTerminal(ui.terminal, "system", `→ ${plan.summary}`);
			for (const skipped of plan.skipped) {
				await writeTerminal(
					ui.terminal,
					"skip",
					`· skip ${skipped.target.id}: ${skipped.detail}`,
				);
			}
			const provisioned = await mapConcurrent(
				plan.provision,
				plan.policy.maxConcurrent,
				async ({ target, role }) => {
					assertCurrent();
					const station = stations.find(
						(entry) =>
							entry.targetId === target.id &&
							entry.yardId === target.yardId &&
							entry.providerId === target.providerId,
					);
					if (!station) {
						throw new Error(`Selected station missing for target ${target.id}`);
					}
					const pack = packFor(target.id);
					await writeTerminal(
						ui.terminal,
						"system",
						`── ${example.title} · ${pack.label} (${role}) ──`,
					);
					const hostStationId = `${station.id}:${example.id}`;
					const frame = createHostFrame(`${example.title} on ${pack.label}`, [
						...HOST_SANDBOX_TOKENS,
					]);

					await writeTerminal(
						ui.terminal,
						"system",
						`→ browser station WIT guest example=${example.id} station=${station.id}`,
					);
					await writeTerminal(
						ui.terminal,
						"system",
						`→ component-local bindings: ${example.needs.join(", ")} · derived guest from Bindle web entrypoint`,
					);
					const runtime = await createBrowserWitStationHost({
						assetBaseUrl: `${base}examples/runtime`,
						exampleId: example.id,
						title: example.title,
						ui: example.ui,
						stationId: hostStationId,
						targetLabel: `${pack.label} · ${pack.environment}`,
						runtime: example.runtime,
					});
					const host: LiveHost = {
						station,
						role,
						stationId: hostStationId,
						exampleId: example.id,
						exampleTitle: example.title,
						runtime,
						frame,
					};
					opened.push(host);
					ui.junctionNote.before(frame);
					await waitForStation(frame, hostStationId, runtime.url);
					await writeTerminal(
						ui.terminal,
						"success",
						`✓ ${example.title} · ${pack.label} live · ${runtime.url}`,
					);
					return host;
				},
			);
			assertCurrent();
			live = provisioned;
			stageHostId = live[0]?.stationId ?? null;
			await writeTerminal(
				ui.terminal,
				"success",
				`✓ ${live.length} host(s) live · Preview ↔ Logs`,
			);
			ui.deployState.textContent = "live";
			if (live[0]) setStageView("preview");
		} catch (error) {
			for (const host of opened) {
				host.frame.remove();
				host.runtime.revoke();
			}
			live = [];
			stageHostId = null;
			await writeTerminal(
				ui.terminal,
				"stderr",
				`✗ ${error instanceof Error ? error.message : String(error)}`,
			);
			ui.deployState.textContent = "failed";
		} finally {
			busy = false;
			render();
		}
	});

	render();
	void current;
}

function isBridgeTarget(id: string): boolean {
	return id === "webernetes" || id === "lakebed";
}

export function availablePoolYards(
	yards: readonly ExampleYard[],
	host: {
		readonly temporaryApi: boolean;
		readonly localWebsite: boolean;
		readonly broker: boolean;
		readonly bridge: boolean;
	},
): ExampleYard[] {
	return yards.filter(({ targetId }) => {
		if (!targetPackCanHostNow(targetId)) return false;
		if (isInPageStationTarget(targetId)) return true;
		if (targetId === "cloudflare")
			return host.broker || (host.temporaryApi && host.localWebsite);
		return host.temporaryApi || (host.bridge && isBridgeTarget(targetId));
	});
}

export function resolveStationDeployPlan(
	yards: readonly ExampleYard[],
	selected: ReadonlySet<string>,
	presetId: DemoPolicyPresetId,
): DeployPlan {
	const eligible = yardsForPreset(yards, presetId);
	return resolveDeployPlan(
		eligible.filter((yard) => selected.has(yard.targetId)).map(targetForYard),
		resolveDemoPolicy(presetId),
	);
}

function yardsForPreset(
	yards: readonly ExampleYard[],
	presetId: DemoPolicyPresetId,
) {
	return presetId === "local-only"
		? yards.filter((yard) => isInPageStationTarget(yard.targetId))
		: yards;
}

export function stationsInPool(
	plan: DeployPlan,
	stations: readonly DeployedStation[],
): DeployedStation[] {
	return plan.provision.flatMap(({ target }) => {
		const match = stations.find(
			(station) =>
				station.targetId === target.id &&
				station.yardId === target.yardId &&
				station.providerId === target.providerId &&
				(!isInPageStationTarget(target.id) ||
					!(station.endpointUrl || station.claimUrl || station.expiresAt)),
		);
		return match ? [match] : [];
	});
}

export function resolveExampleStationPlan(
	example: ExampleCatalogEntry,
	stations: readonly DeployedStation[],
	selectedStationIds: ReadonlySet<string> = defaultSelectedStationIds(
		example,
		stations,
	),
): DeployPlan {
	const deployableYards = deployableYardIds(example);
	const eligible = stations.filter(
		(station) =>
			selectedStationIds.has(station.id) && deployableYards.has(station.yardId),
	);
	const policy = mergeBudgetPolicy(example.appPolicy, example.deploymentPolicy);
	const candidates = eligible.map((station) =>
		targetForYard({
			id: station.yardId,
			targetId: station.targetId,
			providerId: station.providerId,
		}),
	);
	return resolveDeployPlan(candidates, policy, [...deployableYards]);
}

function targetForYard(
	yard: Pick<ExampleYard, "id" | "targetId" | "providerId">,
): StationTarget {
	const pack = packFor(yard.targetId);
	return {
		id: yard.targetId,
		yardId: yard.id,
		providerId: yard.providerId,
		resourceClass: pack.resourceClass,
		canHostNow: pack.canHostNow,
		unavailableReason: pack.unavailableReason,
		estimatedMonthlySpendUsd: 0,
	};
}

function packFor(id: string): TargetCapabilityPack {
	const pack = packsByTarget[id];
	if (!pack) throw new Error(`Unknown Environment Station target: ${id}`);
	return pack;
}

export function targetPackCanHostNow(targetId: string): boolean {
	return packFor(targetId).canHostNow;
}

export function defaultPoolTargetIds(
	yards: readonly ExampleYard[],
): Set<string> {
	return new Set(
		yardsForPreset(yards, "local-only")
			.filter((yard) => packFor(yard.targetId).canHostNow)
			.map((yard) => yard.targetId),
	);
}

export type YardUiOption = {
	readonly id: string;
	readonly label: string;
	readonly targetIds: readonly string[];
	readonly title: string;
};

export function buildYardUiOptions(
	yards: readonly ExampleYard[],
): YardUiOption[] {
	return yards.map((yard) => {
		const pack = packFor(yard.targetId);
		return {
			id: yard.targetId,
			label: pack.label,
			targetIds: [yard.targetId],
			title: `${yard.id} · ${pack.environment}`,
		};
	});
}

export function yardOptionSelectionState(
	option: YardUiOption,
	selected: ReadonlySet<string>,
): "all" | "some" | "none" {
	let hit = 0;
	for (const id of option.targetIds) {
		if (selected.has(id)) hit += 1;
	}
	if (hit === 0) return "none";
	if (hit === option.targetIds.length) return "all";
	return "some";
}

export function toggleYardUiOption(
	selected: ReadonlySet<string>,
	option: YardUiOption,
): Set<string> {
	const next = new Set(selected);
	if (yardOptionSelectionState(option, selected) === "all") {
		for (const id of option.targetIds) next.delete(id);
	} else {
		for (const id of option.targetIds) next.add(id);
	}
	return next;
}

export function allYardUiTargetIds(options: readonly YardUiOption[]): string[] {
	return options.flatMap((option) => [...option.targetIds]);
}

export function yardSelectionSummary(
	options: readonly YardUiOption[],
	selected: ReadonlySet<string>,
): string {
	if (selected.size === 0) return "Select yards…";
	const fully = options.filter(
		(option) => yardOptionSelectionState(option, selected) === "all",
	);
	const allTargetCount = allYardUiTargetIds(options).length;
	if (
		allTargetCount > 1 &&
		fully.length === options.length &&
		selected.size === allTargetCount
	) {
		return `All · ${selected.size} stations`;
	}
	if (fully.length === 0) return `${selected.size} station(s)`;
	const labels = fully.map((option) => option.label);
	if (labels.length <= 2) {
		return selected.size === labels.length
			? labels.join(", ")
			: `${labels.join(", ")} · ${selected.size} stations`;
	}
	return `${selected.size} stations · ${labels.slice(0, 2).join(", ")}…`;
}

export function defaultSelectedStationIds(
	example: ExampleCatalogEntry,
	stations: readonly DeployedStation[],
): Set<string> {
	const allowed = deployableYardIds(example);
	return new Set(
		stations
			.filter((station) => allowed.has(station.yardId))
			.map((station) => station.id),
	);
}

function deployableYardIds(example: ExampleCatalogEntry): Set<string> {
	return new Set(
		example.topology.allowedYardIds ?? example.topology.junction.yardIds,
	);
}

function renderDemoPresets(
	container: HTMLSelectElement,
	current: DemoPolicyPresetId,
	onChange: (id: DemoPolicyPresetId) => void,
) {
	if (container.dataset.bound !== "1") {
		container.replaceChildren(
			...DEMO_POLICY_PRESETS.map((preset) => {
				const option = document.createElement("option");
				option.value = preset.id;
				option.textContent = `${preset.label} — ${preset.blurb}`;
				return option;
			}),
		);
		container.addEventListener("change", () => {
			if (isDemoPolicyPresetId(container.value)) onChange(container.value);
		});
		container.dataset.bound = "1";
	}
	container.value = current;
}

type YardOptionHint = {
	readonly hint: string;
	readonly title: string;
};

function yardOptionHint(
	option: YardUiOption,
	plan: DeployPlan,
): YardOptionHint {
	const roles: string[] = [];
	const skips: string[] = [];
	for (const targetId of option.targetIds) {
		const provision = plan.provision.find(
			({ target }) => target.id === targetId,
		);
		const skipped = plan.skipped.find(({ target }) => target.id === targetId);
		if (provision) roles.push(provision.role);
		else if (skipped) skips.push(skipped.reason);
		else {
			const pack = packFor(targetId);
			skips.push(pack.canHostNow ? "ready" : "unavailable");
		}
	}
	if (roles.length > 0) {
		const unique = [...new Set(roles)];
		return {
			hint: unique.join(" + "),
			title: option.title,
		};
	}
	return {
		hint: [...new Set(skips)].join(" · ") || "ready",
		title: option.title,
	};
}

function renderYardSelect(
	select: HTMLSelectElement,
	yards: readonly ExampleYard[],
	selected: ReadonlySet<string>,
	plan: DeployPlan,
	onChange: (next: Set<string>, focusedTargetId: string | null) => void,
) {
	type YardSelectState = { previous: Set<string> };
	type YardSelectElement = HTMLSelectElement & {
		_yardState?: YardSelectState;
	};
	const selectState = select as YardSelectElement;
	const picker =
		select.closest<HTMLElement>("[data-yard-picker]") ??
		select.parentElement?.closest<HTMLElement>("[data-yard-picker]") ??
		null;
	const list =
		picker?.querySelector<HTMLElement>("[data-yard-list]") ??
		select
			.closest(".ex-field")
			?.querySelector<HTMLElement>("[data-yard-list]") ??
		null;
	const menu = picker?.querySelector<HTMLElement>("[data-yard-menu]") ?? null;
	const trigger =
		picker?.querySelector<HTMLButtonElement>("[data-yard-trigger]") ?? null;
	const summary =
		picker?.querySelector<HTMLElement>("[data-yard-summary]") ?? null;
	const allBtn =
		picker?.querySelector<HTMLButtonElement>("[data-yard-all]") ?? null;
	const noneBtn =
		picker?.querySelector<HTMLButtonElement>("[data-yard-none]") ?? null;

	const options = buildYardUiOptions(yards);

	const syncNative = (next: ReadonlySet<string>) => {
		select.replaceChildren(
			...yards.map((yard) => {
				const option = document.createElement("option");
				option.value = yard.targetId;
				option.selected = next.has(yard.targetId);
				option.textContent = `${packFor(yard.targetId).label}`;
				return option;
			}),
		);
	};

	const paintList = () => {
		if (!list) return;
		list.replaceChildren(
			...options.map((option) => {
				const meta = yardOptionHint(option, plan);
				const state = yardOptionSelectionState(option, selected);
				const button = document.createElement("button");
				button.type = "button";
				button.className = "ex-yard-option";
				button.dataset.yardOption = option.id;
				button.dataset.yardTargets = option.targetIds.join(",");
				button.setAttribute("role", "option");
				button.setAttribute(
					"aria-selected",
					state === "all" ? "true" : "false",
				);
				button.setAttribute(
					"aria-checked",
					state === "all" ? "true" : state === "some" ? "mixed" : "false",
				);
				button.setAttribute("aria-pressed", state === "all" ? "true" : "false");
				button.title = meta.title;
				const check = document.createElement("span");
				check.className = "ex-yard-check";
				check.setAttribute("aria-hidden", "true");
				const copy = document.createElement("span");
				copy.className = "ex-yard-copy";
				const label = document.createElement("span");
				label.className = "ex-yard-label";
				label.textContent = option.label;
				const hint = document.createElement("span");
				hint.className = "ex-yard-hint";
				hint.textContent = meta.hint;
				copy.append(label, hint);
				button.append(check, copy);
				return button;
			}),
		);
		if (summary) summary.textContent = yardSelectionSummary(options, selected);
	};

	const setMenuOpen = (open: boolean) => {
		if (!menu || !trigger) return;
		menu.hidden = !open;
		trigger.setAttribute("aria-expanded", open ? "true" : "false");
	};

	syncNative(selected);
	paintList();

	if (select.dataset.bound !== "1") {
		selectState._yardState = { previous: new Set(selected) };
		const emit = (next: Set<string>, focused: string | null) => {
			const state = selectState._yardState ?? { previous: new Set<string>() };
			state.previous = next;
			selectState._yardState = state;
			onChange(next, focused);
		};

		list?.addEventListener("click", (event) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			const button = target.closest<HTMLButtonElement>("[data-yard-option]");
			if (!button?.dataset.yardOption) return;
			const targetIds = (button.dataset.yardTargets ?? "")
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean);
			if (targetIds.length === 0) return;
			const option: YardUiOption = {
				id: button.dataset.yardOption,
				label:
					button.querySelector(".ex-yard-label")?.textContent ??
					button.dataset.yardOption,
				targetIds,
				title: button.title,
			};
			const current = new Set(
				[...select.selectedOptions].map((entry) => entry.value).filter(Boolean),
			);
			const next = toggleYardUiOption(current, option);
			emit(next, option.targetIds[0] ?? null);
			setMenuOpen(false);
		});

		allBtn?.addEventListener("click", () => {
			const ids = [
				...(list?.querySelectorAll<HTMLElement>("[data-yard-targets]") ?? []),
			].flatMap((el) =>
				(el.dataset.yardTargets ?? "")
					.split(",")
					.map((id) => id.trim())
					.filter(Boolean),
			);
			emit(new Set(ids), null);
		});
		noneBtn?.addEventListener("click", () => {
			emit(new Set(), null);
		});

		trigger?.addEventListener("click", () => {
			const open = trigger.getAttribute("aria-expanded") === "true";
			setMenuOpen(!open);
		});

		document.addEventListener("pointerdown", (event) => {
			if (!picker || !menu || menu.hidden) return;
			const target = event.target;
			if (!(target instanceof Node) || picker.contains(target)) return;
			setMenuOpen(false);
		});
		document.addEventListener("keydown", (event) => {
			if (event.key === "Escape") setMenuOpen(false);
		});

		select.addEventListener("change", () => {
			const next = new Set(
				[...select.selectedOptions]
					.map((option) => option.value)
					.filter(Boolean),
			);
			const state = selectState._yardState ?? { previous: new Set<string>() };
			const added = [...next].find((id) => !state.previous.has(id));
			const removed = [...state.previous].find((id) => !next.has(id));
			emit(next, added ?? removed ?? [...next][0] ?? null);
		});
		select.dataset.bound = "1";
	} else if (selectState._yardState) {
		selectState._yardState.previous = new Set(selected);
	}
}

function renderStationSelect(
	select: HTMLSelectElement,
	stations: readonly DeployedStation[],
) {
	const current = select.value;
	if (stations.length === 0) {
		select.replaceChildren();
		const option = document.createElement("option");
		option.value = "";
		option.textContent = "None yet";
		select.append(option);
		return;
	}
	select.replaceChildren(
		...stations.map((station) => {
			const option = document.createElement("option");
			option.value = station.id;
			option.textContent = `${station.label} · ${station.yardId}`;
			return option;
		}),
	);
	if (stations.some((station) => station.id === current))
		select.value = current;
}

function renderAppSelect(
	select: HTMLSelectElement,
	catalog: readonly ExampleCatalogEntry[],
	selectedId: string | null,
	interactive: boolean,
	onChange: (id: string | null) => void,
) {
	select.replaceChildren();
	const placeholder = document.createElement("option");
	placeholder.value = "";
	placeholder.textContent = "Select an app…";
	select.append(placeholder);
	for (const example of catalog) {
		const option = document.createElement("option");
		option.value = example.id;
		option.textContent = example.title;
		option.selected = example.id === selectedId;
		select.append(option);
	}
	select.disabled = !interactive;
	if (select.dataset.bound !== "1") {
		select.addEventListener("change", () => {
			onChange(select.value || null);
		});
		select.dataset.bound = "1";
	}
	select.value = selectedId ?? "";
}

function renderAppsPolicy(
	container: HTMLElement,
	app: ExampleCatalogEntry | undefined,
	slots: number,
) {
	if (!app) {
		container.replaceChildren();
		const term = document.createElement("dt");
		term.textContent = "app";
		const description = document.createElement("dd");
		description.textContent = "none selected";
		container.append(term, description);
		return;
	}
	const fields: Array<[string, string]> = [
		["app", app.title],
		["deploy", app.deployKind],
		["host slots", String(slots)],
	];
	container.replaceChildren(
		...fields.flatMap(([name, value]) => {
			const term = document.createElement("dt");
			term.textContent = name;
			const description = document.createElement("dd");
			description.textContent = value;
			return [term, description];
		}),
	);
}

function renderClaimTerms(
	ui: Pick<
		ReturnType<typeof requiredElements>,
		"termsFold" | "termsSummary" | "termsLead" | "terms"
	>,
	terms: ReturnType<typeof termsForDeployment> | undefined,
): void {
	ui.termsFold.hidden = !terms;
	ui.termsSummary.textContent = terms ? `— ${terms.summary}` : "";
	ui.termsLead.textContent = terms?.lead ?? "";
	ui.terms.replaceChildren(
		...(terms?.rows ?? []).flatMap(([label, value]) => {
			const term = document.createElement("dt");
			term.textContent = label;
			const description = document.createElement("dd");
			description.textContent = value;
			return [term, description];
		}),
	);
}

function renderPolicy(container: HTMLElement, plan: DeployPlan) {
	const fields = [
		["redundancy", plan.policy.redundancy],
		["maxReplicas", String(plan.policy.maxReplicas)],
		["maxConcurrent", String(plan.policy.maxConcurrent)],
		["resourcePool", `[${plan.policy.resourcePool.join(", ")}]`],
		["routing", plan.policy.routing],
		["spendCap", `$${plan.policy.monthlySpendCapUsd}/month`],
	];
	container.replaceChildren(
		...fields.flatMap(([name, value]) => {
			const term = document.createElement("dt");
			term.textContent = name;
			const description = document.createElement("dd");
			description.textContent = value;
			return [term, description];
		}),
	);
}

function renderLiveSelect(
	ui: ReturnType<typeof requiredElements>,
	live: readonly LiveHost[],
	stageHostId: string | null,
) {
	ui.hostEmpty.hidden = live.length > 0;
	ui.hostTabs.hidden = live.length === 0;
	const activeId =
		(stageHostId && live.some((host) => host.stationId === stageHostId)
			? stageHostId
			: null) ??
		live[0]?.stationId ??
		null;

	if (live.length === 0) {
		ui.liveSelect.replaceChildren();
		const option = document.createElement("option");
		option.value = "";
		option.textContent = "None yet";
		ui.liveSelect.append(option);
		ui.placement.textContent = "Ship an app to see placement.";
		ui.hostTabs.replaceChildren();
		ui.junctionNote.hidden = true;
		return;
	}

	ui.liveSelect.replaceChildren(
		...live.map((host) => {
			const option = document.createElement("option");
			option.value = host.stationId;
			option.textContent = `${host.exampleTitle} · ${host.station.label} · ${host.role}`;
			option.selected = host.stationId === activeId;
			return option;
		}),
	);

	ui.placement.textContent = live
		.map((host) => {
			const pack = packFor(host.station.targetId);
			return `${host.exampleTitle} → ${pack.label} · ${host.role}`;
		})
		.join(" · ");

	ui.hostTabs.replaceChildren(
		...live.map((host) => {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = `${host.exampleTitle} · ${host.station.label}`;
			button.setAttribute("aria-pressed", String(host.stationId === activeId));
			button.addEventListener("click", () => {
				ui.liveSelect.value = host.stationId;
				ui.liveSelect.dispatchEvent(new Event("change"));
			});
			host.frame.hidden = host.stationId !== activeId;
			return button;
		}),
	);
	ui.junctionNote.hidden = false;
	ui.junctionNote.textContent = `Placement preview: ${live.length} host(s) · Open for a new tab`;
}

function createHostFrame(
	title: string,
	sandboxTokens: readonly string[] = HOST_SANDBOX_TOKENS,
): HTMLIFrameElement {
	const frame = document.createElement("iframe");
	frame.dataset.hostFrame = "";
	frame.title = title;
	for (const token of sandboxTokens) frame.sandbox.add(token);
	frame.hidden = true;
	return frame;
}

export function canRunBrowserTrial(example: ExampleCatalogEntry): boolean {
	if (
		example.deployKind !== "browser-wit" ||
		!(
			(example.id === "hello-world" && example.ui === "hello") ||
			(example.id === "todo-api" && example.ui === "todos")
		)
	)
		return false;
	const pool = resolveStationDeployPlan(
		example.topology.yards,
		new Set(IN_PAGE_STATION_TARGETS),
		"local-only",
	);
	return (
		resolveDeployPlan(
			pool.provision.map(({ target }) => target),
			mergeBudgetPolicy(example.appPolicy, example.deploymentPolicy),
			[...deployableYardIds(example)],
		).provision.length === 1
	);
}

export function connectBrowserTrials(root: HTMLElement) {
	const base = normalizeBase(root.dataset.base);
	const expectedSourceDigest = root.dataset.sourceDigest;
	if (!expectedSourceDigest) return;
	for (const card of root.querySelectorAll<HTMLElement>("[data-trial]")) {
		const button = card.querySelector("button");
		const label = button?.querySelector("span");
		const frame = card.querySelector("iframe");
		const status = card.querySelector<HTMLElement>('[role="status"]');
		if (!button || !label || !frame || !status) continue;
		if (!globalThis.WebAssembly || !globalThis.crypto?.randomUUID) {
			status.textContent =
				"Use a browser with WebAssembly on a secure connection.";
			continue;
		}
		button.disabled = false;
		button.addEventListener("click", async () => {
			if (button.ariaDisabled === "true") return;
			button.ariaDisabled = "true";
			const resetting = !frame.hidden;
			frame.hidden = true;
			frame.removeAttribute("src");
			status.textContent = resetting ? "Resetting…" : "Starting in this tab…";
			try {
				const response = await fetch(`${base}examples/index.json`, {
					redirect: "error",
					signal: AbortSignal.timeout(30000),
				});
				if (!response.ok) throw new Error("Examples catalog unavailable");
				const catalog = parseExamplesCatalog(await response.json());
				const [example, duplicate] = catalog.filter(
					(item) => item.id === card.dataset.trial,
				);
				if (!example || duplicate || !canRunBrowserTrial(example)) {
					label.textContent = "Try again";
					status.textContent = "This app is unavailable in the browser.";
					return;
				}
				const stationId = `station:browser:${crypto.randomUUID()}:${example.id}`;
				const runtime = await createBrowserWitStationHost({
					expectedSourceDigest,
					assetBaseUrl: `${base}examples/runtime`,
					exampleId: example.id,
					title: example.title,
					ui: example.ui,
					stationId,
					targetLabel: "This browser",
					runtime: example.runtime,
				});
				try {
					await waitForStation(frame, stationId, runtime.url);
				} finally {
					runtime.revoke();
				}
				frame.hidden = false;
				label.textContent =
					example.ui === "todos" ? "Reset list" : "Reset greeting";
				status.textContent = resetting
					? "Reset complete."
					: "Running in this tab.";
			} catch {
				frame.removeAttribute("src");
				label.textContent = "Try again";
				status.textContent =
					"The app couldn’t start. Check your connection and try again.";
			} finally {
				button.ariaDisabled = "false";
			}
		});
	}
}

function resetHostFrames(ui: ReturnType<typeof requiredElements>) {
	for (const frame of document.querySelectorAll<HTMLIFrameElement>(
		"[data-host-frame]",
	)) {
		frame.remove();
	}
	ui.hostTabs.replaceChildren();
	ui.hostTabs.hidden = true;
	ui.hostEmpty.hidden = false;
	ui.junctionNote.hidden = true;
	ui.claimCodes.hidden = true;
	ui.claimUrl.hidden = true;
	ui.claimUrl.removeAttribute("href");
	ui.claimUrl.textContent = "";
	ui.claimMissing.hidden = true;
	ui.stage.dataset.claimed = "false";
}

export async function mapConcurrent<T, R>(
	values: readonly T[],
	concurrency: number,
	map: (value: T) => Promise<R>,
): Promise<R[]> {
	const output: R[] = [];
	const queue = values.entries();
	let failed = false;
	let failure: unknown;
	await Promise.all(
		Array.from({ length: Math.min(concurrency, values.length) }, async () => {
			for (const [index, value] of queue) {
				if (failed) break;
				try {
					output[index] = await map(value);
				} catch (error) {
					failed = true;
					failure = error;
				}
			}
		}),
	);
	if (failed) throw failure;
	return output;
}

function withOptionalStationFields(
	station: DeployedStation,
	fields: {
		readonly endpointUrl?: string;
		readonly claimUrl?: string;
		readonly expiresAt?: string;
	},
): DeployedStation {
	let next = station;
	if (fields.endpointUrl) next = { ...next, endpointUrl: fields.endpointUrl };
	if (fields.claimUrl) next = { ...next, claimUrl: fields.claimUrl };
	if (fields.expiresAt) next = { ...next, expiresAt: fields.expiresAt };
	return next;
}

export function normalizeBase(value: string | undefined): string {
	return `${value ?? "/"}`.replace(/\/?$/u, "/");
}

export function pickSourceFocusId(
	selected: ReadonlySet<string>,
	focusId: string | null | undefined,
	fallbackId: string,
): string {
	if (focusId && selected.has(focusId)) return focusId;
	const first = [...selected][0];
	return first ?? fallbackId;
}

export function resolveStageSourceFocusId(input: {
	readonly selected: ReadonlySet<string>;
	readonly sourceFocusId: string | null | undefined;
	readonly fallbackId: string;
	readonly activeLiveExampleId?: string | null;
}): string {
	if (input.activeLiveExampleId) return input.activeLiveExampleId;
	return pickSourceFocusId(
		input.selected,
		input.sourceFocusId,
		input.fallbackId,
	);
}

function policyCommand(plan: DeployPlan): string {
	return `→ policy redundancy=${plan.policy.redundancy} maxReplicas=${plan.policy.maxReplicas} pool=[${plan.policy.resourcePool.join(",")}] routing=${plan.policy.routing} spendCap=$${plan.policy.monthlySpendCapUsd}`;
}

async function writeTerminal(
	container: HTMLElement,
	kind: string,
	text: string,
) {
	container.append(line(kind, text));
	container.scrollTop = container.scrollHeight;
	await new Promise((resolve) => window.setTimeout(resolve, 90));
}

function line(kind: string, text: string) {
	const item = document.createElement("p");
	item.className = kind;
	item.textContent = text;
	return item;
}

function bindStationClaim(
	link: HTMLAnchorElement,
	selected: () => DeployedStation | undefined,
) {
	const current = () => {
		const station = selected();
		if (!station) return null;
		const claim = stationClaim(station, Date.now());
		if (!claim || claim === "expired" || claim === "unavailable") return null;
		return { ...claim, provider: station.providerId };
	};
	const paint = () => {
		const claim = current();
		link.hidden = !claim;
		if (claim) link.href = claim.url;
		else link.removeAttribute("href");
		link.textContent = claim
			? `Claim ${claim.provider} before ${new Date(claim.expiresAt).toUTCString()}`
			: "";
		return claim?.expiresAt ?? null;
	};
	link.addEventListener("click", (event) => {
		if (current()?.url !== link.getAttribute("href")) {
			event.preventDefault();
			paint();
		}
	});
	return paint;
}

function externalLinkSlot(slot: HTMLElement): HTMLAnchorElement;
function externalLinkSlot(slot: HTMLElement | null): HTMLAnchorElement | null;
function externalLinkSlot(slot: HTMLElement | null): HTMLAnchorElement | null {
	if (!slot) return null;
	const anchor = document.createElement("a");
	anchor.className = slot.className;
	Object.assign(anchor.dataset, slot.dataset);
	anchor.rel = "noopener";
	anchor.target = "_blank";
	anchor.hidden = true;
	anchor.textContent = slot.textContent;
	slot.replaceWith(anchor);
	return anchor;
}

function requiredElements(root: HTMLElement) {
	const get = <T extends Element>(selector: string) => {
		const element = root.querySelector<T>(selector);
		if (!element) throw new Error(`Examples UI is missing ${selector}`);
		return element;
	};
	return {
		stage: get<HTMLElement>("[data-stage]"),
		strip: get<HTMLElement>("[data-phase]"),
		exampleTitle: get<HTMLElement>("[data-example-title]"),
		hostTabs: get<HTMLElement>("[data-host-tabs]"),
		hostEmpty: get<HTMLElement>("[data-host-empty]"),
		emptyTitle: get<HTMLElement>("[data-empty-title]"),
		openPreview: externalLinkSlot(
			root.querySelector<HTMLElement>("[data-open-preview]"),
		),
		provisionPreview: get<HTMLElement>("[data-provision-preview]"),
		junctionNote: get<HTMLElement>("[data-junction-note]"),
		poolSourcePath: get<HTMLElement>("[data-pool-source-path]"),
		poolSource: get<HTMLElement>("[data-pool-source]"),
		shipSourcePath: get<HTMLElement>("[data-ship-source-path]"),
		shipSource: get<HTMLElement>("[data-ship-source]"),
		claimCodes: get<HTMLElement>("[data-claim-codes]"),
		claimUrl: externalLinkSlot(get<HTMLElement>("[data-claim-url]")),
		poolClaimNote: get<HTMLElement>("[data-pool-claim-note]"),
		poolClaimUrl: externalLinkSlot(get<HTMLElement>("[data-pool-claim-url]")),
		claimMissing: get<HTMLElement>("[data-claim-missing]"),
		stationId: get<HTMLElement>("[data-station-id]"),
		yardSelect: get<HTMLSelectElement>("[data-yard-select]"),
		demoPolicy: get<HTMLSelectElement>("[data-demo-policy]"),
		stationPolicy: get<HTMLElement>("[data-station-policy]"),
		stationPlanLine: get<HTMLElement>("[data-station-plan-line]"),
		deployStations: get<HTMLButtonElement>("[data-deploy-stations]"),
		deployStationsLabel: get<HTMLElement>("[data-deploy-stations] > *"),
		stationSelect: get<HTMLSelectElement>("[data-station-select]"),
		removeStation: get<HTMLButtonElement>("[data-remove-station]"),
		clearStations: get<HTMLButtonElement>("[data-clear-stations]"),
		appSelect: get<HTMLSelectElement>("[data-app-select]"),
		examplePolicy: get<HTMLElement>("[data-example-policy]"),
		examplePlanLine: get<HTMLElement>("[data-example-plan-line]"),
		termsFold: get<HTMLElement>("[data-terms-fold]"),
		termsSummary: get<HTMLElement>("[data-terms-summary]"),
		termsLead: get<HTMLElement>("[data-terms-lead]"),
		terms: get<HTMLElement>("[data-terms]"),
		deployApps: get<HTMLButtonElement>("[data-deploy-apps]"),
		deployAppsLabel: get<HTMLElement>("[data-deploy-apps] > *"),
		deployState: get<HTMLElement>("[data-deploy-state]"),
		terminal: get<HTMLElement>("[data-terminal]"),
		liveSelect: get<HTMLSelectElement>("[data-live-select]"),
		placement: get<HTMLElement>("[data-placement]"),
	};
}

export type {
	BrowserWitStationHost,
	BudgetPolicy,
	DeployedStation,
	StationRegistry,
};
