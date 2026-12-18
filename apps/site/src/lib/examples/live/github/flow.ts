import type { createGithubAppTransport } from "@hobo/ci-gh-actions";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonTree,
} from "../../../json-inspect.js";
import {
	editorLink,
	filename,
	filePath,
	type Repository,
	route,
	workflow,
} from "./workflow.js";

type App = {
	client: Pick<
		ReturnType<typeof createGithubAppTransport>,
		"appRequest" | "installationToken" | "request"
	>;
	ownerId: number;
	appId: number;
	appUrl: string;
	slug: string;
};
export type Options = {
	returnUrl?: string;
	fetch?: typeof fetch;
	now?: () => number;
	remember?: (entry: string) => Promise<void>;
};
type Choice = NonNullable<ReturnType<typeof route>["choice"]>;
type Plan = {
	repo: string;
	cents: number;
	blacksmith: boolean;
	priority: "github" | "blacksmith" | "price";
};
type Approval = Plan &
	Choice & { branch: string; nonce: string; expires: number };
type Run = Choice & { repo: string; id: number; url: string };

class FlowError extends Error {}
const nonce = () =>
	Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
const sha256 = async (value: string) =>
	new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
	);
async function approvalMatches(
	issued: string,
	presented: JsonValue | undefined,
): Promise<boolean> {
	if (!isJsonString(presented)) return false;
	const [left, right] = await Promise.all([sha256(issued), sha256(presented)]);
	const difference = left.reduce(
		(bits, byte, index) => bits | (byte ^ (right[index] ?? 0)),
		0,
	);
	return difference === 0;
}
const login = /^[a-z0-9][a-z0-9-]{0,38}$/iu;
const validRepo = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/iu;
const validId = (id: JsonValue | undefined): id is number =>
	isJsonNumber(id) && Number.isSafeInteger(id) && id > 0;
const json = (body: Record<string, JsonValue | undefined>, status = 200) =>
	Response.json(body, { status, headers: { "cache-control": "no-store" } });
const redirect = (location: string) =>
	new Response(null, {
		status: 303,
		headers: {
			location,
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
		},
	});

async function read(response: Response): Promise<JsonObject> {
	if (!response.ok)
		throw new FlowError(
			`GitHub returned ${response.status}. Check your App installation and repository permissions.`,
		);
	const value = parseJsonTree(await response.text());
	if (!isJsonObject(value))
		throw new FlowError("GitHub returned an unexpected response.");
	return value;
}

function optionsFrom(body: JsonObject): Plan {
	const { repo, cents, blacksmith, priority = "blacksmith" } = body;
	if (
		priority !== "github" &&
		priority !== "blacksmith" &&
		priority !== "price"
	)
		throw new FlowError("Choose a valid runner policy.");
	if (
		!isJsonString(repo) ||
		!validRepo.test(repo) ||
		!isJsonBoolean(blacksmith)
	)
		throw new FlowError("Choose a repository from this installation.");
	if (
		!isJsonNumber(cents) ||
		!Number.isSafeInteger(cents) ||
		cents < 0 ||
		cents > 100
	)
		throw new FlowError("Use a whole number of cents from 0 to 100.");
	return { repo, cents, blacksmith, priority };
}

export function createFlow(
	options: Options,
	transport: (
		config: Parameters<typeof createGithubAppTransport>[0],
	) => App["client"] | Promise<App["client"]>,
	callbackPage?: string,
) {
	const send = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	let registration:
		| { organization: string; state: string; expires: number }
		| undefined;
	let app: App | undefined;
	let install: { url: string; state: string; expires: number } | undefined;
	let installationId: number | undefined;
	let installedRepos: string[] = [];
	let repositoryIds = new Map<string, number>();
	let pendingKey: string | undefined;
	let returnApp = "ci";
	let approval: Approval | undefined;
	let run: Run | undefined;
	let problem: string | undefined;
	let busy = false;

	function begin(origin: string, body: JsonObject) {
		if (app)
			throw new FlowError(
				"Disconnect this GitHub App before creating another.",
			);
		const organization = body.organization ?? "";
		returnApp =
			isJsonString(body.example) &&
			/^(todo|hello|agent|workerd|native|gateway|sandbox|ci)$/u.test(
				body.example,
			)
				? body.example
				: "ci";
		if (
			!isJsonString(organization) ||
			(organization && !login.test(organization))
		)
			throw new FlowError(
				"Enter the GitHub organization name or leave it empty for a personal account.",
			);
		const state = nonce();
		registration = { state, organization, expires: now() + 10 * 60_000 };
		problem = undefined;
		const prefix = organization ? "/organizations/" + organization : "";
		return json({
			url: `https://github.com${prefix}/settings/apps/new?state=${state}`,
			manifest: JSON.stringify({
				name: "HoBo demo " + nonce().slice(0, 12),
				url: options.returnUrl ?? origin + "/HoBo/examples/",
				redirect_url: callbackPage ?? origin + "/api/live/github/callback",
				setup_url: callbackPage ?? origin + "/api/live/github/installed",
				hook_attributes: { active: false },
				public: false,
				default_permissions: { actions: "write", contents: "read" },
				default_events: [],
			}),
		});
	}

	function installLink(current: App) {
		if (!install || now() >= install.expires) {
			const state = nonce();
			install = {
				state,
				expires: now() + 10 * 60_000,
				url: `https://github.com/apps/${current.slug}/installations/new?state=${state}`,
			};
		}
		return install.url;
	}

	async function convert(params: URLSearchParams) {
		const pending = registration;
		const code = params.get("code") ?? "";
		if (
			!pending ||
			pending.state !== params.get("state") ||
			now() >= pending.expires ||
			!/^[-_a-z0-9]{1,200}$/iu.test(code)
		)
			throw new FlowError("Restart GitHub registration in this browser.");
		registration = undefined;
		const data = await read(
			await send(`https://api.github.com/app-manifests/${code}/conversions`, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(15_000),
				headers: {
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2026-03-10",
				},
			}),
		);
		const { pem, slug, id, owner } = data;
		if (
			!validId(id) ||
			!isJsonString(pem) ||
			!pem ||
			!isJsonString(slug) ||
			!/^[-a-z0-9]{1,100}$/iu.test(slug) ||
			!isJsonObject(owner) ||
			!validId(owner.id) ||
			!isJsonString(owner.login) ||
			!login.test(owner.login) ||
			(pending.organization
				? owner.type !== "Organization" ||
					owner.login.toLowerCase() !== pending.organization.toLowerCase()
				: owner.type !== "User")
		)
			throw new FlowError(
				"GitHub didn’t confirm this App’s owner. Check your GitHub settings.",
			);
		const prefix = pending.organization ? "/organizations/" + owner.login : "";
		if (options.remember) pendingKey = pem;
		app = {
			ownerId: owner.id,
			appId: id,
			slug,
			appUrl: `https://github.com${prefix}/settings/apps/${slug}`,
			client: await transport({
				appId: String(id),
				privateKey: pem,
				fetch: send,
				now,
			}),
		};
		return redirect(installLink(app));
	}

	async function confirm(params: URLSearchParams) {
		const id = Number(params.get("installation_id"));
		if (
			!app ||
			!install ||
			now() >= install.expires ||
			!validId(id) ||
			install.state !== params.get("state")
		)
			throw new FlowError("Return to this browser and retry the installation.");
		install = undefined;
		await verifyInstallation(app, id);
		installationId = id;
		problem = undefined;
		if (pendingKey && options.remember) {
			const entry = JSON.stringify({
				appId: app.appId,
				ownerId: app.ownerId,
				slug: app.slug,
				appUrl: app.appUrl,
				installationId: id,
				key: pendingKey,
			});
			pendingKey = undefined;
			try {
				await options.remember(entry);
			} catch {
				throw new FlowError(
					"GitHub connected for this session. Saving the App failed. Check your folder permissions and unlock again.",
				);
			}
		}
	}

	async function verifyInstallation(candidate: App, id: number) {
		const meta = await read(
			await candidate.client.appRequest("/app/installations/" + id),
		);
		if (
			meta.id !== id ||
			meta.app_id !== candidate.appId ||
			meta.suspended_at !== null ||
			!isJsonObject(meta.account) ||
			meta.account.id !== candidate.ownerId
		)
			throw new FlowError("Install this App on the account that created it.");
	}

	async function restore(entry: string) {
		if (app || busy) throw new FlowError("Disconnect GitHub first.");
		const data = parseJsonTree(entry);
		if (!isJsonObject(data)) throw new FlowError("Invalid saved App.");
		const { ownerId, appId, slug, appUrl, installationId: id, key } = data;
		if (
			!validId(ownerId) ||
			!validId(appId) ||
			!validId(id) ||
			!isJsonString(key) ||
			!isJsonString(slug) ||
			!/^[-a-z0-9]{1,100}$/iu.test(slug) ||
			!isJsonString(appUrl) ||
			!/^https:\/\/github\.com\/(?:organizations\/[a-z0-9-]+\/)?settings\/apps\/[a-z0-9-]+$/iu.test(
				appUrl,
			) ||
			!appUrl.endsWith("/" + slug)
		)
			throw new FlowError("Invalid saved App.");
		const candidate = {
			ownerId,
			appId,
			slug,
			appUrl,
			client: await transport({
				appId: String(appId),
				privateKey: key,
				fetch: send,
				now,
			}),
		};
		await verifyInstallation(candidate, id);
		app = candidate;
		installationId = id;
		registration = undefined;
		problem = undefined;
	}

	async function project(repo: string) {
		if (!app || !installationId) throw new FlowError("Connect GitHub first.");
		await verifyInstallation(app, installationId);
		await status();
		const repositoryId = repositoryIds.get(repo);
		if (!repositoryId)
			throw new FlowError("Choose a repository this App can still access.");
		return {
			ownerId: app.ownerId,
			appId: app.appId,
			installationId,
			repositoryId,
		};
	}

	async function status() {
		if (!app || !installationId)
			return json({
				connected: false,
				repositories: [],
				error: problem,
				installUrl: app ? installLink(app) : undefined,
				appUrl: app?.appUrl,
			});
		const token = await app.client.installationToken(installationId);
		const { repositories, total_count } = await read(
			await send(
				"https://api.github.com/installation/repositories?per_page=100",
				{
					redirect: "error",
					signal: AbortSignal.timeout(15_000),
					headers: {
						Authorization: "Bearer " + token,
						Accept: "application/vnd.github+json",
						"X-GitHub-Api-Version": "2026-03-10",
					},
				},
			),
		);
		if (!isJsonArray(repositories))
			throw new FlowError("Couldn’t read this App’s repositories.");
		const names: string[] = [];
		const ids = new Map<string, number>();
		for (const repo of repositories) {
			if (
				isJsonObject(repo) &&
				isJsonObject(repo.owner) &&
				repo.owner.id === app.ownerId &&
				isJsonString(repo.full_name) &&
				validRepo.test(repo.full_name)
			) {
				names.push(repo.full_name);
				if (validId(repo.id)) ids.set(repo.full_name, repo.id);
			}
		}
		installedRepos = names;
		repositoryIds = ids;
		const scope = { appId: app.appId, ownerId: app.ownerId, installationId };
		return json({
			connected: true,
			repositories: names,
			error: problem,
			projects: Object.fromEntries(
				[...ids].map(([name, repositoryId]) => [
					name,
					{ ...scope, repositoryId },
				]),
			),
			appUrl: app.appUrl,
			total: total_count,
		});
	}

	function requestRepo(
		repo: string,
		suffix: string,
		body?: { ref: string; inputs: { provider: string } },
	) {
		if (!app || !installationId)
			throw new FlowError("Connect your GitHub App to continue.");
		return app.client.request(
			installationId,
			"/repos/" + repo + suffix,
			body ? "POST" : "GET",
			body ? JSON.stringify(body) : undefined,
		);
	}

	async function review(plan: Plan) {
		if (!app || !installationId)
			throw new FlowError("Connect your GitHub App to continue.");
		const { repo, blacksmith, cents } = plan;
		if (!installedRepos.includes(repo))
			throw new FlowError(
				"Use a repository selected when you installed the App.",
			);
		const data = await read(await requestRepo(repo, ""));
		const branch = data.default_branch;
		if (
			data.full_name !== repo ||
			!isJsonObject(data.owner) ||
			data.owner.id !== app.ownerId ||
			!["Organization", "User"].includes(String(data.owner.type)) ||
			!isJsonBoolean(data.private) ||
			!isJsonString(branch) ||
			!branch ||
			branch === "." ||
			branch === ".."
		)
			throw new FlowError("Choose a repository owned by this App’s account.");
		const repository: Repository = {
			repo,
			branch,
			visibility: data.private ? "private" : "public",
			ownerType: data.owner.type === "Organization" ? "organization" : "user",
		};
		const workflowUrl = editorLink(repository);
		const response = await requestRepo(
			repo,
			"/contents/" + filePath + "?ref=" + encodeURIComponent(branch),
		);
		if (response.status === 404) {
			return {
				workflowUrl,
				branch,
				needsWorkflow: true,
				choice: undefined,
				message:
					"Save the test workflow on GitHub’s default branch, then check again.",
			};
		}
		const file = await read(response);
		if (
			file.type !== "file" ||
			file.encoding !== "base64" ||
			!isJsonString(file.content) ||
			new TextDecoder()
				.decode(Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0)))
				.replace(/\r\n/g, "\n")
				.trimEnd() !== workflow.trimEnd()
		)
			throw new FlowError(
				"The workflow in this repository differs from the demo. Check the file before continuing.",
			);
		return {
			branch,
			workflowUrl,
			needsWorkflow: false,
			...route(repository, blacksmith, cents, now(), plan.priority),
		};
	}

	async function check(plan: Plan) {
		approval = undefined;
		const { workflowUrl, needsWorkflow, message, choice, branch } =
			await review(plan);
		if (!choice || !branch)
			return json({ ready: false, needsWorkflow, message, workflowUrl });
		const code = nonce();
		approval = {
			...plan,
			...choice,
			branch,
			nonce: code,
			expires: now() + 5 * 60_000,
		};
		return json({
			ready: true,
			needsWorkflow,
			message,
			workflowUrl,
			...choice,
			approval: code,
		});
	}

	async function dispatch(body: JsonObject) {
		const allowed = approval;
		if (
			!allowed ||
			!(await approvalMatches(allowed.nonce, body.approval)) ||
			now() >= allowed.expires
		)
			throw new FlowError("Check the workflow again before running it.");
		approval = undefined;
		const { choice, branch } = await review(allowed);
		if (
			!choice ||
			allowed.label !== choice.label ||
			allowed.costCents !== choice.costCents ||
			allowed.branch !== branch
		)
			throw new FlowError("The route changed. Review it before running.");
		const { repo } = allowed;
		run = undefined;
		try {
			const response = await requestRepo(
				repo,
				"/actions/workflows/" + filename + "/dispatches",
				{
					ref: branch,
					inputs: { provider: choice.runner },
				},
			);
			const { workflow_run_id: id } = await read(response);
			if (!validId(id)) throw new FlowError("No run ID");
			run = {
				...choice,
				repo,
				id,
				url: `https://github.com/${repo}/actions/runs/${id}`,
			};
			return json({ ...run, status: "requested" });
		} catch {
			throw new FlowError(
				"GitHub didn’t confirm the run. Check Actions before trying again.",
			);
		}
	}

	async function result() {
		if (!run) throw new FlowError("No confirmed run in this session.");
		const data = await read(
			await requestRepo(run.repo, "/actions/runs/" + run.id),
		);
		if (
			data.id !== run.id ||
			!isJsonString(data.status) ||
			data.event !== "workflow_dispatch" ||
			data.path !== filePath
		)
			throw new FlowError("GitHub didn’t return the requested run.");
		if (data.conclusion === "success") {
			const { jobs } = await read(
				await requestRepo(run.repo, "/actions/runs/" + run.id + "/jobs"),
			);
			const job = isJsonArray(jobs) && jobs.length === 1 ? jobs[0] : undefined;
			if (
				!isJsonObject(job) ||
				job.run_id !== run.id ||
				job.conclusion !== "success" ||
				!isJsonArray(job.labels) ||
				!job.labels.includes(run.label)
			)
				throw new FlowError(
					"GitHub hasn’t confirmed the selected runner. Check the job in Actions.",
				);
		}
		return json({ ...run, status: data.status, conclusion: data.conclusion });
	}

	async function handle(request: Request) {
		const url = new URL(request.url);
		const action = url.pathname.replace(/^\/api\/live\/github\//, "");
		if (request.method === "GET" && action === "workflow") {
			return new Response(workflow, {
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"Content-Disposition": `attachment; filename="${filename}"`,
				},
			});
		}
		const callback =
			request.method === "GET" &&
			(action === "callback" || action === "installed");
		const destination = new URL(
			options.returnUrl ?? "/HoBo/examples/",
			url.origin,
		);
		if (returnApp !== "ci") destination.hash = returnApp;
		if (busy)
			return json({ error: "Finish the current GitHub step first." }, 409);
		busy = true;
		try {
			if (callback) {
				if (action === "callback") return await convert(url.searchParams);
				await confirm(url.searchParams);
				destination.searchParams.set("github", "connected");
				return redirect(destination.href);
			}
			if (request.method !== "POST")
				return json({ error: "Unknown action." }, 404);
			const body = parseJsonTree((await request.text()) || "{}");
			if (!isJsonObject(body))
				return json({ error: "Invalid GitHub request." }, 400);
			switch (action) {
				case "register":
					return begin(url.origin, body);
				case "status":
					return await status();
				case "check":
					return await check(optionsFrom(body));
				case "run":
					return await dispatch(body);
				case "result":
					return await result();
				case "disconnect":
					pendingKey = undefined;
					repositoryIds.clear();
					app = undefined;
					registration = undefined;
					install = undefined;
					installationId = undefined;
					installedRepos = [];
					approval = undefined;
					run = undefined;
					problem = undefined;
					return json({ connected: false, repositories: [] });
				default:
					return json({ error: "Unknown action." }, 404);
			}
		} catch (error) {
			const message =
				error instanceof FlowError
					? error.message
					: "GitHub couldn't complete this step. Check the connection and try again.";
			if (callback) {
				problem = message;
				destination.searchParams.set("github", "error");
				return redirect(destination.href);
			}
			return json({ error: message }, 400);
		} finally {
			busy = false;
		}
	}

	return {
		handle,
		restore,
		project,
		registered: () => Boolean(app || registration),
	};
}
