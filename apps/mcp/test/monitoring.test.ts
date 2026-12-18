import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import {
	type MonitoringProfile,
	restrictMonitoring,
} from "../src/monitoring.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

function fixture(
	profile: MonitoringProfile,
	grants = ["deploy", "ci", "access", "secret"],
	auditSink?: () => void,
) {
	const run = vi.fn(async () => ({
		exitCode: 0,
		stdout: JSON.stringify({
			ok: true,
			data: {
				camps: [{ campId: "prod", promotions: [] }],
				campId: "prod",
				promotions: [],
				sets: [],
				trails: [],
			},
		}),
		stderr: "",
	}));
	const server = createHoboMcpServer({
		cli: { ...createHoboCli(), run },
		auditSink,
	});
	const isCurrent = vi.fn(() => true);
	const auth = restrictMonitoring(authGranting(grants), {
		profile,
		cwd: "/yard",
		camp: "prod",
		isCurrent,
	});
	return { server, auth, isCurrent, run };
}

it.each(["governance-observer", "delivery-advisor", "sre"] as const)(
	"pins %s to the verified deployment",
	async (profile) => {
		const { server, auth, run } = fixture(profile);
		expect(server.listTools(auth).map((t) => t.name)).toEqual(["deploy"]);
		const args = ["status"];
		expect((await server.callTool("deploy", { args }, auth)).ok).toBe(true);
		expect(run).toHaveBeenCalledWith(
			["deploy", "--json", "--camp", "prod", "status"],
			{ cwd: "/yard" },
		);
		for (const request of [
			{ args: ["promote"] },
			{ args: ["rollback"] },
			{ args: ["status", "--camp", "other"] },
			{ args: ["status", "--", "operate"] },
			{ args, cwd: "/other" },
			{ args, camp: "other" },
			{ args, nested: "secret" },
			{},
		]) {
			expect((await server.callTool("deploy", request, auth)).status).toBe(
				"denied",
			);
		}
		for (const name of ["access", "secret", "ci"])
			expect((await server.callTool(name, { args }, auth)).ok).toBe(false);
		expect(run).toHaveBeenCalledTimes(1);
		expect((await server.callTool("deploy", { args: ["logs"] }, auth)).ok).toBe(
			profile === "sre",
		);
	},
);

it.each(["ci-reader", "ci-publisher"] as const)(
	"keeps %s read-only on this transport",
	async (profile) => {
		const { server, auth, run } = fixture(profile);
		expect(server.authorizedTools(auth)).toEqual(["ci"]);
		await server.callTool("ci", { args: ["status"] }, auth);
		await server.callTool("ci", { args: ["run"] }, auth);
		expect(run).toHaveBeenCalledExactlyOnceWith(["ci", "--json", "status"], {
			cwd: "/yard",
		});
	},
);

it("denies missing grants, identity changes and revoked versions on discovery and use", async () => {
	const { server, auth, isCurrent, run } = fixture("sre");
	const request = { args: ["status"] };
	for (const caller of [
		fixture("sre", ["ci"]).auth,
		{ ...auth, tenant: "other" },
		{ ...auth, subject: "other" },
		{ ...auth, principal: { ...auth.principal, id: "other" } },
	]) {
		expect(server.listTools(caller)).toEqual([]);
		expect((await server.callTool("deploy", request, caller)).status).toBe(
			"denied",
		);
	}
	expect(server.authorizedTools(auth)).toEqual(["deploy"]);
	isCurrent.mockReturnValue(false);
	expect(server.listTools(auth)).toEqual([]);
	expect((await server.callTool("deploy", request, auth)).status).toBe(
		"denied",
	);
	expect(server.getAuditEvents().every((e) => e.data.effect === "deny")).toBe(
		true,
	);
	expect(run).not.toHaveBeenCalled();
});

it("dispatches the authorized snapshot even if the original arguments change", async () => {
	const args = ["status"];
	const { server, auth, run } = fixture("sre", ["deploy"], () => {
		args[0] = "promote";
	});
	await server.callTool("deploy", { args }, auth);
	expect(run).toHaveBeenCalledWith(
		["deploy", "--json", "--camp", "prod", "status"],
		{ cwd: "/yard" },
	);
});

it("fails closed if authority is unavailable or revoked before dispatch", async () => {
	const { server, auth, run, isCurrent } = fixture("sre", ["deploy"], () => {
		isCurrent.mockReturnValue(false);
	});
	expect(
		(await server.callTool("deploy", { args: ["status"] }, auth)).status,
	).toBe("denied");
	isCurrent.mockImplementation(() => {
		throw new Error("offline");
	});
	expect(server.listTools(auth)).toEqual([]);
	expect(run).not.toHaveBeenCalled();
});

it("drops private CLI fields and rejects cross-Camp summaries and revoked responses", async () => {
	const { server, auth, run, isCurrent } = fixture("sre");
	const request = { args: ["status"] };
	const response = (campId: string) => ({
		exitCode: 0,
		stderr: "private",
		stdout: JSON.stringify({
			ok: true,
			code: "private",
			status: "private",
			message: "private",
			data: {
				camps: [
					{
						campId,
						promotions: [{ owner: "private" }],
						observed: { token: "private" },
					},
				],
			},
		}),
	});
	run.mockResolvedValueOnce(response("prod"));
	const result = await server.callTool("deploy", request, auth);
	expect(result.output).toMatchObject({
		data: { observed: true, promotions: 1 },
	});
	expect(JSON.stringify(result)).not.toContain("private");
	run.mockResolvedValueOnce(response("wrong"));
	expect((await server.callTool("deploy", request, auth)).output).toBeNull();
	run.mockImplementationOnce(async () => {
		isCurrent.mockReturnValue(false);
		return response("prod");
	});
	expect(await server.callTool("deploy", request, auth)).toMatchObject({
		ok: false,
		status: "denied",
		output: null,
		decision: { effect: "deny" },
	});
});
