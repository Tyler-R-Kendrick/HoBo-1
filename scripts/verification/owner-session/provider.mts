import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { OwnerSignIn } from "../../../apps/cli/dist/owner-store-session.js";

const entry = fileURLToPath(import.meta.url);
const cli = new URL("../../../apps/cli/dist/", import.meta.url);
const load = createRequire(new URL("index.js", cli));
const marker = "synthetic-approval-fixture";
const modes = [
	"save",
	"ok",
	"wrong-project",
	"401",
	"403",
	"503",
	"timeout",
	"ok",
	"forget",
	"empty",
	"expired",
] as const;

async function child(mode: string, address: string) {
	assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);
	assert(modes.some((value) => value === mode));
	const project = join(
		process.cwd(),
		mode === "wrong-project" ? "other" : "relay",
	);
	const { composeHoboMcp } = await import(new URL("mcp-serve.js", cli).href);
	const { createTrustedVault } = await import(load.resolve("@hobo-labs/core"));
	const { createMemorySecretsPort } = await import(
		load.resolve("@hobo/identity-core")
	);
	const { saveDeviceStore, forgetDeviceStore, hasDeviceStore } = await import(
		new URL("owner-device-store.js", cli).href
	);
	const { runOwnerDevice } = await import(
		new URL("owner-device-session.js", cli).href
	);
	if (mode === "save") {
		const vault = createTrustedVault();
		vault.put("BWS_ACCESS_TOKEN", marker);
		saveDeviceStore(
			project,
			{
				HOBO_SECRET_STORE: "bitwarden",
				BWS_SERVER: "us",
				BITWARDEN_STORAGE: "secrets-manager",
				BWS_PROJECT_ID: "synthetic",
			},
			vault,
		);
		vault.clear();
		assert(hasDeviceStore(project));
		return;
	}
	if (mode === "forget") {
		forgetDeviceStore(project);
		assert(!hasDeviceStore(project));
		return;
	}
	if (mode === "empty" || mode === "wrong-project" || mode === "expired") {
		if (mode === "expired") {
			const vault = createTrustedVault();
			vault.put("OP_SERVICE_ACCOUNT_TOKEN", marker);
			saveDeviceStore(
				project,
				{
					HOBO_SECRET_STORE: "1password",
					OP_VAULT_ID: "synthetic",
					OP_SERVICE_ACCOUNT_EXPIRES_AT: new Date(0).toISOString(),
				},
				vault,
			);
			vault.clear();
		}
		let notices = 0;
		await assert.rejects(
			runOwnerDevice({
				origin: "https://owner.example.test",
				port: 0,
				announce: () => {
					notices++;
				},
				cwd: project,
				revision: "0".repeat(40),
				storePolicy: "reuse-only",
			}),
			{
				code:
					mode === "expired"
						? "HOBO_OWNER_SESSION_EXPIRED"
						: "HOBO_OWNER_REUSE_UNAVAILABLE",
			},
		);
		assert.equal(notices, 0);
		return;
	}
	let reads = 0;
	const ownerSignIn: OwnerSignIn = async ({ vault }) => {
		assert(vault.reveal("BWS_ACCESS_TOKEN") === marker);
		reads++;
		const reply = await fetch(address, {
			signal: AbortSignal.timeout(mode === "timeout" ? 350 : 3000),
			redirect: "error",
		});
		await reply.text();
		if (reply.status === 401 || reply.status === 403)
			return {
				kind: "refused",
				code: "HOBO_CI_BITWARDEN_API_KEY_REJECTED",
				message: "synthetic refusal",
				remediation: [],
			};
		if (reply.status !== 200) throw Error("synthetic provider outage");
		return {
			kind: "owner",
			owner: {
				id: "bitwarden",
				chosen: true,
				missing: [],
				handOffSignIn: undefined,
				opened: {
					id: "bitwarden",
					port: createMemorySecretsPort({ id: "fixture" }),
					reference: (name) => name,
				},
				infisicalFolder: undefined,
				unopened: undefined,
				stage: async () => {
					throw Error("Unexpected write");
				},
			},
		};
	};
	const mcp = composeHoboMcp({
		projectDir: project,
		remote: true,
		ephemeralOwner: true,
		output: new Writable({
			write(_chunk, _encoding, done) {
				done();
			},
		}),
		ownerSignIn,
	});
	let prompts = 0;
	mcp.session.request = async () => {
		prompts++;
		return undefined;
	};
	try {
		if (mode === "ok") assert.equal(await mcp.resumePairedStore(), true);
		else
			await assert.rejects(mcp.resumePairedStore(), {
				code:
					mode === "401" || mode === "403"
						? "HOBO_OWNER_PROVIDER_REJECTED"
						: "HOBO_OWNER_PROVIDER_UNAVAILABLE",
			});
		assert.equal(mcp.sessions.status(project, "ci").established, mode === "ok");
		assert(!mcp.sessions.status(project, "cd").established);
		assert.equal(reads, 1);
		assert.equal(prompts, 0);
		assert(hasDeviceStore(project));
	} finally {
		await mcp.close();
	}
}
async function run() {
	const home = mkdtempSync(join(tmpdir(), "owner-emulator-"));
	mkdirSync(join(home, "relay"));
	mkdirSync(join(home, "other"));
	let mode: string = "";
	let reads = 0;
	const server = createServer((req, res) => {
		assert.equal(req.method, "GET");
		assert.equal(req.url, "/");
		assert.equal(req.headers.authorization, undefined);
		reads++;
		if (mode !== "timeout")
			res.writeHead(mode === "ok" ? 200 : Number(mode)).end();
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		assert(address instanceof Object && "port" in address);
		for (const step of modes) {
			mode = step;
			const { stdout, stderr } = await promisify(execFile)(
				process.execPath,
				[entry, mode, `http://127.0.0.1:${address.port}`],
				{
					cwd: home,
					timeout: 30000,
					env: {
						PATH: process.env.PATH,
						HOME: home,
						TMPDIR: home,
						XDG_STATE_HOME: join(home, "state"),
						XDG_CONFIG_HOME: join(home, "config"),
					},
				},
			);
			assert(!(stdout + stderr).includes(marker));
		}
		assert.equal(reads, 6);
		console.log(
			JSON.stringify({
				isolatedProcesses: modes.length,
				emulatedReads: reads,
				signInPrompts: 0,
			}),
		);
	} finally {
		server.closeAllConnections();
		server.close();
		rmSync(home, { recursive: true, force: true });
	}
}
if (process.argv.length === 2) await run();
else {
	const [, , mode, address] = process.argv;
	assert(mode && address && process.argv.length === 4);
	assert.equal(process.env.HOME, process.cwd());
	assert.equal(process.env.XDG_STATE_HOME, join(process.cwd(), "state"));
	await child(mode, address);
}
