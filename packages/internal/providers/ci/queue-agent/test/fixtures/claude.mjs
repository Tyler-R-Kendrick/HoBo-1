import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
for (const flag of [
	"--bare",
	"-p",
	"--strict-mcp-config",
	"--no-session-persistence",
	"--disable-slash-commands",
])
	assert.ok(args.includes(flag));
assert.equal(option("--model"), "claude-sonnet-5-5");
assert.equal(option("--output-format"), "json");
assert.equal(option("--tools"), "");
assert.equal(option("--max-turns"), "1");
assert.equal(option("--permission-mode"), "dontAsk");
assert.ok(!args.includes("--fallback-model"));
assert.deepEqual(Object.keys(process.env).sort(), [
	"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
	"CLAUDE_CODE_MAX_OUTPUT_TOKENS",
	"HOME",
	"PATH",
	"TMPDIR",
]);
assert.deepEqual(readdirSync("."), []);
assert.equal(statSync(process.cwd()).mode & 0o777, 0o700);
assert.equal(statSync(process.env.HOME).mode & 0o777, 0o700);
assert.notEqual(process.env.HOME, process.cwd());
const prompt = readFileSync(0, "utf8");
assert.ok(!args.includes(prompt));
const marker = dirname(process.argv[1]);
writeFileSync(join(marker, "root"), process.env.TMPDIR);
if (prompt === "stall") {
	spawn(
		process.execPath,
		[
			"-e",
			'setTimeout(()=>require("node:fs").writeFileSync(process.argv[1],"alive"),400)',
			join(marker, "alive"),
		],
		{ stdio: "inherit" },
	);
	writeFileSync(join(marker, "started"), "yes");
	setInterval(() => {}, 1000);
} else {
	const settings = JSON.parse(option("--settings"));
	const key = execFileSync("/bin/sh", ["-c", settings.apiKeyHelper], {
		encoding: "utf8",
	});
	assert.equal(key, "fixture-only");
	assert.ok(!args.join(" ").includes(key));
	if (prompt === "fail") {
		process.stderr.write("sensitive failure");
		process.exit(3);
	}
	if (prompt === "oversize") process.stdout.write("x".repeat(2100000));
	const model = prompt === "switch" ? "other" : option("--model");
	const usage = {
		input_tokens: 9,
		output_tokens: 4,
		cache_creation_input_tokens: 5,
		cache_read_input_tokens: 6,
	};
	if (prompt === "incomplete") delete usage.cache_read_input_tokens;
	const answer =
		prompt === "review"
			? { findings: [] }
			: { regions: [{ id: 0, resolution: "a\nb\n", confidence: 0.9 }] };
	const result =
		prompt === "invalid"
			? "not-json"
			: prompt === "echo"
				? JSON.stringify({ key })
				: JSON.stringify(answer);
	process.stdout.write(
		JSON.stringify({
			type: "result",
			subtype: "success",
			num_turns: 1,
			is_error: false,
			usage,
			result,
			modelUsage: { [model]: {} },
		}),
	);
}
