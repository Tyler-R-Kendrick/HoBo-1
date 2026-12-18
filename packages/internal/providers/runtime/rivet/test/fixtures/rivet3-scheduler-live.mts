import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { parseScheduleId } from "@hobo/core";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { createRivetSchedulerActor } from "../../src/scheduler-actor.js";
import { createRivetSchedulerClient } from "../../src/scheduler-client.js";

const calendarHour = (new Date().getUTCHours() + 12) % 24;
const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");

const reservePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve([server.address().port, server]),
		);
	});

const MAX_ATTEMPTS = 3;
const token = "local-test-token";
let fireCount = 0;
function nextCalendarFire(
	now: number,
	day: number,
	weekday: boolean,
	month?: number,
	hour = 3,
): number {
	const date = new Date(now);
	const midnight = Date.UTC(
		date.getUTCFullYear(),
		date.getUTCMonth(),
		date.getUTCDate(),
		hour,
	);
	for (let offset = 0; offset < 2928; offset++) {
		const candidate = midnight + offset * 86_400_000;
		const next = new Date(candidate);
		if (
			candidate > now &&
			(month === undefined || next.getUTCMonth() + 1 === month) &&
			(weekday ? next.getUTCDay() : next.getUTCDate()) === day
		)
			return candidate;
	}
	throw new Error("calendar fire not found within bound");
}
function nextCalendarStep(now: number, step: number, weekday: boolean): number {
	const date = new Date(now);
	const todayAtHour = Date.UTC(
		date.getUTCFullYear(),
		date.getUTCMonth(),
		date.getUTCDate(),
		calendarHour,
	);
	for (let offset = 0; offset < 40; offset++) {
		const candidate = todayAtHour + offset * 86_400_000;
		const next = new Date(candidate);
		const value = weekday ? next.getUTCDay() : next.getUTCDate() - 1;
		if (candidate > now && value % step === 0) return candidate;
	}
	throw new Error("stepped calendar fire not found within bound");
}
function nextWeekdayRange(now: number, start: number, end: number): number {
	const date = new Date(now);
	const todayAtHour = Date.UTC(
		date.getUTCFullYear(),
		date.getUTCMonth(),
		date.getUTCDate(),
		calendarHour,
	);
	for (let offset = 0; offset < 8; offset++) {
		const candidate = todayAtHour + offset * 86_400_000;
		const weekday = new Date(candidate).getUTCDay();
		if (candidate > now && weekday >= start && weekday <= end) return candidate;
	}
	throw new Error("weekday range fire not found within bound");
}
const scheduler = createRivetSchedulerActor({
	actorName: "scheduler",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 110,
	maxInFlight: 8,
	authorize: () => true,
	verifyFire: () => true,
	onFire: (_context, id, fire) => {
		if (id !== "nightly" || fire.name !== "hobo:nightly")
			throw new Error("incorrect scheduled delivery");
		fireCount++;
	},
});

for (let attempt = 1; ; attempt++) {
	const ports = await Promise.all(Array.from({ length: 4 }, reservePort));
	const [enginePort, peerPort, metricsPort, httpPort] = ports.map(
		([port]) => port,
	);
	for (const [, server] of ports)
		await new Promise((resolve) => server.close(resolve));

	const logDirectory = join(process.cwd(), `engine-log-${attempt}`);
	const objects = join(process.cwd(), `engine-objects-${attempt}`);
	await mkdir(logDirectory);
	await mkdir(objects);
	const publicUrl = `http://127.0.0.1:${enginePort}`;
	const config = {
		auth: { admin_token: token },
		guard: { host: "127.0.0.1", port: enginePort },
		api_peer: { host: "127.0.0.1", port: peerPort },
		metrics: { host: "127.0.0.1", port: metricsPort },
		topology: {
			datacenter_label: 1,
			datacenters: {
				default: {
					datacenter_label: 1,
					is_leader: true,
					public_url: publicUrl,
					peer_url: `http://127.0.0.1:${peerPort}`,
				},
			},
		},
		storage: {
			log_directory: logDirectory,
			auto_provision_partitions: 1,
			balancing: { enabled: false },
			log_shard: {
				max_disk_bytes: 268435456,
				segment_bytes: 16777216,
				preallocate_segments: 1,
			},
			cold_store: { disk_cache_bytes: 0 },
			write_to_cold_after_ms: 500,
			stop_timeout_ms: 1500,
			stop_teardown_ms: 1000,
		},
		object_storage: { primary: { file_system: { path: objects } } },
		telemetry: { enabled: false },
		runtime: {
			worker_shutdown_duration: 1,
			guard_shutdown_duration: 1,
			force_shutdown_duration: 5,
		},
	};
	const configFile = join(process.cwd(), "engine.json");
	await writeFile(configFile, JSON.stringify(config));
	let engineLog = "";
	const startEngine = () => {
		const child = spawn(getEnginePath(), ["--config", configFile], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		for (const stream of [child.stdout, child.stderr]) {
			stream.on("data", (chunk) => {
				engineLog = (engineLog + chunk).slice(-12000);
			});
		}
		const done = once(child, "exit");
		return { child, done };
	};
	const engine = startEngine();
	const stopEngine = async () => {
		if (engine.child.exitCode === null && engine.child.signalCode === null)
			engine.child.kill("SIGTERM");
		const timer = setTimeout(() => engine.child.kill("SIGKILL"), 5000);
		await engine.done;
		clearTimeout(timer);
	};
	const callbacks = [];
	const registry = setup({
		use: { scheduler: scheduler.actor },
		noWelcome: true,
		endpoint: publicUrl,
		token,
		startEngine: false,
		httpHost: "127.0.0.1",
		httpPort,
		shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
	});
	let failure: unknown;
	try {
		const { client } = await setupTest(
			{
				onTestFinished(callback) {
					callbacks.push(callback);
				},
			},
			registry,
		);
		const handle = client.scheduler.getOrCreate(["test"]);
		const schedulerPort = createRivetSchedulerClient({
			binding: scheduler,
			transport: {
				every: (input) => handle.every(input),
				cron: (input) => handle.cron(input),
			},
			maxInFlight: 2,
			timeoutMs: 10_000,
			verify: () => true,
		});
		const id = parseScheduleId("nightly");
		const initial = await schedulerPort.every(id, { everyMs: 5000 });
		if (initial.tag !== "ok" || initial.val.deduped)
			throw new Error(`native registration failed: ${JSON.stringify(initial)}`);
		const duplicate = await schedulerPort.every(id, { everyMs: 5000 });
		if (duplicate.tag !== "ok" || !duplicate.val.deduped)
			throw new Error(
				`native deduplication failed: ${JSON.stringify(duplicate)}`,
			);
		const conflict = await schedulerPort.every(id, { everyMs: 6000 });
		if (conflict.tag !== "denied" || conflict.val !== "conflict")
			throw new Error(`conflict not detected: ${JSON.stringify(conflict)}`);
		if (!schedulerPort.cron) throw new Error("cron capability missing");
		const cronId = parseScheduleId("daily");
		const cron = await schedulerPort.cron(cronId, { expression: "0 3 * * *" });
		if (cron.tag !== "ok" || cron.val.deduped)
			throw new Error(
				`native cron registration failed: ${JSON.stringify(cron)}`,
			);
		const cronDuplicate = await schedulerPort.cron(cronId, {
			expression: "0 3 * * *",
		});
		if (cronDuplicate.tag !== "ok" || !cronDuplicate.val.deduped)
			throw new Error(
				`native cron deduplication failed: ${JSON.stringify(cronDuplicate)}`,
			);
		const crossKind = await schedulerPort.every(cronId, { everyMs: 5000 });
		if (crossKind.tag !== "denied" || crossKind.val !== "conflict")
			throw new Error(
				`cross-kind conflict missing: ${JSON.stringify(crossKind)}`,
			);
		for (const [name, expression, calendar] of [
			["stepped", "*/15 */2 * */2 *", undefined],
			["bounds", "59 23 * 12 *", undefined],
			[
				"month-first",
				"0 3 1 * *",
				{ day: 1, weekday: false, month: undefined },
			],
			[
				"month-last",
				"0 3 31 * *",
				{ day: 31, weekday: false, month: undefined },
			],
			["week-first", "0 3 * * 0", { day: 0, weekday: true, month: undefined }],
			["week-last", "0 3 * * 6", { day: 6, weekday: true, month: undefined }],
			["leap-day", "0 3 29 2 *", { day: 29, weekday: false, month: 2 }],
		] as const) {
			const before = Date.now();
			const result = await schedulerPort.cron(parseScheduleId(name), {
				expression,
			});
			const after = Date.now();
			if (result.tag !== "ok")
				throw new Error(
					`native cron ${name} failed: ${JSON.stringify(result)}`,
				);
			if (calendar) {
				const actual = Date.parse(result.val.nextFireAt);
				if (
					actual !==
						nextCalendarFire(
							before,
							calendar.day,
							calendar.weekday,
							calendar.month,
						) &&
					actual !==
						nextCalendarFire(
							after,
							calendar.day,
							calendar.weekday,
							calendar.month,
						)
				)
					throw new Error(`native cron ${name} scheduled the wrong UTC day`);
			}
		}
		for (const [kind, limit] of [
			["month", 31],
			["week", 7],
		] as const) {
			for (let step = 1; step <= limit; step++) {
				const weekday = kind === "week";
				const name = `${kind}-step-${step}`;
				const expression = weekday
					? `0 ${calendarHour} * * */${step}`
					: `0 ${calendarHour} */${step} * *`;
				const before = Date.now();
				const result = await schedulerPort.cron(parseScheduleId(name), {
					expression,
				});
				const after = Date.now();
				if (result.tag !== "ok")
					throw new Error(
						`native cron ${name} failed: ${JSON.stringify(result)}`,
					);
				const actual = Date.parse(result.val.nextFireAt);
				if (
					actual !== nextCalendarStep(before, step, weekday) &&
					actual !== nextCalendarStep(after, step, weekday)
				)
					throw new Error(`native cron ${name} scheduled the wrong UTC day`);
			}
		}
		for (const [day, name] of [
			"SUN",
			"MON",
			"TUE",
			"WED",
			"THU",
			"FRI",
			"SAT",
		].entries()) {
			const before = Date.now();
			const result = await schedulerPort.cron(
				parseScheduleId(`named-${name}`),
				{
					expression: `0 ${calendarHour} * * ${name}`,
				},
			);
			const after = Date.now();
			if (result.tag !== "ok")
				throw new Error(
					`native cron ${name} failed: ${JSON.stringify(result)}`,
				);
			const actual = Date.parse(result.val.nextFireAt);
			if (
				actual !==
					nextCalendarFire(before, day, true, undefined, calendarHour) &&
				actual !== nextCalendarFire(after, day, true, undefined, calendarHour)
			)
				throw new Error(`native cron ${name} scheduled the wrong UTC day`);
		}
		const weekdayNames = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
		for (let start = 0; start <= 6; start++) {
			for (let end = start; end <= 6; end++) {
				for (const [kind, range] of [
					["numeric", `${start}-${end}`],
					["named", `${weekdayNames[start]}-${weekdayNames[end]}`],
				] as const) {
					const before = Date.now();
					const result = await schedulerPort.cron(
						parseScheduleId(`range-${kind}-${start}-${end}`),
						{ expression: `0 ${calendarHour} * * ${range}` },
					);
					const after = Date.now();
					if (result.tag !== "ok")
						throw new Error(
							`native cron ${range} failed: ${JSON.stringify(result)}`,
						);
					const actual = Date.parse(result.val.nextFireAt);
					if (
						actual !== nextWeekdayRange(before, start, end) &&
						actual !== nextWeekdayRange(after, start, end)
					)
						throw new Error(`native cron ${range} scheduled the wrong UTC day`);
				}
			}
		}
		const unsupported = await schedulerPort.cron(parseScheduleId("weekday"), {
			expression: "0 3 * * MONDAY",
		});
		if (unsupported.tag !== "denied" || unsupported.val !== "unsupported")
			throw new Error(
				`unsupported cron was not denied: ${JSON.stringify(unsupported)}`,
			);
		const deadline = Date.now() + 20_000;
		while (fireCount === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 100));
		if (fireCount === 0)
			throw new Error(
				"native Rivet schedule did not invoke its application handler",
			);
	} catch (error) {
		failure = error;
	} finally {
		for (const callback of callbacks) await callback();
		await registry.shutdown();
		await stopEngine();
	}
	if (failure === undefined) {
		process.stdout.write("rivet3-scheduler-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
		throw failure;
	}
}
