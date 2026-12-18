import { randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { Fault, type Observation, revisionPattern } from "./observe.mts";
export type Mode = "probe" | "repair" | "deploy";
export type Result = {
	status: "blocked" | "ready" | "repaired" | "deployed" | "uncertain";
	code: string;
	session: boolean;
	missing: readonly string[];
	invalid: readonly string[];
};
export type Phase =
	| "checking"
	| "unavailable"
	| "waiting"
	| "repairing"
	| "review"
	| "deploying"
	| "verifying"
	| "ready"
	| "reconcile";
export type View = {
	phase: Phase;
	revision: string;
	remote?: Observation;
	code: string;
	session: boolean;
	pending: string[];
	checks: number;
	next: number;
	attempt: string;
	deployed: boolean;
};
export type Journal = ReturnType<typeof journal>;
export function journal(path: string) {
	const read = () => {
		try {
			const value = readFileSync(path, "utf8");
			return value || "incomplete";
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return "";
			throw new Fault("JOURNAL_UNAVAILABLE");
		}
	};
	return {
		read,
		start(mode: Mode, rev: string) {
			const fd = openSync(path, "wx", 0o600);
			try {
				writeFileSync(fd, mode + " " + rev);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		},
		finish(rev: string) {
			if (read() !== "deploy " + rev) throw new Fault("JOURNAL_CHANGED");
			const temp = path + "." + randomUUID();
			const fd = openSync(temp, "wx", 0o600);
			try {
				writeFileSync(fd, "deployed " + rev);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			renameSync(temp, path);
		},
		remove(mode: Mode, rev: string) {
			if (read() !== mode + " " + rev) throw new Fault("JOURNAL_CHANGED");
			unlinkSync(path);
		},
	};
}
export function recovery(options: {
	revision: string;
	inspect: (signal: AbortSignal) => Promise<Observation>;
	run: (
		mode: Mode,
		signal: AbortSignal,
		beforeMutation: () => void,
	) => Promise<Result>;
	log: Journal;
	now?: () => number;
}) {
	const { revision, log } = options;
	if (!revisionPattern.test(revision)) throw new Fault("CHECKOUT_INVALID");
	const now = options.now ?? Date.now;
	let view: View = {
		phase: "checking",
		revision,
		session: false,
		code: "CHECKING",
		pending: [],
		checks: 0,
		next: 0,
		attempt: "",
		deployed: false,
	};
	let active: Promise<void> | undefined;
	let retry = 0;
	let paused = false;
	const controller = new AbortController();
	const signal = controller.signal;
	function update(change: Partial<View>) {
		view = { ...view, ...change };
	}
	function wait(phase: Phase, code: string) {
		const delay =
			phase === "unavailable"
				? Math.min(120000, 3000 * 2 ** Math.min(6, retry++))
				: phase === "verifying"
					? 15000
					: 60000;
		if (phase !== "unavailable") retry = 0;
		update({ phase, code, next: now() + delay });
	}
	async function cycle() {
		const before = view.phase;
		update({
			checks: view.checks + 1,
			next: 0,
			attempt: randomUUID(),
			phase: "checking",
		});
		let mutation: Mode | undefined;
		function execute(mode: Mode) {
			return options.run(mode, signal, () => {
				signal.throwIfAborted();
				if (mode === "probe" || (mutation && mode !== mutation))
					throw new Fault("GUARD_INVALID");
				if (!mutation) {
					log.start(mode, revision);
					mutation = mode;
				}
			});
		}
		function clear(mode: Mode) {
			if (mutation === mode) {
				log.remove(mode, revision);
				mutation = undefined;
			}
		}

		try {
			const remote = await options.inspect(signal);
			signal.throwIfAborted();
			update({ remote, pending: [...remote.missing, ...remote.invalid] });
			const prior = log.read();
			if (prior && prior !== "deployed " + revision)
				return wait("reconcile", "RECONCILE_RECEIPT");
			if (prior || view.deployed) {
				update({ deployed: true });
				if (remote.ready && remote.commit === revision)
					return wait("ready", "RELEASE_CONFIRMED");
				return wait("verifying", "CONFIRMING_RELEASE");
			}
			if (remote.ready && remote.commit === revision)
				return wait("ready", "RELAY_READY");
			const probe = await execute("probe");
			signal.throwIfAborted();
			update({ session: probe.session, code: probe.code });
			if (paused) return wait("waiting", "HOBO_OWNER_CONSENT_DECLINED");
			if (!probe.session) return wait("waiting", probe.code);
			if (probe.status === "uncertain") return wait("reconcile", probe.code);
			if (probe.missing.length || probe.invalid.length)
				update({ pending: [...probe.missing, ...probe.invalid] });
			if (probe.status !== "ready") {
				if (
					![
						"HOBO_CI_SECRET_STORE_NOT_CONNECTED",
						"HOBO_CI_RELAY_CONFIG_INCOMPLETE",
						"HOBO_CI_RELAY_REPAIR_AVAILABLE",
					].includes(probe.code)
				)
					return wait("waiting", probe.code);
				update({ phase: "repairing" });

				const change = await execute("repair");
				signal.throwIfAborted();
				if (
					change.status === "uncertain" ||
					change.code === "HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED"
				)
					return wait("reconcile", change.code);
				clear("repair");
				if (change.code === "HOBO_OWNER_CONSENT_DECLINED") paused = true;
				if (change.status === "blocked") return wait("waiting", change.code);
				const proof = await execute("probe");
				if (
					proof.status !== "ready" ||
					!proof.session ||
					proof.invalid.length ||
					proof.missing.length
				)
					return wait("waiting", proof.code);
			} else if (probe.invalid.length || probe.missing.length)
				return wait("waiting", "RELAY_CONFLICT");
			signal.throwIfAborted();
			update({ phase: "review" });

			const result = await execute("deploy");
			if (result.status === "blocked") {
				if (mutation) return wait("reconcile", "RECONCILE_RECEIPT");
				clear("deploy");
				if (result.code === "HOBO_OWNER_CONSENT_DECLINED") paused = true;
				return wait("waiting", result.code);
			}
			if (result.status !== "deployed") return wait("reconcile", result.code);
			log.finish(revision);
			mutation = undefined;
			update({ phase: "verifying", deployed: true });
			const after = await options.inspect(signal);
			update({ remote: after, pending: [...after.missing, ...after.invalid] });
			if (after.ready && after.commit === revision)
				return wait("ready", "RELEASE_CONFIRMED");
			return wait("verifying", "CONFIRMING_RELEASE");
		} catch (error) {
			if (mutation && !view.deployed)
				return wait("reconcile", "RECONCILE_RECEIPT");
			if (before === "reconcile") return wait("reconcile", "RECONCILE_RECEIPT");
			wait(
				"unavailable",
				error instanceof Fault ? error.code : "RELAY_UNAVAILABLE",
			);
		}
	}
	return {
		view: () => structuredClone(view),
		close: () => controller.abort(),
		progress: (phase: "review" | "deploying" | "repairing") =>
			update({ phase }),
		check(force = false) {
			if (active) return active;
			if (signal.aborted || (!force && now() < view.next))
				return Promise.resolve();
			if (force) paused = false;
			active = cycle().finally(() => {
				active = undefined;
			});
			return active;
		},
	};
}
