import { describe, expect, it } from "vitest";

import {
	ceremonyProperties,
	check,
	eventsFromWire,
	REACHES_FRONTIER,
	readOwnerTurn,
	type WireMessage,
} from "../../src/index.js";

// SPEC: the ceremony's derived properties catch every failure this
// conversation's owner actually hit, replayed as the wire their host saw,
// and each names the step that broke it. A property that only ever passes
// proves nothing; these must fail on the bad traces and hold on the good one.

/** A JSON-RPC message's fields, as the wire carries them. */
type Rpc =
	| string
	| number
	| boolean
	| null
	| readonly Rpc[]
	| { readonly [key: string]: Rpc };
type RpcFields = { readonly [key: string]: Rpc };

let next = 0;
const toServer = (message: RpcFields): WireMessage => ({
	to: "server",
	message: JSON.stringify({ jsonrpc: "2.0", ...message }),
});
const toHost = (message: RpcFields): WireMessage => ({
	to: "host",
	message: JSON.stringify({ jsonrpc: "2.0", ...message }),
});
const call = (tool: string, args: RpcFields = {}) => {
	next += 1;
	const id = next;
	return {
		id,
		wire: toServer({
			id,
			method: "tools/call",
			params: { name: tool, arguments: args },
		}),
	};
};
const refused = (
	id: number,
	code: string,
	remediation: string[],
	message = "x",
) =>
	toHost({
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify({ ok: false, code, message, remediation }),
				},
			],
			isError: true,
		},
	});
const form = (
	requestId: string,
	message: string,
	links: string[] = [],
	fields: { readonly [key: string]: RpcFields } = {},
) =>
	toHost({
		id: requestId,
		method: "elicitation/create",
		params: {
			message,
			requestedSchema: {
				type: "object",
				properties: {
					...Object.fromEntries(
						links.map((url, at) => [
							`link${at}`,
							{ type: "string", format: "uri", default: url },
						]),
					),
					...fields,
				},
			},
		},
	});
/** The paste field of the Infisical sign-in form, as the run asks it. */
const SESSION_FIELD = { value: { type: "string", title: "Infisical session" } };
const answer = (requestId: string, action: string) =>
	toServer({ id: requestId, result: { action } });

const SIGN_IN = "https://app.infisical.com/login?callback_port=39863";
const SIGN_IN_LINE = `HOBO_OWNER_SIGN_IN url=${SIGN_IN} capture=INFISICAL_CLI_SESSION`;

function verdicts(wire: readonly WireMessage[], secrets: string[] = []) {
	const events = eventsFromWire(wire);
	return Object.fromEntries(
		[...ceremonyProperties({ secrets }), REACHES_FRONTIER].map((property) => {
			const verdict = check(property, events);
			return [verdict.property, verdict];
		}),
	);
}

describe("SPEC ceremony model: the derived properties catch the real failures", () => {
	it("holds on the ceremony done right: one cd call, every step a form with its link as a field", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			// The run asks for the sign-in itself: the link a field of the form.
			form(
				"hobo-1",
				"Sign in to Infisical. When it says Unable to reach CLI, click Copy to clipboard. — Paste what Infisical copied after you signed in.",
				[SIGN_IN],
				SESSION_FIELD,
			),
			answer("hobo-1", "accept"),
			// Vercel's approval: its link a field, submitted when done.
			form("hobo-2", "Approve HoBo CD on Vercel (code AB-12), then submit.", [
				"https://vercel.com/oauth/device?user_code=AB-12",
			]),
			answer("hobo-2", "accept"),
			toHost({
				id: cd.id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: true,
								code: "HOBO_OK",
								status: "deployed",
							}),
						},
					],
				},
			}),
		]);
		for (const verdict of Object.values(result))
			expect(verdict).toMatchObject({ holds: true });
	});

	it("catches a link only in a form's text (the owner could neither click nor copy it)", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			form(
				"hobo-1",
				`Sign in to Infisical. ${SIGN_IN} — Paste what Infisical copied after you signed in.`,
			),
		]);
		expect(
			result["a form's links are fields the owner can open or copy"],
		).toMatchObject({ holds: false, at: 1 });
	});

	it("the run's own sign-in form is held to its link too (not only the agent's capture calls)", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			// Asked inside cd, its paste field and no link: nothing to paste.
			form("hobo-1", "Paste what Infisical copied.", [], SESSION_FIELD),
		]);
		expect(result["link before form: INFISICAL_CLI_SESSION"]).toMatchObject({
			holds: false,
			at: 1,
		});
	});

	it("no secret to the host covers structured results and a form's fields, not only text", () => {
		const cd = call("cd");
		const inResult = verdicts(
			[
				cd.wire,
				toHost({
					id: cd.id,
					result: {
						content: [{ type: "text", text: "ok" }],
						structuredContent: { session: "eyJsecret" },
					},
				}),
			],
			["eyJsecret"],
		);
		expect(inResult["no secret to the host"]).toMatchObject({ holds: false });
		const inField = verdicts(
			[
				cd.wire,
				form("hobo-1", "Paste it.", [], {
					value: { type: "string", default: "eyJsecret" },
				}),
			],
			["eyJsecret"],
		);
		expect(inField["no secret to the host"]).toMatchObject({ holds: false });
	});

	it("a crashed run is a dead end, never the frontier", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			toHost({ id: cd.id, error: { code: -32603, message: "internal error" } }),
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{ holds: false },
		);
		expect(result["no dead end"]).toMatchObject({ holds: false, at: 1 });
	});

	it("treats an unavailable atomic claim as blocked, not completed or a dead end", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(
				cd.id,
				"HOBO_CD_JOURNAL_CLAIM_UNAVAILABLE",
				[],
				"A verified atomic claim store or an existing complete CD journal fleet is required.",
			),
		]);
		expect(result["no dead end"]).toMatchObject({ holds: true });
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{
				holds: false,
			},
		);
	});

	it.each([
		[
			"HOBO_CD_JOURNAL_SETTINGS_INVALID",
			"Restore the journal fleet and witness settings in your secret store before retrying setup.",
		],
		[
			"HOBO_CD_JOURNAL_NOT_PROVISIONED",
			"Reconcile any incomplete journal database creation before retrying setup.",
		],
	])("treats %s as blocked until reconciled", (code, message) => {
		const cd = call("cd");
		const result = verdicts([cd.wire, refused(cd.id, code, [], message)]);
		expect(result["no dead end"]).toMatchObject({ holds: true });
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{ holds: false },
		);
	});

	it.each([
		"HOBO_MCP_OWNER_FORM_UNAVAILABLE",
		"HOBO_MCP_OWNER_APPROVAL_UNAVAILABLE",
		"HOBO_MCP_SETUP_NOT_COMPLETED",
		"MCP_SCOPE_DENIED",
		"HOBO_MCP_SETUP_FAILED",
		"HOBO_MCP_SETUP_RESULT",
		"HOBO_UP_FAILED",
		"HOBO_UP_INCOMPLETE",
	])("does not report %s as a completed ceremony", (code) => {
		const cd = call("cd");
		const result = verdicts([cd.wire, refused(cd.id, code, [])]);
		expect(result["no dead end"]).toMatchObject({ holds: true });
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{
				holds: false,
			},
		);
	});

	it("lets an explicit denial dominate a readiness marker", () => {
		expect(readOwnerTurn(true, ["MCP_SCOPE_DENIED"])).toMatchObject({
			kind: "blocked",
		});
	});

	it("treats a link the owner cannot open as a dead end, never a crash", () => {
		for (const line of [
			"HOBO_OWNER_CAPTURE name=X guide=docs/page",
			"HOBO_OWNER_CAPTURE name=X guide=https://0.0.0.0/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://[::]/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://app.localhost/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://10.0.0.5/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://192.168.1.10/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://172.20.0.2/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://169.254.169.254/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://100.64.0.1/guide",
			"HOBO_OWNER_CAPTURE name=X guide=https://[fd00::1]/guide",
			"HOBO_OWNER_SIGN_IN url=sign-in capture=X",
			"HOBO_OWNER_SIGN_IN url=https://10.0.0.5/sign-in capture=X",
		])
			expect(readOwnerTurn(false, [line])).toMatchObject({
				kind: "dead-end",
			});
		expect(
			readOwnerTurn(false, [
				"HOBO_OWNER_CAPTURE name=X guide=https://10.example.com/guide",
			]),
		).toMatchObject({ kind: "act" });
	});

	it("does not treat a failed payload with a success code as completion", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			toHost({
				id: cd.id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({ ok: false, code: "HOBO_OK" }),
						},
					],
				},
			}),
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{
				holds: false,
			},
		);
	});

	it.each([
		{ ok: true, code: "HOBO_OK", status: "incomplete" },
		{ ok: true, code: "HOBO_CI_MANAGED_PREVIEW", status: "ok" },
		{ ok: true, code: "HOBO_OK" },
	])("does not accept an inconsistent CD success payload", (payload) => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			toHost({
				id: cd.id,
				result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
			}),
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{ holds: false },
		);
	});

	it("does not let an earlier CI preview hide a later denied CD setup", () => {
		const ci = call("ci");
		const cd = call("cd");
		const result = verdicts([
			ci.wire,
			toHost({
				id: ci.id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: true,
								code: "HOBO_CI_MANAGED_PREVIEW",
								status: "ok",
							}),
						},
					],
				},
			}),
			cd.wire,
			refused(
				cd.id,
				"HOBO_CD_VERCEL_DEVICE_DENIED",
				[],
				"The owner declined Vercel approval. Retry only if they request it.",
			),
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{ holds: false },
		);
	});

	it("does not treat an unfinished later lifecycle call as completed", () => {
		const ci = call("ci");
		const cd = call("cd");
		const result = verdicts([
			ci.wire,
			toHost({
				id: ci.id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: true,
								code: "HOBO_CI_MANAGED_PREVIEW",
								status: "ok",
							}),
						},
					],
				},
			}),
			cd.wire,
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{ holds: false },
		);
	});

	it("requires every overlapping lifecycle call to complete successfully", () => {
		const ci = call("ci");
		const cd = call("cd");
		const result = verdicts([
			ci.wire,
			cd.wire,
			toHost({
				id: cd.id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: true,
								code: "HOBO_OK",
								status: "deployed",
							}),
						},
					],
				},
			}),
			refused(ci.id, "HOBO_UP_INCOMPLETE", []),
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{ holds: false },
		);
	});

	it("catches the live run's failure: a link the agent had to relay in chat", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(cd.id, "HOBO_CD_INFISICAL_SIGN_IN", [
				SIGN_IN_LINE,
				"Then run again.",
			]),
		]);
		expect(result["owner links reach the owner in the host"]).toMatchObject({
			holds: false,
			at: 1,
		});
	});

	it("catches a device link sent only as a link prompt the host may not show, then refused to the agent", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(cd.id, "HOBO_CD_VERCEL_AWAITING_APPROVAL", [
				"HOBO_OWNER_DEVICE https://vercel.com/oauth/device?user_code=AB-12 code=AB-12",
			]),
		]);
		expect(result["owner links reach the owner in the host"]).toMatchObject({
			holds: false,
		});
	});

	it("catches the paste form shown before the sign-in link (the owner had nothing to paste)", () => {
		const capture = call("capture_secret", { name: "INFISICAL_CLI_SESSION" });
		const result = verdicts([
			capture.wire,
			form("hobo-9", "Paste what Infisical copied after you signed in."),
		]);
		expect(result["link before form: INFISICAL_CLI_SESSION"]).toMatchObject({
			holds: false,
			at: 1,
			event: { kind: "form" },
		});
	});

	it("catches a run waiting on Vercel's approval whose link the host never showed", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(cd.id, "HOBO_CD_VERCEL_AWAITING_APPROVAL", [
				"HOBO_OWNER_DEVICE https://vercel.com/oauth/device code=AB",
			]),
		]);
		expect(
			result["link before waiting: HOBO_CD_VERCEL_AWAITING_APPROVAL"],
		).toMatchObject({
			holds: false,
			at: 1,
		});
	});

	it("catches the 'omit --json' dead end through MCP", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(
				cd.id,
				"HOBO_CD_HANDOFF_SILENT",
				["Run hobo cd up --hand-off without --json or -q."],
				"The owner hand-off needs progress output. Omit --json and -q, then retry.",
			),
		]);
		expect(result["never: silent-through-mcp"]).toMatchObject({
			holds: false,
			at: 1,
		});
	});

	it("catches telling a remote owner to use their own machine", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(cd.id, "HOBO_CD_INFISICAL_SIGN_IN", [
				"Infisical's browser sign-in returns to the machine you sign in from: run hobo cd up on your own machine once.",
			]),
		]);
		expect(result["never: remote-infeasible"]).toMatchObject({
			holds: false,
			at: 1,
		});
	});

	it("catches a refusal that leaves the owner nothing to do", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(cd.id, "HOBO_CD_STORE_UNAVAILABLE", [
				"infisical did not answer this run.",
			]),
		]);
		expect(result["no dead end"]).toMatchObject({ holds: false, at: 1 });
	});

	it("catches a secret the run handled reaching the host", () => {
		const capture = call("capture_secret", { name: "INFISICAL_CLI_SESSION" });
		const result = verdicts(
			[
				capture.wire,
				toHost({
					id: capture.id,
					result: { content: [{ type: "text", text: "stored eyJsession" }] },
				}),
			],
			["eyJsession"],
		);
		expect(result["no secret to the host"]).toMatchObject({
			holds: false,
			at: 1,
		});
	});

	it("catches a completion for a link the host was never shown", () => {
		const result = verdicts([
			toHost({
				method: "notifications/elicitation/complete",
				params: { elicitationId: "ghost" },
			}),
		]);
		expect(result["completion follows its link"]).toMatchObject({
			holds: false,
			at: 0,
		});
	});

	it("liveness: a run that never gets past asking the owner does not reach the frontier", () => {
		const cd = call("cd");
		const result = verdicts([
			cd.wire,
			refused(cd.id, "HOBO_CD_INFISICAL_SIGN_IN", [SIGN_IN_LINE]),
		]);
		expect(result["eventually: nothing more asked of the owner"]).toMatchObject(
			{
				holds: false,
			},
		);
	});
});
