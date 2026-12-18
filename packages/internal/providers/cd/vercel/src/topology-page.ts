import { createHash } from "node:crypto";
import type { FeedRequest, FeedResponse } from "@hobo/cd-core";
import type { CdHost } from "@hobo/cli/cd-platform";
import { z } from "zod";

import { CD_TOPOLOGY_PATH, escapeHtml } from "./dashboard-html.js";
import { releaseDashboard } from "./release-dashboard.js";
import { releaseCss, releaseScript } from "./release-ui.js";

export { CD_TOPOLOGY_PATH } from "./dashboard-html.js";

const pipeline = z.object({
	ok: z.literal(true),
	value: z.object({
		pipeline: z.object({ name: z.string() }),
		nodes: z.array(
			z.object({
				name: z.string(),
				edges: z.object({
					fromNodes: z.array(z.string()),
					fromSources: z.array(z.string()),
				}),
				camps: z.array(
					z.object({
						campId: z.string(),
						freightId: z.string().optional(),
						setId: z.string().optional(),
					}),
				),
			}),
		),
	}),
});

type Pipeline = z.infer<typeof pipeline>["value"];

export const dashboardCss = `
:root{color-scheme:light;--ink:#101010;--paper:#ffffff;--field:#f2f1ec;--quiet:#4a4a46;--line:#c9c8c2;--accent:#c5301c}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--ink:#f2f1ec;--paper:#111111;--field:#0a0a0a;--quiet:#c9c8c2;--line:#4a4a46;--accent:#ff7a63}}
*{box-sizing:border-box}body{margin:0;padding:clamp(1rem,4vw,3rem);background:var(--field);color:var(--ink);font:1rem/1.55 system-ui,sans-serif}
main{max-width:68rem;margin:auto}.masthead{border-bottom:3px solid var(--ink);padding-bottom:1.45rem}
h1,h2,h3{line-height:1.18;overflow-wrap:anywhere}h1{font:700 clamp(2rem,5vw,3.65rem)/1.1 Chewy,Georgia,serif;margin:.1rem 0 1rem}
h2{font-size:1.5rem;margin:1.8rem 0 .7rem}h3{font-size:1.15rem;margin:0 0 .35rem}
form{display:flex;align-items:end;flex-wrap:wrap;gap:.65rem}label{display:grid;gap:.3rem;flex:1 1 16rem;max-width:27rem;font-weight:700}
input,button{font:inherit;min-height:2.75rem;padding:.45rem .7rem;border:2px solid var(--ink);border-radius:5px;background:var(--paper);color:var(--ink)}
button{background:var(--ink);color:var(--paper);font-weight:700;cursor:pointer}button:hover{background:var(--paper);color:var(--ink)}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.stages{list-style:none;padding:0;margin:0;border:2px solid var(--ink);border-radius:12px;background:var(--paper);box-shadow:4px 4px 0 var(--ink)}
.stage{padding:clamp(.8rem,2vw,1.3rem)}.stage+.stage{border-top:2px solid var(--line)}
.edges,.empty{color:var(--quiet);margin:.25rem 0 .65rem}.edges a{color:inherit}.stage:target{outline:2px solid var(--accent);outline-offset:-3px}.table-scroll{overflow:auto;margin-top:.85rem}
table{width:100%;table-layout:fixed;border-collapse:collapse;text-align:left}thead th:first-child{width:40%}th,td{padding:.45rem .8rem .45rem 0;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
th{font-size:.9rem}code{font:inherit;font-family:ui-monospace,monospace;font-size:.93em;overflow-wrap:anywhere}.error{color:var(--accent);font-weight:700}
${releaseCss}
`;
const scriptHash = createHash("sha256").update(releaseScript).digest("base64");
const styleHash = createHash("sha256").update(dashboardCss).digest("base64");

function pipelineHtml(data: Pipeline): string {
	const stageIds = new Map(
		data.nodes.map((node, index) => [node.name, `stage-${index}`]),
	);
	const stages = data.nodes
		.map((node, index) => {
			const edges = [
				...node.edges.fromSources.map(
					(source) => `Source: ${escapeHtml(source)}`,
				),
				...node.edges.fromNodes.map((name) => {
					const stage = stageIds.get(name);
					const label = escapeHtml(name);
					return stage === undefined
						? `Stage: ${label}`
						: `Stage: <a href="#${stage}">${label}</a>`;
				}),
			];
			const camps = node.camps
				.map(
					(camp) =>
						`<tr><th scope="row">${escapeHtml(camp.campId)}</th><td><code>${escapeHtml(camp.freightId ?? "None")}</code></td><td><code>${escapeHtml(camp.setId ?? "None")}</code></td></tr>`,
				)
				.join("");
			return `<li class="stage" id="stage-${index}" tabindex="-1"><h3>${escapeHtml(node.name)}</h3><p class="edges">${edges.length === 0 ? "No upstream stages or sources" : edges.join(" · ")}</p>${
				camps.length === 0
					? '<p class="empty">No Camps assigned.</p>'
					: `<div class="table-scroll"><table aria-label="${escapeHtml(node.name)} deployments"><thead><tr><th scope="col">Camp</th><th scope="col">Current Freight</th><th scope="col">Current Set</th></tr></thead><tbody>${camps}</tbody></table></div>`
			}</li>`;
		})
		.join("");
	return `<h2>${escapeHtml(data.pipeline.name)}</h2>${
		stages.length === 0
			? '<p class="empty">This pipeline has no stages.</p>'
			: `<ol class="stages">${stages}</ol>`
	}`;
}

function page(
	query: string,
	status: number,
	content: string,
	releases = false,
	review = false,
): FeedResponse {
	const live = releases && status === 200;
	const title = releases ? "Application releases" : "Deployment topology";
	const masthead = releases
		? ""
		: `<form action="${CD_TOPOLOGY_PATH}" method="get"><label>Pipeline name<input name="pipeline" value="${escapeHtml(query)}" maxlength="256" required></label><button type="submit">View pipeline</button></form>`;
	const navigation = `<nav aria-label="HoBo CD"><a href="${CD_TOPOLOGY_PATH}"${releases ? "" : ' aria-current="page"'}>Topology</a><a href="${CD_TOPOLOGY_PATH}?view=releases"${releases ? ' aria-current="page"' : ""}>Releases</a>${live && review ? '<a href="/v1/cd/dashboard/review">Review actions</a>' : ""}</nav>`;
	const policy = live
		? `; script-src 'sha256-${scriptHash}'; connect-src 'self'`
		: "";

	const headers = {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"content-security-policy": `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'${policy}`,
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	};
	if (status === 405) Object.assign(headers, { allow: "GET, HEAD" });
	return {
		status,
		headers,
		body: new TextEncoder().encode(
			`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · HoBo CD</title><style>${dashboardCss}</style></head><body><main><header class="masthead">${navigation}<h1>${title}</h1>${masthead}</header>${content}</main>${live ? `<script>${releaseScript}</script>` : ""}</body></html>`,
		),
	};
}

export async function cdTopologyPage(
	host: Pick<CdHost, "handle">,
	request: FeedRequest,
	signal: AbortSignal,
	review = false,
): Promise<FeedResponse> {
	if (request.method !== "GET" && request.method !== "HEAD")
		return page(
			"",
			405,
			'<p class="error">Open this dashboard with a GET request.</p>',
		);
	const search = new URL(request.path, "http://cd.local").searchParams;
	if (search.has("view") || search.has("release") || search.has("cursor")) {
		const result = await releaseDashboard(host, request, signal, search);
		return page("", result.status, result.content, true, review);
	}
	const name = search.get("pipeline");
	if (name === null)
		return page(
			"",
			200,
			'<p class="empty">Enter a pipeline name to view its stages and Camps.</p>',
		);
	const query = name.slice(0, 256);
	if (
		name.length > 256 ||
		!/^[\x21-\x7e]+$/u.test(name) ||
		name.includes("/") ||
		name === "." ||
		name === ".."
	)
		return page(
			query,
			400,
			'<p class="error">Enter a pipeline name without spaces or slashes.</p>',
		);
	const unavailable =
		'<p class="error">Pipeline data is unavailable. Try again in a moment.</p>';
	try {
		const result = await host.handle(
			{
				...request,
				method: "GET",
				path: `/v1/cd/pipelines/${encodeURIComponent(name)}`,
			},
			signal,
		);
		if (result.status === 404)
			return page(
				query,
				404,
				'<p class="error">Pipeline not found. Check its name and try again.</p>',
			);
		if (result.status !== 200 || !(result.body instanceof Uint8Array))
			return page(query, 503, unavailable);
		const data = pipeline.safeParse(
			JSON.parse(new TextDecoder().decode(result.body)),
		);
		return data.success
			? page(query, 200, pipelineHtml(data.data.value))
			: page(query, 503, unavailable);
	} catch {
		return page(query, 503, unavailable);
	}
}
