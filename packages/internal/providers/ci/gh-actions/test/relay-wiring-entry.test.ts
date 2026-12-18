import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { toJsonString } from "@bufbuild/protobuf";
import { ConfigurationSchema } from "@hobo/ci-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { GithubAppTransport } from "../src/github.js";
import { startRelayFromEnvironment } from "../src/main.js";
import { config, NOW, run, SECRET } from "./fixtures.js";

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = z.object({ port: z.number() }).parse(server.address());
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
	return address.port;
}

const TOKEN = "synthetic-relay-reader-token-".repeat(2);
const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function recordingGithub() {
	const paths: string[] = [];
	const github = {
		appRequest: async (path: string) => {
			paths.push(path);
			return new Response(null, { status: 500 });
		},
		request: async (_installationId: number, path: string) => {
			paths.push(path);
			return new Response(null, { status: 500 });
		},
	} satisfies GithubAppTransport;
	return { github, paths };
}

async function relay(flags: Readonly<{ [name: string]: string }>) {
	const directory = mkdtempSync(join(tmpdir(), "hobo-relay-wiring-entry-"));
	directories.push(directory);
	const keyPath = join(directory, "app-key.pem");
	const tokenPath = join(directory, "tokens.json");
	const configPath = join(directory, "config.json");
	const webhookPath = join(directory, "webhook-secret");
	writeFileSync(webhookPath, SECRET, { mode: 0o600 });
	const pair = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	writeFileSync(keyPath, pair.privateKey, { mode: 0o600 });
	writeFileSync(
		tokenPath,
		JSON.stringify({
			tokens: [
				{
					accountId: "account-a",
					tokenSha256: createHash("sha256").update(TOKEN).digest("hex"),
					installationIds: [10],
					scopes: ["policy:read"],
				},
			],
		}),
		{ mode: 0o600 },
	);
	writeFileSync(configPath, toJsonString(ConfigurationSchema, config()));
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const { github, paths } = recordingGithub();
	const running = await startRelayFromEnvironment(
		{
			HOBO_CI_PUBLIC_URL: origin,
			HOBO_CI_HOST: "127.0.0.1",
			HOBO_CI_PORT: String(port),
			HOBO_CI_ALLOW_INSECURE_LOOPBACK: "1",
			HOBO_CI_GITHUB_APP_ID: "123",
			HOBO_CI_GITHUB_APP_KEY_FILE: keyPath,
			HOBO_CI_CONTROL_TOKENS_FILE: tokenPath,
			HOBO_CI_WEBHOOK_SECRET_FILE: webhookPath,
			HOBO_CI_DB: join(directory, "relay.sqlite"),
			HOBO_CI_CONFIG: configPath,
			...flags,
		},
		{ github },
	);
	await running.service.checkReadiness();
	return {
		running,
		origin,
		paths,
		wiringDb: join(directory, "relay-wiring.sqlite"),
	};
}

function completedRun() {
	const body = JSON.stringify({
		action: "completed",
		installation: { id: 10 },
		repository: {
			id: 101,
			full_name: "org/repo",
			private: true,
			default_branch: "main",
		},
		workflow_run: {
			...run(),
			name: "CI",
			created_at: NOW,
			status: "completed",
			conclusion: "failure",
			actor: { id: 123, login: "octocat" },
		},
		sender: { login: "octocat" },
	});
	return {
		body,
		signature: `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
	};
}

async function deliver(origin: string): Promise<number> {
	const { body, signature } = completedRun();
	const response = await fetch(`${origin}/ci/github/webhooks`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": "workflow_run",
			"x-github-delivery": "delivery-run-1",
			"x-hub-signature-256": signature,
		},
		body,
	});
	await response.body?.cancel();
	return response.status;
}

function storedRuns(path: string): number {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const row = z
			.object({ runs: z.number() })
			.parse(db.prepare("SELECT count(*) AS runs FROM insight_runs").get());
		return row.runs;
	} finally {
		db.close();
	}
}

describe("the relay entry's wiring", () => {
	it("with retry and the read API on, folds an accepted webhook into authenticated run history", async () => {
		const { running, origin, wiringDb } = await relay({
			HOBO_CI_AUTO_RETRY: "1",
			HOBO_CI_READ_API: "1",
		});
		try {
			expect(running.wiring?.flags).toMatchObject({
				autoRetry: true,
				readApi: true,
				relayJobs: { answer: false },
			});
			expect(await deliver(origin)).toBeLessThan(300);
			await vi.waitFor(() => expect(storedRuns(wiringDb)).toBe(1));

			expect(await running.wiring?.afterPoll([])).toBeUndefined();

			const runs = await fetch(
				`${origin}/ci/accounts/self/runs?repository=org/repo`,
				{ headers: { authorization: `Bearer ${TOKEN}` } },
			);
			expect(runs.status).toBe(200);
			expect(await runs.json()).toMatchObject({ runs: [{ id: 11 }] });
			const anonymous = await fetch(`${origin}/ci/accounts/self/runs`);
			expect(anonymous.status).toBe(401);
			await anonymous.body?.cancel();
			const policy = await fetch(`${origin}/ci/accounts/self/policy`, {
				headers: { authorization: `Bearer ${TOKEN}` },
			});
			expect(policy.status).toBe(200);
			await policy.body?.cancel();
		} finally {
			await running.stop();
		}
	});

	it("with every flag off, has no wiring and serves no run history", async () => {
		const { running, origin, wiringDb, paths } = await relay({});
		try {
			expect(running.wiring).toBeUndefined();
			expect(await deliver(origin)).toBeLessThan(300);
			const runs = await fetch(`${origin}/ci/accounts/self/runs`, {
				headers: { authorization: `Bearer ${TOKEN}` },
			});
			expect(runs.status).toBe(404);
			await runs.body?.cancel();
			expect(existsSync(wiringDb)).toBe(false);
			expect(paths.filter((path) => path.includes("/rerun"))).toEqual([]);
		} finally {
			await running.stop();
		}
	});
});
