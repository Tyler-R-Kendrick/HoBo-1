import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	evaluateUpgradeDryRun,
	type UpgradeDryRunRequest,
} from "../upgrade-preflight.js";
import {
	directory,
	fingerprint,
	publishOnce,
	type RecoveryLease,
} from "./files.js";

export interface ControllerObservation {
	readonly version: string;
	readonly schema: string;
	readonly connected: boolean;
	readonly automation: "running" | "stopped" | "unknown";
	readonly schedules: "running" | "stopped" | "unknown";
}

export interface ControllerInstaller {
	readonly lease: RecoveryLease;
	observe(): Promise<ControllerObservation>;
	migrateOnce(digest: string, from: string, to: string): Promise<void>;
	switchOnce(
		digest: string,
		from: string,
		to: string,
		artifact: string,
	): Promise<void>;
}

export interface ControllerUpdate {
	readonly request: UpgradeDryRunRequest;
	readonly fromSchema: string;
	readonly toSchema: string;
	readonly artifact: string;
	readonly oldControllerReadsTarget: boolean;
}

export function controllerUpdateDigest(input: ControllerUpdate) {
	const report = evaluateUpgradeDryRun(input.request);
	return fingerprint(
		JSON.stringify([
			report.digest,
			input.fromSchema,
			input.toSchema,
			input.artifact,
			input.oldControllerReadsTarget,
		]),
	);
}

export async function reconcileController(
	root: string,
	input: ControllerUpdate,
	approved: string,
	port: ControllerInstaller,
	intent: "update" | "rollback" = "update",
) {
	const request = structuredClone(input);
	return port.lease(join(directory(root), "controller.lease.sqlite"), () =>
		resume(root, request, approved, port, intent),
	);
}

async function resume(
	root: string,
	input: ControllerUpdate,
	approved: string,
	port: ControllerInstaller,
	intent: "update" | "rollback",
) {
	const dry = evaluateUpgradeDryRun(input.request);
	const {
		currentVersion,
		targetVersion,
		contractCompatibility,
		deploymentMode,
		backupPrerequisite,
	} = dry.compatibility;
	const { immutableSetRef, snapshotRef, state } = dry.rollbackEvidence;
	const { fromSchema, toSchema, artifact, oldControllerReadsTarget } = input;
	if (
		!approved ||
		approved !== controllerUpdateDigest(input) ||
		!input.request.id ||
		!currentVersion ||
		!targetVersion ||
		currentVersion === targetVersion ||
		!fromSchema ||
		!toSchema ||
		!artifact ||
		!immutableSetRef ||
		artifact === immutableSetRef ||
		dry.status !== "passed" ||
		dry.unsupportedPath ||
		contractCompatibility !== "supported" ||
		(deploymentMode !== "self-host-yard" &&
			deploymentMode !== "hosted-control-plane") ||
		(state !== "available" && state !== "recoverable") ||
		(fromSchema !== toSchema &&
			(!snapshotRef || backupPrerequisite !== "required-and-satisfied")) ||
		(intent !== "update" && intent !== "rollback")
	)
		throw new Error(
			"Re-run compatibility, backup and controller artifact review before switching",
		);
	const folder = directory(join(root, fingerprint(input.request.id)));
	const record = JSON.stringify({
		approved,
		currentVersion,
		targetVersion,
		fromSchema,
		toSchema,
		artifact,
		immutableSetRef,
		snapshotRef,
	});
	const done = (step: string) => existsSync(join(folder, step));
	const mark = (step: string) => publishOnce(join(folder, step), record);
	mark("approved");
	let live = await port.observe();
	const result = (step: string, nextAction: string) => ({
		step,
		nextAction,
		controller: live.version,
		schema: live.schema,
		rollbackArtifact: immutableSetRef,
		workload: "unchanged",
		data: "never restored by this operation",
		automation: live.connected ? live.automation : "unknown",
		schedules: live.connected ? live.schedules : "unknown",
	});
	const restore = () =>
		result(
			"restore-required",
			"Validate a compatible snapshot restore in isolation before reconnecting the controller.",
		);
	if (intent === "rollback") {
		if (
			live.schema !== fromSchema &&
			!(live.schema === toSchema && oldControllerReadsTarget === true)
		)
			return restore();
		if (live.version !== currentVersion && live.version !== targetVersion)
			return result("blocked", "Reconcile the installed controller version.");
		if (live.version === targetVersion) {
			mark("rollback-requested");
			await port.switchOnce(
				`${approved}/rollback`,
				targetVersion,
				currentVersion,
				immutableSetRef,
			);
			live = await port.observe();
		}
		if (live.version !== currentVersion)
			return result(
				"rollback-requested",
				"Reconnect to verify the prior controller.",
			);
		mark("rolled-back");
		return result(
			"rolled-back",
			"Verify automation and schedules before resuming work.",
		);
	}
	if (done("rollback-requested") || done("rolled-back"))
		return result(
			"rollback-requested",
			"Finish the prior rollback and obtain a new update approval.",
		);
	if (live.version !== currentVersion && live.version !== targetVersion)
		return result(
			"blocked",
			"Review the installed controller and create a fresh plan.",
		);
	if (live.schema !== toSchema) {
		if (
			live.version !== currentVersion ||
			live.schema !== fromSchema ||
			done("schema-ready") ||
			!mark("migration-started")
		)
			return restore();
		await port.migrateOnce(approved, fromSchema, toSchema);
		live = await port.observe();
		if (live.schema !== toSchema || live.version !== currentVersion)
			return restore();
	}
	mark("schema-ready");
	if (live.version !== targetVersion) {
		if (done("switched"))
			return result(
				"blocked",
				"Review controller drift and request a fresh approval.",
			);
		mark("switch-requested");
		await port.switchOnce(approved, currentVersion, targetVersion, artifact);
		live = await port.observe();
		if (live.schema !== toSchema) return restore();
		if (live.version !== targetVersion)
			return result(
				"switch-requested",
				"Reconcile the switch using the original operation key.",
			);
	}
	mark("switched");
	if (
		!live.connected ||
		live.automation !== "running" ||
		live.schedules !== "running"
	)
		return result("switched", "Reconnect and verify automation and schedules.");
	mark("verified");
	return result(
		"verified",
		"Monitor the controller and independently verify workload health.",
	);
}
