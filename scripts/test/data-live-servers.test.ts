import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { relayRequest } from "../ci/ci-lanes.mts";
import {
	bridgeAddress,
	cachedImageArchive,
	DATA_LIVE_LABEL,
	type DockerResult,
	ensureCachedImage,
	FIXTURE_OPEN_FILES,
	type LaneIo,
	LIVE_ENGINE_IMAGES_PATH,
	LIVE_PACKAGES,
	liveContainerNames,
	liveRunVerdict,
	liveUrls,
	MONGO_PRIMARY_PROBE,
	MONGO_RSEQ_TUNABLE,
	MONGOSH_HOME,
	mongoRunArgv,
	mongoshExecArgv,
	parseListing,
	parseLiveEngineImages,
	postgresRunArgv,
	SERVER_LIFETIME_SECONDS,
	STALE_AFTER_MS,
	staleContainers,
	startLiveServers,
	stopLiveServers,
	sweep,
} from "../ci/data-live-servers.mts";

const DIGEST = "a".repeat(64);
const POSTGRES = `postgres:16@sha256:${DIGEST}`;
const MONGO = `mongo:8.0@sha256:${DIGEST}`;

describe("the image catalog", () => {
	it("is digest-pinned, and the compose file runs the same images", () => {
		const images = parseLiveEngineImages(
			readFileSync(LIVE_ENGINE_IMAGES_PATH, "utf8"),
		);
		const compose = readFileSync(
			"packages/internal/data/core/deploy/compose.live-engines.yml",
			"utf8",
		);
		assert.ok(compose.includes(`image: ${images.postgres16}\n`));
		assert.ok(compose.includes(`image: ${images.mongo8}\n`));
		assert.match(images.postgres16, /^postgres:16@sha256:[0-9a-f]{64}$/u);
		assert.match(images.mongo8, /^mongo:8\.0@sha256:[0-9a-f]{64}$/u);
	});

	it("refuses a tag with no digest, a missing key, and a short digest", () => {
		for (const text of [
			JSON.stringify({ postgres16: "postgres:16", mongo8: MONGO }),
			JSON.stringify({ postgres16: POSTGRES }),
			JSON.stringify({
				postgres16: POSTGRES,
				mongo8: "mongo:8.0@sha256:abc",
			}),
			"null",
		]) {
			assert.throws(() => parseLiveEngineImages(text), /digest-pinned/u);
		}
	});
});

describe("the containers", () => {
	it("are named for one run attempt and one job", () => {
		const names = liveContainerNames("4242-2-data-live");
		assert.deepEqual(names, {
			postgres: "hobo-data-live-pg-4242-2-data-live",
			mongodb: "hobo-data-live-mongo-4242-2-data-live",
		});
		assert.notDeepEqual(liveContainerNames("4242-3-data-live"), names);
		assert.equal(
			liveContainerNames("Run 7/job").postgres,
			"hobo-data-live-pg-run-7-job",
		);
		assert.throws(() => liveContainerNames(""), /run token/u);
	});

	it("carry the lane's own label and never the worker's", () => {
		for (const argv of [
			postgresRunArgv("pg", POSTGRES),
			mongoRunArgv("mongo", MONGO),
		]) {
			assert.ok(argv.includes(`${DATA_LIVE_LABEL}=1`));
			assert.ok(!argv.join(" ").includes("hobo.ci/isolated"));
			assert.ok(!argv.includes("--rm"));
			assert.ok(argv.includes("--detach"));
			assert.equal(argv[argv.indexOf("--memory") + 1], "1024m");
			assert.ok(!argv.includes("--publish") && !argv.includes("-p"));
			assert.equal(argv[argv.indexOf("--network") + 1], "bridge");
			assert.equal(
				argv[argv.indexOf("--ulimit") + 1],
				`nofile=${FIXTURE_OPEN_FILES}:${FIXTURE_OPEN_FILES}`,
			);
		}
		assert.ok(FIXTURE_OPEN_FILES >= 64_000);
	});

	it("start locally with the same open-file limit CI gives them", () => {
		const compose = readFileSync(
			"packages/internal/data/core/deploy/compose.live-engines.yml",
			"utf8",
		);
		assert.equal(
			compose.match(new RegExp(`nofile: ${FIXTURE_OPEN_FILES}\\n`, "gu"))
				?.length,
			2,
		);
	});

	it("stop themselves, so a job that is killed does not leave servers running", () => {
		for (const [argv, image, server] of [
			[postgresRunArgv("pg", POSTGRES), POSTGRES, "postgres"],
			[mongoRunArgv("mongo", MONGO), MONGO, "mongod"],
		] as const) {
			assert.equal(argv[argv.indexOf("--entrypoint") + 1], "timeout");
			assert.ok(argv.indexOf("--entrypoint") < argv.indexOf(image));
			assert.deepEqual(
				argv.slice(argv.indexOf(image) + 1, argv.indexOf(image) + 5),
				[
					"--signal=INT",
					String(SERVER_LIFETIME_SECONDS),
					"docker-entrypoint.sh",
					server,
				],
			);
		}
	});

	it("start PostgreSQL with logical decoding and room for capture slots", () => {
		const argv = postgresRunArgv("pg", POSTGRES);
		const settings = argv.slice(argv.indexOf("postgres") + 1);
		assert.deepEqual(settings, [
			"-c",
			"wal_level=logical",
			"-c",
			"max_replication_slots=20",
			"-c",
			"max_wal_senders=20",
		]);
		assert.equal(argv[argv.indexOf("--name") + 1], "pg");
	});

	it("start MongoDB as a replica set with a bounded cache", () => {
		const argv = mongoRunArgv("mongo", MONGO);
		assert.equal(MONGO_RSEQ_TUNABLE, "GLIBC_TUNABLES=glibc.pthread.rseq=1");
		assert.equal(argv[argv.indexOf("--env") + 1], MONGO_RSEQ_TUNABLE);
		assert.ok(argv.indexOf("--env") < argv.indexOf(MONGO));
		assert.ok(
			readFileSync(
				"packages/internal/data/core/deploy/compose.live-engines.yml",
				"utf8",
			).includes("GLIBC_TUNABLES: glibc.pthread.rseq=1"),
		);
		assert.deepEqual(argv.slice(argv.indexOf("mongod")), [
			"mongod",
			"--replSet",
			"rs0",
			"--bind_ip_all",
			"--wiredTigerCacheSizeGB",
			"0.25",
		]);
		assert.match(MONGO_PRIMARY_PROBE, /rs\.initiate/u);
		assert.match(MONGO_PRIMARY_PROBE, /isWritablePrimary/u);
	});
});

describe("reaching the servers", () => {
	it("reads the bridge address docker inspect prints", () => {
		assert.equal(bridgeAddress("172.17.0.4 \n"), "172.17.0.4");
		assert.equal(bridgeAddress(" 172.18.0.2 172.17.0.9 "), "172.18.0.2");
		assert.throws(() => bridgeAddress(" \n"), /no bridge address/u);
		assert.throws(() => bridgeAddress("<no value>"), /no bridge address/u);
	});

	it("forms the two URLs the live tests read", () => {
		assert.deepEqual(
			liveUrls({ postgres: "172.17.0.4", mongodb: "172.17.0.5" }),
			{
				postgres: "postgres://postgres@172.17.0.4:5432/postgres",
				mongodb:
					"mongodb://172.17.0.5:27017/?replicaSet=rs0&directConnection=true",
			},
		);
	});
});

describe("the stale-container sweep", () => {
	const now = Date.parse("2026-11-11T04:00:00Z");
	const listing = [
		"hobo-data-live-pg-1-1-data-live\t2026-11-11 03:00:00 +0000 UTC",
		"hobo-data-live-mongo-1-1-data-live\t2026-11-11 03:00:00 +0000 UTC",
		"hobo-data-live-pg-2-1-data-live\t2026-11-11 03:50:00 +0000 UTC",
		"hobo-data-live-pg-3-1-data-live\t2026-11-10 20:30:00 -0700 MST",
		"",
	].join("\n");

	it("parses docker's listing, offsets included", () => {
		const parsed = parseListing(listing);
		assert.equal(parsed.length, 4);
		assert.equal(
			Date.parse(parsed[0]?.createdAt ?? ""),
			Date.parse("2026-11-11T03:00:00Z"),
		);
		assert.equal(
			Date.parse(parsed[3]?.createdAt ?? ""),
			Date.parse("2026-11-11T03:30:00Z"),
		);
	});

	it("removes only containers no running job can still own", () => {
		assert.ok(STALE_AFTER_MS > 20 * 60 * 1000, "longer than a job may run");
		assert.deepEqual(staleContainers(parseListing(listing), now, []), [
			"hobo-data-live-pg-1-1-data-live",
			"hobo-data-live-mongo-1-1-data-live",
		]);
	});

	it("never removes this run's own containers, nor one it cannot date", () => {
		assert.deepEqual(
			staleContainers(parseListing(listing), now, [
				"hobo-data-live-pg-1-1-data-live",
			]),
			["hobo-data-live-mongo-1-1-data-live"],
		);
		assert.deepEqual(
			staleContainers([{ name: "x", createdAt: "garbage" }], now, []),
			[],
		);
	});

	it("says which containers it left for want of a date", () => {
		const lane = fakeLane((args) =>
			args[0] === "ps" ? ok(`${listing}odd-one\tsome other format\n`) : ok(""),
		);
		sweep({ ...lane.io, now: () => now }, []);
		assert.deepEqual(removed(lane.calls), [
			["hobo-data-live-pg-1-1-data-live", "hobo-data-live-mongo-1-1-data-live"],
		]);
		assert.match(lane.notes.join("\n"), /unreadable creation time: odd-one/u);
	});
});

const NAMES = liveContainerNames("7-1-data-live");
const IMAGES = { postgres16: POSTGRES, mongo8: MONGO };

function ok(stdout: string): DockerResult {
	return { status: 0, stdout, stderr: "" };
}

function failed(stderr: string): DockerResult {
	return { status: 1, stdout: "", stderr };
}

function fakeLane(answer: (args: readonly string[]) => DockerResult) {
	const calls: (readonly string[])[] = [];
	const out: string[] = [];
	const notes: string[] = [];
	const io: LaneIo = {
		docker: (args) => {
			calls.push(args);
			return answer(args);
		},
		pause: async () => {
			calls.push(["<pause>"]);
		},
		out: (line) => {
			calls.push(["<out>", line]);
			out.push(line);
		},
		note: (line) => {
			notes.push(line);
		},
		now: () => Date.parse("2026-11-11T04:00:00Z"),
	};
	return { io, calls, out, notes };
}

function healthy(args: readonly string[]): DockerResult {
	const last = args.at(-1) ?? "";
	if (args[0] === "exec" && last === "show wal_level") return ok("logical\n");
	if (args[0] === "exec" && last === "show server_version")
		return ok("16.15\n");
	if (args[0] === "exec" && last === "db.version()") return ok("8.0.34\n");
	if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
		return ok("true\n");
	}
	if (args[0] === "inspect") {
		return ok(last === NAMES.postgres ? "172.17.0.2 \n" : "172.17.0.3 \n");
	}
	if (args[0] === "logs") return ok(`log of ${last}\n`);
	return ok("");
}

function removed(calls: readonly (readonly string[])[]): string[][] {
	return calls.filter((args) => args[0] === "rm").map((args) => args.slice(3));
}

describe("starting the servers", () => {
	it("prints the two URLs only after both servers answer, and nothing else", async () => {
		const lane = fakeLane(healthy);
		const urls = await startLiveServers(lane.io, NAMES, IMAGES);
		assert.deepEqual(lane.out, [
			`HOBO_TEST_POSTGRES_URL=${urls.postgres}`,
			`HOBO_TEST_MONGODB_URL=${urls.mongodb}`,
		]);
		assert.equal(urls.postgres, "postgres://postgres@172.17.0.2:5432/postgres");
		const firstOut = lane.calls.findIndex((args) => args[0] === "<out>");
		const lastProbe = lane.calls
			.map((args) => args.at(-1))
			.lastIndexOf(MONGO_PRIMARY_PROBE);
		assert.ok(lastProbe > 0 && lastProbe < firstOut);
		assert.match(
			lane.notes.join("\n"),
			/PostgreSQL 16\.15 at 172\.17\.0\.2, MongoDB 8\.0\.34 at 172\.17\.0\.3/u,
		);
		assert.deepEqual(removed(lane.calls), [[NAMES.postgres, NAMES.mongodb]]);
		assert.ok(
			lane.calls.findIndex((args) => args[0] === "rm") <
				lane.calls.findIndex((args) => args[0] === "run"),
		);
	});

	it("waits for a server that is not serving yet", async () => {
		let asked = 0;
		const lane = fakeLane((args) => {
			if (args.at(-1) === "show wal_level") {
				asked += 1;
				if (asked === 1) return failed("psql: connection refused");
				if (asked === 2) return ok("replica\n");
			}
			return healthy(args);
		});
		await startLiveServers(lane.io, NAMES, IMAGES);
		assert.equal(asked, 3);
		assert.equal(lane.calls.filter((args) => args[0] === "<pause>").length, 2);
		assert.equal(lane.out.length, 2);
	});

	it("stops at once when a server has exited, prints its logs and removes both", async () => {
		const lane = fakeLane((args) => {
			if (args.at(-1) === MONGO_PRIMARY_PROBE) return failed("no such process");
			if (
				args.includes("{{.State.Running}}") &&
				args.at(-1) === NAMES.mongodb
			) {
				return ok("false\n");
			}
			return healthy(args);
		});
		await assert.rejects(
			startLiveServers(lane.io, NAMES, IMAGES),
			/the MongoDB replica set exited during start-up/u,
		);
		assert.deepEqual(lane.out, []);
		assert.equal(lane.calls.filter((args) => args[0] === "<pause>").length, 0);
		assert.match(
			lane.notes.join("\n"),
			new RegExp(`log of ${NAMES.mongodb}`, "u"),
		);
		assert.deepEqual(removed(lane.calls).at(-1), [
			NAMES.postgres,
			NAMES.mongodb,
		]);
	});

	it("gives up with the last thing the probe said", async () => {
		const lane = fakeLane((args) =>
			args.at(-1) === MONGO_PRIMARY_PROBE
				? failed("MongoServerError: already initialized")
				: healthy(args),
		);
		await assert.rejects(
			startLiveServers(lane.io, NAMES, IMAGES, 3),
			/not ready after 3 attempts; the last probe said: MongoServerError: already initialized/u,
		);
		assert.deepEqual(lane.out, []);
		assert.equal(removed(lane.calls).length, 2);
	});

	it("reports a container that would not start, with docker's own words", async () => {
		const lane = fakeLane((args) =>
			args[0] === "run" && args.includes(NAMES.mongodb)
				? failed("Unable to find image\ndocker: toomanyrequests")
				: healthy(args),
		);
		await assert.rejects(
			startLiveServers(lane.io, NAMES, IMAGES),
			/docker run failed \(exit 1\): Unable to find image \| docker: toomanyrequests/u,
		);
		assert.deepEqual(lane.out, []);
		assert.deepEqual(removed(lane.calls).at(-1), [
			NAMES.postgres,
			NAMES.mongodb,
		]);
	});

	it("does not call a failed inspect an exited server", async () => {
		const lane = fakeLane((args) => {
			if (args.at(-1) === "show wal_level") return failed("not yet");
			if (args.includes("{{.State.Running}}")) return failed("Cannot connect");
			return healthy(args);
		});
		await assert.rejects(
			startLiveServers(lane.io, NAMES, IMAGES),
			/docker inspect failed \(exit 1\): Cannot connect/u,
		);
	});
});

describe("probing MongoDB", () => {
	it("keeps mongosh's own files out of the data directory", () => {
		assert.equal(MONGOSH_HOME, "HOME=/tmp");
		assert.deepEqual(mongoshExecArgv("mongo"), [
			"exec",
			"--env",
			MONGOSH_HOME,
			"mongo",
			"mongosh",
			"--quiet",
			"--eval",
		]);
	});

	it("runs every mongosh the lane starts that way", async () => {
		const lane = fakeLane(healthy);
		await startLiveServers(lane.io, NAMES, IMAGES);
		const shells = lane.calls.filter((args) => args.includes("mongosh"));
		assert.ok(shells.length >= 2);
		for (const args of shells)
			assert.deepEqual(args.slice(0, 4), [
				"exec",
				"--env",
				MONGOSH_HOME,
				NAMES.mongodb,
			]);
	});

	it("gives the compose healthcheck the same home", () => {
		const compose = readFileSync(
			"packages/internal/data/core/deploy/compose.live-engines.yml",
			"utf8",
		);
		assert.match(
			compose,
			/test:\n\s+- CMD\n\s+- env\n\s+- HOME=\/tmp\n\s+- mongosh\n/u,
		);
	});
});

describe("stopping the servers", () => {
	it("removes both and says so when one is still there", () => {
		const gone = fakeLane(healthy);
		assert.equal(stopLiveServers(gone.io, NAMES), true);
		assert.deepEqual(removed(gone.calls), [[NAMES.postgres, NAMES.mongodb]]);

		const stuck = fakeLane((args) =>
			args[0] === "ps"
				? ok(`${NAMES.mongodb}\t2026-11-11 03:59:00 +0000 UTC\n`)
				: healthy(args),
		);
		assert.equal(stopLiveServers(stuck.io, NAMES), false);
		assert.match(stuck.notes.join("\n"), /could not remove/u);
	});
});

function packageRun(name: string, tests: string): string {
	return [
		`> ${name}@0.0.1 pretest /work/packages/x`,
		"> node --experimental-strip-types ../../scripts/dev/ensure-built.mts",
		"",
		`> ${name}@0.0.1 test /work/packages/x`,
		"> vitest run test/",
		"",
		" RUN  v4.1.9 /work/packages/x",
		"",
		" Test Files  16 passed (16)",
		`      Tests  ${tests}`,
		"   Start at  00:46:16",
		"",
	].join("\n");
}

describe("the proof that the live lanes ran", () => {
	const green = LIVE_PACKAGES.map((name) =>
		packageRun(name, "286 passed (286)"),
	).join("\n");

	it("accepts a run in which every package ran and every test passed", () => {
		const verdict = liveRunVerdict(green, LIVE_PACKAGES);
		assert.deepEqual(verdict.problems, []);
		assert.equal(verdict.ok, true);
		assert.deepEqual(
			verdict.totals.map((entry) => entry.name),
			LIVE_PACKAGES,
		);
		assert.equal(verdict.totals[0]?.passed, 286);
	});

	it("reads through the colour codes a terminal reporter writes", () => {
		const coloured = green.replaceAll(
			"286 passed",
			"\u001b[1m\u001b[32m286 passed\u001b[39m\u001b[22m",
		);
		assert.equal(liveRunVerdict(coloured, LIVE_PACKAGES).ok, true);
	});

	it("refuses a skipped test: that is a live lane that did not run", () => {
		const log = green.replace(
			"286 passed (286)",
			"250 passed | 36 skipped (286)",
		);
		const verdict = liveRunVerdict(log, LIVE_PACKAGES);
		assert.equal(verdict.ok, false);
		assert.match(
			verdict.problems.join("\n"),
			/@hobo\/data-core: not every test ran and passed \(250 passed \| 36 skipped\)/u,
		);
	});

	it("refuses a failure, a todo, and a package with no tests", () => {
		for (const tests of [
			"1 failed | 285 passed (286)",
			"285 passed | 1 todo (286)",
			"0 passed (0)",
		]) {
			const log = green.replace("286 passed (286)", tests);
			assert.equal(liveRunVerdict(log, LIVE_PACKAGES).ok, false, tests);
		}
	});

	it("refuses a run that is missing a package, or has one it did not expect", () => {
		const missing = LIVE_PACKAGES.slice(1)
			.map((name) => packageRun(name, "40 passed (40)"))
			.join("\n");
		assert.match(
			liveRunVerdict(missing, LIVE_PACKAGES).problems.join("\n"),
			/@hobo\/data-core: expected one test summary, found 0/u,
		);
		const extra = `${green}\n${packageRun("@hobo/economics-pricing", "9 passed (9)")}`;
		assert.match(
			liveRunVerdict(extra, LIVE_PACKAGES).problems.join("\n"),
			/@hobo\/economics-pricing: a summary from an unexpected package/u,
		);
		assert.equal(
			liveRunVerdict("", LIVE_PACKAGES).problems.length,
			LIVE_PACKAGES.length,
		);
	});

	it("requires the PostgreSQL Broker recovery test to run", () => {
		const withoutBroker = LIVE_PACKAGES.filter(
			(name) => name !== "@hobo/economics-broker",
		)
			.map((name) => packageRun(name, "1 passed (1)"))
			.join("\n");
		const skipped = `${withoutBroker}\n${packageRun("@hobo/economics-broker", "1 skipped (1)")}`;
		assert.match(
			liveRunVerdict(skipped, LIVE_PACKAGES).problems.join("\n"),
			/@hobo\/economics-broker: not every test ran and passed \(1 skipped\)/u,
		);
		assert.match(
			liveRunVerdict(withoutBroker, LIVE_PACKAGES).problems.join("\n"),
			/@hobo\/economics-broker: expected one test summary, found 0/u,
		);
	});
});

describe("the workflow lane and the script agree", () => {
	const workflow = readFileSync(
		"scripts/test/fixtures/legacy-hobo-fabric.yml",
		"utf8",
	);
	const lane = readFileSync("scripts/ci/lanes/data-live.sh", "utf8");
	const scope = readFileSync("scripts/ci/lanes/data-live.scope.sh", "utf8");
	const definition = JSON.parse(
		readFileSync("scripts/ci/lanes/data-live.json", "utf8"),
	) as {
		name: string;
		events: string[];
		timeout_minutes: number;
		turbo: boolean;
		privileged: unknown;
		needs: { install: boolean; docker: boolean };
	};
	const jobBlock = (id: string) => {
		const start = workflow.indexOf(`\n  ${id}:\n`);
		assert.ok(start > -1, `missing job ${id}`);
		const rest = workflow.slice(start + 1);
		const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/u);
		return next < 0 ? rest : rest.slice(0, next + 1);
	};
	const bucketJob = jobBlock(
		definition.privileged ? "lanes-privileged" : "lanes",
	);
	const jobMinutes = definition.timeout_minutes;
	const scopeStatus = (event: string) =>
		spawnSync("bash", ["scripts/ci/lanes/data-live.scope.sh"], {
			env: { ...process.env, EVENT_NAME: event, CI_BASE: "" },
			encoding: "utf8",
		}).status;

	it("finds the lane", () => {
		assert.equal(
			definition.name,
			"Live data engines (PostgreSQL 16, MongoDB 8)",
		);
		assert.equal(jobMinutes, 20);
		assert.equal(definition.needs.install, true);
		assert.equal(definition.needs.docker, true);
		assert.equal(definition.turbo, true);
	});

	it("keeps a server alive for a whole job and the sweep away until it has stopped", () => {
		const jobMs = jobMinutes * 60 * 1000;
		assert.ok(SERVER_LIFETIME_SECONDS * 1000 > jobMs);
		assert.ok(STALE_AFTER_MS > SERVER_LIFETIME_SECONDS * 1000);
	});

	it("runs on its bucket's relay runner, which a Docker lane asks to be GitHub-hosted", () => {
		assert.match(
			bucketJob,
			/^ {4}uses: \.\/\.github\/workflows\/lane-bucket\.yml$/mu,
		);
		assert.ok(
			readFileSync(".github/workflows/lane-bucket.yml", "utf8").includes(
				"runs-on: ${{ needs.relay-lane.outputs.runner }}",
			),
		);
		assert.equal(definition.needs.docker, true);
		assert.deepEqual(relayRequest(definition.needs.docker), {
			github: "ubuntu-latest",
		});
	});

	it("bounds every slow step, with room left for checkout and install", () => {
		const seconds = [...lane.matchAll(/\btimeout (\d+) /gu)].map((match) =>
			Number(match[1]),
		);
		assert.equal(seconds.length, 3, "build, start and suites");
		const bounded = seconds.reduce((sum, value) => sum + value, 0);
		assert.ok(
			bounded <= (jobMinutes - 3) * 60,
			`${bounded} s of ${jobMinutes} minutes`,
		);
		assert.match(lane, /^timeout \d+ pnpm exec turbo run build \\$/mu);
		assert.match(
			lane,
			/^urls="\$\(timeout \d+ node .*data-live-servers\.mts up\)"$/mu,
		);
		assert.match(lane, /^timeout \d+ pnpm run test:data-live 2>&1 \| tee /mu);
	});

	it("builds the SQLite provider before the fence test starts a Node worker", () => {
		const build = lane.split("servers_started=false", 1)[0];
		assert.ok(build);
		assert.match(build, /--filter=@hobo\/data-node-sqlite\.\.\./u);
	});

	it("feeds the URLs to the suites, proves the run, and always tears down", () => {
		assert.match(lane, /^set -euo pipefail$/mu);
		assert.match(
			lane,
			/HOBO_TEST_POSTGRES_URL=\*\|HOBO_TEST_MONGODB_URL=\*\) export "\$\{line\?\}" ;;/u,
		);
		assert.match(lane, /data-live-servers\.mts verify "\$log"/u);
		assert.ok(
			lane.indexOf("data-live-servers.mts verify") >
				lane.indexOf("pnpm run test:data-live"),
		);
		assert.match(lane, /^trap finish EXIT$/mu);
		assert.ok(
			lane.indexOf("trap finish EXIT") < lane.indexOf("servers_started=true"),
		);
		assert.ok(lane.indexOf("servers_started=true") < lane.indexOf("mts up)"));
		const finish = lane.slice(
			lane.indexOf("finish() {"),
			lane.indexOf("trap finish EXIT"),
		);
		assert.match(finish, /data-live-servers\.mts logs \|\| true/u);
		assert.match(finish, /data-live-servers\.mts down \|\| true/u);
		assert.match(finish, /exit "\$status"/u);
		assert.ok(!lane.includes("$GITHUB_ENV"));
		assert.ok(!lane.includes("$GITHUB_OUTPUT"));
	});

	it("runs on pull requests and full manual dispatches", () => {
		assert.deepEqual(definition.events, ["pull_request", "workflow_dispatch"]);
		assert.equal(scopeStatus("workflow_dispatch"), 0);
		assert.equal(scopeStatus("pull_request"), 0);
		for (const event of ["merge_group", "schedule", "push"])
			assert.equal(scopeStatus(event), 78, event);
		assert.ok(scope.indexOf("workflow_dispatch)") < scope.indexOf("git diff"));
		const plan = jobBlock("route").match(
			/- name: Plan the lanes\n {8}id: plan\n {8}if: (.+)\n/u,
		)?.[1];
		assert.match(plan ?? "", /github\.event_name == 'workflow_dispatch'/u);
	});

	it("runs exactly the packages the proof expects", () => {
		const script = String(
			JSON.parse(readFileSync("package.json", "utf8")).scripts[
				"test:data-live"
			],
		);
		assert.deepEqual(
			[...script.matchAll(/--filter (\S+)/gu)].map((match) => match[1]),
			LIVE_PACKAGES,
		);
		assert.match(script, /--workspace-concurrency=1/u);
		assert.match(
			script,
			/--filter @hobo\/economics-broker test test\/budget-fleet-postgres\.test\.ts/u,
		);
		assert.match(
			scope,
			/packages\/internal\/economics\/broker\/test\/budget-fleet-postgres\.test\.ts/u,
		);
		assert.match(lane, /--filter=@hobo\/economics-broker\.\.\./u);
	});
});

describe("the node-local image cache", () => {
	function cacheLane(present: boolean) {
		const calls: (readonly string[])[] = [];
		const io: LaneIo = {
			docker: (args) => {
				calls.push(args);
				if (args[0] === "image")
					return present ? ok("sha256:x\n") : failed("No such image");
				if (args[0] === "save") {
					writeFileSync(args[2] ?? "", "layers");
					return ok("");
				}
				return ok("");
			},
			pause: async () => {},
			out: () => {},
			note: () => {},
			now: () => 0,
		};
		return { io, calls };
	}

	it("names an archive by the image digest and refuses a tag", () => {
		assert.equal(
			cachedImageArchive("/cache", POSTGRES),
			`/cache/${DIGEST}.tar`,
		);
		assert.throws(
			() => cachedImageArchive("/cache", "postgres:16"),
			/digest-pinned/u,
		);
	});

	it("uses an image the engine already holds without touching the cache", () => {
		const lane = cacheLane(true);
		assert.equal(ensureCachedImage(lane.io, POSTGRES, tmpdir()), "present");
		assert.equal(lane.calls.length, 1);
	});

	it("pulls once into an empty engine, saves the archive, then loads it on the next fresh engine", () => {
		const dir = mkdtempSync(join(tmpdir(), "data-live-image-cache-"));
		try {
			const first = cacheLane(false);
			assert.equal(ensureCachedImage(first.io, MONGO, dir), "pulled");
			assert.deepEqual(first.calls[1], ["pull", MONGO]);
			assert.ok(existsSync(cachedImageArchive(dir, MONGO)));
			const second = cacheLane(false);
			assert.equal(ensureCachedImage(second.io, MONGO, dir), "loaded");
			assert.deepEqual(second.calls[1], [
				"load",
				"--input",
				cachedImageArchive(dir, MONGO),
			]);
			assert.equal(
				second.calls.some((args) => args[0] === "pull"),
				false,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves the pull to docker run when no cache directory is configured", () => {
		const lane = cacheLane(false);
		assert.equal(ensureCachedImage(lane.io, MONGO, undefined), "uncached");
		assert.equal(lane.calls.length, 1);
	});
});
