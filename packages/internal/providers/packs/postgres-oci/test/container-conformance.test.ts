import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	parsePackConfiguration,
	runPackConformance,
} from "@hobo/packs-framework";
import { expect, it } from "vitest";
import {
	buildPostgresContainerSpec,
	POSTGRES_CONFORMANCE_CASES,
} from "../src/index.js";
import { SUPERUSER_REF, verifiedPostgresPack } from "./harness.js";

function docker(...args: string[]) {
	return spawnSync("docker", args, { encoding: "utf8", timeout: 30_000 });
}

function dockerOk(...args: string[]) {
	const result = docker(...args);
	if (result.status !== 0)
		throw new Error(`docker ${args[0]} failed: ${result.stderr}`, {
			cause: result.error,
		});
}

async function ready(container: string): Promise<void> {
	for (let attempt = 0; attempt < 60; attempt++) {
		if (
			docker("exec", container, "pg_isready", "--host=127.0.0.1").status === 0
		)
			return;
		await setTimeout(500);
	}
	throw new Error(
		`PostgreSQL did not become ready: ${docker("logs", container).stderr}`,
	);
}

it.skipIf(process.env.HOBO_TEST_POSTGRES_OCI !== "1")(
	"runs the version, SQL, and durability cases on the pinned container",
	async () => {
		const architecture =
			process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
		const manifest = verifiedPostgresPack(architecture);
		const resource = `hobo-pg-conformance-${randomUUID()}`;
		const directory = mkdtempSync(join(tmpdir(), "hobo-pg-conformance-"));
		const password = join(directory, "password");
		const spec = buildPostgresContainerSpec(
			manifest,
			parsePackConfiguration(manifest, {
				values: { dataVolume: "pgdata", superuserPasswordRef: SUPERUSER_REF },
				volumeBindings: [
					{
						volumeName: "pgdata",
						storage: { kind: "local-volume", volumeId: resource },
					},
				],
			}),
		);
		const [volume] = spec.volumeMounts;
		const [secret] = spec.secretFiles;
		if (volume === undefined || secret === undefined)
			throw new Error("missing volume or secret mount");

		let createdVolume = false;
		let createdContainer = false;
		let cleanupSucceeded = false;
		try {
			writeFileSync(password, randomBytes(32).toString("hex"), { mode: 0o400 });
			dockerOk("volume", "create", resource);
			createdVolume = true;
			dockerOk(
				"create",
				"--name",
				resource,
				"--network",
				"none",
				"--platform",
				spec.architecture,
				"--mount",
				`type=volume,src=${resource},dst=${volume.mountPath}`,
				"--mount",
				`type=bind,src=${password},dst=${secret.path},readonly`,
				...Object.entries(spec.env).flatMap(([key, value]) => [
					"--env",
					`${key}=${value}`,
				]),
				spec.image,
				...spec.command,
			);
			createdContainer = true;
			dockerOk("start", resource);
			await ready(resource);
			const report = await runPackConformance({
				manifest,
				cases: POSTGRES_CONFORMANCE_CASES.filter(
					(testCase) => testCase.id !== "rejects-unauthenticated-connection",
				),
				runner: {
					async run({ step }) {
						switch (step.kind) {
							case "exec": {
								const result = docker("exec", resource, ...step.argv);
								return {
									ok: result.error === undefined && result.status !== null,
									exitCode: result.status ?? -1,
									stdout: result.stdout,
								};
							}
							case "tcp-connect":
								return {
									ok: true,
									reachable:
										docker("exec", resource, "pg_isready", "--host=127.0.0.1")
											.status === 0,
								};
							case "restart-workload":
								dockerOk("restart", resource);
								await ready(resource);
								return { ok: true };
							case "http-get":
								return {
									ok: false,
									detail: "PostgreSQL pack exposes no HTTP probe",
								};
						}
					},
				},
			});
			expect(
				report.results.filter((result) => result.outcome !== "pass"),
			).toEqual([]);
			expect(report.outcome).toBe("pass");
		} finally {
			const removedContainer =
				!createdContainer || docker("rm", "--force", resource).status === 0;
			const removedVolume =
				!createdVolume || docker("volume", "rm", resource).status === 0;
			rmSync(directory, { recursive: true, force: true });
			cleanupSucceeded = removedContainer && removedVolume;
		}
		expect(cleanupSucceeded, `cleanup of ${resource}`).toBe(true);
	},
	180_000,
);
