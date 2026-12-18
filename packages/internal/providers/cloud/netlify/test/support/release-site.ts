import { createHash } from "node:crypto";
import {
	createNetlifyReleaseClient,
	type NetlifyReleaseMutation,
} from "../../src/index.js";
import { journal } from "./mutation-journal.js";

export const assets = new Map([
	["index.html", Uint8Array.from(Buffer.from("<html>"))],
	["empty", new Uint8Array()],
	["assets/logo.png", Uint8Array.of(137, 80, 78, 71, 255, 0, 254)],
	["app.js", new Uint8Array(1_048_577).fill(238)],
]);

export const stable = new Map([
	["index.html", Uint8Array.from(Buffer.from("previous"))],
]);
export const stage = {
	files: assets,
	operationId: "stage-1",
	expectedDeployId: "stable",
};
export const publish = {
	...stage,
	operationId: "publish-1",
	deployId: "preview",
};
export const restore = {
	files: stable,
	operationId: "restore-1",
	deployId: "stable",
	expectedDeployId: "preview",
};

function entries(files: ReadonlyMap<string, Uint8Array>) {
	return [...files].map(([path, bytes]) => ({
		path: `/${path}`,
		sha: createHash("sha1").update(bytes).digest("hex"),
		size: bytes.byteLength,
	}));
}

export function siteFixture() {
	const alias = "https://checkout.netlify.app";
	const state = {
		current: "stable",
		owner: "north",
		siteId: "store",
		alias,
		expired: "",
		extra: false,
		tamper: false,
		auto: false,
		forbidden: false,
		lost: false,
		drop: false,
		move: false,
		badHash: false,
		locked: false,
		lostDraft: false,
		processing: false,
		duplicate: false,
		transferred: false,
		transferAfterUpload: false,
		missingOwner: false,
	};
	const calls: string[] = [];
	const requestedEncodings = new Set<string | null>();
	const servedHeaders = new Headers();
	const uploads = new Map<string, Uint8Array>();
	const grants: NetlifyReleaseMutation[] = [];
	const manifests: string[] = [];
	const missing = entries(assets).filter((f) => f.path !== "/index.html");
	let required: string[] = [];
	let title = "";

	function deployment(id: string) {
		return {
			id,
			site_id: "store",
			locked: state.locked,
			title,
			state:
				id !== "preview"
					? "ready"
					: required.length
						? "uploading"
						: state.processing
							? "processing"
							: "ready",
			deploy_ssl_url: `https://${id}--checkout.netlify.app`,
			draft: id === "preview" && state.current !== id,
			required: state.badHash ? ["unapproved"] : required,
		};
	}

	const fetchImpl: typeof fetch = async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		const path = url.pathname.replace(/^\/api\/v1/u, "");
		const call = `${req.method} ${path}`;
		calls.push(call);
		if (req.redirect !== "manual")
			throw new Error("redirects must be disabled");
		if (url.hostname !== "api.netlify.com") {
			if (req.headers.has("authorization") || req.credentials !== "omit")
				throw new Error("credential leaked");
			requestedEncodings.add(req.headers.get("accept-encoding"));
			const id = url.hostname.split("--")[0];
			const files =
				(url.origin === alias ? state.current : id) === "stable"
					? stable
					: assets;
			const content = files.get(path.slice(1));
			return content
				? new Response(state.tamper ? Uint8Array.of(1) : content, {
						headers: servedHeaders,
					})
				: new Response(null, { status: 404 });
		}
		if (req.headers.get("authorization") !== "Bearer fixture")
			throw new Error("bad auth");
		if (call === "GET /sites/store") {
			if (state.forbidden)
				return new Response("sensitive body", { status: 403 });
			return Response.json({
				id: state.siteId,
				name: "checkout",
				account_id: state.missingOwner ? null : state.owner,
				ssl_url: state.alias,
				published_deploy: deployment(state.current),
				build_settings: state.auto
					? { repo_url: "https://git.example/repo", stop_builds: false }
					: {},
			});
		}
		if (call === "POST /sites/store/deploys") {
			title = url.searchParams.get("title") ?? "";
			manifests.push(await req.text());
			required = missing.map((f) => f.sha);
			if (state.transferred) state.owner = "south";
			if (state.lostDraft) throw new Error("lost draft reply");
			return Response.json(deployment("preview"), { status: 201 });
		}
		if (call === "GET /sites/store/deploys")
			return Response.json(
				state.duplicate
					? [deployment("preview"), deployment("second")]
					: [deployment("preview")],
			);
		if (call.startsWith("PUT /deploys/preview/files/")) {
			if (req.headers.get("content-type") !== "application/octet-stream")
				throw new Error("wrong media");
			const name = path.replace("/deploys/preview/files/", "");
			const bytes = new Uint8Array(await req.arrayBuffer());
			uploads.set(name, bytes);
			if (state.transferAfterUpload) state.owner = "south";
			required = required.filter(
				(sha) => sha !== createHash("sha1").update(bytes).digest("hex"),
			);
			return Response.json({});
		}
		for (const id of ["stable", "preview"]) {
			if (call === `GET /sites/store/deploys/${id}`)
				return id === state.expired
					? new Response(null, { status: 410 })
					: Response.json(deployment(id));
			if (call === `GET /deploys/${id}/files`) {
				const files = entries(id === "stable" ? stable : assets);
				if (state.extra)
					files.push({ path: "/extra", sha: "unexpected", size: 0 });
				if (state.move) state.current = "operator";
				return Response.json(files);
			}
			if (call === `POST /sites/store/deploys/${id}/restore`) {
				if (!state.drop) state.current = id;
				if (state.lost) throw new Error("lost reply");
				return Response.json(deployment(id), { status: 201 });
			}
		}
		throw new Error("unapproved endpoint");
	};
	const mutationJournal = journal();
	const client = (allow = true) =>
		createNetlifyReleaseClient({
			siteId: "store",
			accountId: "north",
			alias,
			credentialRef: "hobo-secret://netlify/account",
			resolveCredential: async (ref) =>
				ref === "hobo-secret://netlify/account" ? "fixture" : "",
			authorize: async (request) => {
				grants.push(request);
				return allow;
			},
			mutationJournal,
			fetchImpl,
		});
	return {
		state,
		client,
		calls,
		requestedEncodings,
		servedHeaders,
		grants,
		uploads,
		manifests,
		missing,
		mutations: () => calls.filter((call) => !call.startsWith("GET ")),
	};
}
