import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createMemorySecretsPort } from "../../../../packages/internal/identity/core/dist/secrets-port.js";
import { journey } from "../scripts/github-journey.mts";
import { production } from "../scripts/observe.mts";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ format: "pem", type: "pkcs1" })
	.toString();
export const origin = "https://fixture--4311--preview.chatgpt.site",
	revision = "c".repeat(40);
const owner = { login: "widget", type: "Organization", id: 12 };
export const repo = "widget/relay";
export function fixture(
	record: string,
	inventory?: Parameters<typeof journey>[0]["inventory"],
) {
	const port = createMemorySecretsPort({ id: "memory" });
	const state = {
		time: 1000,
		available: true,
		missingIdentifiers: false,
		installed: false,
		linked: false,
		eligible: true,
		suspended: false,
		denied: false,
		malformed: false,
		moved: false,
		probes: 0,
		conversions: 0,
		ready: true,
		principal: true,
		configured: true,
		unexpected: [] as string[],
	};
	const store = {
		id: "infisical" as const,
		port,
		reference: (name: string) => "infisical://example/" + name,
	};
	const meta = {
		id: 123,
		slug: "fixture",
		owner,
		client_id: "Iv1.test",
		external_url: production,
		events: [],
		permissions: {},
	};
	const send: typeof fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const path = url.pathname;
		assert.equal(init?.redirect, "error");
		if (
			url.origin === production &&
			path === "/ci/app-registration/existing" &&
			url.searchParams.get("repository") === repo
		) {
			state.probes++;
			return new Response(null, {
				status: 403,
				headers: { "x-hobo-existing-installation": "1" },
			});
		}
		assert.equal(url.origin, "https://api.github.com");
		if (
			path === "/app-manifests/example/conversions" &&
			init?.method === "POST"
		) {
			state.conversions++;
			if (state.malformed) throw new Error("lost answer");
			return Response.json(
				{
					...meta,
					pem,
					webhook_secret: "synthetic".repeat(5),
					client_secret: "fixture-secret",
				},
				{ status: 201 },
			);
		}
		assert.equal(init?.method ?? "GET", "GET");
		if (path === "/users/widget") return Response.json(owner);
		if (path === "/users/maintainer")
			return Response.json({ login: "maintainer", id: 44, type: "User" });
		if (path === "/apps/fixture") return Response.json(meta);
		assert.match(
			new Headers(init?.headers).get("authorization") ?? "",
			/^Bearer /,
		);
		if (path === "/app") return Response.json(meta);
		if (path === "/app/hook/config")
			return Response.json({
				url: production + "/ci/github/webhooks",
				content_type: "json",
				insecure_ssl: "0",
			});
		if (path === "/repos/" + repo + "/installation") {
			if (state.denied) return new Response(null, { status: 403 });
			if (!state.installed) return new Response(null, { status: 404 });
			const account = state.moved ? { ...owner, id: 987 } : owner;
			return Response.json({
				id: 456,
				app_id: 123,
				app_slug: meta.slug,
				account,
				target_id: account.id,
				target_type: account.type,
				repository_selection: "selected",
				suspended_at: state.suspended ? "2026-03-01" : null,
			});
		}
		if (path === "/app/installations") return Response.json([]);
		state.unexpected.push(path);
		throw new Error("Unexpected request");
	};
	const access = {
		store,
		check: async () => {},
		close: async () => {},
		get canCreate() {
			return state.eligible;
		},
		permits: async (id: string) => state.configured && id === "456",
		principal: async () =>
			state.principal
				? { accountId: "fixture", installationIds: state.linked ? [456] : [] }
				: undefined,
		read: async (name: string) => {
			if (
				state.missingIdentifiers &&
				["HOBO_CI_GITHUB_APP_ID", "HOBO_CI_GITHUB_APP_CLIENT_ID"].includes(name)
			)
				return undefined;
			const value = await port.access(name);
			return value.status === "ok" ? value.material : undefined;
		},
	};
	const open = (existingApp = false) =>
		journey({
			existingApp,
			inventory,
			origin,
			repo,
			record,
			revision,
			signal: new AbortController().signal,
			now: () => state.time,
			ready: () => state.ready,
			owner: async () => (state.available ? access : undefined),
			send,
		});
	const flow = open();
	async function start() {
		assert.equal(await flow.inspect("create"), undefined);
		assert.equal(flow.get().phase, "empty");
		await flow.inspect("review");
		assert.equal(flow.get().phase, "review");
		const [result, duplicate] = await Promise.all([
			flow.inspect("create"),
			flow.inspect("create"),
		]);
		assert.equal(duplicate, undefined);
		assert(result?.kind === "manifest", JSON.stringify(flow.get()));
		const target = new URL(result.url);
		assert.equal(
			target.origin + target.pathname,
			"https://github.com/organizations/widget/settings/apps/new",
		);
		const manifest = JSON.parse(result.manifest);
		assert.equal(manifest.redirect_url, origin + "/github/callback");
		meta.permissions = manifest.default_permissions;
		meta.events = manifest.default_events;
		const query = new URLSearchParams({
			code: "example",
			state: target.searchParams.get("state") ?? "",
		});
		return { query, browser: result.browser };
	}
	return { flow, open, start, state, port, meta };
}
