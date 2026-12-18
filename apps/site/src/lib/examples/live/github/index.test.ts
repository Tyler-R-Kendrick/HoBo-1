import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFlow, type Options } from "./flow.js";
import { createGitHubSession } from "./index.js";
import { webTransport } from "./web-transport.js";

const origin = "http://localhost:4321";
const base = origin + "/api/live/github/";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const org = { id: 8, type: "Organization", login: "demo" };
const repository = {
	full_name: "demo/store",
	owner: org,
	private: true,
	default_branch: "main",
};
const refTime = Date.parse("2026-11-18T00:00:00Z");

function fixture(web = false) {
	const callbackPage = "https://example.org/HoBo/examples/github/";
	const state = {
		time: refTime,
		appId: 42,
		ownerId: 8,
		workflow: "",
		requests: 0,
		private: true,
		dispatches: 0,
		fail: false,
		label: "blacksmith-4vcpu-ubuntu-2404",
	};
	const config: Options = {
		now: () => state.time,
		fetch: async (url, init) => {
			state.requests++;
			const route = new URL(String(url));
			expect(route.origin).toBe("https://api.github.com");
			expect(init?.redirect).toBe("error");
			const auth = new Headers(init?.headers).get("Authorization");
			const path = route.pathname;
			if (path === "/app-manifests/demo-code/conversions") {
				expect(auth).toBeNull();
				return Response.json({ id: 42, slug: "hello", owner: org, pem });
			}
			if (path.startsWith("/app/"))
				expect(auth).toMatch(/^Bearer eyJ.+\..+\..+/u);
			else expect(auth).toBe("Bearer short-lived-access");
			switch (path) {
				case "/app/installations/11":
					return Response.json({
						id: 11,
						app_id: state.appId,
						account: { id: state.ownerId },
						suspended_at: null,
					});
				case "/app/installations/11/access_tokens":
					return Response.json({
						token: "short-lived-access",
						expires_at: "2026-11-18T00:30:00Z",
					});
				case "/installation/repositories":
					return Response.json({ repositories: [repository] });
				case "/repos/demo/store":
					return Response.json({ ...repository, private: state.private });
				case "/repos/demo/store/contents/.github/workflows/hobo-example.yml":
					expect(route.searchParams.get("ref")).toBe("main");
					return state.workflow
						? Response.json({
								type: "file",
								encoding: "base64",
								content: Buffer.from(state.workflow).toString("base64"),
							})
						: new Response(null, { status: 404 });
				case "/repos/demo/store/actions/workflows/hobo-example.yml/dispatches":
					state.dispatches++;
					expect(init?.method).toBe("POST");
					expect(JSON.parse(String(init?.body))).toEqual({
						ref: "main",
						inputs: { provider: "blacksmith" },
					});
					if (state.fail) throw new Error("sensitive upstream details");
					return Response.json({ workflow_run_id: 102 });
				case "/repos/demo/store/actions/runs/102":
					return Response.json({
						id: 102,
						status: "completed",
						conclusion: "success",
						event: "workflow_dispatch",
						path: ".github/workflows/hobo-example.yml",
					});
				case "/repos/demo/store/actions/runs/102/jobs":
					return Response.json({
						jobs: [
							{ run_id: 102, conclusion: "success", labels: [state.label] },
						],
					});
				default:
					throw new Error("Unexpected GitHub URL");
			}
		},
	};
	const session = web
		? createFlow(
				{ ...config, returnUrl: "https://example.org/HoBo/examples/" },
				webTransport,
				callbackPage,
			)
		: createGitHubSession(config);
	const get = (path: string) => session.handle(new Request(base + path));
	const post = (
		path: string,
		body: Record<string, string | number | boolean> = {},
	) =>
		session.handle(
			new Request(base + path, { method: "POST", body: JSON.stringify(body) }),
		);
	async function register() {
		const { url, manifest } = await (
			await post("register", { organization: "demo" })
		).json();
		expect(new URL(url).pathname).toBe("/organizations/demo/settings/apps/new");
		expect(JSON.parse(manifest)).toMatchObject({
			public: false,
			redirect_url: web ? callbackPage : base + "callback",
			setup_url: web ? callbackPage : base + "installed",
			default_permissions: { contents: "read", actions: "write" },
		});
		const csrf = new URL(url).searchParams.get("state");
		return "callback?code=demo-code&state=" + csrf;
	}
	async function connect() {
		const redirect = await get(await register());
		const install = new URL(String(redirect.headers.get("location")));
		expect(install.origin).toBe("https://github.com");
		const accepted = await get(
			"installed?installation_id=11&state=" + install.searchParams.get("state"),
		);
		expect(accepted.status).toBe(303);
		const status = await (await post("status")).json();
		expect(JSON.stringify(status)).not.toMatch(
			/PRIVATE KEY|short-lived-access/,
		);
		return status;
	}
	const check = (blacksmith = true, cents = 2) =>
		post("check", { repo: "demo/store", blacksmith, cents }).then((r) =>
			r.json(),
		);
	return { state, post, get, connect, register, check };
}

describe("live GitHub example", () => {
	it.each([false, true])(
		"limits the private app to this session, owner, installation and approval (browser = %s)",
		async (web) => {
			const { state, get, post, connect, check } = fixture(web);
			expect(await connect()).toMatchObject({
				connected: true,
				repositories: ["demo/store"],
			});
			const missing = await check();
			expect(missing).toMatchObject({ ready: false, needsWorkflow: true });
			state.workflow = await (await get("workflow")).text();
			expect(new URL(missing.workflowUrl).searchParams.get("value")).toBe(
				state.workflow,
			);
			const decision = await check();
			expect(decision).toMatchObject({
				ready: true,
				runner: "blacksmith",
				costCents: 1.6,
			});
			expect(state.dispatches).toBe(0);
			const run = () => post("run", { approval: decision.approval });
			const results = await Promise.all([run(), run()]);
			expect(results.filter((r) => r.ok)).toHaveLength(1);
			expect(state.dispatches).toBe(1);
			expect(await (await post("result")).json()).toMatchObject({
				url: "https://github.com/demo/store/actions/runs/102",
				status: "completed",
				conclusion: "success",
			});
			state.label = "ubuntu-24.04";
			expect((await post("result")).ok).toBe(false);
			await post("disconnect");
			expect((await post("result")).ok).toBe(false);
		},
	);

	it("quotes current repository visibility without assuming free allowances", async () => {
		const { state, post, get, connect, check } = fixture();
		await connect();
		state.workflow = await (await get("workflow")).text();
		const review = (priority: string) =>
			post("check", {
				repo: "demo/store",
				blacksmith: true,
				cents: 2,
				priority,
			});
		for (const priority of ["price", "github"]) {
			expect(await (await review(priority)).json()).toMatchObject({
				ready: true,
				runner: "github",
				costCents: 1.2,
			});
		}
		expect((await review("invalid")).ok).toBe(false);
		expect(await check(false, 1)).toMatchObject({
			ready: false,
			needsWorkflow: false,
		});
		expect(await check(false, 2)).toMatchObject({
			ready: true,
			runner: "github",
			costCents: 1.2,
		});
		state.private = false;
		expect(await check(true, 0)).toMatchObject({
			ready: true,
			runner: "github",
			costCents: 0,
		});
		state.time = Date.parse("2039-01-01");
		expect(await check(true, 100)).toMatchObject({ ready: false });
	});

	it("refuses altered workflows before dispatch and never retries an ambiguous dispatch", async () => {
		const { state, post, get, connect, check } = fixture();
		await connect();
		const source = await (await get("workflow")).text();
		state.workflow = source;
		const approved = await check();
		state.workflow = source.replace("ubuntu-24.04", "self-hosted");
		expect((await post("run", { approval: approved.approval })).ok).toBe(false);
		expect(state.dispatches).toBe(0);
		state.workflow = source;
		state.fail = true;
		const { approval } = await check();
		const failed = await post("run", { approval });
		expect(failed.ok).toBe(false);
		expect(await failed.text()).not.toContain("sensitive");
		expect((await post("run", { approval })).ok).toBe(false);
		expect(state.dispatches).toBe(1);
	});

	it("requires fresh registration state and refuses an installation from another app or owner", async () => {
		const { register, state, get } = fixture();
		const callback = await register();
		const stranger = fixture();
		await stranger.get(callback);
		expect(stranger.state.requests).toBe(0);
		state.time += 11 * 60_000;
		await get(callback);
		expect(state.requests).toBe(0);
		for (const mismatch of [{ appId: 17 }, { ownerId: 18 }]) {
			const other = fixture();
			Object.assign(other.state, mismatch);
			expect(await other.connect()).toMatchObject({ connected: false });
		}
	});

	it("consumes the installation state once, even after a rejected callback", async () => {
		const { register, state, get, post } = fixture();
		const redirect = await get(await register());
		const url = new URL(String(redirect.headers.get("location")));
		const received =
			"installed?installation_id=11&state=" + url.searchParams.get("state");
		state.appId = 99;
		await get(received);
		state.appId = 42;
		await get(received);
		expect(state.requests).toBe(2);
		expect(await (await post("status")).json()).toMatchObject({
			connected: false,
		});
	});

	it("requires an installed repository and a bounded budget", async () => {
		const { post, connect, check } = fixture();
		expect((await check()).error).toBeTruthy();
		await connect();
		expect((await check(false, -1)).error).toBeTruthy();
		for (const repo of ["other/repo", "demo/..", "demo/store?ref=different"]) {
			expect(
				(await post("check", { repo, blacksmith: false, cents: 2 })).ok,
			).toBe(false);
		}
	});
});
