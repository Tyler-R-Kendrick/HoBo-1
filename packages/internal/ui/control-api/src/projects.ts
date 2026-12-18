import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isPromise } from "node:util/types";
import type { JsonObject } from "@hobo/core";
import {
	type IncidentStream,
	type OperationalFact,
	type OperationsView,
	type Project,
	projectOperations,
} from "@hobo/management/operations";
import {
	parseProjectCursor,
	parseProjectName,
	parseProjectSnapshot,
	parseProjectTime,
	parseProjectWindow,
} from "./_generated/cue/control_api/parse.js";
import type { OpenApiDocument } from "./server.js";

type ProjectSession = Readonly<{
	scope: Project;
	facts: Iterable<OperationalFact>;
	allowed: (scope: Project) => boolean;
	stream: IncidentStream;
	now: number;
}>;
type SessionReader = (
	request: IncomingMessage,
	project: string,
) => Promise<ProjectSession | undefined>;

export type ProjectReader = SessionReader &
	Readonly<{
		resolveChange?: (
			request: IncomingMessage,
			change: string,
		) => Promise<(Project & { revision: string }) | undefined>;
	}>;

function projectScope(source: Project): Project {
	return Object.freeze({
		tenant: parseProjectName(source.tenant),
		environment: parseProjectName(source.environment),
		project: parseProjectName(source.project),
	});
}
function sameProject(a: Project, b: Project) {
	return (
		a.tenant === b.tenant &&
		a.environment === b.environment &&
		a.project === b.project
	);
}
function projectAccess(session: ProjectSession, scope: Project) {
	return (candidate: Project) => {
		if (!sameProject(candidate, scope) || !sameProject(session.scope, scope))
			return false;
		const grant = session.allowed(scope);
		if (isPromise(grant)) void Promise.resolve(grant).catch(() => false);
		return grant === true;
	};
}

export function html(value: string) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}
const style = `
:root{color-scheme:light dark;--paper:#fcfcf8;--ink:#26281f;--note:#54584d;--edge:#c8cbbf;--brand:#305b45;--alert:#a21c12}
@media(prefers-color-scheme:dark){:root{--paper:#191c17;--ink:#f4f5ed;--note:#bbc3b4;--edge:#535b50;--brand:#a2deb9;--alert:#ffae96}}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--paper);font:1.025rem/1.54 system-ui,sans-serif}
main{max-width:72rem;margin:auto;padding:1.2rem clamp(1rem,4vw,3rem) 4rem;overflow-wrap:anywhere}
header,nav,footer{display:flex;flex-wrap:wrap;gap:1.2rem;align-items:baseline;justify-content:space-between}
header{border-bottom:2px solid var(--ink);padding-block:.4rem 1.1rem}
h1{font:600 clamp(2rem,5vw,3.6rem)/1.05 Georgia,serif;margin:2rem 0 .75rem}
h2{margin:2rem 0 .75rem;line-height:1.25}h3{margin:.15rem 0}
a{color:var(--brand);text-underline-offset:.2em;font-weight:600}
span,small,time{color:var(--note)}.warn,.warn a{color:var(--alert)}
a:focus-visible,summary:focus-visible{outline:3px solid var(--brand);outline-offset:4px}
ol,ul{list-style:none;margin:0;padding:0}li{padding:.9rem 0;border-top:1px solid var(--edge)}
li p{margin:.3rem 0}.flow li{display:flex;align-items:baseline;gap:.75rem;flex-wrap:wrap}
code{font-size:.92em}summary{cursor:pointer;font-weight:600}
footer{margin-top:1.25rem;padding-top:1.25rem;border-top:1px solid var(--edge)}
`;
const home = (project: string) => `/projects/${encodeURIComponent(project)}`;
function revisionLink(view: OperationsView, revision: string) {
	return `${home(view.project)}/revisions/${encodeURIComponent(revision)}`;
}
const clock = new Intl.DateTimeFormat("en-GB", {
	day: "numeric",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	timeZone: "UTC",
});
function stamp(time: number | null) {
	if (
		time === null ||
		!Number.isSafeInteger(time) ||
		time < 0 ||
		time > 8_640_000_000_000_000
	)
		return "No observation";
	const when = new Date(time).toISOString();
	return `<time datetime="${when}">${clock.format(time)} UTC</time>`;
}
function serviceLinks(view: OperationsView) {
	const base = revisionLink(view, view.revision ?? "");
	const uniform = view.services.every(
		(s) => s.id.startsWith("resource:") && s.id.length > 9,
	);
	const link = (id: string) =>
		`<a href="${base}/services/${encodeURIComponent(id)}">${html(uniform ? id.slice(9) : id)}</a>`;
	const services = view.services
		.map(
			(
				s,
			) => `<li${s.affected ? ' class="warn"' : ""}><h3>${link(s.id)} · ${s.affected && s.health !== "failed" ? "dependency failed" : html(s.health)}</h3><p>${html(s.action)}</p>
 <p>Owner ${html(s.owner)} · ${stamp(s.observed)}</p>
 <small>Routes ${html(s.routes.join(", ") || "none")} · Storage ${html(s.storage.join(", ") || "none")}</small>
 ${s.notices.map((n) => `<p>${html(n.advisory)} · ${html(n.status)} · ${stamp(n.observed)}<br>${html(n.action)}</p>`).join("")}</li>`,
		)
		.join("");
	const dependencies = view.services
		.map(
			(s) =>
				`<li${s.affected ? ' class="warn"' : ""}>${link(s.id)} ${s.dependencies.length ? `<span>depends on</span> ${s.dependencies.map(link).join(", ")}` : "has no recorded dependencies"} <span>${s.affected && s.health !== "failed" ? "dependency failed" : html(s.health)} · ${html(s.action)}</span></li>`,
		)
		.join("");
	return `<h2>Service health</h2><ul>${services || "<li>No recorded services. Check the Yard connection.</li>"}</ul>
 <h2>Dependency graph</h2><ul class="flow">${dependencies}</ul>`;
}
type Signals = ReturnType<IncidentStream["read"]>;
function logPage(stream: Signals, location: string) {
	const next = `${location}?after=${stream.cursor}`;
	return `<h2>Request history</h2>
 <p>${stream.failures} failures in ${stream.total} requests in this window. Updates are paused until you resume.</p>
 <nav><a href="${next}">Resume after ${stream.cursor}</a><a href="${location}">Latest window</a><a href="/v1${location}?export=1">Export recent events</a></nav>
 ${stream.restarted ? '<p class="warn">The stream restarted. Fetch the latest window to recover.</p>' : ""}
 ${stream.gaps.map((g) => `<p class="warn">Missing samples ${g.from}–${g.to}</p>`).join("")}
 ${stream.alerts.map((a) => `<p>Alert delivery for ${html(a.service)} · ${html(a.status ?? "unknown")} · <a href="#runbook">Open recovery steps</a></p>`).join("")}
 <ol>${stream.events.map((e) => `<li><strong${e.status >= 500 ? ' class="warn"' : ""}>HTTP ${e.status}</strong> · ${e.durationMs} ms · ${stamp(e.at)}<br><code>${e.request}</code> · ${html(e.revision)} / ${html(e.service)}</li>`).join("")}</ol>
 <footer id="runbook"><strong>Recovery steps</strong><span>Verify the probe on the affected revision. Check its dependencies. If the error began at release, request approval to restore the last healthy revision and recheck the same request.</span></footer>`;
}
function documentPage(
	view: OperationsView,
	logs: Signals | undefined,
	location: string,
	service: string | undefined,
	archivedAt: number | undefined,
) {
	const project = html(view.project);
	const title = html(service ?? view.project);
	const list = view.revisions
		.slice()
		.reverse()
		.map(
			(r) =>
				`<li><a href="${revisionLink(view, r.revision)}">${html(r.revision)}</a> · ${stamp(r.at)}</li>`,
		)
		.join("");
	return `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta charset="utf-8"><title>${title} · HoBo operations</title><style>${style}</style></head><body><main>
 <header><strong>HoBo / Operations</strong><a href="${home(view.project)}">${project} overview</a></header>
 <h1>${title}</h1><p>${html(view.environment)} · ${html(view.releaseState)} · ${view.revision ? `<a href="${revisionLink(view, view.revision)}">${html(view.revision)}</a>` : "No release"}</p>
 ${archivedAt === undefined ? "" : `<p>Archived revision · Health as of ${stamp(archivedAt)}. <a href="${home(view.project)}">Check current health</a> before taking action.</p>`}
 ${view.partial ? '<p role="alert" class="warn">Incomplete history. Check the Yard and refresh before taking action.</p>' : ""}
 ${logs ? logPage(logs, location) : `${serviceLinks(view)}<h2>Release history</h2><ol>${list}</ol><details><summary>Past exposure</summary><ul>${view.audit.map((n) => `<li>${html(n.node)} · ${html(n.advisory)} · ${html(n.revision)} · ${stamp(n.at)}</li>`).join("")}</ul></details>`}
 </main></body></html>`;
}

async function currentProject(
	reader: ProjectReader,
	req: IncomingMessage,
	project: string,
	resolved?: Project,
) {
	const session = await reader(req, project);
	if (!session) return;
	const scope = projectScope(session.scope);
	if (scope.project !== project || (resolved && !sameProject(resolved, scope)))
		return;
	const allowed = projectAccess(session, scope);
	if (!allowed(scope)) return;
	const now = parseProjectTime(session.now);
	const history: OperationalFact[] = [];
	let scanned = 0;
	for (const fact of session.facts) {
		if (++scanned > 100000) return;
		if (sameProject(fact, scope)) history.push(fact);
	}
	const view = projectOperations(scope, allowed, history, now);
	if (
		new Set(view.revisions.map((r) => r.revision)).size !==
		view.revisions.length
	)
		return;
	return { session, scope, allowed, now, history, view };
}

export async function projectOverview(
	reader: ProjectReader,
	req: IncomingMessage,
	deployment: JsonObject,
	fact: JsonObject,
) {
	const expected = {
		tenant: parseProjectName(deployment.tenant),
		project: parseProjectName(deployment.project),
		environment: parseProjectName(deployment.environment),
	};
	const revision = parseProjectName(fact.revision);
	const observed = parseProjectTime(fact.observedAtMs);
	const current = await currentProject(reader, req, expected.project, expected);
	if (!current) return;
	const { session, scope, allowed, now, view } = current;
	if (
		view.partial ||
		view.revision !== revision ||
		observed > now ||
		now - observed >= 300000 ||
		!allowed(scope)
	)
		return;
	parseProjectSnapshot(view);
	const signals = session.stream.read(allowed, 0, revision);
	parseProjectWindow(signals);
	const known = new Set(view.services.map((service) => service.id));
	if (
		signals.events.some(
			(event) => event.revision !== revision || !known.has(event.service),
		) ||
		signals.alerts.some((alert) => !known.has(alert.service)) ||
		!allowed(scope)
	)
		return;
	const active = revisionLink(view, revision);
	const logs = (id: string) => `${active}/services/${encodeURIComponent(id)}`;
	const services = view.services
		.slice()
		.sort((a, b) => Number(b.affected) - Number(a.affected))
		.slice(0, 8)
		.map((service) => {
			const status =
				service.affected && service.health !== "failed"
					? "dependency failed"
					: service.health;
			const targets = [
				service.routes.length ? `Routes · ${service.routes.join(", ")}` : "",
				service.storage.length ? `Storage · ${service.storage.join(", ")}` : "",
				service.dependencies.length
					? `Uses · ${service.dependencies.join(", ")}`
					: "",
			].filter(Boolean);
			return `<li><div class="line"><a href="${logs(service.id)}">${html(service.id)}</a><b class="${status === "healthy" ? "good" : "warn"}">${html(status)}</b></div>
 <small>${html(targets.join(" / ") || "No route or storage recorded")}</small>
 ${status === "healthy" ? "" : `<p>${html(service.action)}</p>`}</li>`;
		})
		.join("");
	const releases = view.revisions
		.slice(-4)
		.reverse()
		.map(
			(change) =>
				`<li class="line"><a href="${revisionLink(view, change.revision)}">${html(change.revision)}</a>${stamp(change.at)}</li>`,
		)
		.join("");
	const events = signals.events
		.slice(-4)
		.reverse()
		.map(
			(e) =>
				`<li><div class="line"><a href="${logs(e.service)}">${html(e.service)}</a><b class="${e.status >= 400 ? "warn" : ""}">HTTP ${e.status}</b> ${e.durationMs} ms</div>${stamp(e.at)} <small>· #${e.ordinal}</small></li>`,
		)
		.join("");
	const alert = signals.alerts.at(-1);
	return () =>
		allowed(scope)
			? `<div class="line"><h2>Project activity</h2><a href="${home(view.project)}">Full project history</a></div>
 <div class="overview">
 <section><h3>Services</h3><p>${view.services.length} recorded · ${view.services.filter((s) => s.affected).length} affected</p><ul>${services || "<li>No service observations.</li>"}</ul>${view.services.length > 8 ? `<a href="${active}">View all services</a>` : ""}</section>
 <section><h3>Releases</h3><p>${html(revision)} · ${html(view.releaseState)}</p><ol>${releases}</ol></section>
 <section><h3>Recent requests</h3><p>${signals.total ? `${signals.failures} server errors in ${signals.total} requests` : "No requests recorded."}</p>
 ${signals.restarted || signals.gaps.length ? '<p class="warn">Incomplete request window.</p>' : ""}
 ${alert ? `<p class="warn">Alert for ${html(alert.service)} · delivery ${html(alert.status ?? "unknown")}</p>` : ""}
 <ol>${events}</ol></section>
 </div>`
			: undefined;
}

export async function handleProject(
	reader: ProjectReader,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
) {
	const css = createHash("sha256").update(style).digest("base64");
	res.setHeader("cache-control", "no-store");
	res.setHeader(
		"content-security-policy",
		`default-src 'none'; style-src 'sha256-${css}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	);
	res.setHeader("referrer-policy", "no-referrer");
	res.setHeader("x-content-type-options", "nosniff");
	const deny = () => res.writeHead(404).end();
	try {
		const change = /^\/projects\/changes\/([^/]+)\/?$/u.exec(url.pathname);
		let target = url.pathname;
		let resolved: Project | undefined;
		if (change?.[1]) {
			if (req.method !== "GET" || url.search || !reader.resolveChange)
				return deny();
			const id = parseProjectName(decodeURIComponent(change[1]));
			const reference = await reader.resolveChange(req, id);
			if (!reference) return deny();
			resolved = projectScope(reference);
			target = `${home(resolved.project)}/revisions/${encodeURIComponent(parseProjectName(reference.revision))}`;
		}
		const match =
			/^\/(v1\/)?projects\/([^/]+)(?:\/revisions\/([^/]+)(?:\/services\/([^/]+))?)?\/?$/u.exec(
				target,
			);
		if (!match?.[2] || req.method !== "GET") return deny();
		const project = parseProjectName(decodeURIComponent(match[2]));
		const revision = match[3]
			? parseProjectName(decodeURIComponent(match[3]))
			: undefined;
		const service = match[4]
			? parseProjectName(decodeURIComponent(match[4]))
			: undefined;
		for (const key of url.searchParams.keys()) {
			if (url.searchParams.getAll(key).length !== 1) return deny();
			if (key === "after" && service) continue;
			if (
				key === "export" &&
				service &&
				match[1] &&
				url.searchParams.get(key) === "1"
			)
				continue;
			return deny();
		}
		const after = Number(
			parseProjectCursor(url.searchParams.get("after") ?? "0"),
		);
		if (!Number.isSafeInteger(after)) return deny();
		const current = await currentProject(reader, req, project, resolved);
		if (!current) return deny();
		const { session, scope, allowed, now, history } = current;
		let { view } = current;
		let archivedAt: number | undefined;
		if (revision && revision !== view.revision) {
			const index = view.revisions.findIndex((r) => r.revision === revision);
			const selected = view.revisions[index];
			const following = view.revisions[index + 1];
			if (!selected || !following) return deny();
			let observed = parseProjectTime(selected.at);
			for (const fact of history) {
				if (
					fact.seq >= selected.seq &&
					fact.seq < following.seq &&
					fact.at > observed
				)
					observed = parseProjectTime(fact.at);
			}
			archivedAt = Math.min(now, parseProjectTime(following.at), observed);
			const through = following.seq - 1;
			view = projectOperations(scope, allowed, history, archivedAt, through);
			if (view.seq !== through || view.revision !== revision) return deny();
		}
		if (
			service &&
			!view.services.some((s) => parseProjectName(s.id) === service)
		)
			return deny();

		const signals =
			service && revision
				? session.stream.read(allowed, after, revision, service)
				: undefined;
		const payload = signals
			? parseProjectWindow(signals)
			: parseProjectSnapshot(view);
		if (!allowed(scope)) return deny();
		if (resolved) {
			if (view.partial || view.revision !== revision) return deny();
			res.setHeader("location", target);
			return res.writeHead(303).end();
		}
		if (match[1]) {
			if (archivedAt !== undefined && !signals)
				res.setHeader("hobo-health-as-of", String(archivedAt));
			if (url.searchParams.has("export"))
				res.setHeader(
					"content-disposition",
					'attachment; filename="events.json"',
				);
			res.setHeader("content-type", "application/json; charset=utf-8");
			return res.end(JSON.stringify(payload));
		}
		res.setHeader("content-type", "text/html; charset=utf-8");
		return res.end(
			documentPage(view, signals, url.pathname, service, archivedAt),
		);
	} catch {
		return deny();
	}
}

export function projectsApi(): OpenApiDocument {
	const overview = "/v1/projects/{project}",
		revision = `${overview}/revisions/{revision}`;
	function read(summary: string, names: string[]) {
		return {
			get: {
				summary,
				parameters: names.map((name) => ({
					name,
					in: "path",
					required: true,
					schema: { type: "string" },
				})),
				responses: {
					"200": { description: summary },
					"404": { description: "Project or access unavailable" },
				},
			},
		};
	}
	const service = read("Bounded incident window", [
		"project",
		"revision",
		"service",
	]);
	return {
		paths: {
			[overview]: read("Project health", ["project"]),
			[revision]: read("Project revision", ["project", "revision"]),
			[`${revision}/services/{service}`]: {
				get: {
					...service.get,
					parameters: [
						...service.get.parameters,
						{
							name: "after",
							in: "query",
							schema: { type: "integer", minimum: 0 },
						},
						{
							name: "export",
							in: "query",
							schema: { type: "string", enum: ["1"] },
						},
					],
				},
			},
		},
	};
}
