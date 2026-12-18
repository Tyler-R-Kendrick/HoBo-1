import { createHmac, randomBytes } from "node:crypto";
import {
	GITHUB_APP_CREDENTIAL_SCHEME,
	parseGithubAppInstallationRef,
} from "@hobo/secrets-locators/github-app";
import { z } from "zod";
import {
	type createAppRegistration,
	InstallationAdminRequiredError,
} from "./app-registration.js";
import type { createGithubOAuthSession } from "./github-oauth-session.js";
import type { OnboardingGithubPort } from "./onboarding.js";
import { existingInstallationPage } from "./onboarding-pages.js";
import {
	type CacheAppRegistrationStates,
	type CacheVerifiedInstallations,
	type RelaySessionKey,
	SessionAlreadyExistsError,
} from "./relay-cache/sessions.js";

const path = "/ci/app-registration/existing";
const resumeCookie = "__Host-hobo_ci_existing";
const repositoryOf = (value: string) =>
	parseGithubAppInstallationRef(GITHUB_APP_CREDENTIAL_SCHEME + value);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const installed = z.object({
	id,
	app_id: id,
	suspended_at: z.null(),
	account: z.object({
		login: z.string(),
		id,
		type: z.enum(["User", "Organization"]),
	}),
});
const start = z.object({ authorizeUrl: z.string().url() });
type Options = {
	origin: string;
	appId: number;
	github: OnboardingGithubPort;
	oauth: ReturnType<typeof createGithubOAuthSession>;
	registrationFor: (
		github: OnboardingGithubPort,
	) => ReturnType<typeof createAppRegistration>;
	installations: CacheVerifiedInstallations;
	states: CacheAppRegistrationStates;
	key: RelaySessionKey;
	now: () => number;
};

export function existingInstallation(options: Options) {
	const {
		oauth,
		registrationFor,
		origin,
		github,
		appId,
		installations,
		states,
		now,
	} = options;
	function sign(...parts: (string | number)[]) {
		return createHmac("sha256", options.key)
			.update("github-existing/v1\n")
			.update(JSON.stringify(parts))
			.digest("base64url");
	}
	async function authorize(request: Request, repository: string) {
		const result = await oauth.handle(
			new Request(`${origin}/ci/app-registration/oauth/start`, {
				method: "POST",
				headers: { origin, cookie: request.headers.get("cookie") ?? "" },
			}),
		);
		if (!result?.ok) return existingInstallationPage("unavailable", 403);
		const target = new URL(
			start.parse(await result.clone().json()).authorizeUrl,
		);
		const state = target.searchParams.get("state");
		if (!state) throw new Error("Missing OAuth challenge");
		const tag = sign("return", state, repository);
		result.headers.append(
			"set-cookie",
			`${resumeCookie}=${tag}.${repository}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`,
		);
		return result;
	}
	function resume(request: Request, response: Response) {
		if (
			request.method !== "GET" ||
			!request.headers.get("accept")?.includes("text/html")
		)
			return response;
		const url = new URL(request.url);
		if (
			url.pathname !== "/ci/app-registration/oauth/callback" ||
			url.origin !== origin
		)
			return response;
		const state = url.searchParams.get("state");
		const cookies = (request.headers.get("cookie") ?? "")
			.split(";")
			.map((s) => s.trim())
			.filter((value) => value.startsWith(`${resumeCookie}=`));
		if (cookies.length === 0) return response;
		if (response.status !== 303)
			return existingInstallationPage("declined", response.status);
		response.headers.set("location", path);
		if (!state || cookies.length !== 1 || !cookies[0]) return response;
		const value = cookies[0].slice(resumeCookie.length + 1);
		const repository = value.slice(value.indexOf(".") + 1);
		response.headers.append(
			"set-cookie",
			`${resumeCookie}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
		);
		if (
			repositoryOf(repository) &&
			value === `${sign("return", state, repository)}.${repository}`
		)
			response.headers.set(
				"location",
				`${path}?repository=${encodeURIComponent(repository)}`,
			);
		return response;
	}
	async function route(request: Request, url: URL) {
		const changing = request.method === "POST";
		if (
			url.origin !== origin ||
			request.headers.has("authorization") ||
			(changing &&
				(request.headers.get("origin") !== origin ||
					!request.headers.has("x-github-review")))
		)
			return existingInstallationPage("unavailable", 403);
		if (!changing && request.method !== "GET")
			return existingInstallationPage("unavailable", 405);
		const repository = url.searchParams.get("repository");
		if (!repository || url.searchParams.size !== 1 || !repositoryOf(repository))
			return existingInstallationPage("invalid", 400);
		const access = await oauth.repositoryAccess(request);
		if (!access) return existingInstallationPage("unavailable", 403);
		const response = await github.appRequest(
			`/repos/${repository}/installation`,
		);
		if (response.status !== 200 || response.redirected) {
			await response.body?.cancel();
			return existingInstallationPage("unknown", 503);
		}
		const installation = installed.safeParse(await response.json());
		if (
			!installation.success ||
			installation.data.app_id !== appId ||
			installation.data.account.login.toLowerCase() !==
				repository.split("/")[0]?.toLowerCase()
		)
			return existingInstallationPage("unknown", 409);
		const { id: installationId, account } = installation.data;
		const association = await installations.association(
			appId,
			installationId,
			access.accountId,
		);
		if (association === "conflict")
			return existingInstallationPage("conflict", 409);
		if (
			association === "connected" ||
			access.installationIds.includes(installationId)
		)
			return existingInstallationPage("connected", 200, repository);
		const nonce = changing
			? (request.headers.get("x-github-review")?.split(".")[0] ?? "")
			: randomBytes(16).toString("base64url");
		if (!/^[\w-]{22}$/.test(nonce))
			return existingInstallationPage("changed", 409);
		const review = `${nonce}.${sign(
			nonce,
			"review",
			origin,
			repository,
			appId,
			installationId,
			account.id,
			access.accountId,
			account.type,
			access.browser,
		)}`;
		if (!changing)
			return existingInstallationPage(
				access.actor ? "bind" : "authorize",
				200,
				repository,
				review,
			);
		if (request.headers.get("x-github-review") !== review)
			return existingInstallationPage("changed", 409);
		if (!access.actor) {
			const digest = Buffer.from(sign("spent", review), "base64url").toString(
				"hex",
			);
			await states.issue(
				digest,
				"install",
				{ accountId: access.accountId, subject: access.browser },
				now() + 600_000,
			);
			return authorize(request, repository);
		}
		const registration = registrationFor({
			request: github.request.bind(github),
			async appRequest(path) {
				const result = await github.appRequest(path);
				if (result.status !== 200 || result.redirected) {
					await result.body?.cancel();
					throw new Error("Installation unavailable");
				}
				const actual = installed.parse(await result.json());
				if (
					actual.id !== installationId ||
					actual.app_id !== appId ||
					actual.account.id !== account.id ||
					actual.account.type !== account.type ||
					actual.account.login.toLowerCase() !== account.login.toLowerCase()
				)
					throw new Error("Installation changed");
				return Response.json(actual);
			},
		});
		const state = await registration.begin(access.actor, "install");
		await registration.completeInstallation(
			access.actor,
			state,
			installationId,
		);
		return existingInstallationPage("connected", 200, repository);
	}
	return {
		resume,
		async handle(request: Request) {
			const url = new URL(request.url);
			if (url.pathname !== path) return undefined;
			let result: Response;
			try {
				result = await route(request, url);
			} catch (error) {
				if (error instanceof InstallationAdminRequiredError)
					result = existingInstallationPage("admin", 403);
				else if (error instanceof SessionAlreadyExistsError)
					result = existingInstallationPage("changed", 409);
				else result = existingInstallationPage("unknown", 503);
			}
			result.headers.set("x-hobo-existing-installation", "1");
			return result;
		},
	};
}
