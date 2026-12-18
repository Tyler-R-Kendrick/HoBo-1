import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "vitest";
import { CI_HELP } from "../src/ci-help.js";
import { CREDENTIAL_BINDINGS_FILE } from "../src/credentials-opensesame.js";
import { isJsonObject, isJsonString, parseJsonValue } from "../src/json.js";
import { typescriptLoaderFile } from "../src/typescript-loader-file.js";

// The composed `hobo` binary itself under HOBO_CREDENTIALS=opensesame (ADR-0170),
// with @hobo/adapter-opensesame's stand-in found on PATH as `opensesame`. The
// stand-in's knobs reach it from its wrapper, because the adapter passes
// OpenSesame only its allowlist and the bin's fixed passEnv.

const HOBO_SOURCE_BIN = fileURLToPath(
	new URL("../src/bin/hobo.ts", import.meta.url),
);
const HOBO_BIN = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const HOBO_MCP_BIN = fileURLToPath(
	new URL("../dist/bin/hobo-mcp.js", import.meta.url),
);
const FAKE_OPENSESAME = fileURLToPath(
	new URL(
		"../../../packages/internal/providers/secrets/opensesame/test/fixtures/fake-opensesame.mts",
		import.meta.url,
	),
);
const TYPESCRIPT_LOADER = typescriptLoaderFile();
const RUN_TIMEOUT_MS = 180_000;
const CAN_TRUST_PATH =
	process.platform === "win32" ||
	[0, process.geteuid?.()].includes(statSync("/").uid);
const describeTrustedPath = CAN_TRUST_PATH
	? describe.concurrent
	: describe.skip;
it.runIf(process.env.GITHUB_ACTIONS === "true" && !CAN_TRUST_PATH)(
	"OpenSesame credential boundary suites have a trusted PATH in GitHub Actions",
	({ expect }) => {
		expect.fail(
			"OpenSesame credential boundary tests require a trusted system PATH in GitHub Actions; refusing to skip them.",
		);
	},
);
const COMPOSED_HOBO_OPENSESAME =
	"the composed hobo binary under HOBO_CREDENTIALS=opensesame";

const BINDINGS = {
	bindings: [
		{
			locator: "hobo-token://vercel/deploy",
			connection: "conn://acme/vercel",
			provider: "vercel",
			env_name: "VERCEL_TOKEN",
			paths: ["/v9/projects"],
			methods: ["GET"],
			projection: "legacy-token",
		},
	],
};

interface Dirs {
	readonly root: string;
	/** The project: it holds hobo.credentials.json. */
	readonly work: string;
	/** A directory with no bindings, to start the bin from. */
	readonly elsewhere: string;
	readonly binDir: string;
	readonly scratch: string;
}

/**
 * Directories of the test's own, so the cases (each a process composing the
 * whole CLI, mostly waiting on it) run concurrently.
 */
function dirsFor({ onTestFinished }: TestContext): Dirs {
	const root = mkdtempSync(join(tmpdir(), "hobo-bin-opensesame-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const dirs = {
		root,
		work: join(root, "work"),
		elsewhere: join(root, "elsewhere"),
		binDir: join(root, "bin"),
		scratch: join(root, "tmp"),
	};
	// OpenSesame refuses group/other-writable bin dirs, so the fixture must not depend on umask.
	for (const dir of [dirs.work, dirs.elsewhere, dirs.binDir, dirs.scratch]) {
		mkdirSync(dir, { mode: 0o755 });
		chmodSync(dir, 0o755);
	}
	writeFileSync(
		join(dirs.work, CREDENTIAL_BINDINGS_FILE),
		JSON.stringify(BINDINGS),
	);
	mkdirSync(join(dirs.work, ".hobo"));
	return dirs;
}

function standIn({ root, binDir }: Dirs, scenario: string): string {
	const record = join(root, "opensesame-record.json");
	writeFileSync(
		join(binDir, "node"),
		`#!/bin/sh\nexec '${process.execPath}' "$@"\n`,
	);
	chmodSync(join(binDir, "node"), 0o755);
	writeFileSync(
		join(binDir, "opensesame"),
		`#!/bin/sh\nFAKE_OPENSESAME_SCENARIO='${scenario}' FAKE_OPENSESAME_RECORD='${record}' exec '${process.execPath}' --no-warnings '${FAKE_OPENSESAME}' "$@"\n`,
	);
	chmodSync(join(binDir, "opensesame"), 0o755);
	return record;
}

interface BinRun {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
	/** The command line OpenSesame was asked to run, after `--`; absent when it was not started. */
	readonly command: readonly string[] | undefined;
	readonly childMarker: string | undefined;
	/** Whether OpenSesame was given the store passphrase. */
	readonly sawStorePassword: boolean;
}

function recorded(record: string) {
	const none = {
		command: undefined,
		marker: undefined,
		sawStorePassword: false,
	};
	if (!existsSync(record)) return none;
	const parsed = parseJsonValue(readFileSync(record, "utf8"));
	if (!isJsonObject(parsed) || !Array.isArray(parsed.argv)) return none;
	const argv = parsed.argv.filter(isJsonString);
	return {
		command: argv.slice(argv.indexOf("--") + 1),
		marker: isJsonString(parsed.sawChildMarker)
			? parsed.sawChildMarker
			: undefined,
		sawStorePassword: parsed.sawStorePassword === true,
	};
}

interface BinInput {
	readonly bin?: string;
	readonly nodeArgs?: readonly string[];
	readonly args?: readonly string[];
	readonly env: Record<string, string>;
	readonly record: string;
	readonly cwd?: string;
	/** Written to the bin's stdin, which is then closed. */
	readonly stdin?: string;
}

/** The `hobo-yard-*` event stores the runs left in their TMPDIR (C-8 of the #1593 review). */
function leftYards({ scratch }: Dirs): string[] {
	return readdirSync(scratch).filter((name) => name.startsWith("hobo-yard-"));
}

/** The TypeScript loader a source bin needs; a built bin needs none. */
function loaderFor(bin: string): string[] {
	return bin.endsWith(".ts") ? ["--import", TYPESCRIPT_LOADER] : [];
}

function runBin(
	{ root, work, binDir, scratch }: Dirs,
	input: BinInput,
): Promise<BinRun> {
	const bin = input.bin ?? HOBO_BIN;
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[
				...(input.nodeArgs ?? []),
				...loaderFor(bin),
				bin,
				...(input.args ?? []),
			],
			{
				cwd: input.cwd ?? work,
				// Built, not inherited: nothing of this test's own environment reaches the bin.
				env: {
					PATH: `${binDir}:${process.env.PATH ?? ""}`,
					HOME: root,
					HOBO_HOME: join(root, ".hobo"),
					TMPDIR: scratch,
					NODE_NO_WARNINGS: "1",
					...input.env,
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		child.stdin.end(input.stdin ?? "");
		const out: string[] = [];
		const err: string[] = [];
		child.stdout.on("data", (chunk) => out.push(String(chunk)));
		child.stderr.on("data", (chunk) => err.push(String(chunk)));
		child.on("error", reject);
		child.on("close", (status) => {
			const { command, marker, sawStorePassword } = recorded(input.record);
			resolve({
				status,
				stdout: out.join(""),
				stderr: err.join(""),
				command,
				childMarker: marker,
				sawStorePassword,
			});
		});
	});
}

describeTrustedPath(COMPOSED_HOBO_OPENSESAME, () => {
	it(
		"relaunches itself under OpenSesame with its TypeScript loader and not its --env-file, reads the bindings from --cwd, and exits as the command did",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const record = standIn(dirs, "surrogate-delivered");
			// A file holding another provider's credential: re-read in the command,
			// it would sit beside the surrogate (C-1 of the #1593 review).
			const envFile = join(dirs.root, "fixture.env");
			writeFileSync(
				envFile,
				"CLOUDFLARE_API_TOKEN=cf_dummy_marker_not_a_secret\nCLOUDFLARE_ACCOUNT_ID=acct_dummy\n",
			);
			// Started where there are no bindings: they are read from --cwd (C-7).
			const run = await runBin(dirs, {
				bin: HOBO_SOURCE_BIN,
				nodeArgs: [`--env-file=${envFile}`],
				args: ["--cwd", dirs.work, "recipes"],
				env: { HOBO_CREDENTIALS: "opensesame" },
				record,
				cwd: dirs.elsewhere,
			});
			expect(run.stderr.match(/^hobo: .*$/gmu)).toEqual([
				"hobo: not passed to the run under OpenSesame: --env-file (a Node option reaches it only when it reads no environment or code from disk)",
			]);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toMatch(/recipes\s+listed/u);
			// The bin started OpenSesame, and asked it to run this same invocation,
			// TypeScript loader included (without it the command could not load),
			// --env-file left out.
			expect(run.command).toEqual([
				process.execPath,
				"--import",
				TYPESCRIPT_LOADER,
				HOBO_SOURCE_BIN,
				"--cwd",
				dirs.work,
				"recipes",
			]);
			expect(run.childMarker).toBe("1");
			expect(leftYards(dirs)).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);

	it(
		"answers --help without starting OpenSesame, with no bindings anywhere",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const record = standIn(dirs, "surrogate-delivered");
			const run = await runBin(dirs, {
				args: ["--help"],
				env: { HOBO_CREDENTIALS: "opensesame" },
				record,
				cwd: dirs.elsewhere,
			});
			expect(run.stderr).not.toMatch(/^hobo: /mu);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toMatch(/^HoBo CLI/u);
			expect(run.command).toBeUndefined();
			expect(leftYards(dirs)).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);
});

it("rejects a missing binding file before starting the credential provider", async (context) => {
	const { expect } = context;
	const dirs = dirsFor(context);
	const run = await runBin(dirs, {
		args: ["plan"],
		env: { HOBO_CREDENTIALS: "opensesame" },
		record: join(dirs.root, "unused-record.json"),
		cwd: dirs.elsewhere,
	});
	expect(run.status, run.stderr).toBe(1);
	expect(run.stderr).toContain("OPENSESAME_BINDINGS_UNREADABLE");
	expect(run.stdout).toBe("");
	expect(run.command).toBeUndefined();
	expect(leftYards(dirs)).toEqual([]);
});

describe("the composed hobo binary's owner keys", () => {
	it(
		"renders help without opening the owner store for a retained Pulumi workspace",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const run = await runBin(dirs, {
				bin: HOBO_SOURCE_BIN,
				args: ["ci", "--help"],
				env: {
					HOBO_PULUMI_LIVE: "1",
					HOBO_PULUMI_WORKDIR: join(dirs.root, "retained"),
					HOBO_SECRET_STORE: "unavailable-fixture",
				},
				record: join(dirs.root, "unused-record.json"),
				cwd: dirs.elsewhere,
			});
			expect(run.status, run.stderr).toBe(0);
			expect(run.stderr).not.toContain("HOBO_OWNER_STORE_UNAVAILABLE");
			expect(run.stdout).toBe(CI_HELP);
		},
		RUN_TIMEOUT_MS,
	);
});

describeTrustedPath("hobo-mcp under HOBO_CREDENTIALS=opensesame", () => {
	it(
		"relaunches under OpenSesame, given the store passphrase, and serves MCP through it",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const record = standIn(dirs, "surrogate-delivered");
			const run = await runBin(dirs, {
				bin: HOBO_MCP_BIN,
				env: {
					HOBO_CREDENTIALS: "opensesame",
					OPENSESAME_STORE_PASSWORD: "dummy-not-a-secret",
				},
				record,
				stdin: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
			});
			expect(run.stderr).not.toMatch(/^hobo: /mu);
			expect(run.status, run.stderr).toBe(0);
			// The same invocation: the built bin, with no loader to carry over.
			expect(run.command).toEqual([process.execPath, HOBO_MCP_BIN]);
			expect(run.childMarker).toBe("1");
			expect(leftYards(dirs)).toEqual([]);
			expect(run.sawStorePassword).toBe(true);
			// The relaunched server answered on the stdout the client reads.
			const reply = parseJsonValue(run.stdout.trim());
			expect(isJsonObject(reply) && reply.id).toBe(1);
			expect(isJsonObject(reply) && isJsonObject(reply.result)).toBe(true);
		},
		RUN_TIMEOUT_MS,
	);

	it(
		"a relaunched server holding a placeholder says so on one line, not a stack trace",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const record = standIn(dirs, "plugin-absent");
			const run = await runBin(dirs, {
				bin: HOBO_MCP_BIN,
				env: {
					HOBO_CREDENTIALS: "opensesame",
					OPENSESAME_STORE_PASSWORD: "dummy-not-a-secret",
				},
				record,
				stdin: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
			});
			expect(run.status, run.stderr).toBe(1);
			expect(run.command, run.stderr).toBeDefined();
			// The composed server's refusal, then the parent's reading of the run.
			expect(run.stderr).toMatch(/^hobo: OPENSESAME_PLACEHOLDERS_ONLY: /mu);
			expect(run.stderr).toMatch(/^hobo: placeholders_only: /mu);
			expect(run.stderr).not.toMatch(/^\s+at /mu);
			expect(run.stdout).toBe("");
			expect(leftYards(dirs)).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);

	it(
		"without the store passphrase, starts nothing and says why on one line",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const record = standIn(dirs, "surrogate-delivered");
			const run = await runBin(dirs, {
				bin: HOBO_MCP_BIN,
				env: { HOBO_CREDENTIALS: "opensesame" },
				record,
				stdin: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
			});
			expect(run.status, run.stderr).toBe(1);
			expect(run.stderr).toMatch(
				/^hobo: OPENSESAME_STORE_PASSWORD_REQUIRED: [^\n]*\n$/u,
			);
			expect(run.stdout).toBe("");
			expect(run.command).toBeUndefined();
			expect(leftYards(dirs)).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);
});

/**
 * Start a composed binary, and send it `signal` once `ready` says it is up;
 * resolves with how it ended. A process that swallows the signal is killed.
 */
function signalBin(
	{ root, elsewhere, scratch }: Dirs,
	bin: string,
	args: readonly string[],
	ready: (stderr: string) => boolean,
	signal: NodeJS.Signals,
): Promise<{
	code: number | null;
	signal: NodeJS.Signals | null;
	stderr: string;
}> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [...loaderFor(bin), bin, ...args], {
			cwd: elsewhere,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: root,
				HOBO_HOME: join(root, ".hobo"),
				TMPDIR: scratch,
				NODE_NO_WARNINGS: "1",
			},
			// stdin stays open: hobo-mcp serves it until it ends.
			stdio: ["pipe", "ignore", "pipe"],
		});
		const err: string[] = [];
		let sent = false;
		const poll = setInterval(() => {
			if (sent || !ready(err.join(""))) return;
			sent = true;
			child.kill(signal);
			const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
			child.on("close", () => clearTimeout(deadline));
		}, 50);
		child.stderr.on("data", (chunk) => err.push(String(chunk)));
		child.on("error", reject);
		child.on("close", (code, ended) => {
			clearInterval(poll);
			resolve({ code, signal: ended, stderr: err.join("") });
		});
	});
}

describe.concurrent("the composed binaries' own event store, on a signal", () => {
	it(
		"hobo removes it on a signal it has no other handler for, and still ends by it",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			// `serve control` stops gracefully on SIGINT and SIGTERM and has no SIGHUP
			// handler: SIGHUP finds only the entry point's.
			const ended = await signalBin(
				dirs,
				HOBO_BIN,
				["serve", "control", "--port", "0"],
				(stderr) => stderr.includes("hobo serve control: http"),
				"SIGHUP",
			);
			expect(ended.signal, ended.stderr).toBe("SIGHUP");
			expect(leftYards(dirs)).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);

	it(
		"hobo-mcp removes it on SIGTERM while it serves, and still ends by it",
		async (context) => {
			const { expect } = context;
			const dirs = dirsFor(context);
			const ended = await signalBin(
				dirs,
				HOBO_MCP_BIN,
				[],
				() => leftYards(dirs).length > 0,
				"SIGTERM",
			);
			expect(ended.signal, ended.stderr).toBe("SIGTERM");
			expect(leftYards(dirs)).toEqual([]);
		},
		RUN_TIMEOUT_MS,
	);
});

it(
	"inspects an undeclared checkout before opening a credential provider or Yard",
	async (context) => {
		const { expect } = context;
		const dirs = dirsFor(context);
		writeFileSync(join(dirs.elsewhere, "index.html"), "<h1>Launch</h1>");
		const record = standIn(dirs, "surrogate-delivered");
		const run = await runBin(dirs, {
			args: ["inspect", "source", "--json"],
			env: { HOBO_CREDENTIALS: "opensesame" },
			record,
			cwd: dirs.elsewhere,
		});
		expect(run.status, run.stderr).toBe(0);
		expect(run.command).toBeUndefined();
		expect(JSON.parse(run.stdout)).toMatchObject({
			data: { settings: { kind: "static" } },
		});
		expect(leftYards(dirs)).toEqual([]);
	},
	RUN_TIMEOUT_MS,
);
