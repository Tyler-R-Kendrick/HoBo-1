import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { z } from "zod";
import {
	createGithubConnectFlow,
	lookupGithubOwner,
	type GithubAppOwner,
} from "../../../../apps/ci/dist/index.js";
import { verifyStoredGithubApp } from "../../../../packages/internal/providers/ci/gh-actions/dist/github-app-manifest-validation.js";
import { githubOwner, type GithubOwnerAccess } from "./adapter.mts";
import { registrationSchema } from "./github-registration.mts";
import {
	discoverGithub,
	payload,
	type GithubDiscovery,
} from "./github-discovery.mts";
import { githubPlan, type Facts, type GithubAction } from "./github-plan.mts";
import { appKeys } from "./managed.mts";
import { production } from "./observe.mts";
import {
	parseTarget,
	savedTarget,
	type GithubTarget,
} from "./github-target.mts";

export function githubRepo(remote: string) {
	const repo = remote
		.match(
			/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^?#\\]+)$/i,
		)?.[1]
		?.replace(/\.git$/i, "");
	return parseTarget({ repo })?.repo;
}
export async function checkoutRepo(cwd: string) {
	const git = await promisify(execFile)(
		"git",
		["remote", "get-url", "origin"],
		{ cwd, timeout: 5000 },
	).catch(() => ({ stdout: "" }));
	return githubRepo(git.stdout.trim());
}
type Action = "create" | "install" | "authorize";
export type GithubStep = Action | "review" | "check" | "cancel";
export type GithubView = GithubTarget & {
	selection: string;
	checkout: string;
	candidates?: string[];
	observed?: string;
	previous?: GithubDiscovery["previous"];
	phase:
		| "checking"
		| "locked"
		| "empty"
		| "partial"
		| "review"
		| "unknown"
		| "installed"
		| "missing"
		| "limited"
		| "suspended"
		| "linked"
		| "failed"
		| "pending"
		| "uncertain";
	action: GithubAction;
	settings?: string;
	checkedAt?: number;
	pending?: Action;
	issue?: string;
};
type Input = {
	repo?: string;
	existingApp?: boolean;
	inventory?: (
		target: GithubTarget,
		signal: AbortSignal,
	) => Promise<GithubDiscovery>;
	origin: string;
	record: string;
	revision: string;
	owner: () => Promise<GithubOwnerAccess | undefined>;
	send?: typeof fetch;
	now?: () => number;
	signal: AbortSignal;
	ready: () => boolean;
};
const receipt = z.strictObject({
	action: z.enum(["create", "install", "authorize"]),
	scope: z.string(),
	at: z.number().int(),
	id: z.string(),
});
type Receipt = z.infer<typeof receipt>;
function journal(path: string) {
	return {
		read() {
			try {
				return receipt.parse(JSON.parse(readFileSync(path, "utf8")));
			} catch (e) {
				if (e instanceof Error && "code" in e && e.code === "ENOENT") return;
				throw new Error("UNCERTAIN");
			}
		},
		start(data: Receipt) {
			const file = openSync(path, "wx", 0o600);
			try {
				writeFileSync(file, JSON.stringify(data));
				fsyncSync(file);
			} finally {
				closeSync(file);
			}
		},
		finish(data: Receipt) {
			if (this.read()?.id !== data.id) throw new Error("UNCERTAIN");
			unlinkSync(path);
		},
	};
}
export type Handoff =
	| { kind: "navigate"; url: string }
	| { kind: "manifest"; url: string; manifest: string; browser: string };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const nonce = () => randomBytes(32).toString("hex");
const callback = "/github/callback";
type Ceremony = {
	expires: number;
	state: string;
	browser: string;
	commit: (query: URLSearchParams) => Promise<boolean>;
	close: () => Promise<void>;
};
const idle: Facts = {
	installation: "unknown",
	writer: false,
	user: "unknown",
	pending: "none",
	uncertain: false,
};
export function journey(input: Input) {
	const checkout = input.repo ?? "";
	const saved = savedTarget(input.record, checkout);
	let current = bind(input, saved.read());
	return {
		get: () => current.get(),
		inspect: (step?: GithubStep) => current.inspect(step),
		confirm: () => current.confirm(),
		verifiedField: (key: string) => current.verifiedField(key),
		tick: () => current.tick(),
		close: () => current.close(),
		callback: (query: URLSearchParams, browser: string) =>
			current.callback(query, browser),
		select(target: GithubTarget, selection: string) {
			const next = parseTarget(target);
			if (!next || current.get().selection !== selection || !current.idle())
				return false;
			saved.write(next);
			current.detach();
			current = bind(input, next);
			return true;
		},
	};
}
function bind(input: Input, target: GithubTarget) {
	const { signal, origin } = input,
		{ repo } = target,
		org = repo.split("/")[0];
	if (repo && githubRepo("https://github.com/" + repo) !== repo)
		throw new Error("Invalid repository");
	const send: typeof fetch = (url, init) => {
		signal.throwIfAborted();
		return (input.send ?? fetch)(url, {
			...init,
			signal: AbortSignal.any([
				signal,
				init?.signal ?? AbortSignal.timeout(15000),
			]),
		});
	};
	const now = input.now ?? Date.now;
	const log = journal(input.record + ".github");
	const scope = hash(
		(target.slug || target.ownerType || target.appOwner
			? JSON.stringify(target)
			: repo) +
			"@" +
			input.revision,
	);
	const existing =
		production +
		"/ci/app-registration/existing?repository=" +
		encodeURIComponent(repo);
	const settings = repo
		? target.ownerType === "User"
			? "https://github.com/settings/installations"
			: "https://github.com/organizations/" + org + "/settings/installations"
		: undefined;
	const selection = {
		...target,
		selection: nonce(),
		checkout: input.repo ?? "",
	};
	let view: GithubView = {
		...selection,
		phase: "checking",
		action: "check",
		settings,
	};
	let active = false,
		reviewUntil = 0;
	let ceremony: Ceremony | undefined;
	let next = 0;
	let configured = false;
	const verified = new Map<string, string>();
	const get = () => ({ ...view });
	function present(
		phase: GithubView["phase"],
		facts: Facts = idle,
		issue?: string,
	) {
		view = {
			...selection,
			phase,
			action: githubPlan(facts),
			settings: view.settings,
			checkedAt: now(),
			pending: facts.pending === "none" ? undefined : facts.pending,
			issue,
		};
	}
	async function close() {
		const prior = ceremony;
		ceremony = undefined;
		await prior?.close();
	}
	const abort = () => void close();
	signal.addEventListener("abort", abort, { once: true });
	async function readOnly(issue: string) {
		const result = await input
			.inventory?.({ ...target }, signal)
			.catch(() => undefined);
		if (
			result?.state === "installed" &&
			result.app &&
			result.installationId &&
			(!target.slug ||
				result.app.slug.toLowerCase() === target.slug.toLowerCase())
		) {
			present("installed", idle, "INVENTORY");
			view.observed = result.app.slug;
			return;
		}
		present("locked", idle, issue);
		view.previous = result?.previous;
		if (result?.state === "unconfigured" && result.candidates?.length)
			view.candidates = result.candidates.map((app) => app.slug);
	}
	async function begin(
		owner: GithubAppOwner,
		access: GithubOwnerAccess,
	): Promise<Handoff> {
		const initial = access.store;
		const guarded = {
			...initial,
			withWriteLock: async <T,>(action: () => Promise<T>) => {
				const write = async () => {
					await access.check();
					signal.throwIfAborted();
					for (const key of appKeys)
						if ((await access.read(key)) !== undefined)
							throw new Error("APP_CHANGED");
					return action();
				};
				return initial.withWriteLock ? initial.withWriteLock(write) : write();
			},
		};
		const flow = createGithubConnectFlow({
			relayUrl: production,
			owner,
			fetch: send,
			callbackUrl: () => origin + callback,
			openStore: async (id) => {
				if (id !== access.store.id) throw new Error("OWNER_CHANGED");
				return { ok: true, store: guarded };
			},
		});
		const offer = await flow.onAction(
			"connect.chooseStore",
			{ store: access.store.id },
			flow.initial,
		);
		if (offer.step.kind !== "provider-consent") throw new Error("APP_CHANGED");
		const post = await flow.onAction("connect.start", {}, offer.step);
		const directive = post.directive;
		if (
			directive?.kind !== "post" ||
			!directive.fields.manifest ||
			!flow.onCallback
		)
			throw new Error("MANIFEST_UNAVAILABLE");
		const target = new URL(directive.url),
			state = target.searchParams.get("state");
		const expected =
			owner.kind === "Organization"
				? "/organizations/" + owner.login + "/settings/apps/new"
				: "/settings/apps/new";
		if (
			!state ||
			target.username ||
			target.password ||
			target.origin !== "https://github.com" ||
			target.pathname !== expected
		)
			throw new Error("MANIFEST_INVALID");
		await access.check();
		const browser = nonce();
		const record: Receipt = { action: "create", scope, id: nonce(), at: now() };
		log.start(record);
		const convert = flow.onCallback;
		ceremony = {
			state,
			browser: hash(browser),
			expires: now() + 600000,
			close: access.close,
			commit: async (query) => {
				await access.check();
				if (log.read()?.id !== record.id) throw new Error("RECEIPT_CHANGED");
				for (const key of appKeys)
					if ((await access.read(key)) !== undefined)
						throw new Error("APP_CHANGED");
				await convert(query, post.step);
				if (flow.outcome() !== "created") return false;
				log.finish(record);
				return true;
			},
		};
		present("pending", { ...idle, pending: "create" });
		return {
			kind: "manifest",
			url: directive.url,
			manifest: directive.fields.manifest,
			browser,
		};
	}
	async function inspect(
		step: GithubStep = "check",
	): Promise<Handoff | undefined> {
		if (active || signal.aborted) return;
		active = true;
		configured = false;
		verified.clear();
		let access: GithubOwnerAccess | undefined;
		try {
			if (ceremony && now() >= ceremony.expires) await close();
			const prior = log.read();
			if (prior && prior.scope !== scope) {
				present("uncertain", { ...idle, uncertain: true });
				return;
			}
			if (ceremony) {
				present("pending", { ...idle, pending: "create" });
				return;
			}
			if (!repo) {
				present("locked", idle, "TARGET");
				return;
			}
			access = await input.owner().catch((error) => {
				if (input.inventory) return undefined;
				throw error;
			});
			if (!access) {
				await readOnly(input.existingApp || target.slug ? "REPORTED" : "STORE");
				return;
			}
			const records = new Map<string, string>();
			for (const name of appKeys) {
				const value = await access.read(name);
				if (value !== undefined) records.set(name, value);
			}
			await access.check();
			const identity = await lookupGithubOwner(org, send);
			if (
				!identity ||
				(target.ownerType && target.ownerType !== identity.kind) ||
				identity.login.toLowerCase() !== org.toLowerCase() ||
				identity.id <= 0
			) {
				present("unknown", idle, "OWNER");
				return;
			}
			view.settings =
				identity.kind === "User"
					? "https://github.com/settings/installations"
					: settings;
			if (!records.size) {
				if (prior) {
					present("uncertain", { ...idle, uncertain: true });
					return;
				}
				if (input.existingApp || target.slug || target.appOwner) {
					await readOnly("REPORTED");
					return;
				}
				if (input.inventory) {
					await readOnly("STORE");
					if (
						view.previous ||
						view.observed ||
						view.candidates?.some((slug) => slug.toLowerCase() === "hobo-ci")
					) {
						reviewUntil = 0;
						return;
					}
				}
				if (!access.canCreate) {
					present("locked", idle, "RUNTIME");
					return;
				}
				if (step === "review") reviewUntil = now() + 300000;
				if (step === "cancel") reviewUntil = 0;
				if (step === "create" && reviewUntil > now()) {
					reviewUntil = 0;
					const confirmed = githubPlan({
						...idle,
						writer: true,
						installation: "absent",
					});
					if (confirmed !== "create") return;
					const result = await begin(identity, access);
					access = undefined;
					return result;
				}
				present(reviewUntil > now() ? "review" : "empty", {
					...idle,
					writer: true,
				});
				return;
			}
			reviewUntil = 0;
			if (
				target.slug &&
				records.has("HOBO_CI_GITHUB_APP_PRIVATE_KEY") &&
				(!records.has("HOBO_CI_GITHUB_APP_ID") ||
					!records.has("HOBO_CI_GITHUB_APP_CLIENT_ID"))
			) {
				const info = registrationSchema.parse(
					await payload(
						await send("https://api.github.com/apps/" + target.slug, {
							redirect: "error",
							cache: "no-store",
						}),
						signal,
					),
				);
				if (info.slug.toLowerCase() !== target.slug.toLowerCase())
					throw new Error("APP_CHANGED");
				for (const [key, value] of [
					["HOBO_CI_GITHUB_APP_ID", String(info.id)],
					["HOBO_CI_GITHUB_APP_CLIENT_ID", info.client_id],
				]) {
					if (records.has(key) && records.get(key) !== value)
						throw new Error("APP_CHANGED");
					records.set(key, value);
				}
			}
			const id = records.get("HOBO_CI_GITHUB_APP_ID"),
				privateKey = records.get("HOBO_CI_GITHUB_APP_PRIVATE_KEY"),
				clientId = records.get("HOBO_CI_GITHUB_APP_CLIENT_ID");
			if (
				records.size !== appKeys.length ||
				!id ||
				!clientId ||
				!privateKey ||
				!/^\d{1,16}$/.test(id)
			) {
				present("partial", idle, "PARTIAL");
				return;
			}
			const registration = target.appOwner
				? await lookupGithubOwner(target.appOwner, send)
				: identity;
			if (
				!registration ||
				registration.login.toLowerCase() !==
					(target.appOwner ?? org).toLowerCase() ||
				registration.id <= 0
			) {
				present("unknown", idle, "OWNER");
				return;
			}
			await verifyStoredGithubApp({
				appId: Number(id),
				pem: privateKey,
				expectedOrigin: production,
				expectedOwnerId: registration.id,
				expectedOwnerType: registration.kind,
				...(target.organizationRunners
					? { organizationRunners: true as const }
					: {}),
				fetch: send,
			});
			const observed: GithubDiscovery = await discoverGithub({
				repo,
				app: { id, clientId, privateKey, slug: target.slug },
				ownerType: identity.kind,
				ownerId: identity.id,
				send,
				signal,
			});
			if (
				(observed.state === "needs-access" || observed.state === "suspended") &&
				observed.installationId &&
				view.settings
			)
				view.settings += "/" + observed.installationId;
			const bound =
				observed.state === "installed" &&
				observed.installationId &&
				input.ready()
					? await access.principal()
					: undefined;
			configured =
				observed.state === "installed" &&
				!!observed.installationId &&
				(await access.permits(observed.installationId, bound?.accountId));
			if (
				configured &&
				observed.app?.clientId === clientId &&
				observed.app.id === id
			) {
				verified.set("HOBO_CI_GITHUB_APP_ID", id);
				verified.set("HOBO_CI_GITHUB_APP_CLIENT_ID", clientId);
			}
			const linked =
				bound?.installationIds.some(
					(key) => String(key) === observed.installationId,
				) ?? false;
			let user: Facts["user"] = linked ? "authorized" : "unknown";
			if (bound && !linked) {
				const response = await send(existing, {
					redirect: "error",
					cache: "no-store",
					signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
				});
				if (
					[200, 403].includes(response.status) &&
					response.headers.get("x-hobo-existing-installation") === "1"
				)
					user = "required";
				await response.body?.cancel();
			}
			await access.check();
			const installed = observed.state === "installed";
			const selected = observed.state === "needs-access";
			const facts: Facts = {
				...idle,
				user,
				installation: installed
					? "installed"
					: observed.state === "not-installed"
						? "uninstalled"
						: selected || observed.state === "suspended"
							? "suspended"
							: "unknown",
			};
			if (prior) {
				if (
					(prior.action === "create" && records.size === appKeys.length) ||
					(prior.action === "install" && installed) ||
					(prior.action === "authorize" && linked)
				)
					log.finish(prior);
				else if (
					prior.action !== "create" &&
					now() >= prior.at + 600000 &&
					facts.installation !== "unknown"
				)
					log.finish(prior);
				else {
					present(prior.action === "create" ? "uncertain" : "pending", {
						...facts,
						pending: prior.action,
						uncertain: prior.action === "create",
					});
					return;
				}
			}
			present(
				linked
					? "linked"
					: installed
						? "installed"
						: selected
							? "limited"
							: observed.state === "suspended"
								? "suspended"
								: observed.state === "not-installed"
									? "missing"
									: "unknown",
				facts,
				installed && !configured ? "BINDING" : observed.code,
			);
			if (
				!prior &&
				(step === "install" || step === "authorize") &&
				view.action === step &&
				observed.app
			) {
				const url =
					step === "install"
						? "https://github.com/apps/" +
							observed.app.slug +
							"/installations/new"
						: existing;
				log.start({ action: step, scope, id: nonce(), at: now() });
				present("pending", { ...facts, pending: step });
				return { kind: "navigate", url };
			}
		} catch {
			let uncertain = true;
			try {
				uncertain = !!log.read();
			} catch {}
			present(
				uncertain ? "uncertain" : "failed",
				{ ...idle, uncertain },
				"UNVERIFIED",
			);
		} finally {
			await access?.close().catch(() => {});
			next = now() + (view.pending ? 10000 : 60000);
			active = false;
		}
	}
	return {
		get,
		close,
		verifiedField: (key: string) =>
			!signal.aborted &&
			!active &&
			configured &&
			(view.phase === "linked" || view.phase === "installed")
				? verified.get(key)
				: undefined,
		idle: () => !signal.aborted && !active && !ceremony && !log.read(),
		detach: () => signal.removeEventListener("abort", abort),
		inspect,
		async confirm() {
			if (active || signal.aborted) return false;
			await inspect();
			return (
				!signal.aborted &&
				configured &&
				!active &&
				(view.phase === "installed" || view.phase === "linked")
			);
		},
		tick() {
			if (now() >= next) void inspect();
		},
		async callback(query: URLSearchParams, browser: string) {
			if (
				active ||
				signal.aborted ||
				!ceremony ||
				now() >= ceremony.expires ||
				query.getAll("state").length !== 1 ||
				query.get("state") !== ceremony.state ||
				query.getAll("code").length !== 1 ||
				!/^[-a-zA-Z0-9_]{1,256}$/.test(query.get("code") ?? "") ||
				hash(browser) !== ceremony.browser
			)
				return false;
			active = true;
			const pending = ceremony;
			ceremony = undefined;
			try {
				return await pending.commit(query);
			} catch {
				return false;
			} finally {
				await pending.close().catch(() => {});
				active = false;
				next = 0;
				await inspect();
			}
		},
	};
}
export function ownerFactory(
	cwd: string,
	revision: string,
	signal: AbortSignal,
) {
	return () => githubOwner({ cwd, revision, signal });
}
