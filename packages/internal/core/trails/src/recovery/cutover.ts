import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	realpathSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { directory, fingerprint, publishOnce } from "./files.js";
import {
	assessMove,
	type MoveRequest,
	type rehearseMove,
	transferCost,
} from "./rehearsal.js";
import {
	encodeSnapshot,
	recoverFiles,
	type SnapshotObject,
} from "./snapshot.js";

export interface MoveChecks {
	readonly drain: (source: string) => Promise<number>;
	readonly capture: (source: string) => Promise<readonly SnapshotObject[]>;
	readonly verify: (directory: string) => Promise<boolean>;
	readonly readProbe: (
		target: string,
		percent: 1 | 10 | 100,
	) => Promise<boolean>;
	readonly afterActivation: () => Promise<boolean>;
	readonly now: () => number;
}

function measured(ms: number) {
	if (!Number.isSafeInteger(ms) || ms < 0)
		throw new Error("Cutover clock regressed or exceeded the safe range");
	return ms;
}

export function localMoveAuthority(
	location: string,
	sourceDirectory: string,
	destinationRoot: string,
) {
	const source = realpathSync(sourceDirectory);
	if (source !== sourceDirectory || dirname(source) === source)
		throw new Error("Use a canonical source below the filesystem root");
	const root = directory(location);
	const destinations = directory(destinationRoot);
	const paths = [root, source, destinations];
	if (
		paths.some((base, i) =>
			paths.some(
				(other, j) =>
					i !== j && (other === base || other.startsWith(`${base}${sep}`)),
			),
		)
	)
		throw new Error("Separate data and authority directories");
	publishOnce(
		join(root, "binding"),
		fingerprint(JSON.stringify([source, destinations])),
	);
	const active = join(root, "activation"),
		blocked = join(root, "reconciliation-required"),
		lock = join(root, "writer");
	function route() {
		if (existsSync(blocked))
			throw new Error("Reconcile destination writes before resuming");
		if (!existsSync(active)) return source;
		const path = readFileSync(active, "utf8");
		if (
			!/^restore-[a-zA-Z0-9]{6}$/.test(path) ||
			realpathSync(join(destinations, path)) !== join(destinations, path)
		)
			throw new Error("Verify the active target before resuming");
		return join(destinations, path);
	}
	async function exclusive<T>(run: () => Promise<T>) {
		const fd = openSync(lock, "wx", 0o600);
		try {
			return await run();
		} finally {
			closeSync(fd);
			unlinkSync(lock);
		}
	}
	function withWriter<T>(operation: (current: string) => Promise<T>) {
		return exclusive(() => operation(route()));
	}

	function confirmation(proof: Awaited<ReturnType<typeof rehearseMove>>) {
		return fingerprint(
			JSON.stringify([
				proof.digest,
				proof.transferBytes,
				proof.elapsedMs,
				proof.downtime.upperMs,
				root,
				source,
				destinations,
			]),
		);
	}
	async function cutover(
		input: MoveRequest,
		proof: Awaited<ReturnType<typeof rehearseMove>>,
		approved: string,
		checks: MoveChecks,
	) {
		const request = structuredClone(input);
		const plan = assessMove(request);
		if (
			confirmation(proof) !== approved ||
			proof.digest !== plan.digest ||
			proof.downtime.upperMs > request.freezeLimitMs ||
			proof.withinFreeze !== true ||
			proof.transferBytes !== plan.transferBytes ||
			plan.blockers.length
		)
			throw new Error("Approve and rehearse the exact application move");
		const started = measured(checks.now());
		let transferBytes = 0;
		let activated = false;
		let target: string | null = null;
		let frozenAt = started;
		let thawedAt = started;
		function report(status: "switched" | "returned" | "reconcile") {
			const recoveryMs = measured(checks.now() - started);
			const downtimeMs = measured(thawedAt - frozenAt);
			const price = transferCost(request, transferBytes, recoveryMs);
			return {
				status,
				digest: approved,
				target,
				transferBytes,
				downtimeMs,
				recoveryMs,
				price,
				withinLimits:
					price.total !== null &&
					price.total <= request.budgetMicros &&
					downtimeMs <= request.freezeLimitMs &&
					recoveryMs <= request.overlapMs,
				sourceRetained: true,
			};
		}
		const ready = await exclusive(async () => {
			if (route() !== source || existsSync(active))
				throw new Error("Check the active destination before another cutover");
			frozenAt = measured(checks.now());
			try {
				if ((await checks.drain(source)) !== 0) return false;
				const objects = await checks.capture(source);
				const size = objects.reduce((sum, item) => sum + item.bytes.length, 0);
				const estimate = transferCost(request, size, request.overlapMs);
				if (
					size > request.capacityBytes ||
					estimate.total === null ||
					estimate.total > request.budgetMicros
				)
					return false;
				const checksum = fingerprint(encodeSnapshot(objects));
				transferBytes = size;
				target = await recoverFiles(destinations, objects, checks.verify);
				const restored = await checks.capture(target);
				if (fingerprint(encodeSnapshot(restored)) !== checksum) return false;
				for (const pct of [1, 10, 100] as const) {
					if ((await checks.readProbe(target, pct)) !== true) return false;
				}
				const beforeSwitch = measured(checks.now());
				if (
					measured(beforeSwitch - frozenAt) + request.dnsTtlMs >
						request.freezeLimitMs ||
					measured(beforeSwitch - started) > request.overlapMs
				)
					return false;
				publishOnce(active, basename(target));
				activated = true;
				return true;
			} catch {
				if (existsSync(active)) {
					publishOnce(blocked, approved);
					activated = true;
				}
				return false;
			} finally {
				thawedAt = measured(checks.now());
			}
		});
		if (!ready) {
			if (
				!activated &&
				(await checks.verify(source).catch(() => false)) === true
			)
				return report("returned");
			publishOnce(blocked, approved);
			return report("reconcile");
		}
		const healthy = await Promise.resolve()
			.then(() => checks.afterActivation())
			.catch(() => false);
		if (healthy === true) return report("switched");
		publishOnce(blocked, approved);
		return report("reconcile");
	}
	return { route, withWriter, confirmation, cutover };
}
