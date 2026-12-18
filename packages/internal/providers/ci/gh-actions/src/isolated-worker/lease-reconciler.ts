import { create } from "@bufbuild/protobuf";
import { ACTIVE_STATES, JobSchema, type Lease } from "@hobo/ci-core";
import type { GithubTransport } from "../github.js";
import type { HostedRelayStore } from "../hosted-relay.js";
import { leaseIdFromBoxRunnerName } from "../job-runner-custody.js";
import { containerPastHardTimeout } from "./container-timeout.js";
import {
	mergeDrainInFlightCount,
	workerOfferKey,
	workerOfferKeys,
} from "./daemon-shutdown.js";
import type { DockerContainer, DockerDriver } from "./docker-driver.js";
import {
	leaseHasLiveContainer,
	resolveGithubLeaseFate,
} from "./github-lease-terminal.js";
import {
	type OrphanJobCandidate,
	orphanJobCandidateForLease,
} from "./orphan-jobs.js";
import { effectiveIsolatedTimeoutMs } from "./workflow-job-timeout.js";

export type WorkerLeaseReconciliationStore = Pick<
	HostedRelayStore,
	"activeLeases" | "configuration" | "get" | "abortIsolatedAndRequeue"
>;

export type WorkerLeaseReconciliationEvent =
	| "hobo_ci_container_orphan_removed"
	| "hobo_ci_container_orphan_remove_failed"
	| "hobo_ci_container_timeout_enforced"
	| "hobo_ci_lease_github_terminal_dropped"
	| "hobo_ci_lease_orphan_released"
	| "hobo_ci_lease_reconciliation_failed"
	| "hobo_ci_memory_without_containers";

// public-contract: caps redeploy stall when reservations outlive GitHub or launch.
export const DEFAULT_NO_CONTAINER_DRAIN_MAX_MS = 30_000;

export type WorkerLeaseReconciliationLog = (
	event: WorkerLeaseReconciliationEvent,
	fields: Readonly<Record<string, string | number | boolean>>,
) => void;

export type WorkerLeaseReconciliationResult = Readonly<{
	inventoryKnown: boolean;
	liveLeaseIds: ReadonlySet<string>;
	drainJobInFlight: number;
	inUseMemoryMb: number;
}>;

function requeueJob(lease: Lease) {
	return create(JobSchema, {
		id: lease.jobId,
		runId: lease.originalRunId,
		runAttempt: lease.runAttempt,
		repositoryId: lease.repositoryId,
		installationId: lease.installationId,
		repository: lease.repository,
		name: lease.jobName,
		memoryClass: lease.memoryClass,
		memoryMb: lease.memoryMb,
		labels: ["hobo"],
		action: "queued",
		isolatedRequired: true,
	});
}

function hasUnregisteredCreateIdentity(lease: Lease): boolean {
	return (
		lease.provider === "hobo-box-worker" &&
		!lease.pipelineId &&
		!!lease.sandboxName &&
		lease.sandboxName === `hobo-${lease.id}` &&
		lease.runnerName === `hobo-${lease.id}` &&
		lease.hostRunId === 0 &&
		lease.runnerId === 0 &&
		lease.actualJobId === 0 &&
		!lease.usageCompletedAt
	);
}

export function isUnregisteredUncertainCreate(lease: Lease): boolean {
	return (
		lease.state === "uncertain" &&
		(lease.sandboxStage === "creating" || lease.sandboxStage === "created") &&
		hasUnregisteredCreateIdentity(lease)
	);
}

export function isUnregisteredDispatchingCreate(lease: Lease): boolean {
	return (
		lease.state === "dispatching" &&
		lease.sandboxStage === "creating" &&
		!lease.sandboxSessionId &&
		hasUnregisteredCreateIdentity(lease)
	);
}

export function hasIsolatedStopIntent(lease: Lease): boolean {
	return (
		lease.provider === "hobo-box-worker" &&
		!lease.pipelineId &&
		!!lease.sandboxName &&
		!!lease.sandboxSessionId &&
		(lease.sandboxStage === "stopping" ||
			lease.sandboxStage === "stopped" ||
			!!lease.usageCompletedAt)
	);
}

export function leaseHoldDuringWorkerDrain(lease: Lease): boolean {
	if (["running", "dispatched", "claiming"].includes(lease.state)) return true;
	if (
		lease.state === "reserved" &&
		(lease.sandboxSessionId !== "" ||
			lease.actualJobId > 0 ||
			lease.runnerId > 0)
	)
		return true;
	return false;
}

export function createWorkerLeaseReconciler(options: {
	store: WorkerLeaseReconciliationStore;
	docker: Pick<DockerDriver, "list" | "stop" | "remove">;
	workerAccountId: string;
	workerMemoryMb: number;
	orphanGraceMs?: number;
	now?: () => number;
	log?: WorkerLeaseReconciliationLog;
	settleExited?: (lease: Lease) => Promise<void>;
	afterRelease?: (lease: Lease) => Promise<void>;
	onOrphanJob?: (candidate: OrphanJobCandidate) => void;
	protectedContainerNames?: () => ReadonlySet<string>;
	protectedLeaseIds?: () => ReadonlySet<string>;
	github?: GithubTransport;
	cancelStaleGithubLease?: (lease: Lease, reason: string) => Promise<boolean>;
	noContainerDrainMaxMs?: number;
	containerCustody?: (input: {
		container: DockerContainer;
		leaseId?: string;
	}) => Promise<boolean>;
}) {
	const now = options.now ?? Date.now;
	const orphanGraceMs = options.orphanGraceMs ?? 2 * 60_000;
	if (!Number.isInteger(orphanGraceMs) || orphanGraceMs < 0)
		throw new Error("invalid orphan grace");

	const orphanRemovalsInFlight = new Set<string>();
	const noContainerDrainMaxMs =
		options.noContainerDrainMaxMs ?? DEFAULT_NO_CONTAINER_DRAIN_MAX_MS;
	if (!Number.isInteger(noContainerDrainMaxMs) || noContainerDrainMaxMs < 1_000)
		throw new Error("invalid no-container drain cap");

	async function releaseStaleLeaseWithoutContainer(
		lease: Lease,
		reason: string,
		reconcileOptions: { draining?: boolean; drainStartedAtMs?: number },
	): Promise<boolean> {
		if (options.cancelStaleGithubLease) {
			const dropped = await options.cancelStaleGithubLease(lease, reason);
			if (dropped) {
				options.log?.("hobo_ci_lease_github_terminal_dropped", {
					leaseId: lease.id,
					jobId: lease.jobId,
					runId: lease.originalRunId,
					reason,
					draining: reconcileOptions.draining === true,
				});
			}
			return dropped;
		}
		if (reconcileOptions.draining && leaseHoldDuringWorkerDrain(lease))
			return false;
		await options.store.abortIsolatedAndRequeue(
			lease.id,
			requeueJob(lease),
			new Date(now()).toISOString(),
		);
		options.log?.("hobo_ci_lease_orphan_released", {
			leaseId: lease.id,
			jobId: lease.jobId,
			runId: lease.originalRunId,
			state: lease.state,
			reason,
			ageMs: 0,
			memoryMb: lease.memoryMb >= 512 ? lease.memoryMb : options.workerMemoryMb,
		});
		return true;
	}

	async function maybeDropLeaseWithoutLiveContainer(
		lease: Lease,
		container: DockerContainer | undefined,
		reconcileOptions: { draining?: boolean; drainStartedAtMs?: number },
	): Promise<boolean> {
		if (leaseHasLiveContainer(container)) return false;
		if (options.github) {
			const fate = await resolveGithubLeaseFate(options.github, lease);
			if (fate.kind === "terminal") {
				return releaseStaleLeaseWithoutContainer(
					lease,
					fate.reason,
					reconcileOptions,
				);
			}
		}
		if (!reconcileOptions.draining) return false;
		const drainStartedAtMs = reconcileOptions.drainStartedAtMs;
		if (drainStartedAtMs === undefined) return false;
		const drainAgeMs = Math.max(0, now() - drainStartedAtMs);
		if (drainAgeMs < noContainerDrainMaxMs) return false;
		return releaseStaleLeaseWithoutContainer(
			lease,
			"drain-no-container-cap",
			reconcileOptions,
		);
	}

	function orphanContainerKey(container: DockerContainer): string {
		return container.containerId || container.name;
	}

	function reservedMemoryMb(owned: readonly Lease[]): number {
		return owned
			.filter((lease) => lease.state !== "reserved" || lease.sandboxName !== "")
			.reduce(
				(total, lease) =>
					total +
					(lease.memoryMb >= 512 ? lease.memoryMb : options.workerMemoryMb),
				0,
			);
	}

	async function reconcile(
		reconcileOptions: { draining?: boolean; drainStartedAtMs?: number } = {},
	): Promise<WorkerLeaseReconciliationResult> {
		const leases = await options.store.activeLeases();
		const configuration = (await options.store.configuration())?.configuration;
		const workerOffers = workerOfferKeys(
			configuration,
			options.workerAccountId,
		);
		const owned = leases.filter(
			(lease) =>
				lease.provider === "hobo-box-worker" &&
				workerOffers.has(workerOfferKey(lease.accountId, lease.offerId)),
		);
		let containers: readonly DockerContainer[];
		try {
			if (!options.docker.list)
				throw new Error("docker container listing unavailable");
			containers = await options.docker.list("hobo.ci/isolated=1");
		} catch (error) {
			options.log?.("hobo_ci_lease_reconciliation_failed", {
				message: error instanceof Error ? error.message : "unknown",
			});
			return {
				inventoryKnown: false,
				liveLeaseIds: new Set(owned.map((lease) => lease.id)),
				drainJobInFlight: owned.length,
				inUseMemoryMb: reservedMemoryMb(owned),
			};
		}
		const containerFor = (lease: Lease) => {
			const expectedName = lease.sandboxName || `hobo-${lease.id}`;
			return containers.find(
				(candidate) =>
					candidate.name === expectedName ||
					(!!lease.sandboxSessionId &&
						candidate.containerId === lease.sandboxSessionId),
			);
		};
		const detectedAtMs = now();
		const sweptLeaseIds = new Set<string>();
		for (const lease of owned) {
			if (lease.actualJobId === 0 || lease.runnerName !== `hobo-${lease.id}`)
				continue;
			const container = containerFor(lease);
			if (container && container.state !== "dead") continue;
			const orphan = orphanJobCandidateForLease(lease, detectedAtMs);
			if (orphan) {
				sweptLeaseIds.add(lease.id);
				options.onOrphanJob?.(orphan);
			}
		}
		const launching = owned.filter(
			(lease) => lease.state !== "reserved" || lease.sandboxName !== "",
		);
		const journalInUseMb = reservedMemoryMb(owned);
		if (containers.length === 0 && journalInUseMb > 0)
			options.log?.("hobo_ci_memory_without_containers", {
				inUseMb: journalInUseMb,
				activeLeaseCount: launching.length,
			});
		const liveLeaseIds = new Set<string>();
		const drainJobLeaseIds = new Set<string>();
		const protectedLeaseIds =
			options.protectedLeaseIds?.() ?? new Set<string>();
		for (const lease of owned) {
			const container = containerFor(lease);
			if (protectedLeaseIds.has(lease.id)) {
				liveLeaseIds.add(lease.id);
				continue;
			}
			if (
				await maybeDropLeaseWithoutLiveContainer(
					lease,
					container,
					reconcileOptions,
				)
			)
				continue;
			if (lease.state === "reserved") {
				if (leaseHasLiveContainer(container)) liveLeaseIds.add(lease.id);
				else if (!reconcileOptions.draining) liveLeaseIds.add(lease.id);
				if (leaseHasLiveContainer(container) || !reconcileOptions.draining)
					continue;
			}
			const createdMs = Date.parse(lease.createdAt);
			const dispatchingMs = Date.parse(lease.dispatchingAt);
			const ageBaseMs =
				["dispatching", "dispatched", "claiming"].includes(lease.state) &&
				Number.isFinite(dispatchingMs)
					? dispatchingMs
					: createdMs;
			const ageMs = Number.isFinite(ageBaseMs)
				? Math.max(0, now() - ageBaseMs)
				: 0;
			if (hasIsolatedStopIntent(lease)) {
				if (!options.settleExited) {
					liveLeaseIds.add(lease.id);
					continue;
				}
				const matches = containers.filter(
					(candidate) =>
						candidate.name === lease.sandboxName ||
						candidate.containerId === lease.sandboxSessionId,
				);
				if (
					matches.length > 1 ||
					(matches.length === 1 &&
						(matches[0]?.name !== lease.sandboxName ||
							matches[0]?.containerId !== lease.sandboxSessionId))
				) {
					liveLeaseIds.add(lease.id);
					continue;
				}
				try {
					await options.settleExited(lease);
				} catch (error) {
					options.log?.("hobo_ci_lease_reconciliation_failed", {
						leaseId: lease.id,
						message: error instanceof Error ? error.message : "unknown",
					});
				}
				const current = await options.store.get(lease.id);
				if (current && ACTIVE_STATES.has(current.state))
					liveLeaseIds.add(lease.id);
				continue;
			}
			if (
				isUnregisteredUncertainCreate(lease) ||
				isUnregisteredDispatchingCreate(lease)
			) {
				const startupMinutes =
					configuration?.accounts.find(
						(account) => account.id === lease.accountId,
					)?.startupMinutes ?? 0;
				const createGraceMs = Math.max(orphanGraceMs, startupMinutes * 60_000);
				if (lease.state === "dispatching" && ageMs < createGraceMs) {
					liveLeaseIds.add(lease.id);
					continue;
				}
				const matches = containers.filter(
					(candidate) => candidate.name === lease.sandboxName,
				);
				if (matches.length === 0 && !lease.sandboxSessionId) {
					liveLeaseIds.add(lease.id);
					continue;
				}
				if (matches.length > 0) {
					const match = matches[0];
					if (
						matches.length !== 1 ||
						!match?.containerId ||
						(lease.sandboxSessionId &&
							lease.sandboxSessionId !== match.containerId)
					) {
						liveLeaseIds.add(lease.id);
						continue;
					}
					if (!options.settleExited) {
						liveLeaseIds.add(lease.id);
						continue;
					}
					try {
						await options.settleExited(lease);
					} catch (error) {
						options.log?.("hobo_ci_lease_reconciliation_failed", {
							leaseId: lease.id,
							message: error instanceof Error ? error.message : "unknown",
						});
					}
					const current = await options.store.get(lease.id);
					if (current && ACTIVE_STATES.has(current.state))
						liveLeaseIds.add(lease.id);
					continue;
				}
			}
			if (
				["dispatching", "uncertain"].includes(lease.state) &&
				["creating", "created"].includes(lease.sandboxStage)
			) {
				liveLeaseIds.add(lease.id);
				continue;
			}
			let reason: string;
			if (container?.state === "exited" || container?.state === "dead") {
				reason = `container-${container.state}`;
				try {
					await options.settleExited?.(lease);
				} catch (error) {
					options.log?.("hobo_ci_lease_reconciliation_failed", {
						leaseId: lease.id,
						message: error instanceof Error ? error.message : "unknown",
					});
					continue;
				}
			} else if (container) {
				const budgetMs = effectiveIsolatedTimeoutMs(
					lease.reservedMinutes,
					lease.jobName,
				);
				const enforcedTimeoutMs = Math.max(container.timeoutMs ?? 0, budgetMs);
				if (
					container.state === "running" &&
					container.createdAtMs !== undefined &&
					enforcedTimeoutMs > 0 &&
					containerPastHardTimeout(
						container.createdAtMs,
						enforcedTimeoutMs,
						now(),
					)
				) {
					try {
						await options.docker.stop(container.name, container.containerId);
						await options.docker.remove(container.name, container.containerId);
						options.log?.("hobo_ci_container_timeout_enforced", {
							leaseId: lease.id,
							jobId: lease.jobId,
							name: container.name,
							timeoutMs: enforcedTimeoutMs,
							declaredTimeoutMs: container.timeoutMs ?? 0,
						});
					} catch (error) {
						options.log?.("hobo_ci_lease_reconciliation_failed", {
							leaseId: lease.id,
							message: error instanceof Error ? error.message : "unknown",
						});
						liveLeaseIds.add(lease.id);
						continue;
					}
					try {
						await options.settleExited?.(lease);
					} catch (error) {
						options.log?.("hobo_ci_lease_reconciliation_failed", {
							leaseId: lease.id,
							message: error instanceof Error ? error.message : "unknown",
						});
					}
					const current = await options.store.get(lease.id);
					if (current && ACTIVE_STATES.has(current.state))
						liveLeaseIds.add(lease.id);
					continue;
				}
				liveLeaseIds.add(lease.id);
				continue;
			} else {
				reason = "container-missing";
				if (reconcileOptions.draining && leaseHoldDuringWorkerDrain(lease)) {
					liveLeaseIds.add(lease.id);
					continue;
				}
				if (!reconcileOptions.draining && ageMs < orphanGraceMs) continue;
				await options.store.abortIsolatedAndRequeue(
					lease.id,
					requeueJob(lease),
					new Date(now()).toISOString(),
				);
			}
			const current = await options.store.get(lease.id);
			if (current && ACTIVE_STATES.has(current.state)) continue;
			if (reason === "container-missing" && !reconcileOptions.draining)
				await options.afterRelease?.(lease);
			const orphan =
				reason !== "container-exited" && lease.runnerName === `hobo-${lease.id}`
					? orphanJobCandidateForLease(lease, now())
					: undefined;
			if (orphan && !sweptLeaseIds.has(lease.id)) options.onOrphanJob?.(orphan);
			options.log?.("hobo_ci_lease_orphan_released", {
				leaseId: lease.id,
				jobId: lease.jobId,
				runId: lease.originalRunId,
				state: lease.state,
				reason,
				ageMs,
				memoryMb:
					lease.memoryMb >= 512 ? lease.memoryMb : options.workerMemoryMb,
			});
		}
		const leasedNames = new Set<string>();
		for (const lease of leases) {
			if (lease.sandboxName) leasedNames.add(lease.sandboxName);
			if (lease.runnerName) leasedNames.add(lease.runnerName);
			leasedNames.add(lease.sandboxName || `hobo-${lease.id}`);
		}
		const leasedContainerIds = new Set(
			leases
				.map((lease) => lease.sandboxSessionId)
				.filter((containerId) => containerId !== ""),
		);
		const protectedNames =
			options.protectedContainerNames?.() ?? new Set<string>();
		for (const container of containers) {
			if (
				leasedNames.has(container.name) ||
				leasedContainerIds.has(container.containerId) ||
				protectedNames.has(container.name)
			)
				continue;
			if (container.state === "running" || container.state === "removing") {
				if (container.state === "removing") continue;
				if (reconcileOptions.draining) continue;
				if (container.createdAtMs === undefined) continue;
				const removalKey = orphanContainerKey(container);
				if (orphanRemovalsInFlight.has(removalKey)) continue;
				const leaseId = leaseIdFromBoxRunnerName(container.name);
				if (options.containerCustody) {
					const custodyInput =
						leaseId === undefined ? { container } : { container, leaseId };
					if (await options.containerCustody(custodyInput)) continue;
				} else if (!leaseId) {
					continue;
				}
				const ageMs = Math.max(0, now() - container.createdAtMs);
				if (ageMs < orphanGraceMs) continue;
				orphanRemovalsInFlight.add(removalKey);
				try {
					if (options.docker.stop)
						await options.docker.stop(container.name, container.containerId);
					await options.docker.remove(container.name, container.containerId);
					orphanRemovalsInFlight.delete(removalKey);
					options.log?.("hobo_ci_container_orphan_removed", {
						name: container.name,
						containerId: container.containerId,
						state: container.state,
						running: true,
						ageMs,
					});
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					if (!/already in progress/i.test(message))
						orphanRemovalsInFlight.delete(removalKey);
					options.log?.("hobo_ci_container_orphan_remove_failed", {
						name: container.name,
						containerId: container.containerId,
						message,
					});
				}
				continue;
			}
			const staleKey = orphanContainerKey(container);
			if (orphanRemovalsInFlight.has(staleKey)) continue;
			orphanRemovalsInFlight.add(staleKey);
			try {
				await options.docker.remove(container.name, container.containerId);
				orphanRemovalsInFlight.delete(staleKey);
				const event = "hobo_ci_container_orphan_removed";
				if (container.timeoutMs !== undefined) {
					options.log?.(event, {
						name: container.name,
						containerId: container.containerId,
						state: container.state,
						timeoutMs: container.timeoutMs,
					});
				} else {
					options.log?.(event, {
						name: container.name,
						containerId: container.containerId,
						state: container.state,
					});
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!/already in progress/i.test(message))
					orphanRemovalsInFlight.delete(staleKey);
				options.log?.("hobo_ci_container_orphan_remove_failed", {
					name: container.name,
					containerId: container.containerId,
					message,
				});
			}
		}
		for (const lease of owned) {
			if (!liveLeaseIds.has(lease.id)) continue;
			const container = containerFor(lease);
			if (protectedLeaseIds.has(lease.id) || leaseHasLiveContainer(container))
				drainJobLeaseIds.add(lease.id);
		}
		const runningWorkerContainers = containers.filter(
			(container) =>
				container.state === "running" &&
				(container.name.startsWith("hobo-") ||
					container.name.startsWith("hobo-warm-")),
		).length;
		return {
			inventoryKnown: true,
			liveLeaseIds,
			drainJobInFlight: mergeDrainInFlightCount(
				drainJobLeaseIds.size,
				runningWorkerContainers,
			),
			inUseMemoryMb: journalInUseMb,
		};
	}

	return { reconcile };
}

export type WorkerLeaseReconciler = ReturnType<
	typeof createWorkerLeaseReconciler
>;
