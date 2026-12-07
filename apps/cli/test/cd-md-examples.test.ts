import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPLOY_SUBCOMMANDS } from "@hobo/commands";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";

const PACKAGE = join(import.meta.dirname, "..");
const REPO = join(PACKAGE, "..", "..");
const BIN = join(PACKAGE, "dist", "bin", "hobo.js");
const CD_MD = readFileSync(join(PACKAGE, "CD.md"), "utf8");
const SHELL_REFUSAL =
	/Unknown option|HOBO_CLI_USAGE|HOBO_NO_BINDLE|No Bindle here/;

/** `hobo …` lines of ```sh fences and `hobo …` inline code spans. */
function examples(markdown: string): string[] {
	const out: string[] = [];
	for (const fence of markdown.matchAll(/```sh\n([\s\S]*?)```/g))
		for (const line of (fence[1] ?? "").split("\n"))
			if (line.trim().startsWith("hobo ")) out.push(line.trim());
	const prose = markdown.replace(/```[\s\S]*?```/g, "");
	for (const span of prose.matchAll(/`(hobo [^`]+)`/g))
		out.push((span[1] ?? "").trim());
	return [...new Set(out)];
}

function argvOf(example: string): string[] {
	const argv = example
		.split(/\s+/)
		.slice(1)
		.map((token) => token.replace(/^"|"$/g, ""));
	const port = argv.indexOf("--port");
	if (port >= 0) argv[port + 1] = "0";
	return [...argv, "--simulate", "--json"];
}

type Ran = Readonly<{ code: number | null; output: string }>;

function runBinary(argv: readonly string[], home: string): Promise<Ran> {
	const serve = argv[0] === "serve";
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [BIN, ...argv], {
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				HOBO_HOME: home,
				NODE_NO_WARNINGS: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		const collect = (chunk: Buffer) => {
			output += chunk.toString();
			// `serve cd` runs until stopped: once it has bound, it was accepted.
			if (serve && output.includes("hobo serve cd:")) child.kill("SIGTERM");
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, output });
		});
	});
}

async function inHome<Result>(
	run: (home: string) => Promise<Result>,
): Promise<Result> {
	const home = await mkdtemp(join(tmpdir(), "cd-md-"));
	try {
		return await run(home);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

const EXAMPLES = examples(CD_MD);
const SERVED = EXAMPLES.filter((example) => example.startsWith("hobo serve "));
const DISPATCHED = EXAMPLES.filter((example) => !SERVED.includes(example));
const BINARY_RUNS = existsSync(BIN)
	? [...SERVED, DISPATCHED[0] ?? "hobo deploy"]
	: [];
const binaryRan = new Map<string, Promise<Ran>>();

beforeAll(() => {
	for (const example of BINARY_RUNS)
		binaryRan.set(
			example,
			inHome((home) => runBinary(argvOf(example), home)),
		);
});

describe("CD.md examples", () => {
	it("are concrete commands (no <placeholder>, [optional] or a|b)", () => {
		expect(EXAMPLES.length).toBeGreaterThan(0);
		for (const example of EXAMPLES)
			expect(example, example).not.toMatch(/[<>[\]|]/);
	});

	it("cover every hobo deploy subcommand", () => {
		for (const sub of DEPLOY_SUBCOMMANDS.subcommands.keys())
			expect(
				EXAMPLES.some(
					(e) =>
						e === `hobo deploy ${sub}` || e.startsWith(`hobo deploy ${sub} `),
				),
				sub,
			).toBe(true);
	});

	it.each(
		DISPATCHED,
	)("the composed CLI accepts `%s` from the repository root without a shell refusal", async (example) => {
		const ran = await inHome(async (home) => {
			const cli = createComposedHoboCli({
				yardRuntime: createDefaultYardRuntime({
					dataDir: join(home, "runtime"),
					projectDir: REPO,
				}),
				requireRealExecution: true,
			});
			return cli.run(argvOf(example), {
				cwd: REPO,
				env: { PATH: process.env.PATH ?? "", HOME: home, HOBO_HOME: home },
			});
		});
		expect(`${ran.stdout}${ran.stderr}`).not.toMatch(SHELL_REFUSAL);
	});

	it.skipIf(BINARY_RUNS.length === 0).each(BINARY_RUNS)(
		"the built binary accepts `%s` without a shell refusal",
		{ timeout: 60_000 },
		async (example) => {
			const ran = await binaryRan.get(example);
			expect(ran?.output).not.toMatch(SHELL_REFUSAL);
		},
	);
});
