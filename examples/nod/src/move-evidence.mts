import { readFile } from "node:fs/promises";

export function summarizeMoveProbes(text: string) {
	const samples = text
		.trim()
		.split(/\r?\n/u)
		.map((line) => {
			const match = /^([0-9]{1,16}),(reachable|unreachable)$/u.exec(line);
			const elapsedMs = Number(match?.[1]);
			if (!match || !Number.isSafeInteger(elapsedMs)) {
				throw new TypeError("Expected elapsed milliseconds and reachability");
			}
			return { elapsedMs, reachable: match[2] === "reachable" };
		});
	for (let index = 1; index < samples.length; index++) {
		const before = samples[index - 1];
		const after = samples[index];
		if (!before || !after || after.elapsedMs <= before.elapsedMs) {
			throw new TypeError("Probe samples must be ordered and unique");
		}
	}

	const stop = samples.findIndex((sample) => !sample.reachable);
	if (stop === -1)
		return { probes: samples.length, status: "no-failed-probe" } as const;
	const restore = samples.findIndex(
		(sample, index) => index > stop && sample.reachable,
	);
	if (
		restore !== -1 &&
		samples.slice(restore).some((sample) => !sample.reachable)
	) {
		return {
			probes: samples.length,
			status: "multiple-interruptions",
		} as const;
	}
	const lastGood = samples[stop - 1];
	const firstFailure = samples[stop];
	const lastFailure = samples[restore - 1];
	const firstRecovery = samples[restore];
	if (!lastGood || !firstFailure || !lastFailure || !firstRecovery) {
		return {
			probes: samples.length,
			status: "interruption-unbounded",
		} as const;
	}
	return {
		probes: samples.length,
		status: "interruption-observed",
		failedProbes: restore - stop,
		downtimeLowerMs: lastFailure.elapsedMs - firstFailure.elapsedMs,
		downtimeUpperMs: firstRecovery.elapsedMs - lastGood.elapsedMs,
	} as const;
}

if (import.meta.main) {
	try {
		const file = process.argv[2];
		if (!file || process.argv.length !== 3) throw new TypeError();
		const summary = summarizeMoveProbes(await readFile(file, "utf8"));
		console.log(JSON.stringify(summary));
	} catch {
		console.error(
			"Provide one probe file with elapsed milliseconds and reachable or unreachable.",
		);
		process.exitCode = 1;
	}
}
