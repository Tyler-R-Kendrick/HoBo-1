import { createHoboCli } from "@hobo/commands";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/mcp-operations.pact.json";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

it("requires both a tool capability and a principal-bound command with no privileged fallback", async () => {
	const auth = authGranting(["access"]);
	const [absent, missing, foreign, allowed] = pact.interactions;
	if (!absent || !missing || !foreign || !allowed)
		throw Error("Missing operation cases");
	const { args } = allowed.request.input;
	for (const interaction of pact.interactions) {
		expect(interaction.request).toEqual({
			tool: "access",
			input: { args: ["operate", JSON.stringify({ intent: "diagnose" })] },
		});
		expect(interaction.response.body.status).toBe(interaction.response.status);
	}
	let ambient = 0,
		resolutions = 0,
		effects = 0;
	const cli = createHoboCli({
		commands: {
			access: {
				run: async () => {
					ambient++;
					return { ok: true };
				},
			},
		},
	});
	const unmounted = createHoboMcpServer({ cli });
	expect(await unmounted.callTool("access", { args }, auth)).toMatchObject(
		absent.response.body,
	);
	const server = createHoboMcpServer({
		cli,
		resolveOperations: async (verified) => {
			resolutions++;
			if (verified.tenant !== auth.tenant) return;
			return {
				run: async (request) => {
					effects++;
					return {
						status: "diagnosed",
						data: { id: verified.principal.id, command: request.args[1] },
					};
				},
			};
		},
	});
	expect(
		await server.callTool("access", { args }, authGranting([])),
	).toMatchObject(missing.response.body);
	for (const bad of [
		{ args: ["break-glass", "production"] },
		{ args: ["request", "production"] },
		{ args: ["--", ...args] },
		{ args, cwd: "foreign" },
		{ args, camp: "foreign" },
		{ args: [...args, "--force"] },
		{ args: ["operate", "--help"] },
		{ args: ["operate", "{invalid"] },
		{ args: ["operate", "[]"] },
		{ args: ["operate", JSON.stringify({ value: "x".repeat(32768) })] },
	]) {
		expect(await server.callTool("access", bad, auth)).toMatchObject({
			output: { data: { reason: "invalid" } },
		});
	}
	expect(resolutions).toBe(0);
	expect(
		await server.callTool("access", { args }, { ...auth, tenant: "elsewhere" }),
	).toMatchObject(foreign.response.body);
	expect(effects).toBe(0);
	expect(await server.callTool("access", { args }, auth)).toMatchObject({
		...allowed.response.body,
		output: { data: { id: auth.principal.id, command: args[1] } },
	});
	expect(effects).toBe(1);
	expect(ambient).toBe(0);
	expect(JSON.stringify(server.getAuditEvents())).not.toContain("diagnose");
});
