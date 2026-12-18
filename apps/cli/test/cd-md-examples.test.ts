import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRelease, releaseId } from "@hobo/cd-core/freight";
import { pinned } from "@hobo/cd-core/testing/artifacts";
import { DEPLOY_SUBCOMMANDS } from "@hobo/commands";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import { candidate, operatorFixture } from "./support/cd-release-operator.js";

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
const operatorLine = (line: string) => line.startsWith("hobo cd ");
const DISPATCHED = EXAMPLES.filter(
	(example) => !SERVED.includes(example) && !operatorLine(example),
);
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

	it.each(DISPATCHED)(
		"the composed CLI accepts `%s` from the repository root without a shell refusal",
		async (example) => {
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
		},
	);

	it.skipIf(BINARY_RUNS.length === 0).each(BINARY_RUNS)(
		"the built binary accepts `%s` without a shell refusal",
		{ timeout: 60_000 },
		async (example) => {
			const ran = await binaryRan.get(example);
			expect(ran?.output).not.toMatch(SHELL_REFUSAL);
		},
	);
});

function guideSession(
	app: string,
	subscription: string,
	provider: string,
	member: NonNullable<Parameters<typeof operatorFixture>[0]>["member"],
) {
	const parsed = parseRelease(
		JSON.stringify({ v: 1, app, version: "2.4.0", members: [member] }),
	);
	if (!parsed.ok) throw new Error("Invalid published input");
	const digest = (suffix: string) =>
		pinned(
			`sha256:${createHash("sha256").update(`${app}-${suffix}`).digest("hex")}`,
		);
	const selected = {
		app,
		release: pinned(releaseId(parsed.value)),
		plan: digest("plan"),
		target: digest("target"),
		candidate: digest("candidate"),
		subscription,
		provider,
		member,
	};
	return { selected, op: operatorFixture(selected) };
}
it("replays each completed-release example against an isolated operator service with separate review and readback", async () => {
	const sessions = [
		guideSession("checkout", "npm-static", "managed", {
			arch: "universal",
			entry: "index.html",
			content: candidate,
			key: "web",
			type: "static",
			os: "portable",
		}),
		guideSession("storefront", "web-stage", "vercel", {
			arch: "universal",
			entry: "",
			key: "web",
			type: "staged",
			os: "portable",
			revision: {
				provider: "vercel",
				account: "team-A",
				project: "shop",
				id: "dpl_A",
			},
		}),
		guideSession("companion", "play-internal", "play", {
			arch: "universal",
			entry: "",
			key: "mobile",
			type: "android",
			os: "android",
			revision: {
				provider: "play",
				account: "team-A",
				project: "org.example.shop",
				id: "1042",
			},
		}),
	];
	const commands = CD_MD.split("\n")
		.map((line) => line.trim())
		.filter(operatorLine);
	expect(commands).toHaveLength(30);
	expect(new Set(commands)).toEqual(new Set(EXAMPLES.filter(operatorLine)));
	const inspections = commands.filter((line) =>
		line.startsWith("hobo cd inspect-expo "),
	);
	expect(inspections).toHaveLength(1);
	const releases = commands.filter((line) => !inspections.includes(line));
	expect(releases).toHaveLength(29);
	for (const pass of [1, 2]) {
		if (pass === 2) for (const { op } of sessions) op.restart();
		await inHome(async (cwd) => {
			const operators = sessions.map(({ op, selected }) => ({
				op,
				selected,
				cli: createComposedHoboCli({ cdOperator: op.client }),
			}));
			for (const line of releases) {
				const argv = line.split(/\s+/u).slice(1);
				const verb = argv[1] ?? "";
				const subject = argv[3];
				const operator = operators.find(
					({ op, selected }) =>
						argv.includes(selected.app) ||
						subject === selected.release ||
						subject === selected.plan ||
						op.effects.some((intent) => intent.operationId === subject),
				);
				if (!operator) throw new Error(`No fixture for ${line}`);
				const { op, selected, cli } = operator;
				op.actor(
					verb === "approve"
						? "reviewer"
						: verb === "execute"
							? "runner"
							: ["recover", "pause"].includes(verb)
								? "responder"
								: "proposer",
				);
				const result = await cli.run(argv, { cwd, env: {} });
				const pending =
					verb === "plans" &&
					!op.effects.some((x) => x.request.verb === "approve");
				expect(result.exitCode, line).toBe(pending ? 1 : 0);
				expect(result.stderr, line).toBe("");
				const output = JSON.parse(result.stdout);
				switch (verb) {
					case "inspect-source":
						expect(output).toMatchObject({
							reason: "INSPECTED",
							evidenceRefs: [selected.candidate, selected.release],
						});
						break;
					case "releases":
						expect(output.value).toMatchObject({
							app: selected.app,
							releaseId: selected.release,
							assurance: selected.member.revision
								? "provider-revision"
								: "identical-bytes",
						});
						break;
					case "plans":
						expect(output.value).toMatchObject({
							planId: selected.plan,
							pendingApprovals: pending ? 1 : 0,
							reasons: pending ? ["APPROVAL_REQUIRED"] : [],
							desired: [
								{ provider: selected.provider, targetId: selected.target },
							],
						});
						break;
					case "operations": {
						const recovering = op.effects.some(
							(x) => x.operationId === subject && x.request.verb === "recover",
						);
						expect(output.value).toMatchObject({
							state: "accepted",
							operationId: subject,
							health: "healthy",
							observed: {
								targetId: selected.target,
								revision: recovering
									? "2.3.0"
									: (selected.member.revision?.id ?? "2.4.0"),
							},
						});
						break;
					}
					default:
						expect(output).toMatchObject({
							reason: "ACCEPTED",
							app: selected.app,
							operationId: expect.stringMatching(/^sha256:/u),
						});
						break;
				}
			}
		});
		const mutations = sessions.flatMap(({ op }) => op.effects);
		expect(mutations).toHaveLength(14);
		expect(new Set(mutations.map((m) => m.operationId)).size).toBe(14);
	}
});
