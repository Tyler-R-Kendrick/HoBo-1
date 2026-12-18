import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHoboCli } from "@hobo/commands";
import { afterEach, describe, expect, it } from "vitest";

import type { JsonObject } from "../src/json.js";
import { createServeControlCommand } from "../src/serve-control-command.js";

const temps: string[] = [];

afterEach(() => {
	for (const dir of temps.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-serve-control-"));
	temps.push(dir);
	return dir;
}

async function serve(
	args: readonly string[],
	options: {
		readonly flags?: JsonObject;
		readonly env?: NodeJS.ProcessEnv;
		readonly hoboHome?: string;
		readonly port?: number;
		readonly host?: string;
	} = {},
) {
	const lines: string[] = [];
	const { flags = {}, hoboHome, env = {}, port = 0, ...deps } = options;
	const command = createServeControlCommand({
		...deps,
		hoboHome: hoboHome ?? home(),
		env,
		once: true,
		log: (line) => lines.push(line),
		port,
	});
	const result = await command.run({ args, flags } as never);
	return { result, lines };
}

describe("the command module", () => {
	it("declares itself implemented", () => {
		expect(createServeControlCommand().implemented).toBe(true);
	});
});

describe("target selection", () => {
	it("does not downgrade the release host to an unauthenticated simulation", async () => {
		const { result, lines } = await serve(["cd"], {
			env: { HOBO_CD_RELEASE_HOST: "enabled" },
			flags: { simulate: true },
		});
		expect(result).toMatchObject({
			ok: false,
			code: "cd-operator-host-refused",
		});
		expect(lines).toEqual([]);
	});
	it("serves the control plane", async () => {
		const { result } = await serve(["control"]);
		expect(result.ok).toBe(true);
	});

	it("defaults to control when no target is given", async () => {
		const { result } = await serve([]);
		expect(result.ok).toBe(true);
	});

	it("refuses an unknown target", async () => {
		const { result } = await serve(["dashboard"]);
		expect(result.ok).toBe(false);
	});

	it("names the target it did not recognise", async () => {
		const { result } = await serve(["dashboard"]);
		expect(String(result.message)).toContain("dashboard");
	});

	it("lists the supported targets when refusing", async () => {
		const { result } = await serve(["dashboard"]);
		expect(String(result.message)).toContain("supported: control");
	});

	it("prints a usage line an operator can copy", async () => {
		const { result } = await serve(["dashboard"]);
		expect(String(result.data?.usage)).toContain("hobo serve control");
	});

	it("does not bind anything when it refuses", async () => {
		const { lines } = await serve(["dashboard"]);
		expect(lines).toEqual([]);
	});
});

describe("the startup line", () => {
	it("prints the url the operator should open", async () => {
		const { lines } = await serve(["control"]);
		expect(lines[0]).toMatch(/hobo serve control: http:\/\/127\.0\.0\.1:\d+/u);
	});

	it("prints the home it is serving", async () => {
		const dir = home();
		const { lines } = await serve(["control"], { hoboHome: dir });
		expect(lines[0]).toContain(`HOBO_HOME=${dir}`);
	});

	it("advertises the yard and stream routes", async () => {
		const { lines } = await serve(["control"]);
		for (const route of ["/v1/yard/snapshot", "/v1/yard/stream"]) {
			expect(lines[0]).toContain(route);
		}
	});
});

describe("bind result", () => {
	it("returns the bound url", async () => {
		const { result } = await serve(["control"]);
		expect(String(result.data?.url)).toContain("http://");
	});

	it("returns the port that was actually bound, not the one requested", async () => {
		const { result } = await serve(["control"]);
		expect(result.data?.port).toBeGreaterThan(0);
	});

	it("returns the home so a caller can confirm the yard", async () => {
		const dir = home();
		const { result } = await serve(["control"], { hoboHome: dir });
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("says it bound rather than that it is serving", async () => {
		const { result } = await serve(["control"]);
		expect(String(result.message)).toContain("bound");
	});
});

describe("port resolution", () => {
	it("takes a numeric port flag", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			flags: { port: 0 },
		});
		expect(result.ok).toBe(true);
	});

	it("accepts a port given as a string", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			flags: { port: "0" },
		});
		expect(result.ok).toBe(true);
	});

	it("falls back to the environment when no flag is given", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			env: { HOBO_CONTROL_PORT: "0" },
		});
		expect(result.ok).toBe(true);
	});

	it("prefers the flag over the environment", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			flags: { port: 0 },
			env: { HOBO_CONTROL_PORT: "65000" },
		});
		expect(result.data?.port).not.toBe(65_000);
	});

	it("prefers the injected dependency over both", async () => {
		const { result } = await serve(["control"], {
			port: 0,
			flags: { port: 65_001 },
			env: { HOBO_CONTROL_PORT: "65002" },
		});
		expect(result.data?.port).not.toBe(65_001);
	});
});

describe("host resolution", () => {
	it("binds loopback by default", async () => {
		const { lines } = await serve(["control"]);
		expect(lines[0]).toContain("127.0.0.1");
	});

	it("takes an explicit host flag", async () => {
		const { result } = await serve(["control"], {
			flags: { host: "localhost" },
		});
		expect(result.ok).toBe(true);
	});

	it("ignores a non-string host rather than binding something odd", async () => {
		const { lines } = await serve(["control"], { flags: { host: 7 } });
		expect(lines[0]).toContain("127.0.0.1");
	});
});

describe("home resolution", () => {
	it("prefers the injected dependency", async () => {
		const dir = home();
		const { result } = await serve(["control"], {
			hoboHome: dir,
			flags: { home: "/nonexistent/elsewhere" },
			env: { HOBO_HOME: "/nonexistent/env" },
		});
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("falls back to the --home flag", async () => {
		const dir = home();
		const command = createServeControlCommand({
			env: {},
			port: 0,
			once: true,
			log: () => {},
		});
		const result = await command.run({
			args: ["control"],
			flags: { home: dir },
		} as never);
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("ignores an empty --home rather than treating it as a path", async () => {
		const dir = home();
		const command = createServeControlCommand({
			env: { HOBO_HOME: dir },
			port: 0,
			once: true,
			log: () => {},
		});
		const result = await command.run({
			args: ["control"],
			flags: { home: "" },
		} as never);
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("falls back to the environment when no flag is given", async () => {
		const dir = home();
		const command = createServeControlCommand({
			env: { HOBO_HOME: dir },
			port: 0,
			once: true,
			log: () => {},
		});
		const result = await command.run({
			args: ["control"],
			flags: {},
		} as never);
		expect(result.data?.hoboHome).toBe(dir);
	});
});

describe("ambient defaults", () => {
	it("reads the real process environment when none is injected", async () => {
		const previous = process.env.HOBO_CONTROL_PORT;
		process.env.HOBO_CONTROL_PORT = "0";
		try {
			const lines: string[] = [];
			const command = createServeControlCommand({
				hoboHome: home(),
				once: true,
				log: (line) => lines.push(line),
			});
			await command.run({ args: ["control"], flags: {} } as never);
			expect(lines[0]).toContain("http://127.0.0.1:");
		} finally {
			if (previous === undefined) delete process.env.HOBO_CONTROL_PORT;
			else process.env.HOBO_CONTROL_PORT = previous;
		}
	});

	it("logs to stderr when no logger is injected", async () => {
		const original = console.error;
		const seen: unknown[] = [];
		console.error = (...args: unknown[]) => {
			seen.push(args[0]);
		};
		try {
			await createServeControlCommand({
				hoboHome: home(),
				env: {},
				port: 0,
				once: true,
			}).run({ args: ["control"], flags: {} } as never);
		} finally {
			console.error = original;
		}
		expect(String(seen[0])).toContain("hobo serve control:");
	});
});

describe("holding the process open", () => {
	it.each(["SIGINT", "SIGTERM"] as const)(
		"stops on %s and reports it stopped",
		async (signal) => {
			const command = createServeControlCommand({
				hoboHome: home(),
				env: {},
				port: 0,
				log: () => {},
			});
			const running = command.run({
				args: ["control"],
				flags: {},
			} as never);
			await new Promise((resolve) => setImmediate(resolve));
			process.emit(signal as never);
			const result = await running;
			expect(result.ok).toBe(true);
			expect(String(result.message)).toContain("stopped");
		},
	);

	it("still reports the url it had been serving", async () => {
		const command = createServeControlCommand({
			hoboHome: home(),
			env: {},
			port: 0,
			log: () => {},
		});
		const running = command.run({
			args: ["control"],
			flags: {},
		} as never);
		await new Promise((resolve) => setImmediate(resolve));
		process.emit("SIGINT" as never);
		const result = await running;
		expect(String(result.data?.url)).toContain("http://");
	});
});

it("refuses listener settings carried by mounts before binding", async () => {
	const invalid = {
		operations: { resolve: async () => undefined },
		port: 1234,
	};
	const command = createServeControlCommand({
		controlMounts: invalid,
		hoboHome: home(),
		once: true,
	});
	const cli = createHoboCli({ commands: { serve: command } });
	const result = await cli.run(["serve", "control", "--json"]);
	expect(result.exitCode).not.toBe(0);
	expect(result.stdout + result.stderr).toContain("Unknown control API mount");
});
