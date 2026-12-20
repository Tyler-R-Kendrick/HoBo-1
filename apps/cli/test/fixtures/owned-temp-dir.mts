import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, Worker, workerData } from "node:worker_threads";

import {
	ownedTempDir,
	removeOwnedDirsOnSignals,
} from "../../src/owned-temp-dir.ts";

if (!isMainThread && workerData === "worker") {
	removeOwnedDirsOnSignals();
	ownedTempDir("hobo-yard-");
	process.emit("SIGTERM");
	process.stdout.write("worker ran\n");
	process.exit(0);
}

const [mode, ready] = process.argv.slice(2);
if (mode === "worker") {
	const worker = new Worker(new URL(import.meta.url), { workerData: "worker" });
	await new Promise((resolve) => worker.once("exit", resolve));
	process.stdout.write("process still running after its worker\n");
	process.exit(0);
}
function stopGracefully(): void {
	process.stdout.write(`dir during stop: ${existsSync(dir)}\n`);
	setTimeout(() => process.exit(0), 50);
}
if (mode === "graceful-first") process.once("SIGTERM", stopGracefully);
if (mode !== "library-emit") removeOwnedDirsOnSignals();
if (mode === "asked-twice") removeOwnedDirsOnSignals();
const dir = ownedTempDir("hobo-yard-");
writeFileSync(join(dir, "eventstore.sqlite"), "");
process.stdout.write(`${dir}\n`);
if (mode === "two")
	process.stdout.write(`${ownedTempDir("hobo-pulumi-live-")}\n`);

if (mode === "library-emit") {
	process.emit("SIGTERM");
	process.stdout.write("host still running\n");
}
if (mode === "entry-emit-hup") {
	process.emit("SIGHUP");
	setInterval(() => {}, 1000);
}
if (mode === "throw") throw new Error("the composed run failed");
if (mode === "graceful") process.once("SIGTERM", stopGracefully);
if (
	mode === "wait" ||
	mode === "asked-twice" ||
	mode === "two" ||
	mode === "graceful" ||
	mode === "graceful-first"
) {
	setInterval(() => {}, 1000);
	if (ready !== undefined) writeFileSync(ready, "ready");
}
