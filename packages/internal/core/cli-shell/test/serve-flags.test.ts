import { describe, expect, it } from "vitest";

import { parseArgv } from "../src/index.js";

describe("serve control flags", () => {
	it("parses --port and --host for the serve verb", () => {
		const request = parseArgv([
			"serve",
			"control",
			"--port",
			"9999",
			"--host",
			"0.0.0.0",
		]);
		expect(request.verb).toBe("serve");
		expect(request.args).toEqual(["control"]);
		expect(request.flags.port).toBe("9999");
		expect(request.flags.host).toBe("0.0.0.0");
	});

	it("reads --port=<value> and --host=<value> like the spaced form", () => {
		const request = parseArgv(["dev", "--port=8080", "--host=127.0.0.1"]);
		expect(request.flags.port).toBe("8080");
		expect(request.flags.host).toBe("127.0.0.1");
		expect(parseArgv(["serve", "control", "--port=9999"]).flags.port).toBe(
			"9999",
		);
		expect(parseArgv(["dev", "--port=a=b"]).flags.port).toBe("a=b");
	});

	it("refuses an empty inline value and an inline value on a switch", () => {
		expect(() => parseArgv(["dev", "--port="])).toThrow(/requires a value/);
		expect(() => parseArgv(["dev", "--once=true"])).toThrow(/takes no value/);
		expect(() => parseArgv(["up", "--port=80"])).toThrow(/Unknown option/);
	});

	it("accepts --home so serve can project from an explicit HOBO_HOME", () => {
		const request = parseArgv(["serve", "control", "--home", "/tmp/hobo-home"]);
		expect(request.flags.home).toBe("/tmp/hobo-home");
	});

	it("rejects the retired simulator flags", () => {
		expect(() => parseArgv(["serve", "control", "--demo"])).toThrow(
			/Unknown option/,
		);
		expect(() => parseArgv(["serve", "control", "--demo-seed", "7"])).toThrow(
			/Unknown option/,
		);
	});

	it("rejects --demo on other verbs so simulated data can never reach a deploy", () => {
		expect(() => parseArgv(["up", "--demo"])).toThrow(/Unknown option/);
		expect(() => parseArgv(["deploy", "--demo-seed", "1"])).toThrow(
			/Unknown option/,
		);
	});
});
