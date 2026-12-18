import { createHash } from "node:crypto";
import type { HttpTransport, JsonValue } from "@hobo/core";
import { expect } from "vitest";

export function netlifyPreview(bytes: Uint8Array) {
	const state = {
		requests: 0,
		posts: 0,
		served: "",
		title: "",
		visible: true,
	};
	const http: HttpTransport = async (req) => {
		state.requests++;
		const url = new URL(req.url);
		const deploy = {
			id: "deploy-1",
			site_id: "site-1",
			state: "ready",
			title: state.title,
			deploy_ssl_url: "https://deploy-1.netlify.app",
		};
		const reply = (value: JsonValue) => ({
			status: 200,
			headers: {},
			body: JSON.stringify(value),
		});
		if (url.hostname === "deploy-1.netlify.app") {
			expect(req.headers.authorization).toBeUndefined();
			return { status: 200, headers: {}, body: state.served };
		}
		if (req.method === "POST") {
			state.posts++;
			state.title = url.searchParams.get("title") ?? "";
			expect(JSON.parse(req.body ?? "").draft).toBe(true);
			return reply({
				...deploy,
				title: state.title,
				required: [createHash("sha1").update(bytes).digest("hex")],
			});
		}
		if (req.method === "PUT") {
			state.served = req.body ?? "";
			return reply({});
		}
		if (url.pathname.endsWith("/deploys"))
			return reply(state.title && state.visible ? [deploy] : []);
		if (url.pathname.endsWith("/deploy-1")) return reply(deploy);
		return reply({
			id: "site-1",
			name: "example",
			account_id: "account",
		});
	};
	return Object.assign(state, { http });
}
