import { createSign } from "node:crypto";
import { z } from "zod";
import {
	createGithubAppTransport,
	type GithubAppTransport,
	githubApiUrl,
} from "../../../../packages/internal/providers/ci/gh-actions/dist/github.js";

export type GithubIdentity = { id: string; slug: string; clientId?: string };
export type GithubCandidate = GithubIdentity & { installationId: string };
type Inventory = (path: string, signal: AbortSignal) => Promise<Response>;
export interface GithubDiscoveryOptions {
	repo: string;
	app?: Partial<GithubIdentity> & { privateKey?: string };
	inventory?: Inventory;
	allowViewerFallback?: boolean;
	ownerType?: "Organization" | "User";
	ownerId?: number;
	signal: AbortSignal;
	send?: typeof fetch;
}
type Code =
	| "GITHUB_CANCELLED"
	| "GITHUB_UNAVAILABLE"
	| "GITHUB_DENIED"
	| "GITHUB_NOT_VISIBLE"
	| "GITHUB_RATE_LIMITED"
	| "GITHUB_INVALID_RESPONSE"
	| "GITHUB_INCOMPLETE"
	| "GITHUB_IDENTITY_MISMATCH"
	| "GITHUB_NO_AUTHORITY"
	| "GITHUB_INVALID_TARGET"
	| "GITHUB_APP_UNKNOWN"
	| "GITHUB_INSTALLED"
	| "GITHUB_SUSPENDED"
	| "GITHUB_NEEDS_ACCESS"
	| "GITHUB_NOT_INSTALLED";
export type GithubDiscovery = {
	state:
		| "installed"
		| "suspended"
		| "needs-access"
		| "not-installed"
		| "unconfigured"
		| "unknown";
	code: Code;
	complete?: boolean;
	app?: GithubIdentity;
	installationId?: string;
	candidates?: GithubCandidate[];
	previous?: {
		slug: string;
		owner: string;
		number: number;
		organizationRunners?: true;
	};
};

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const slug = z.string().regex(/^[a-zA-Z0-9-]{1,100}$/);
const client = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/);
const account = z.object({
	id,
	login: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
	type: z.enum(["Organization", "User"]),
});
const repository = z.object({ id, full_name: z.string(), owner: account });
const appIdentity = z.object({
	id,
	slug,
	client_id: client.optional(),
	installations_count: z.number().int().nonnegative().optional(),
});
const installation = z.object({
	id,
	app_id: id,
	app_slug: slug,
	account,
	target_id: id,
	target_type: account.shape.type,
	repository_selection: z.enum(["all", "selected"]),
	suspended_at: z.string().min(1).nullable(),
	client_id: client.optional(),
});
type Installation = z.output<typeof installation>;
type Expected = Partial<GithubIdentity>;
class Refusal extends Error {
	readonly code: Code;
	constructor(code: Code) {
		super(code);
		this.code = code;
	}
}
function consistent(value: boolean) {
	if (!value) throw new Refusal("GITHUB_IDENTITY_MISMATCH");
}
function same(a: string, b: string) {
	return a.toLowerCase() === b.toLowerCase();
}
export async function payload(
	response: Response,
	signal: AbortSignal,
): Promise<unknown> {
	signal.throwIfAborted();
	if (response.redirected) throw new Refusal("GITHUB_INVALID_RESPONSE");
	if (response.status !== 200 || response.headers.has("x-github-sso")) {
		await response.body?.cancel();
		if (
			response.status === 429 ||
			response.headers.get("x-ratelimit-remaining") === "0"
		)
			throw new Refusal("GITHUB_RATE_LIMITED");
		if (response.status === 404) throw new Refusal("GITHUB_NOT_VISIBLE");
		if (
			response.status === 401 ||
			response.status === 403 ||
			response.headers.has("x-github-sso")
		)
			throw new Refusal("GITHUB_DENIED");
		throw new Refusal("GITHUB_UNAVAILABLE");
	}
	if (!response.body) throw new Refusal("GITHUB_INVALID_RESPONSE");
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0,
		raw = "";
	for await (const chunk of response.body) {
		signal.throwIfAborted();
		bytes += chunk.length;
		if (bytes > 2097152) throw new Refusal("GITHUB_INCOMPLETE");
		raw += decoder.decode(chunk, { stream: true });
	}
	signal.throwIfAborted();
	return JSON.parse(raw + decoder.decode());
}
async function pages<T extends { id: number }>(
	read: Inventory,
	path: string,
	key: "installations" | "repositories",
	schema: z.ZodType<T>,
	signal: AbortSignal,
) {
	const rows = new Map<number, T>();
	let total: number | undefined;
	for (let page = 1; page <= 100; page++) {
		signal.throwIfAborted();
		const res = await read(`${path}?per_page=100&page=${page}`, signal);
		const data = z
			.object({ total_count: z.number().int().nonnegative().max(10000) })
			.passthrough()
			.parse(await payload(res, signal));
		const slice = z.array(schema).max(100).parse(data[key]);
		if (total === undefined) total = data.total_count;
		const hasNext = /\brel\s*=\s*"?next\b/i.test(res.headers.get("link") ?? "");
		if (data.total_count !== total || rows.size + slice.length > total)
			throw new Refusal("GITHUB_INCOMPLETE");
		for (const entry of slice) {
			if (rows.has(entry.id)) throw new Refusal("GITHUB_INCOMPLETE");
			rows.set(entry.id, entry);
		}
		if (rows.size === total && !hasNext) return [...rows.values()];
		if (
			!slice.length ||
			rows.size === total ||
			(!hasNext && slice.length < 100)
		)
			throw new Refusal("GITHUB_INCOMPLETE");
	}
	throw new Refusal("GITHUB_INCOMPLETE");
}
function tenant(
	row: Installation,
	owner: string,
	kind?: string,
	ownerId?: number,
) {
	consistent(
		row.account.id === row.target_id &&
			row.account.type === row.target_type &&
			same(row.account.login, owner) &&
			(!kind || row.target_type === kind) &&
			(!ownerId || row.target_id === ownerId),
	);
}
function identity(row: Installation): GithubIdentity {
	return {
		id: String(row.app_id),
		slug: row.app_slug,
		...(row.client_id ? { clientId: row.client_id } : {}),
	};
}
function matches(app: GithubIdentity, expected: Expected) {
	const tests = [];
	if (expected.id) tests.push(expected.id === app.id);
	if (expected.slug) tests.push(same(expected.slug, app.slug));
	if (expected.clientId && app.clientId)
		tests.push(expected.clientId === app.clientId);
	if (tests.some(Boolean) && !tests.every(Boolean))
		throw new Refusal("GITHUB_IDENTITY_MISMATCH");
	return tests.length > 0 && tests.every(Boolean);
}
function present(
	row: Installation,
	app: GithubIdentity,
	complete = false,
): GithubDiscovery {
	const metadata = { app, installationId: String(row.id), complete };
	return row.suspended_at === null
		? { ...metadata, state: "installed", code: "GITHUB_INSTALLED" }
		: { ...metadata, state: "suspended", code: "GITHUB_SUSPENDED" };
}
async function fromInventory(
	read: Inventory,
	repo: string,
	expected: Expected,
	signal: AbortSignal,
	kind?: GithubDiscoveryOptions["ownerType"],
	allowViewerFallback = false,
): Promise<GithubDiscovery> {
	const target = repository.parse(
		await payload(await read(`/repos/${repo}`, signal), signal),
	);
	const { owner } = target;
	consistent(
		same(target.full_name, repo) &&
			same(owner.login, repo.split("/")[0]) &&
			(!kind || kind === owner.type),
	);
	let org = owner.type === "Organization";
	const path = org
		? `/orgs/${owner.login}/installations`
		: "/user/installations";
	const rows = await pages(
		read,
		path,
		"installations",
		installation,
		signal,
	).catch((error) => {
		if (
			!org ||
			!allowViewerFallback ||
			!(error instanceof Refusal) ||
			!["GITHUB_DENIED", "GITHUB_NOT_VISIBLE"].includes(error.code)
		)
			throw error;
		org = false;
		return pages(
			read,
			"/user/installations",
			"installations",
			installation,
			signal,
		);
	});
	const ids = new Set<number>();
	const slugs = new Set<string>();
	const candidates: GithubCandidate[] = [];
	const known = !!(expected.id || expected.slug || expected.clientId);
	let match: Installation | undefined;
	let complete = org;
	for (const row of rows) {
		if (
			!org &&
			row.target_id !== owner.id &&
			!same(row.account.login, owner.login)
		)
			continue;
		tenant(row, owner.login, owner.type, owner.id);
		if (ids.has(row.app_id) || slugs.has(row.app_slug.toLowerCase()))
			throw new Refusal("GITHUB_INCOMPLETE");
		ids.add(row.app_id);
		slugs.add(row.app_slug.toLowerCase());
		if (known && matches(identity(row), expected)) match = row;
	}
	if (known && !match) {
		if (!org || !expected.id || !expected.slug)
			throw new Refusal("GITHUB_INCOMPLETE");
		return {
			state: "not-installed",
			code: "GITHUB_NOT_INSTALLED",
			app: {
				id: expected.id,
				slug: expected.slug,
				...(expected.clientId ? { clientId: expected.clientId } : {}),
			},
			complete: true,
		};
	}
	for (const row of match
		? [match]
		: rows.filter((entry) => entry.target_id === owner.id)) {
		const app = identity(row);
		if (match && expected.clientId) app.clientId = expected.clientId;
		if (row.suspended_at !== null) {
			if (match) return present(row, app);
			complete = false;
			continue;
		}
		if (row.repository_selection === "selected") {
			const repos = await pages(
				read,
				`/user/installations/${row.id}/repositories`,
				"repositories",
				repository,
				signal,
			);
			const selected = repos.find(
				(item) => item.id === target.id || same(item.full_name, repo),
			);
			if (!selected) {
				if (match)
					return {
						state: "needs-access",
						code: "GITHUB_NEEDS_ACCESS",
						app,
						installationId: String(row.id),
						complete: false,
					};
				complete = false;
				continue;
			}
			consistent(
				selected.id === target.id &&
					same(selected.full_name, repo) &&
					selected.owner.id === owner.id &&
					same(selected.owner.login, owner.login) &&
					selected.owner.type === owner.type,
			);
		}
		if (match) return present(row, app, org);
		candidates.push({ ...app, installationId: String(row.id) });
	}
	return {
		state: "unconfigured",
		code: "GITHUB_APP_UNKNOWN",
		candidates,
		complete,
	};
}
async function reconcileVisibility(input: {
	transport: GithubAppTransport;
	owner: string;
	ownerType?: GithubDiscoveryOptions["ownerType"];
	ownerId?: number;
	issuer: string;
	key: string;
	send: typeof fetch;
	signal: AbortSignal;
	expected: GithubIdentity;
	total?: number;
}): Promise<GithubDiscovery> {
	const { signal, transport, expected, total } = input;
	const target = account.parse(
		await payload(await transport.appRequest(`/users/${input.owner}`), signal),
	);
	consistent(
		same(target.login, input.owner) &&
			(!input.ownerId || input.ownerId === target.id) &&
			(!input.ownerType || input.ownerType === target.type),
	);
	const issued = Math.floor(Date.now() / 1000) - 60;
	const encode = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const data =
		encode({ alg: "RS256", typ: "JWT" }) +
		"." +
		encode({ iat: issued, exp: issued + 600, iss: input.issuer });
	const signature = createSign("RSA-SHA256")
		.update(data)
		.sign(input.key)
		.toString("base64url");
	const seen = new Set<number>();
	let match: Installation | undefined;
	for (let page = 1; page <= 100; page++) {
		signal.throwIfAborted();
		const response = await input.send(
			githubApiUrl(`/app/installations?per_page=100&page=${page}`),
			{
				method: "GET",
				signal,
				redirect: "error",
				cache: "no-store",
				headers: {
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2026-03-10",
					Authorization: `Bearer ${data}.${signature}`,
				},
			},
		);
		const entries = z
			.array(installation)
			.max(100)
			.parse(await payload(response, signal));
		for (const entry of entries) {
			consistent(matches(identity(entry), expected));
			if (seen.has(entry.id)) throw new Refusal("GITHUB_INCOMPLETE");
			seen.add(entry.id);
			if (
				entry.target_id !== target.id &&
				!same(entry.account.login, target.login)
			)
				continue;
			tenant(entry, target.login, target.type, target.id);
			if (match) throw new Refusal("GITHUB_INCOMPLETE");
			match = entry;
		}
		const next = /\brel\s*=\s*"?next\b/i.test(
			response.headers.get("link") ?? "",
		);
		if (
			((next || page > 1) && entries.length === 0) ||
			(!next && entries.length === 100 && total === undefined)
		)
			throw new Refusal("GITHUB_INCOMPLETE");
		if (next) continue;
		if (total !== undefined && total !== seen.size)
			throw new Refusal("GITHUB_INCOMPLETE");
		if (!match)
			return {
				state: "not-installed",
				code: "GITHUB_NOT_INSTALLED",
				app: expected,
				complete: false,
			};
		if (match.suspended_at !== null) return present(match, expected);
		if (match.repository_selection === "selected")
			return {
				state: "needs-access",
				code: "GITHUB_NEEDS_ACCESS",
				app: expected,
				installationId: String(match.id),
				complete: false,
			};
		throw new Refusal("GITHUB_INCOMPLETE");
	}
	throw new Refusal("GITHUB_INCOMPLETE");
}
export async function discoverGithub(
	input: GithubDiscoveryOptions,
): Promise<GithubDiscovery> {
	const { app, repo, ownerType, inventory } = input;
	const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20000)]);
	try {
		signal.throwIfAborted();
		if (
			!/^[a-zA-Z0-9_-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/.test(repo) ||
			[".", ".."].includes(repo.split("/")[1])
		)
			throw new Refusal("GITHUB_INVALID_TARGET");
		if (
			(app?.id !== undefined && !/^[1-9]\d{0,15}$/.test(app.id)) ||
			(app?.slug !== undefined && !slug.safeParse(app.slug).success) ||
			(app?.clientId !== undefined && !client.safeParse(app.clientId).success)
		)
			throw new Refusal("GITHUB_INVALID_TARGET");
		if (app?.privateKey !== undefined) {
			const issuer = app.id ?? app.clientId;
			if (!issuer || !app.privateKey) throw new Refusal("GITHUB_NO_AUTHORITY");
			const transport = createGithubAppTransport({
				appId: issuer,
				privateKey: app.privateKey,
				fetch: (url, init) =>
					(input.send ?? fetch)(url, { ...init, cache: "no-store", signal }),
			});
			const live = appIdentity.parse(
				await payload(await transport.appRequest("/app"), signal),
			);
			const verified = {
				id: String(live.id),
				slug: live.slug,
				...(live.client_id ? { clientId: live.client_id } : {}),
			};
			consistent(matches(verified, app));
			const response = await transport.appRequest(
				`/repos/${repo}/installation`,
			);
			if (
				response.status === 404 &&
				!response.redirected &&
				!response.headers.has("x-github-sso") &&
				response.headers.get("x-ratelimit-remaining") !== "0"
			) {
				await response.body?.cancel();
				return await reconcileVisibility({
					transport,
					owner: repo.split("/")[0],
					ownerType,
					ownerId: input.ownerId,
					issuer,
					key: app.privateKey,
					send: input.send ?? fetch,
					signal,
					expected: verified,
					total: live.installations_count,
				});
			}
			const row = installation.parse(await payload(response, signal));
			tenant(row, repo.split("/")[0], ownerType, input.ownerId);
			consistent(matches(verified, identity(row)));
			return present(row, verified);
		}
		if (!inventory) throw new Refusal("GITHUB_NO_AUTHORITY");
		return await fromInventory(
			inventory,
			repo,
			app ?? {},
			signal,
			ownerType,
			input.allowViewerFallback,
		);
	} catch (error) {
		return {
			state: "unknown",
			complete: false,
			code: input.signal.aborted
				? "GITHUB_CANCELLED"
				: error instanceof Refusal
					? error.code
					: error instanceof SyntaxError || error instanceof z.ZodError
						? "GITHUB_INVALID_RESPONSE"
						: "GITHUB_UNAVAILABLE",
		};
	}
}
