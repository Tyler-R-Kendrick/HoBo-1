#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "../src/lib/json-inspect.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.HOBO_EXAMPLES_BRIDGE_PORT ?? 8787);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REPO_ROOT = path.resolve(ROOT, "..");
type StationState = {
	stationId: string;
	targetId: string;
	yardId: string;
	endpointUrl: string;
	anonymous: true;
};

const stationRegistry = new Map<string, StationState>();

async function provisionAnonymousStation(input: {
	stationId: string;
	targetId: string;
	yardId: string;
}): Promise<
	| { ok: true; endpointUrl: string }
	| { ok: false; error: string; remediation: string }
> {
	if (input.targetId === "cloudflare") {
		try {
			const { provisionTemporaryEnvironmentStation } = await import(
				"../../../packages/internal/providers/cloud/cloudflare/src/temporary-station.ts"
			);
			for (const key of [
				"CLOUDFLARE_API_TOKEN",
				"CLOUDFLARE_API_KEY",
				"CF_API_TOKEN",
				"CLOUDFLARE_ACCOUNT_ID",
			] as const) {
				if (process.env[key]) delete process.env[key];
			}
			const provisioned = await provisionTemporaryEnvironmentStation({
				stationId: input.stationId,
			});
			return { ok: true, endpointUrl: provisioned.stationUrl };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
				remediation:
					"Cloudflare Temporary Accounts provision failed from local bridge. Prefer the website same-origin path: pnpm --filter @hobo/site run dev → Deploy stations.",
			};
		}
	}

	const bridgeTargets = new Set([
		"railway",
		"netlify",
		"webernetes",
		"lakebed",
	]);
	if (!bridgeTargets.has(input.targetId)) {
		return {
			ok: false,
			error: `target ${input.targetId} is not a bridge-hosted station`,
			remediation:
				"Use cloudflare, railway, netlify, webernetes, or lakebed for bridge station provision",
		};
	}
	if (
		(input.targetId === "webernetes" || input.targetId === "lakebed") &&
		!(await dockerAvailable())
	) {
		return {
			ok: false,
			error: "Docker is not available",
			remediation: "Install Docker, then redeploy the local stations",
		};
	}

	const endpointUrl = `http://${HOST}:${PORT}/stations/${encodeURIComponent(input.stationId)}`;
	return { ok: true, endpointUrl };
}

function stationPage(state: StationState): string {
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>HoBo Environment Station</title></head>
<body data-hobo-station="${state.targetId}" data-anonymous="true">
  <h1>HoBo Environment Station</h1>
  <p>provider=${state.targetId} · yard=${state.yardId}</p>
  <p>Anonymous operator bootstrap — no Bindle / app code on this station yet.</p>
  <pre>${JSON.stringify({ ok: true, kind: "hobo-environment-station", ...state }, null, 2)}</pre>
</body>
</html>`;
}

function sendJson(res: ServerResponse, status: number, body: JsonValue) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"access-control-allow-origin": "*",
		"access-control-allow-methods": "GET,POST,OPTIONS",
		"access-control-allow-headers": "content-type",
		"content-length": Buffer.byteLength(payload),
	});
	res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function run(
	command: string,
	args: readonly string[],
	cwd = REPO_ROOT,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, [...args], {
			cwd,
			env: process.env,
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

async function dockerAvailable(): Promise<boolean> {
	const result = await run("docker", ["info"]);
	return result.code === 0;
}

const server = createServer(async (req, res) => {
	const method = req.method ?? "GET";
	const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

	if (method === "OPTIONS") {
		res.writeHead(204, {
			"access-control-allow-origin": "*",
			"access-control-allow-methods": "GET,POST,OPTIONS",
			"access-control-allow-headers": "content-type",
		});
		res.end();
		return;
	}

	if (method === "GET" && url.pathname === "/health") {
		const docker = await dockerAvailable();
		sendJson(res, 200, {
			ok: true,
			docker,
		});
		return;
	}

	if (method === "GET" && url.pathname.startsWith("/stations/")) {
		const stationId = decodeURIComponent(
			url.pathname.slice("/stations/".length),
		);
		const state = stationRegistry.get(stationId);
		if (!state) {
			sendJson(res, 404, { error: `unknown station ${stationId}` });
			return;
		}
		if (url.searchParams.get("format") === "json") {
			sendJson(res, 200, state);
			return;
		}
		const html = stationPage(state);
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"access-control-allow-origin": "*",
			"content-length": Buffer.byteLength(html),
		});
		res.end(html);
		return;
	}

	if (method === "POST" && url.pathname === "/station") {
		const raw = await readBody(req);
		let body: {
			stationId?: string;
			targetId?: string;
			yardId?: string;
			homeStationId?: string;
		};
		try {
			body = JSON.parse(raw) as typeof body;
		} catch {
			sendJson(res, 400, { error: "invalid JSON body" });
			return;
		}
		if (!body.stationId || !body.targetId || !body.yardId) {
			sendJson(res, 400, {
				error: "stationId, targetId, and yardId required",
			});
			return;
		}
		const result = await provisionAnonymousStation({
			stationId: body.stationId,
			targetId: body.targetId,
			yardId: body.yardId,
		});
		if (!result.ok) {
			sendJson(res, 503, {
				error: result.error,
				remediation: result.remediation,
			});
			return;
		}
		const state: StationState = {
			stationId: body.stationId,
			targetId: body.targetId,
			yardId: body.yardId,
			endpointUrl: result.endpointUrl,
			anonymous: true,
		};
		stationRegistry.set(body.stationId, state);
		sendJson(res, 200, state);
		return;
	}

	sendJson(res, 404, { error: "not found" });
});

server.listen(PORT, HOST, () => {
	console.log(
		JSON.stringify({
			bridge: `http://${HOST}:${PORT}`,
		}),
	);
});
