import { createHoboCli } from "@hobo/commands";
import { expect, it } from "vitest";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

function caller() {
	const delegatedBy = { kind: "user", id: "reviewer" } as const;
	return {
		...authGranting([]),
		principal: { kind: "agent", id: "reader", delegatedBy },
	};
}

it("keeps denied decisions independent of the sink, caller and exported records", async () => {
	const auth = caller();
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		auditSink(event) {
			Object.assign(event.data, { effect: "allow" });
			Object.assign(event.actor.delegatedBy ?? {}, { id: "sink" });
		},
	});
	const result = await server.callTool("plan", {}, auth);
	expect(result.ok).toBe(false);
	const decision = result.decision?.event;
	if (!decision) throw new Error("expected denial");
	expect(decision.data.effect).toBe("deny");
	Object.assign(decision.data, { effect: "allow" });
	Object.assign(decision.actor.delegatedBy ?? {}, { id: "decision" });
	expect(auth.principal.delegatedBy.id).toBe("reviewer");
	auth.principal.id = "changed";
	const [record] = server.getAuditEvents();
	if (!record) throw new Error("expected audit record");
	const expected = {
		data: { effect: "deny" },
		actor: { id: "reader", delegatedBy: { id: "reviewer" } },
	};
	expect(record).toMatchObject(expected);
	Object.assign(record.data, { effect: "allow" });
	Object.assign(record.actor.delegatedBy ?? {}, { id: "export" });
	expect(server.getAuditEvents()[0]).toMatchObject(expected);
});

it("keeps throttles independent of the sink, caller and exported records", async () => {
	const auth = caller();
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		clock: () => 1000,
		rateLimit: { capacity: 1, refillTokens: 1, refillIntervalMs: 1000 },
		rateLimitAuditSink(event) {
			Object.assign(event.data, { reason: "quota" });
			Object.assign(event.actor.delegatedBy ?? {}, { id: "sink" });
		},
	});
	await server.callTool("plan", {}, auth);
	expect((await server.callTool("plan", {}, auth)).status).toBe("throttled");
	expect(auth.principal.delegatedBy.id).toBe("reviewer");
	auth.principal.id = "changed";
	const [record] = server.getRateLimitEvents();
	if (!record) throw new Error("expected throttle");
	const expected = {
		data: { reason: "rate" },
		actor: { id: "reader", delegatedBy: { id: "reviewer" } },
	};
	expect(record).toMatchObject(expected);
	Object.assign(record.data, { reason: "quota" });
	Object.assign(record.actor.delegatedBy ?? {}, { id: "export" });
	expect(server.getRateLimitEvents()[0]).toMatchObject(expected);
});
