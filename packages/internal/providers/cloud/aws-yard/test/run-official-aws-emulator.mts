import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	createReadStream,
	existsSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	awsEmulatorRunArgs,
	motoEmulatorEnvironment,
	stageAwsEmulatorArgs,
} from "./aws-emulator-container.mts";
import { downloadAwsEmulatorPackage } from "./aws-emulator-download.mts";

const version = "1.0.1216";
const digest =
	"93f41e9545e33cf4c71cf6bfbff5f07b2fce0b62a69c01d318859b3fd817090a";
const packageSize = 292_549_464;
const image =
	"debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
const motoImage =
	"motoserver/moto@sha256:0140f5b5ee7b7f1dd215c832736d284442c103a76df8741def7064e02d7d1c30";
const officialOnly = process.argv.slice(2).includes("--official-only");
const sharedFilesystem = process.argv.slice(2).includes("--shared-filesystem");
const testArguments = process.argv
	.slice(2)
	.filter((arg) => arg !== "--official-only" && arg !== "--shared-filesystem");
if (officialOnly)
	process.stdout.write(
		"Official AWS emulator only: Moto-backed scenarios are skipped.\n",
	);
if (process.platform !== "linux" || process.arch !== "x64")
	throw new Error("The pinned AWS emulator test requires Linux x64 and Docker");
const scratch = mkdtempSync(join(tmpdir(), "hobo-official-aws-"));
const name = `hobo-aws-test-${randomUUID()}`;
const motoName = `hobo-kms-test-${randomUUID()}`;
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const vitest = join(
	dirname(require.resolve("vitest/package.json")),
	"vitest.mjs",
);
const command = (file: string, args: string[], timeout = 120_000) =>
	execFileSync(file, args, { encoding: "utf8", timeout }).trim();
const mappingTests = [
	"test/aws-container-mapper.test.ts",
	"test/aws-topic-mapper.test.ts",
	"test/aws-topic-bus-mapper.test.ts",
	"test/aws-batch-job-source-mapper.test.ts",
	"test/aws-batch-job-mapper.test.ts",
	"test/aws-batch-job-http-mapper.test.ts",
	"test/aws-http-mapper.test.ts",
];
let mappings: Promise<boolean> | undefined;
let attempted = false;
let volumeCreated = false;
let staging = false;
let motoStart: Promise<Error | undefined> | undefined;
try {
	const cache = process.env.HOBO_AWS_EMULATOR_CACHE;
	const cached =
		process.env.HOBO_AWS_EMULATOR_PACKAGE ||
		(cache && existsSync(cache) ? cache : undefined);
	const archive =
		cached && !sharedFilesystem
			? resolve(cached)
			: join(scratch, "aws-emulator.deb");
	if (cached && sharedFilesystem) copyFileSync(resolve(cached), archive);
	if (!cached)
		await downloadAwsEmulatorPackage(
			`https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/aws-emulator_${version}-1_amd64.deb`,
			archive,
			packageSize,
		);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(archive)) hash.update(chunk);
	if (hash.digest("hex") !== digest)
		throw new Error("AWS emulator package digest mismatch");
	if (!officialOnly) {
		motoStart = promisify(execFile)(
			"docker",
			[
				"run",
				"-d",
				"--rm",
				"--name",
				motoName,
				"--read-only",
				"--cap-drop",
				"ALL",
				"--security-opt",
				"no-new-privileges",
				"--user",
				"65534:65534",
				"--tmpfs",
				"/tmp:rw,noexec,nosuid,size=128m",
				"--env",
				"PYTHONDONTWRITEBYTECODE=1",
				"--publish",
				"127.0.0.1::5000",
				motoImage,
			],
			{ timeout: 120_000 },
		).then(
			() => undefined,
			(error: Error) => error,
		);
	}
	if (!cached && cache) copyFileSync(archive, cache);
	if (!testArguments.length) {
		const child = spawn(process.execPath, [vitest, "run", ...mappingTests], {
			cwd: packageRoot,
			stdio: "inherit",
			timeout: 600000,
		});
		mappings = new Promise((resolve) => {
			child.once("error", () => resolve(false));
			child.once("close", (code) => resolve(code === 0));
		});
	}
	let runArgs: string[];
	if (sharedFilesystem) {
		const unpacked = join(scratch, "package");
		command("dpkg-deb", ["--extract", archive, unpacked]);
		const executable = join(unpacked, "opt/aws-emulator/bin/aws-emulator");
		if (!existsSync(executable))
			throw new Error("AWS emulator executable is missing");
		runArgs = awsEmulatorRunArgs(name, image, {
			kind: "mount",
			path: executable,
		});
	} else {
		command("docker", ["volume", "create", name]);
		volumeCreated = true;
		const fd = openSync(archive, "r");
		try {
			staging = true;
			execFileSync(
				"docker",
				stageAwsEmulatorArgs(name, image, digest, packageSize),
				{
					stdio: [fd, "pipe", "inherit"],
					timeout: 120_000,
				},
			);
			staging = false;
		} finally {
			closeSync(fd);
		}
		runArgs = awsEmulatorRunArgs(name, image, { kind: "volume", name });
	}
	attempted = true;
	command("docker", runArgs);
	const endpoint = command("docker", ["port", name, "9297/tcp"]);
	const port = /^127\.0\.0\.1:(\d+)$/u.exec(endpoint)?.[1];
	if (!port)
		throw new Error("AWS emulator did not publish a loopback endpoint");
	const ca = join(scratch, "ca.pem");
	const deadline = Date.now() + 30_000;
	while (true) {
		const result = spawnSync(
			"docker",
			["exec", name, "cat", "/root/.aws/emulator/9297/ca.pem"],
			{ encoding: "utf8" },
		);
		if (result.status === 0 && result.stdout.includes("BEGIN CERTIFICATE")) {
			writeFileSync(ca, result.stdout, { mode: 0o600 });
			break;
		}
		if (Date.now() >= deadline)
			throw new Error("AWS emulator did not become ready");
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
	}
	let motoUrl: string | undefined;
	if (!officialOnly) {
		const startupError = await motoStart;
		if (startupError) throw startupError;
		const motoEndpoint = command("docker", ["port", motoName, "5000/tcp"]);
		const motoPort = /^127\.0\.0\.1:(\d+)$/u.exec(motoEndpoint)?.[1];
		if (!motoPort)
			throw new Error("KMS emulator did not publish a loopback endpoint");
		motoUrl = `http://127.0.0.1:${motoPort}`;
		const motoDeadline = Date.now() + 30_000;
		while (true) {
			try {
				const response = await fetch(motoUrl, {
					signal: AbortSignal.timeout(2_000),
				});
				if (response.ok) break;
			} catch {}
			if (Date.now() >= motoDeadline)
				throw new Error("KMS emulator did not become ready");
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
		}
	}
	if (mappings && !(await mappings))
		throw new Error("AWS mapping tests failed");
	const result = spawnSync(
		process.execPath,
		[
			vitest,
			"run",
			"--config",
			"test/aws-emulator-vitest.ts",
			...(mappings ? [] : mappingTests),
			"test/aws-container-plan.test.ts",
			"test/aws-container-emulator.test.ts",
			"test/aws-topic-plan.test.ts",
			"test/aws-scoped-topic.test.ts",
			"test/aws-topic-graph.test.ts",
			"test/aws-topic-binding.test.ts",
			"test/aws-document-executor.test.ts",
			"test/aws-batch-job-emulator.test.ts",
			"test/aws-batch-reconcile-emulator.test.ts",
			"test/aws-batch-job-source.test.ts",
			"test/aws-batch-job-plan.test.ts",
			"test/aws-batch-job.test.ts",
			"test/aws-rollout-strategy.test.ts",
			"test/aws-rollout-strategy-plan.test.ts",
			"test/aws-scoped-job.test.ts",
			"test/aws-batch-job-binding.test.ts",
			"test/aws-mapping.test.ts",
			"test/aws-queue-plan.test.ts",
			"test/aws-queue-binding.test.ts",
			"test/aws-scoped-queue.test.ts",
			"test/aws-queue-atomic-store.test.ts",
			"test/aws-notification.test.ts",
			"test/aws-notification-binding.test.ts",
			"test/aws-kv.test.ts",
			"test/aws-kv-wit.test.ts",
			"test/aws-s3.test.ts",
			"test/aws-s3-wit.test.ts",
			"test/aws-secret.test.ts",
			"test/aws-http-secret.test.ts",
			"test/aws-http-runtime.test.ts",
			"test/aws-runtime-boundary-timer.test.ts",
			"test/aws-http-ingress.test.ts",
			"test/aws-http-plan.test.ts",
			"test/aws-emulator.test.ts",
			"test/aws-external-emulator.test.ts",
			"test/aws-schedule.test.ts",
			"test/aws-schedule-plan.test.ts",
			"test/aws-schedule-emulator.test.ts",
			"test/aws-budget-emulator.test.ts",
			"test/aws-vite.test.ts",
			"test/aws-vite-plan.test.ts",
			...testArguments,
		],
		{
			cwd: packageRoot,
			stdio: "inherit",
			env: {
				...process.env,
				HOBO_ALCHEMY_AWS_EMULATOR: "1",
				HOBO_ALCHEMY_AWS_ENDPOINT: `https://localhost:${port}`,
				HOBO_ALCHEMY_AWS_CA: ca,
				...motoEmulatorEnvironment(motoUrl),
			},
			timeout: 600_000,
		},
	);
	if (result.error || result.status !== 0)
		throw new Error("AWS emulator tests failed", { cause: result.error });
} finally {
	await mappings;
	if (motoStart) {
		await motoStart;
		try {
			command("docker", ["rm", "-f", motoName]);
		} catch {}
	}
	if (attempted) {
		try {
			command("docker", ["rm", "-f", name]);
		} catch {}
	}
	if (staging) {
		try {
			command("docker", ["rm", "-f", `${name}-stage`]);
		} catch {}
	}
	if (volumeCreated) {
		try {
			command("docker", ["volume", "rm", name]);
		} catch {}
	}
	rmSync(scratch, { recursive: true, force: true });
}
