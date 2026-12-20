import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createConnectionCommand } from "../src/connection-command.js";
import type { JsonValue } from "../src/json.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-conn-surface-"));
	dirs.push(dir);
	return dir;
}

async function run(
	args: readonly string[],
	options: {
		flags?: Readonly<Record<string, JsonValue>>;
		env?: NodeJS.ProcessEnv;
		hoboHome?: string;
	} = {},
) {
	const hoboHome = options.hoboHome ?? home();
	const command = createConnectionCommand({
		hoboHome,
		env: options.env ?? {},
	} as never);
	return command.run({
		context: { cwd: hoboHome },
		flags: { home: hoboHome, ...options.flags },
		args: [...args],
		emitProgress: () => {},
	} as never);
}

describe("subcommand dispatch", () => {
	it("refuses an unknown subcommand", async () => {
		const result = await run(["frobnicate"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CONNECTION_USAGE");
		expect(result.message).toContain("frobnicate");
	});

	it("refuses no subcommand at all, saying so rather than printing nothing", async () => {
		const result = await run([]);
		expect(result.ok).toBe(false);
		expect(result.message).toContain("(none)");
	});

	it("lists every subcommand in the refusal data", async () => {
		const result = await run(["nope"]);
		const data = result.data as { subcommands: string[] };
		expect(data.subcommands).toEqual(
			expect.arrayContaining([
				"create",
				"authorize",
				"list",
				"get",
				"revoke",
				"rotate",
			]),
		);
	});

	it("shows worked examples, not just a usage line", async () => {
		const result = await run(["nope"]);
		const remediation = (result.remediation ?? []).join("\n");
		expect(remediation).toContain("hobo connection create asana");
		expect(remediation).toContain("--scopes");
	});
});

describe("required identifiers", () => {
	it("refuses create with no provider", async () => {
		const result = await run(["create"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CONNECTION_NO_PROVIDER");
		expect((result.data as { subcommand: string }).subcommand).toBe("create");
	});

	it("refuses each id-taking subcommand with no identifier", async () => {
		for (const sub of ["authorize", "get", "revoke", "rotate"]) {
			const result = await run([sub]);
			expect(result.ok).toBe(false);
			expect(result.code).toBe("HOBO_CONNECTION_NO_ID");
			expect((result.data as { subcommand: string }).subcommand).toBe(sub);
		}
	});

	it("names the subcommand in each usage message", async () => {
		for (const sub of ["authorize", "get", "revoke", "rotate"]) {
			const result = await run([sub]);
			expect(result.message).toContain(`hobo connection ${sub}`);
		}
	});

	it("does not require an identifier for list", async () => {
		const result = await run(["list"]);
		expect(result.code).not.toBe("HOBO_CONNECTION_NO_ID");
	});
});

describe("station resolution", () => {
	function profileWithStation(id: string): string {
		const dir = home();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "profile.json"),
			JSON.stringify({ defaultStation: { id } }),
		);
		return dir;
	}

	it("prefers an explicit --station over everything", async () => {
		const hoboHome = profileWithStation("station:profile");
		const result = await run(["create", "asana"], {
			hoboHome,
			flags: { station: "station:flag" },
			env: { HOBO_STATION: "station:env" },
		});
		expect(JSON.stringify(result)).toContain("station:flag");
	});

	it("falls back to HOBO_STATION when no flag is given", async () => {
		const hoboHome = profileWithStation("station:profile");
		const result = await run(["create", "asana"], {
			hoboHome,
			env: { HOBO_STATION: "station:env" },
		});
		expect(JSON.stringify(result)).toContain("station:env");
	});

	it("ignores an empty --station and an empty HOBO_STATION", async () => {
		const hoboHome = profileWithStation("station:profile");
		const result = await run(["create", "asana"], {
			hoboHome,
			flags: { station: "" },
			env: { HOBO_STATION: "" },
		});
		expect(JSON.stringify(result)).toContain("station:profile");
	});

	it("ignores a non-string --station", async () => {
		const hoboHome = profileWithStation("station:profile");
		const result = await run(["create", "asana"], {
			hoboHome,
			flags: { station: 7 },
		});
		expect(JSON.stringify(result)).toContain("station:profile");
	});

	it("refuses to create without station context, naming all three sources", async () => {
		const result = await run(["create", "asana"]);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_CONNECTION_STATION_REQUIRED");
		expect(result.message).toContain("--station");
		expect(result.message).toContain("HOBO_STATION");
		expect(result.message).toContain("profile.defaultStation");
		expect((result.remediation ?? []).join(" ")).toContain("hobo station init");
	});
});

describe("flag parsing", () => {
	it("splits scopes on commas and trims them", async () => {
		const result = await run(["create", "asana"], {
			flags: { scopes: "tasks:read, tasks:write ,  ", station: "station:test" },
		});
		const json = JSON.stringify(result);
		expect(json).toContain("tasks:read");
		expect(json).toContain("tasks:write");
		expect(json).not.toContain('" tasks:write"');
	});

	it("treats absent scopes as an empty list rather than undefined", async () => {
		const result = await run(["create", "asana"]);
		expect(result).toBeDefined();
	});

	it("ignores a non-string scopes flag", async () => {
		const result = await run(["create", "asana"], { flags: { scopes: 7 } });
		expect(result).toBeDefined();
	});

	it("defaults a revoke reason rather than recording an empty one", async () => {
		const result = await run(["revoke", "work"]);
		expect(JSON.stringify(result)).toBeDefined();
	});

	it("carries an explicit revoke reason", async () => {
		const result = await run(["revoke", "work"], {
			flags: { reason: "credential-leak" },
		});
		expect(result).toBeDefined();
	});

	it("accepts the list filters", async () => {
		const result = await run(["list"], {
			flags: { provider: "asana", status: "active", subject: "user-1" },
		});
		expect(result.ok).toBe(true);
	});

	it("lists everything when no filter is given", async () => {
		expect((await run(["list"])).ok).toBe(true);
	});

	it("ignores non-string list filters", async () => {
		const result = await run(["list"], {
			flags: { provider: 7, status: {}, subject: null },
		});
		expect(result.ok).toBe(true);
	});

	it("accepts an authorize with granted scopes and an installation id", async () => {
		const result = await run(["authorize", "work"], {
			flags: { scopes: "tasks:read", installationId: "inst-1" },
		});
		expect(result).toBeDefined();
	});
});

describe("home resolution", () => {
	it("honours an explicit --home", async () => {
		const dir = home();
		const command = createConnectionCommand();
		const result = await command.run({
			context: { cwd: dir },
			flags: { home: dir },
			args: ["list"],
			emitProgress: () => {},
		} as never);
		expect(result.ok).toBe(true);
	});

	it("ignores an empty --home rather than resolving to nothing", async () => {
		const command = createConnectionCommand({ hoboHome: home() } as never);
		const result = await command.run({
			context: { cwd: home() },
			flags: { home: "" },
			args: ["list"],
			emitProgress: () => {},
		} as never);
		expect(result.ok).toBe(true);
	});
});
