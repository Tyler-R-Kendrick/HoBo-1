import { describe, expect, it } from "vitest";

import { createHoboMcpServer } from "../src/server.js";
import { authGranting, makeWiredCli } from "./helpers.js";

const blockedCli = () => {
	const calls: string[][] = [];
	const cli = {
		...makeWiredCli(),
		run: (argv: readonly string[]) => {
			calls.push([...argv]);
			return new Promise<never>(() => undefined);
		},
	};
	return { cli, calls };
};

describe("long-running verbs over MCP", () => {
	it.each([
		["serve", []],
		["serve", ["cd"]],
		["dev", ["--serve"]],
	] as const)(
		"refuses %s %j instead of never answering",
		async (verb, args) => {
			const { cli, calls } = blockedCli();
			const server = createHoboMcpServer({ cli });
			const result = await server.callTool(
				verb,
				{ cwd: ".", args: [...args] },
				authGranting([verb]),
			);
			expect(calls).toEqual([]);
			expect(result).toMatchObject({
				ok: false,
				status: "refused",
				code: "HOBO_MCP_LONG_RUNNING",
				output: {
					ok: false,
					status: "refused",
					code: "HOBO_MCP_LONG_RUNNING",
					remediation: [expect.stringContaining(`hobo ${verb}`)],
				},
			});
		},
	);

	it.each([
		["dev", []],
		["serve", ["--help"]],
	] as const)("still runs %s %j", async (verb, args) => {
		const calls: string[][] = [];
		const server = createHoboMcpServer({
			cli: {
				...makeWiredCli(),
				run: async (argv: readonly string[]) => {
					calls.push([...argv]);
					return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
				},
			},
		});
		const result = await server.callTool(
			verb,
			{ cwd: ".", args: [...args] },
			authGranting([verb]),
		);
		expect(result.ok).toBe(true);
		expect(calls).toEqual([[verb, "--json", ...args]]);
	});
});
