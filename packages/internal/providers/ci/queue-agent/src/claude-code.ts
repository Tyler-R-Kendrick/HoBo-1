import { spawn } from "node:child_process";
import { access, constants, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { RESOLUTION_INSTRUCTIONS } from "./ai-sdk-engine.js";
import { HARNESS_ANSWER_FORMAT } from "./harness-engine.js";
import {
	type HarnessFactory,
	HarnessFailure,
	type HarnessSession,
} from "./harness-registry.js";

export interface ClaudeCodeOptions {
	readonly executable: string;
	readonly model: string;
	readonly instructions?: string;
	readonly authorize: HarnessFactory["authorize"];
	readonly credential: (signal: AbortSignal) => Promise<string | undefined>;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	readonly timeoutMs: number;
}

const count = z.int().nonnegative();
const envelope = z.object({
	type: z.literal("result"),
	subtype: z.literal("success"),
	is_error: z.literal(false),
	num_turns: z.literal(1),
	stop_reason: z.literal("end_turn").optional(),
	result: z.string().min(1),
	modelUsage: z.record(z.string(), z.object({})),
	usage: z.object({
		input_tokens: count,
		output_tokens: count,
		cache_creation_input_tokens: count,
		cache_read_input_tokens: count,
	}),
});

function readResult(
	data: Buffer,
	options: ClaudeCodeOptions,
	credential: string,
) {
	try {
		const reply = envelope.parse(
			JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)),
		);
		const models = Object.keys(reply.modelUsage);
		const usage = reply.usage;
		const inputTokens =
			usage.input_tokens +
			usage.cache_creation_input_tokens +
			usage.cache_read_input_tokens;
		const outputTokens = usage.output_tokens;
		if (
			models.length !== 1 ||
			models[0] !== options.model ||
			inputTokens > options.maxInputTokens ||
			outputTokens > options.maxOutputTokens ||
			!inputTokens ||
			!outputTokens ||
			Buffer.byteLength(reply.result) > 1_048_576 ||
			reply.result.includes(credential) ||
			!z.object({}).safeParse(JSON.parse(reply.result)).success
		)
			throw new HarnessFailure("invalid-output");
		return { text: reply.result, usage: { inputTokens, outputTokens } };
	} catch {
		throw new HarnessFailure("invalid-output");
	}
}

function runChild(
	options: ClaudeCodeOptions,
	root: string,
	prompt: string,
	signal: AbortSignal,
) {
	const home = join(root, "home");
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	const helper =
		'require("node:net").connect(process.argv[1]).pipe(process.stdout)';
	const apiKeyHelper = [
		quote(process.execPath),
		"-e",
		quote(helper),
		quote(join(home, "access")),
	].join(" ");
	const instructions =
		options.instructions ??
		[RESOLUTION_INSTRUCTIONS, HARNESS_ANSWER_FORMAT].join("\n");
	signal.throwIfAborted();
	const child = spawn(
		options.executable,
		[
			"--bare",
			"-p",
			"--tools",
			"",
			"--strict-mcp-config",
			"--no-session-persistence",
			"--disable-slash-commands",
			"--permission-mode",
			"dontAsk",
			"--max-turns",
			"1",
			"--output-format",
			"json",
			"--model",
			options.model,
			"--system-prompt",
			instructions,
			"--settings",
			JSON.stringify({ apiKeyHelper }),
		],
		{
			detached: true,
			cwd: join(root, "work"),
			stdio: ["pipe", "pipe", "ignore"],
			env: {
				HOME: home,
				TMPDIR: root,
				PATH: "/usr/bin:/bin",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(options.maxOutputTokens),
			},
		},
	);
	return new Promise<Buffer>((resolve, reject) => {
		let failure: HarnessFailure | undefined;
		const chunks: Buffer[] = [];
		let bytes = 0;
		let stopped = false;
		function stop() {
			if (!child.pid || stopped) return;
			stopped = true;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error) {
				if (
					!(error instanceof Error && "code" in error && error.code === "ESRCH")
				) {
					failure = new HarnessFailure("cleanup");
					child.kill("SIGKILL");
				}
			}
		}
		function interrupt() {
			failure = new HarnessFailure("interrupted");
			stop();
		}
		function failed() {
			failure ??= new HarnessFailure("failed");
			stop();
		}
		child.once("error", () => {
			failure = new HarnessFailure("startup");
			stop();
		});
		child.once("exit", stop);
		child.stdout.on("error", failed);
		child.stdin.on("error", failed);
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 2_097_152) {
				failure = new HarnessFailure("invalid-output");
				stop();
			} else chunks.push(chunk);
		});
		child.once("close", (code) => {
			signal.removeEventListener("abort", interrupt);
			stop();
			if (failure || code !== 0)
				reject(failure ?? new HarnessFailure("failed"));
			else resolve(Buffer.concat(chunks));
		});
		signal.addEventListener("abort", interrupt, { once: true });
		if (signal.aborted) interrupt();
		else child.stdin.end(prompt);
	});
}

async function broker<T>(
	signal: AbortSignal,
	operation: (signal: AbortSignal) => Promise<T>,
) {
	if (signal.aborted) throw new HarnessFailure("interrupted");
	let interrupt = () => {};
	const stopped = new Promise<never>((_, reject) => {
		interrupt = () => reject(new HarnessFailure("interrupted"));
	});
	signal.addEventListener("abort", interrupt, { once: true });
	try {
		return await Promise.race([stopped, operation(signal)]);
	} catch {
		throw new HarnessFailure(signal.aborted ? "interrupted" : "denied");
	} finally {
		signal.removeEventListener("abort", interrupt);
	}
}

async function requireGrant(options: ClaudeCodeOptions, signal: AbortSignal) {
	if ((await broker(signal, options.authorize)) !== true)
		throw new HarnessFailure("denied");
}

async function removeSession(root: string) {
	try {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	} catch {
		throw new HarnessFailure("cleanup");
	}
}

async function execute(
	options: ClaudeCodeOptions,
	prompt: string,
	signal: AbortSignal,
) {
	if (!prompt.trim() || Buffer.byteLength(prompt) > 1_048_576)
		throw new HarnessFailure("unsupported");
	signal.throwIfAborted();
	try {
		await access(options.executable, constants.X_OK);
	} catch {
		throw new HarnessFailure("startup");
	}
	signal.throwIfAborted();
	await requireGrant(options, signal);
	const credential = await broker(signal, options.credential);
	if (!credential || /\s/u.test(credential)) throw new HarnessFailure("denied");
	await requireGrant(options, signal);
	signal.throwIfAborted();
	const root = await mkdtemp(join(tmpdir(), "hobo-cc-"));
	const sockets = new Set<Socket>();
	let claimed = false;
	let delivered = false;
	const server = createServer((socket) => {
		socket.on("error", () => socket.destroy());
		if (signal.aborted || claimed) {
			socket.destroy();
			return;
		}
		claimed = true;
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		void requireGrant(options, signal).then(
			() => {
				if (signal.aborted || socket.destroyed) return socket.destroy();
				delivered = true;
				socket.end(credential);
			},
			() => socket.destroy(),
		);
	});
	try {
		const home = join(root, "home");
		await mkdir(home, { mode: 0o700 });
		await mkdir(join(root, "work"), { mode: 0o700 });
		const path = join(home, "access");
		if (Buffer.byteLength(path) > 100) throw new HarnessFailure("startup");
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, resolve);
		});
		const data = await runChild(options, root, prompt, signal);
		signal.throwIfAborted();
		if (!delivered) throw new HarnessFailure("denied");
		await requireGrant(options, signal);
		return readResult(data, options, credential);
	} finally {
		for (const socket of sockets) socket.destroy();
		if (server.listening)
			await new Promise<void>((resolve) => server.close(() => resolve()));
		await removeSession(root);
	}
}

export function createClaudeCodeFactory(
	input: ClaudeCodeOptions,
): HarnessFactory {
	const options = Object.freeze({ ...input });
	if (
		process.platform === "win32" ||
		!isAbsolute(options.executable) ||
		!/^claude-[a-z0-9-]+-\d+(?:-\d+)*$/u.test(options.model) ||
		![options.timeoutMs, options.maxInputTokens, options.maxOutputTokens].every(
			(n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647,
		)
	)
		throw new HarnessFailure("unsupported");
	return {
		id: "claude-code",
		capabilities: {
			output: "json",
			tools: "none",
			sandbox: "empty",
			streaming: false,
			continuation: false,
			accounting: "tokens",
			login: "api-key",
			unattended: true,
		},
		authorize: (signal) =>
			broker(
				AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
				options.authorize,
			),
		async open(signal) {
			const controller = new AbortController();
			let pending: ReturnType<typeof execute> | undefined;
			const session: HarnessSession = {
				async *stream(turn) {
					if (pending || controller.signal.aborted || turn.signal !== signal)
						throw new HarnessFailure("unsupported");
					const active = AbortSignal.any([
						signal,
						controller.signal,
						AbortSignal.timeout(options.timeoutMs),
					]);
					pending = execute(options, turn.prompt, active);
					const response = await pending;
					if (active.aborted) throw new HarnessFailure("interrupted");
					yield { text: response.text };
					yield { usage: response.usage };
				},
				abort: () => controller.abort(),
				async dispose() {
					controller.abort();
					await pending?.catch(() => {});
				},
			};
			return session;
		},
	};
}
