import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	parseArgv,
	parseSecretSource,
	readSecretSource,
	UsageError,
} from "../src/index.js";

const ENROLL = ["deploy", "agent", "enroll"];

function enroll(...options: readonly string[]) {
	return parseArgv([...ENROLL, ...options], { cwd: "/work" }).flags
		.subcommandOptions;
}

function usageMessage(run: () => void): string {
	try {
		run();
	} catch (error) {
		if (error instanceof UsageError)
			return [error.message, ...error.remediation].join("\n");
		throw error;
	}
	throw new Error("expected a usage error");
}

describe("secret options", () => {
	it("take a file path or - for standard input", () => {
		expect(enroll("--token-file", "agent.token")).toMatchObject({
			"token-file": "agent.token",
		});
		expect(enroll("--token-file", "-")).toMatchObject({ "token-file": "-" });
		expect(enroll("--token-file=agent.token")).toMatchObject({
			"token-file": "agent.token",
		});
	});

	it("accept the options agent enroll reads beside the token file", () => {
		expect(
			enroll(
				"--token-file",
				"t",
				"--authority",
				"https://fleet.example",
				"--tenant",
				"acme",
				"--fleet",
				"edge",
				"--key-dir",
				"keys",
			),
		).toMatchObject({ authority: "https://fleet.example", "key-dir": "keys" });
	});

	it("refuse the secret itself on the command line without repeating it", () => {
		for (const argv of [
			["--token", "hft_live_value"],
			["--token=hft_live_value"],
		]) {
			const message = usageMessage(() => enroll(...argv));
			expect(message).toMatch(/--token is refused/u);
			expect(message).toMatch(/--token-file/u);
			expect(message).not.toMatch(/hft_live_value/u);
		}
	});

	it("refuse a value that is no file path", () => {
		for (const argv of [["--token-file="], ["--token-file", "--tenant"]])
			expect(() => enroll(...argv)).toThrow(UsageError);
		expect(() => parseSecretSource("--token-file", "a\nb")).toThrow(UsageError);
	});
});

describe("readSecretSource", () => {
	let directory = "";
	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "hobo-secret-source-"));
		writeFileSync(join(directory, "agent.token"), "hft_file_value\n");
		writeFileSync(join(directory, "empty.token"), "\n");
	});
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	const stdin = (text: string) => Readable.from([Buffer.from(text)]);

	it("reads the named file relative to the working directory", async () => {
		await expect(
			readSecretSource(
				"--token-file",
				parseSecretSource("--token-file", "agent.token"),
				{ cwd: directory, stdin: stdin("") },
			),
		).resolves.toBe("hft_file_value");
	});

	it("reads standard input for -", async () => {
		await expect(
			readSecretSource("--token-file", parseSecretSource("--token-file", "-"), {
				cwd: directory,
				stdin: stdin("hft_stdin_value\n"),
			}),
		).resolves.toBe("hft_stdin_value");
	});

	it("refuses an empty secret and an unreadable file without naming it", async () => {
		await expect(
			readSecretSource(
				"--token-file",
				parseSecretSource("--token-file", "empty.token"),
				{ cwd: directory, stdin: stdin("") },
			),
		).rejects.toThrow(/empty secret/u);
		const missing = readSecretSource(
			"--token-file",
			parseSecretSource("--token-file", "hft_mistyped_value"),
			{ cwd: directory, stdin: stdin("") },
		);
		await expect(missing).rejects.toThrow(UsageError);
		await expect(missing).rejects.not.toThrow(/hft_mistyped_value/u);
	});
});
