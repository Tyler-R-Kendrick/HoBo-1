import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEMPORARY_STATION_TTL_MS } from "@hobo/core";

import {
	ENVIRONMENT_STATION_WORKER_MODULE,
	ENVIRONMENT_STATION_WORKER_NAME_PREFIX,
} from "./station-worker-source.js";
import type { TemporaryEnvironmentStationResult } from "./temporary-station.js";

export type CfTemporaryDeployInput = {
	readonly stationId: string;
	readonly scriptName?: string;
	readonly workerModule?: string;
	readonly cfBin?: string;
	readonly cwd?: string;
};

export const CF_CLI_VERSION = "1.0.0-rc.8";
export const CF_WRANGLER_BUNDLER_VERSION = "4.171.1";

export const CF_TEMPORARY_DEPLOY_ARGS = [
	"deploy",
	"--prebuilt",
	"--temporary-account",
] as const;

const STATION_COMPATIBILITY_DATE = "2024-11-01";
const STATION_MODULE = "station.js";
const URL_RE = /https:\/\/[a-z0-9.-]+\.workers\.dev\/?/giu;
const CLAIM_LINE_RE = /Claim URL:\s*(https:\/\/\S+)/u;
const CLAIM_RE = /https:\/\/[^\s]*claim[^\s]*/giu;

export function parseCfTemporaryOutput(stdout: string, stderr: string) {
	const text = `${stdout}\n${stderr}`;
	const workers = [...text.matchAll(URL_RE)].map((match) =>
		match[0].replace(/\/$/u, ""),
	);
	const claims = [...text.matchAll(CLAIM_RE)].map((match) => match[0]);
	const claimUrl =
		text.match(CLAIM_LINE_RE)?.[1] ??
		claims[0] ??
		workers.find((url) => /claim/iu.test(url)) ??
		"";
	const stationUrl = workers.find(
		(url) => !/claim/iu.test(url) && url !== claimUrl,
	);
	if (!stationUrl) {
		throw new Error(
			"cf deploy --temporary-account succeeded but no workers.dev URL was parsed",
		);
	}
	if (!claimUrl) {
		throw new Error(
			"cf deploy --temporary-account succeeded but no claim URL was parsed",
		);
	}
	return { stationUrl, claimUrl };
}

async function writeStationBuildOutput(
	work: string,
	scriptName: string,
	workerModule: string,
): Promise<void> {
	const output = path.join(work, ".cloudflare", "output", "v1");
	const bundle = path.join(output, "workers", "default", "bundle");
	await mkdir(bundle, { recursive: true });
	await writeFile(path.join(work, STATION_MODULE), workerModule, "utf8");
	await writeFile(path.join(bundle, STATION_MODULE), workerModule, "utf8");
	await writeFile(
		path.join(output, "config.json"),
		`${JSON.stringify({ buildContext: { isPreview: false } })}\n`,
		"utf8",
	);
	await writeFile(
		path.join(output, "workers", "default", "worker.config.json"),
		`${JSON.stringify({
			name: scriptName,
			compatibilityDate: STATION_COMPATIBILITY_DATE,
			manifest: {
				type: "complete",
				mainModule: STATION_MODULE,
				modules: { [STATION_MODULE]: { type: "esm" } },
			},
		})}\n`,
		"utf8",
	);
}

function run(
	command: string,
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, [...args], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("close", (code) => {
			resolve({ code: code ?? 1, stdout, stderr });
		});
		child.on("error", (error) => {
			resolve({ code: 1, stdout, stderr: error.message });
		});
	});
}

export async function deployTemporaryWithCf(
	input: CfTemporaryDeployInput,
): Promise<TemporaryEnvironmentStationResult> {
	const scriptName =
		input.scriptName ??
		`${ENVIRONMENT_STATION_WORKER_NAME_PREFIX}-${input.stationId
			.replace(/[^a-z0-9]+/giu, "-")
			.slice(0, 32)
			.toLowerCase()}`;
	const work =
		input.cwd ?? path.join(tmpdir(), `hobo-cf-temp-station-${Date.now()}`);
	await writeStationBuildOutput(
		work,
		scriptName,
		input.workerModule ?? ENVIRONMENT_STATION_WORKER_MODULE,
	);

	const env = { ...process.env };
	delete env.CLOUDFLARE_API_TOKEN;
	delete env.CLOUDFLARE_API_KEY;
	delete env.CF_API_TOKEN;

	const bin = input.cfBin ?? "cf";
	const result = await run(bin, CF_TEMPORARY_DEPLOY_ARGS, work, env);
	if (result.code !== 0) {
		throw new Error(
			result.stderr.trim() ||
				result.stdout.trim() ||
				"cf deploy --temporary-account failed",
		);
	}
	const parsed = parseCfTemporaryOutput(result.stdout, result.stderr);
	return {
		stationId: input.stationId,
		scriptName,
		stationUrl: parsed.stationUrl,
		primaryUrl: parsed.stationUrl,
		claimUrl: parsed.claimUrl,
		accountId: "temporary",
		expiresAt: new Date(Date.now() + TEMPORARY_STATION_TTL_MS).toISOString(),
		providerId: "cloudflare",
		anonymous: true,
		temporary: true,
	};
}
