import { afterEach, describe, expect, it } from "vitest";
import {
	type ConnectFlow,
	type ConnectPage,
	type ConnectStep,
	missingRequiredFields,
	startConnectPage,
	stepView,
} from "../src/index.js";
import { consent, stores } from "./support/consent.js";

// The connect page: every step renders a valid spec from HoBo's own catalog,
// composition degrades to the deterministic page instead of failing, and the
// loopback server only lets the flow move the step — with no secret value in
// any response.

const STORE_STEP: ConnectStep = {
	kind: "choose-secret-store",
	provider: "forge",
	stores,
};
const APP_STEP: ConnectStep = consent("forge");
const EDGE_STEP: ConnectStep = consent("edge");
const DEPOSIT_STEP: ConnectStep = {
	kind: "depositing",
	provider: "edge",
	store: "team-vault",
	done: 1,
	total: 3,
};
const CONNECTED_STEP: ConnectStep = {
	kind: "connected",
	provider: "forge",
	store: "team-vault",
	references: ["team-vault://hobo-ci/HOBO_CI_FORGE_APP_ID"],
	nextHint: "hobo ci up continues in your terminal.",
	link: {
		label: "Install the App",
		href: "https://forge.example/apps/hobo-ci/installations/new",
	},
};
const FAILED_STEP: ConnectStep = {
	kind: "failed",
	provider: "edge",
	message: "Edge refused the authorization",
	remediation: ["Run hobo cd up again."],
};

const STEPS: readonly ConnectStep[] = [
	STORE_STEP,
	APP_STEP,
	EDGE_STEP,
	DEPOSIT_STEP,
	CONNECTED_STEP,
	FAILED_STEP,
];

describe("stepView: the exact component each step needs", () => {
	it.each(STEPS.map((step) => [step.kind, step] as const))(
		"generates a named view for %s",
		(_kind, step) => {
			const view = stepView(step);
			expect(view.step).toBe(step.kind);
			expect(view.title.length).toBeGreaterThan(0);
			for (const field of view.fields)
				expect(field.label.length).toBeGreaterThan(0);
			for (const action of view.actions)
				expect(action.label.length).toBeGreaterThan(0);
		},
	);

	it("asks for the store as one choice, recommended store preselected", () => {
		const view = stepView(STORE_STEP);
		expect(view.fields).toEqual([
			expect.objectContaining({
				name: "store",
				kind: "choice",
				value: "team-vault",
			}),
		]);
		expect(view.actions[0]).toMatchObject({
			action: "connect.chooseStore",
			submits: true,
		});
	});

	it("makes a provider hand-off need a person when an agent presses it", () => {
		for (const step of [APP_STEP, EDGE_STEP])
			expect(stepView(step).actions[0]?.confirm).toMatch(/Opens/);
	});

	it("shows only what a configure step is missing, and never echoes a secret", () => {
		const view = stepView({
			kind: "configure",
			provider: "edge",
			title: "Configure HoBo CD's Edge Integration",
			reason: "hobo cd up needs these to connect Edge.",
			fields: [
				{
					name: "HOBO_CD_EDGE_INTEGRATION",
					label: "Integration slug",
					kind: "text",
					required: true,
				},
				{
					name: "HOBO_CD_EDGE_CLIENT_SECRET",
					label: "Client secret",
					kind: "secret",
					required: true,
					value: "must-not-show",
				},
			],
		});
		expect(view.fields.map((f) => f.name)).toEqual([
			"HOBO_CD_EDGE_INTEGRATION",
			"HOBO_CD_EDGE_CLIENT_SECRET",
		]);
		expect(view.actions[0]).toMatchObject({
			action: "connect.submit",
			submits: true,
		});
		expect(view.actions[0]?.confirm).toMatch(/secret/);
		expect(JSON.stringify(view)).not.toContain("must-not-show");
		expect(
			missingRequiredFields(view.fields, {
				HOBO_CD_EDGE_INTEGRATION: "hobo-cd",
			}),
		).toEqual(["HOBO_CD_EDGE_CLIENT_SECRET"]);
	});

	it("shows references, never values, once connected", () => {
		const view = stepView(CONNECTED_STEP);
		expect(view.tone).toBe("success");
		expect(view.references).toEqual([
			"team-vault://hobo-ci/HOBO_CI_FORGE_APP_ID",
		]);
	});

	it("describes stored Edge credentials and does not promise rollback on failure", () => {
		expect(stepView(EDGE_STEP).explanation.join(" ")).toContain(
			"reads the token",
		);
		expect(stepView(FAILED_STEP).description).not.toContain("Nothing was left");
	});
});

describe("startConnectPage", () => {
	let page: ConnectPage | undefined;
	afterEach(async () => {
		await page?.close();
		page = undefined;
	});

	const SECRET = "-----BEGIN RSA PRIVATE KEY----- never-shown";

	it("settles immediately when a flow starts in a terminal state", async () => {
		page = await startConnectPage({
			formPostOrigins: ["https://forge.example"],
			flow: {
				initial: FAILED_STEP,
				onAction: async (_action, _params, current) => ({ step: current }),
			},
		});
		await expect(page.done).resolves.toEqual(FAILED_STEP);
	}, 2_000);

	function forgeFlow(): ConnectFlow {
		return {
			formPostOrigins: ["https://forge.example"],
			initial: STORE_STEP,
			async onAction(action, params, current) {
				if (action === "connect.cancel")
					return {
						step: {
							kind: "failed",
							provider: current.provider,
							message: "cancelled",
							remediation: [],
						},
					};
				if (action === "connect.chooseStore" && params.store === "team-vault")
					return { step: APP_STEP };
				if (action === "connect.start")
					return {
						step: current,
						directive: {
							kind: "post",
							url: "https://forge.example/settings/apps/new?state=s",
							fields: { manifest: "{}" },
						},
					};
				throw new Error(`unexpected ${action}`);
			},
			async onCallback(query) {
				// The provider's credential is used here and never returned.
				expect(query.get("code")).toBe("one-time");
				void SECRET;
				return {
					step: {
						kind: "connected",
						provider: "forge",
						store: "team-vault",
						references: ["team-vault://hobo-ci/HOBO_CI_FORGE_APP_PRIVATE_KEY"],
						nextHint: "Back to your terminal.",
						link: undefined,
					},
				};
			},
		};
	}

	it.each([
		"https://*.example",
		"http://forge.example",
		"https://forge.example/consent",
	])("requires an exact HTTPS form origin for %s", async (origin) => {
		await expect(
			startConnectPage({ flow: forgeFlow(), formPostOrigins: [origin] }),
		).rejects.toThrow(/HTTPS origin/u);
	});

	it("rejects a form handoff to an origin the caller did not register", async () => {
		page = await startConnectPage({
			flow: {
				initial: APP_STEP,
				onAction: async () => ({
					step: APP_STEP,
					directive: {
						kind: "post",
						url: "https://outside.example/consent",
						fields: { manifest: "private handoff data" },
					},
				}),
			},
			formPostOrigins: ["https://forge.example"],
		});
		const shell = await fetch(page.url);
		expect(shell.headers.get("content-security-policy")).toContain(
			"form-action https://forge.example;",
		);
		const response = await fetch(`${page.url}action`, {
			method: "POST",
			body: JSON.stringify({ action: "connect.start", params: {} }),
		});
		const body = await response.json();
		expect(body).toMatchObject({ step: "failed", directive: { kind: "none" } });
		expect(JSON.stringify(body)).not.toContain("private handoff data");
	});
	it("serves the shell with a strict CSP under an unguessable loopback path", async () => {
		page = await startConnectPage({
			flow: forgeFlow(),
			assetsDir: "dist/client",
		});
		expect(page.url).toMatch(
			/^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]{32}\/$/,
		);
		const shell = await fetch(page.url);
		expect(shell.headers.get("content-security-policy")).toContain(
			"default-src 'self'",
		);
		expect(await shell.text()).toContain("connect.js");
		const origin = new URL(page.url).origin;
		expect((await fetch(`${origin}/s/wrong-token/view`)).status).toBe(404);
	});

	it("does not disclose the session path to visitors at its root", async () => {
		page = await startConnectPage({
			flow: forgeFlow(),
			assetsDir: "dist/client",
		});
		const origin = new URL(page.url).origin;
		for (let attempt = 0; attempt < 2; attempt++) {
			const response = await fetch(`${origin}/`, { redirect: "manual" });
			expect(response.status).toBe(404);
			expect(response.headers.get("location")).toBeNull();
		}
		expect((await fetch(page.url)).status).toBe(200);
	});

	it("moves the step only through the flow and finishes on the provider callback", async () => {
		page = await startConnectPage({
			flow: forgeFlow(),
			assetsDir: "dist/client",
		});
		const view = await (await fetch(`${page.url}view`)).json();
		expect(view.step).toBe("choose-secret-store");

		const post = (body: string) =>
			fetch(`${page?.url}action`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			});
		expect((await post('{"action":"connect.delete"}')).status).toBe(400);
		expect(
			(await post('{"action":"connect.chooseStore","params":{"store":7}}'))
				.status,
		).toBe(400);

		const chosen = await (
			await post(
				'{"action":"connect.chooseStore","params":{"store":"team-vault"}}',
			)
		).json();
		expect(chosen.step).toBe("provider-consent");
		const started = await (
			await post('{"action":"connect.start","params":{}}')
		).json();
		expect(started.directive).toMatchObject({ kind: "post" });

		const callback = await fetch(`${page.callbackUrl}?code=one-time&state=s`, {
			redirect: "manual",
		});
		expect(callback.status).toBe(303);
		const finished = await page.done;
		expect(finished.kind).toBe("connected");
		const final = await (await fetch(`${page.url}view`)).text();
		expect(final).toContain(
			"team-vault://hobo-ci/HOBO_CI_FORGE_APP_PRIVATE_KEY",
		);
		expect(final).not.toContain("PRIVATE KEY-----");
	});

	it("does not expose flow errors or claim a partial setup was rolled back", async () => {
		page = await startConnectPage({
			formPostOrigins: ["https://forge.example"],
			flow: {
				initial: STORE_STEP,
				async onAction() {
					throw new Error("store refused secret-token-value");
				},
			},
			assetsDir: "dist/client",
		});
		const res = await fetch(`${page.url}action`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: '{"action":"connect.chooseStore","params":{"store":"team-vault"}}',
		});
		const view = await res.json();
		const final = await page.done;
		expect(view.step).toBe("failed");
		expect(final.kind).toBe("failed");
		expect(JSON.stringify({ view, final })).not.toContain("secret-token-value");
		expect(JSON.stringify({ view, final })).toContain(
			"partially completed setup",
		);
	});
});

describe("startConnectPage with a fixed callback path", () => {
	it("routes a pre-registered redirect URL to the flow's callback", async () => {
		const page = await startConnectPage({
			formPostOrigins: ["https://forge.example"],
			flow: {
				initial: EDGE_STEP,
				async onAction(_action, _params, current) {
					return { step: current };
				},
				async onCallback(query) {
					return query.get("code") === "c"
						? { step: CONNECTED_STEP }
						: { step: FAILED_STEP };
				},
			},
			callbackPath: "/edge/callback",
			assetsDir: "dist/client",
		});
		try {
			expect(page.callbackUrl).toMatch(
				/^http:\/\/127\.0\.0\.1:\d+\/edge\/callback$/,
			);
			const res = await fetch(`${page.callbackUrl}?code=c`, {
				redirect: "manual",
			});
			expect(res.status).toBe(303);
			expect((await page.done).kind).toBe("connected");
		} finally {
			await page.close();
		}
	});
});

describe("startConnectPage behind a rebound host name", () => {
	it("refuses a request whose Host is not its loopback origin", async () => {
		const { request } = await import("node:http");
		let callbacks = 0;
		const page = await startConnectPage({
			flow: {
				initial: EDGE_STEP,
				async onAction(_action, _params, current) {
					return { step: current };
				},
				async onCallback() {
					callbacks++;
					return { step: FAILED_STEP };
				},
			},
			callbackPath: "/edge/callback",
			assetsDir: "dist/client",
		});
		try {
			const target = new URL(page.callbackUrl);
			const reply = await new Promise<{
				status: number | undefined;
				location: string | undefined;
			}>((resolve, reject) =>
				request(
					{
						host: target.hostname,
						port: target.port,
						path: target.pathname + "?code=c&state=s",
						headers: { host: "rebound.example:" + target.port },
					},
					(res) => {
						res.resume();
						resolve({ status: res.statusCode, location: res.headers.location });
					},
				)
					.on("error", reject)
					.end(),
			);
			expect(reply.status).toBe(421);
			expect(reply.location).toBeUndefined();
			expect(callbacks).toBe(0);
		} finally {
			await page.close();
		}
	});
});
