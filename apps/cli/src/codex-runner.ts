import { spawn } from "node:child_process";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { HarnessRunner } from "@hobo/ci-agent/ai-sdk";
import { type CodexGrant, createCodexSession } from "./codex-session.js";
import { parseJsonObject } from "./json.js";

export type CodexHost = {
	readonly profile: string;
	readonly grant: CodexGrant;
	readonly executable: string;
};

export function createCodexRunner(
	host: CodexHost,
	instructions: string,
): HarnessRunner {
	return {
		async run({ prompt, signal }) {
			signal.throwIfAborted();
			const { profile, executable } = host;
			if (
				!isAbsolute(profile) ||
				!isAbsolute(executable) ||
				(await realpath(profile)) !== profile ||
				process.getuid === undefined
			)
				throw new Error("Codex requires an isolated local profile");
			const stat = await lstat(profile);
			if (
				!stat.isDirectory() ||
				stat.uid !== process.getuid() ||
				(stat.mode & 0o077) !== 0
			)
				throw new Error("Codex requires an owner-only profile");
			const files = await readdir(profile, { withFileTypes: true });
			const blocked = new Set([
				"config.toml",
				"hooks.json",
				"agents.md",
				"agents.override.md",
				".agents",
				".codex",
				"mcp.json",
				"managed_config.toml",
			]);
			if (
				files.some(
					(file) =>
						file.isSymbolicLink() || blocked.has(file.name.toLowerCase()),
				)
			)
				throw new Error(
					"Codex requires a dedicated profile without configuration",
				);
			if (files.some((file) => file.name === "auth.json")) {
				const auth = await lstat(join(profile, "auth.json"));
				if (
					!auth.isFile() ||
					auth.nlink !== 1 ||
					auth.uid !== stat.uid ||
					(auth.mode & 0o077) !== 0
				)
					throw new Error("Codex requires private credential storage");
			}
			if (
				Buffer.byteLength(prompt) > 131072 ||
				Buffer.byteLength(instructions) > 32768
			)
				throw new Error("Codex input exceeds the approved limit");
			signal.throwIfAborted();
			const cwd = await mkdtemp(join(tmpdir(), "hobo-inference-"));
			try {
				const child = spawn(
					executable,
					[
						"-c",
						'cli_auth_credentials_store="file"',
						"-c",
						'forced_login_method="chatgpt"',
						"-c",
						'web_search="disabled"',
						"-c",
						"features.shell_tool=false",
						"-c",
						"features.hooks=false",
						"-c",
						"features.multi_agent=false",
						"-c",
						"features.view_image=false",
						...[
							"apps",
							"plugins",
							"remote_plugin",
							"image_generation",
							"browser_use",
							"computer_use",
							"in_app_browser",
							"shell_snapshot",
							"unified_exec",
						].flatMap((feature) => ["-c", `features.${feature}=false`]),
						"app-server",
					],
					{
						cwd,
						env: {
							HOME: profile,
							CODEX_HOME: profile,
							PATH: "/usr/bin:/bin",
							HTTPS_PROXY: process.env.HTTPS_PROXY,
							HTTP_PROXY: process.env.HTTP_PROXY,
							SSL_CERT_FILE: process.env.SSL_CERT_FILE,
						},
						stdio: ["pipe", "pipe", "ignore"],
						detached: true,
					},
				);
				const close = new Promise<void>((resolve) =>
					child.once("close", () => resolve()),
				);
				let stopped = false;
				const stop = () => {
					if (stopped || !child.pid) return;
					stopped = true;
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						if (child.exitCode === null && child.signalCode === null)
							child.kill("SIGKILL");
					}
				};
				child.once("exit", stop);
				const deadline = AbortSignal.any([
					signal,
					AbortSignal.timeout(host.grant.approve ? 1_950_000 : 120_000),
				]);
				deadline.addEventListener("abort", stop, { once: true });
				child.on("error", stop);
				child.stdin.on("error", stop);
				let bytes = 0;
				child.stdout.on("data", (chunk: Buffer) => {
					bytes += chunk.length;
					if (bytes > 4194304) stop();
				});
				const lines = createInterface({ input: child.stdout });
				try {
					deadline.throwIfAborted();
					const session = createCodexSession(
						host.grant,
						instructions,
						prompt,
						(request) => {
							deadline.throwIfAborted();
							child.stdin.write(`${JSON.stringify(request)}\n`);
						},
					);
					session.start();
					for await (const line of lines) {
						deadline.throwIfAborted();
						if (bytes > 4194304) break;
						const reply = await session.receive(parseJsonObject(line));
						if (reply) {
							deadline.throwIfAborted();
							return reply;
						}
					}
				} catch {
					deadline.throwIfAborted();
				} finally {
					deadline.removeEventListener("abort", stop);
					lines.close();
					stop();
					await close;
				}
				deadline.throwIfAborted();
				throw new Error("Codex inference unavailable or unauthorized");
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		},
	};
}
