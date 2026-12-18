import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REAP_MS = 5_000;

export function standInPreamble(dir: string): string[] {
	const pids = JSON.stringify(join(dir, "pids"));
	return [
		"{",
		"  const fs = require('node:fs');",
		`  fs.mkdirSync(${pids}, { recursive: true });`,
		`  fs.writeFileSync(require('node:path').join(${pids}, String(process.pid)), '');`,
		"  const parent = process.ppid;",
		"  setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 200).unref();",
		"}",
	];
}

function recordedPids(dir: string): number[] {
	try {
		return readdirSync(join(dir, "pids"))
			.map(Number)
			.filter((pid) => Number.isInteger(pid) && pid > 0);
	} catch {
		return [];
	}
}

function isStandIn(pid: number, dir: string): boolean {
	if (existsSync("/proc/self")) {
		try {
			return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(dir);
		} catch {
			return false;
		}
	}
	const ps = spawnSync("ps", ["-o", "args=", "-p", String(pid)], {
		encoding: "utf8",
	});
	return ps.status === 0 && ps.stdout.includes(dir);
}

function stop(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {}
}

const pause = (ms: number) =>
	new Promise<void>((done) => {
		setTimeout(done, ms);
	});

export async function reapStandIns(dirs: readonly string[]): Promise<number[]> {
	const running = () =>
		dirs.flatMap((dir) =>
			recordedPids(dir).filter((pid) => isStandIn(pid, dir)),
		);
	for (const pid of running()) stop(pid, "SIGTERM");
	const deadline = Date.now() + REAP_MS;
	let left = running();
	while (left.length > 0 && Date.now() < deadline) {
		if (Date.now() > deadline - REAP_MS / 2)
			for (const pid of left) stop(pid, "SIGKILL");
		await pause(50);
		left = running();
	}
	return left;
}
