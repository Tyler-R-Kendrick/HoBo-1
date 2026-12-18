import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { bindle, sessionReplay } from "@hobo/bindles";
import { fingerprintLocalDeployment } from "./local-deployment-fingerprint.js";
import { assetType, inspectStaticSite } from "./static-site.js";

export function staticSiteName(projectDir: string) {
	return `site-${createHash("sha256").update(resolve(projectDir)).digest("hex").slice(0, 16)}`;
}

function serveAsset(request: Request, assets: ReadonlyMap<string, Buffer>) {
	if (!["GET", "HEAD"].includes(request.method))
		return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
	let path: string;
	try {
		path = decodeURIComponent(new URL(request.url).pathname.slice(1));
	} catch {
		return new Response(null, { status: 400 });
	}
	if (!path || path.endsWith("/")) path += "index.html";
	const body = assets.get(path);
	const type = assetType(path);
	if (!body || !type) return new Response(null, { status: 404 });
	return new Response(request.method === "HEAD" ? null : new Uint8Array(body), {
		headers: {
			"content-type": type,
			"content-length": String(body.length),
			"x-content-type-options": "nosniff",
		},
	});
}

export async function staticSiteBindle(
	projectDir: string,
	snapshot: string,
	hoboHome: string,
	expected: string,
) {
	const site = await inspectStaticSite(snapshot);
	if (!site) throw new Error("The approved site is missing.");
	const assets = new Map<string, Buffer>();
	const digest = await fingerprintLocalDeployment(
		snapshot,
		hoboHome,
		site,
		(path, bytes) => {
			assets.set(path, bytes);
		},
	);
	const index = assets.get("index.html");
	if (!index || digest !== expected || assets.size !== site.assets.size)
		throw new Error("The approved site changed.");
	return {
		definition: bindle(staticSiteName(projectDir), (b) => ({
			web: b
				.web(() => (request: Request) => serveAsset(request, assets))
				.with(sessionReplay({ enabled: false })),
		})),
		async check(primaryUrl: string) {
			const response = await fetch(primaryUrl, {
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			return (
				response.status === 200 &&
				index.equals(new Uint8Array(await response.arrayBuffer()))
			);
		},
	};
}
