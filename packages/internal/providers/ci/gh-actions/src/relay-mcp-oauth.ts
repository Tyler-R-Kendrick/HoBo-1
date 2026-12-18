import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { create, fromJson, type JsonValue, toJson } from "@bufbuild/protobuf";
import { z } from "zod";
import {
	mcpAuthorizationConsentPage,
	mcpAuthorizationRefusalPage,
} from "./onboarding-pages.js";
import {
	RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS,
	RELAY_MCP_OAUTH_AUTHORIZATION_SECONDS,
	RELAY_MCP_OAUTH_AUTHORIZATION_SERVER_PATH,
	RELAY_MCP_OAUTH_AUTHORIZE_PATH,
	RELAY_MCP_OAUTH_CALLBACK_PATH,
	RELAY_MCP_OAUTH_CODE_SECONDS,
	RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH,
	RELAY_MCP_OAUTH_REFRESH_TOKEN_SECONDS,
	RELAY_MCP_OAUTH_REGISTER_PATH,
	RELAY_MCP_OAUTH_TOKEN_PATH,
	RelayMcpOauthAuthorizationServerSchema,
	RelayMcpOauthClientRegistrationSchema,
	RelayMcpOauthClientSchema,
	RelayMcpOauthErrorSchema,
	RelayMcpOauthProtectedResourceSchema,
	RelayMcpOauthTokenSchema,
} from "./relay-mcp-oauth-protocol.js";
import type { RelayOwnerLogin } from "./relay-owner-login.js";
import { createRelaySealer } from "./relay-sealing.js";

export type RelayMcpOauth = Readonly<{
	handle(request: Request): Promise<Response | undefined>;
}>;

type OauthErrorCode =
	| "invalid_request"
	| "invalid_client"
	| "invalid_grant"
	| "unsupported_grant_type"
	| "invalid_redirect_uri"
	| "invalid_client_metadata"
	| "invalid_target"
	| "server_error"
	| "temporarily_unavailable";

type AuthorizationRedirectError =
	| "invalid_request"
	| "unsupported_response_type"
	| "invalid_target"
	| "access_denied"
	| "server_error"
	| "temporarily_unavailable";

const SEALING_INFO = "hobo-ci-mcp-oauth/v1";
const MAX_SEALED_LENGTH = 4096;
const MAX_BODY_BYTES = 8192;
const MAX_REDIRECT_URIS = 4;
const MAX_REDIRECT_URI_LENGTH = 400;
const MAX_CLIENT_NAME_LENGTH = 80;
const MAX_CLIENT_STATE_LENGTH = 512;
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_ACCESS_TOKEN = "https://github.com/login/oauth/access_token";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
	"127.0.0.1",
	"localhost",
	"[::1]",
]);
const PRIVATE_USE_SCHEME = /^[a-z][a-z0-9+.-]*:$/u;
const UNSAFE_SCHEMES: ReadonlySet<string> = new Set([
	"javascript:",
	"data:",
	"file:",
	"vbscript:",
	"blob:",
	"about:",
	"ws:",
	"wss:",
	"ftp:",
]);
const PKCE_VALUE = /^[A-Za-z0-9._~-]{43,128}$/u;
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/u;
const DIGEST = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const ACCOUNT_ID = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u);
const GITHUB_ID = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const GITHUB_LOGIN = z.string().regex(/^[A-Za-z0-9-]{1,100}$/u);
const BROWSER_BINDING = z.string().regex(/^[A-Za-z0-9_-]{8}$/u);
const EXPIRY = z.number().int();

const ClientPayload = z
	.object({
		r: z
			.array(z.string().max(MAX_REDIRECT_URI_LENGTH))
			.min(1)
			.max(MAX_REDIRECT_URIS),
		n: z.string().max(MAX_CLIENT_NAME_LENGTH),
		t: z.number().int().nonnegative(),
	})
	.strict();
const RequestFields = {
	c: DIGEST,
	r: z.string().max(MAX_REDIRECT_URI_LENGTH),
	s: z.string().max(MAX_CLIENT_STATE_LENGTH),
	h: z.string().regex(S256_CHALLENGE),
	n: z.string().max(MAX_CLIENT_NAME_LENGTH),
	x: EXPIRY,
};
const ConsentPayload = z.object(RequestFields).strict();
const StatePayload = z
	.object({ ...RequestFields, i: BROWSER_BINDING, b: DIGEST })
	.strict();
const OwnerFields = {
	c: DIGEST,
	a: ACCOUNT_ID,
	u: GITHUB_ID,
	l: GITHUB_LOGIN,
	x: EXPIRY,
};
const CodePayload = z
	.object({
		...OwnerFields,
		r: z.string().max(MAX_REDIRECT_URI_LENGTH),
		h: z.string().regex(S256_CHALLENGE),
	})
	.strict();
const RefreshPayload = z.object(OwnerFields).strict();
const GithubUserToken = z.object({
	access_token: z.string().min(1).max(4096),
	token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
});
const FormField = z.string().max(MAX_SEALED_LENGTH);

const SECURITY_HEADERS = {
	"cache-control": "no-store",
	pragma: "no-cache",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
} as const;
const CORS_HEADERS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, OPTIONS",
	"access-control-allow-headers":
		"authorization, content-type, mcp-protocol-version",
	"access-control-max-age": "600",
} as const;

function digestOf(value: string): string {
	return createHash("sha256").update(value).digest("base64url");
}

function sameDigest(left: string, right: string): boolean {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function json(
	status: number,
	body: JsonValue,
	headers: Readonly<Record<string, string>> = {},
): Response {
	return Response.json(body, {
		status,
		headers: { ...SECURITY_HEADERS, ...CORS_HEADERS, ...headers },
	});
}

function oauthError(
	status: number,
	error: OauthErrorCode,
	description: string,
): Response {
	return json(
		status,
		toJson(
			RelayMcpOauthErrorSchema,
			create(RelayMcpOauthErrorSchema, {
				error,
				errorDescription: description,
			}),
		),
		status === 401 ? { "www-authenticate": 'Basic realm="hobo-ci"' } : {},
	);
}

function redirectTo(
	location: string,
	headers: Readonly<Record<string, string>> = {},
): Response {
	return new Response(null, {
		status: 303,
		headers: { ...SECURITY_HEADERS, location, ...headers },
	});
}

function isLoopback(url: URL): boolean {
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

function parseRedirectUri(value: string): URL | undefined {
	if (value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH)
		return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.hash !== "" || value.includes("#")) return undefined;
	if (url.username !== "" || url.password !== "") return undefined;
	if (url.protocol === "https:") return url.hostname === "" ? undefined : url;
	if (url.protocol === "http:") return isLoopback(url) ? url : undefined;
	return PRIVATE_USE_SCHEME.test(url.protocol) &&
		!UNSAFE_SCHEMES.has(url.protocol)
		? url
		: undefined;
}

function matchesRegistered(registered: string, requested: string): boolean {
	if (registered === requested) return true;
	const left = parseRedirectUri(registered);
	const right = parseRedirectUri(requested);
	if (left === undefined || right === undefined) return false;
	if (!isLoopback(left) || !isLoopback(right)) return false;
	return (
		left.hostname === right.hostname &&
		left.pathname === right.pathname &&
		left.search === right.search
	);
}

function redirectTarget(redirectUri: string): string {
	const url = new URL(redirectUri);
	url.search = "";
	return url.href;
}

async function boundedText(request: Request): Promise<string | undefined> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return undefined;
	const text = await request.text().catch(() => undefined);
	if (text === undefined || text.length > MAX_BODY_BYTES) return undefined;
	return text;
}

async function boundedForm(
	request: Request,
): Promise<URLSearchParams | undefined> {
	const type = request.headers.get("content-type")?.split(";")[0]?.trim();
	if (type !== "application/x-www-form-urlencoded") return undefined;
	const text = await boundedText(request);
	return text === undefined ? undefined : new URLSearchParams(text);
}

function single(params: URLSearchParams, name: string): string | undefined {
	const values = params.getAll(name);
	if (values.length !== 1) return undefined;
	const parsed = FormField.safeParse(values[0]);
	return parsed.success ? parsed.data : undefined;
}

function absentOrSingle(
	params: URLSearchParams,
	name: string,
): string | undefined | false {
	const values = params.getAll(name);
	if (values.length === 0) return undefined;
	return single(params, name) ?? false;
}

export function createRelayMcpOauth(options: {
	readonly publicOrigin: string;
	readonly clientId: string;
	readonly clientSecret?: string;
	readonly sealingKey: Uint8Array;
	readonly ownerLogin: Pick<
		RelayOwnerLogin,
		"signIn" | "recheck" | "accountCredential"
	>;
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
}): RelayMcpOauth {
	const origin = new URL(options.publicOrigin).origin;
	const resource = `${origin}/mcp`;
	const callbackUrl = `${origin}${RELAY_MCP_OAUTH_CALLBACK_PATH}`;
	const secureCookies = origin.startsWith("https://");
	const cookiePrefix = secureCookies
		? "__Host-hobo-mcp-oauth-"
		: "hobo-mcp-oauth-";
	if (!/^[A-Za-z0-9_.-]{1,200}$/u.test(options.clientId))
		throw new Error("invalid GitHub App client id");
	const sealer = createRelaySealer({
		sealingKey: options.sealingKey,
		info: SEALING_INFO,
		maxSealedLength: MAX_SEALED_LENGTH,
	});
	const send = options.fetch ?? fetch;
	const now = options.now ?? Date.now;

	function unsealed<T>(
		schema: z.ZodType<T>,
		kind: string,
		sealed: string | undefined,
	): T | undefined {
		if (sealed === undefined) return undefined;
		const parsed = schema.safeParse(sealer.unseal(kind, sealed));
		return parsed.success ? parsed.data : undefined;
	}

	function registeredClient(clientId: string | undefined) {
		return unsealed(ClientPayload, "client", clientId);
	}

	function cookie(name: string, value: string, maxAge: number): string {
		return [
			`${cookiePrefix}${name}=${value}`,
			"Path=/",
			"HttpOnly",
			"SameSite=Lax",
			`Max-Age=${maxAge}`,
			...(secureCookies ? ["Secure"] : []),
		].join("; ");
	}

	function browserCookie(request: Request, name: string): string | undefined {
		const prefix = `${cookiePrefix}${name}=`;
		const values = (request.headers.get("cookie") ?? "")
			.split(";")
			.map((entry) => entry.trim())
			.filter((entry) => entry.startsWith(prefix))
			.map((entry) => entry.slice(prefix.length));
		return values.length === 1 ? values[0] : undefined;
	}

	function backToClient(
		redirectUri: string,
		params: Readonly<Record<string, string>>,
		headers: Readonly<Record<string, string>> = {},
	): Response {
		const url = new URL(redirectUri);
		for (const [name, value] of Object.entries(params))
			if (value !== "") url.searchParams.set(name, value);
		return redirectTo(url.href, headers);
	}

	function refuseToClient(
		redirectUri: string,
		state: string,
		error: AuthorizationRedirectError,
		description: string,
		headers: Readonly<Record<string, string>> = {},
	): Response {
		return backToClient(
			redirectUri,
			{ error, error_description: description, state, iss: origin },
			headers,
		);
	}

	function protectedResource(): Response {
		return json(
			200,
			toJson(
				RelayMcpOauthProtectedResourceSchema,
				create(RelayMcpOauthProtectedResourceSchema, {
					resource,
					authorizationServers: [origin],
					bearerMethodsSupported: ["header"],
				}),
			),
		);
	}

	function authorizationServer(): Response {
		return json(
			200,
			toJson(
				RelayMcpOauthAuthorizationServerSchema,
				create(RelayMcpOauthAuthorizationServerSchema, {
					issuer: origin,
					authorizationEndpoint: `${origin}${RELAY_MCP_OAUTH_AUTHORIZE_PATH}`,
					tokenEndpoint: `${origin}${RELAY_MCP_OAUTH_TOKEN_PATH}`,
					registrationEndpoint: `${origin}${RELAY_MCP_OAUTH_REGISTER_PATH}`,
					responseTypesSupported: ["code"],
					grantTypesSupported: ["authorization_code", "refresh_token"],
					codeChallengeMethodsSupported: ["S256"],
					tokenEndpointAuthMethodsSupported: ["none"],
				}),
			),
		);
	}

	async function register(request: Request): Promise<Response> {
		const text = await boundedText(request);
		if (text === undefined)
			return oauthError(400, "invalid_client_metadata", "body too large");
		let registration: ReturnType<
			typeof fromJson<typeof RelayMcpOauthClientRegistrationSchema>
		>;
		try {
			registration = fromJson(
				RelayMcpOauthClientRegistrationSchema,
				z.json().parse(JSON.parse(text)),
				{ ignoreUnknownFields: true },
			);
		} catch {
			return oauthError(
				400,
				"invalid_client_metadata",
				"body is not client metadata",
			);
		}
		const redirectUris = registration.redirectUris;
		if (
			redirectUris.length === 0 ||
			redirectUris.length > MAX_REDIRECT_URIS ||
			redirectUris.some((uri) => parseRedirectUri(uri) === undefined)
		)
			return oauthError(
				400,
				"invalid_redirect_uri",
				"redirect_uris must be https, http loopback or a private-use scheme",
			);
		if (
			!["", "none"].includes(registration.tokenEndpointAuthMethod) ||
			registration.grantTypes.some(
				(grant) => !["authorization_code", "refresh_token"].includes(grant),
			) ||
			registration.responseTypes.some((type) => type !== "code")
		)
			return oauthError(
				400,
				"invalid_client_metadata",
				"only public clients using the authorization code are supported",
			);
		const clientName = registration.clientName.trim();
		if (clientName.length > MAX_CLIENT_NAME_LENGTH)
			return oauthError(400, "invalid_client_metadata", "client_name too long");
		const issuedAt = Math.floor(now() / 1000);
		const clientId = sealer.seal("client", {
			r: redirectUris,
			n: clientName,
			t: issuedAt,
		});
		return json(
			201,
			toJson(
				RelayMcpOauthClientSchema,
				create(RelayMcpOauthClientSchema, {
					clientId,
					clientIdIssuedAt: issuedAt,
					redirectUris,
					clientName,
					tokenEndpointAuthMethod: "none",
					grantTypes: ["authorization_code", "refresh_token"],
					responseTypes: ["code"],
				}),
			),
		);
	}

	function authorizeRequest(url: URL): Response {
		const params = url.searchParams;
		const clientId = single(params, "client_id");
		const client = registeredClient(clientId);
		if (clientId === undefined || client === undefined)
			return mcpAuthorizationRefusalPage(
				"The MCP client is not registered with this relay.",
			);
		const requested = absentOrSingle(params, "redirect_uri");
		const redirectUri =
			requested === undefined
				? client.r.length === 1
					? client.r[0]
					: undefined
				: requested === false
					? undefined
					: client.r.some((registered) =>
								matchesRegistered(registered, requested),
							)
						? requested
						: undefined;
		if (
			redirectUri === undefined ||
			parseRedirectUri(redirectUri) === undefined
		)
			return mcpAuthorizationRefusalPage(
				"The redirect address does not match the MCP client's registration.",
			);
		const clientState = absentOrSingle(params, "state");
		if (
			clientState === false ||
			(clientState ?? "").length > MAX_CLIENT_STATE_LENGTH
		)
			return refuseToClient(
				redirectUri,
				"",
				"invalid_request",
				"state is invalid",
			);
		const state = clientState ?? "";
		if (single(params, "response_type") !== "code")
			return refuseToClient(
				redirectUri,
				state,
				"unsupported_response_type",
				"response_type must be code",
			);
		const challenge = single(params, "code_challenge");
		if (challenge === undefined || !S256_CHALLENGE.test(challenge))
			return refuseToClient(
				redirectUri,
				state,
				"invalid_request",
				"a PKCE code_challenge is required",
			);
		if (single(params, "code_challenge_method") !== "S256")
			return refuseToClient(
				redirectUri,
				state,
				"invalid_request",
				"code_challenge_method must be S256",
			);
		const target = absentOrSingle(params, "resource");
		if (target === false || (target !== undefined && target !== resource))
			return refuseToClient(
				redirectUri,
				state,
				"invalid_target",
				`resource must be ${resource}`,
			);
		if (options.clientSecret === undefined)
			return refuseToClient(
				redirectUri,
				state,
				"temporarily_unavailable",
				"GitHub sign-in is not configured on this relay",
			);
		const consent = sealer.seal("consent", {
			c: digestOf(clientId),
			r: redirectUri,
			s: state,
			h: challenge,
			n: client.n,
			x: now() + RELAY_MCP_OAUTH_AUTHORIZATION_SECONDS * 1000,
		});
		return mcpAuthorizationConsentPage({
			clientName: client.n === "" ? "An unnamed MCP client" : client.n,
			redirectTarget: redirectTarget(redirectUri),
			consent,
		});
	}

	async function authorizeConsent(request: Request): Promise<Response> {
		if (request.headers.get("origin") !== origin)
			return mcpAuthorizationRefusalPage(
				"The sign-in form was not sent from this relay.",
			);
		const form = await boundedForm(request);
		const consent = unsealed(
			ConsentPayload,
			"consent",
			form === undefined ? undefined : single(form, "consent"),
		);
		if (form === undefined || consent === undefined || consent.x <= now())
			return mcpAuthorizationRefusalPage("The sign-in request expired.");
		if (single(form, "decision") !== "allow")
			return refuseToClient(
				consent.r,
				consent.s,
				"access_denied",
				"the owner cancelled the sign-in",
			);
		const binding = randomBytes(6).toString("base64url");
		const nonce = randomBytes(32).toString("base64url");
		const state = sealer.seal("state", {
			...consent,
			i: binding,
			b: digestOf(nonce),
		});
		const github = new URL(GITHUB_AUTHORIZE);
		github.searchParams.set("client_id", options.clientId);
		github.searchParams.set("redirect_uri", callbackUrl);
		github.searchParams.set("state", state);
		return redirectTo(github.href, {
			"set-cookie": cookie(
				binding,
				nonce,
				RELAY_MCP_OAUTH_AUTHORIZATION_SECONDS,
			),
		});
	}

	async function githubUserToken(code: string): Promise<string | undefined> {
		if (options.clientSecret === undefined) return undefined;
		const response = await send(GITHUB_ACCESS_TOKEN, {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				client_id: options.clientId,
				client_secret: options.clientSecret,
				code,
				redirect_uri: callbackUrl,
			}),
			redirect: "error",
			signal: AbortSignal.timeout(15000),
		}).catch(() => undefined);
		if (response === undefined || !response.ok) return undefined;
		const token = GithubUserToken.safeParse(
			await response.json().catch(() => undefined),
		);
		return token.success ? token.data.access_token : undefined;
	}

	async function callback(request: Request, url: URL): Promise<Response> {
		const state = unsealed(
			StatePayload,
			"state",
			single(url.searchParams, "state"),
		);
		if (state === undefined)
			return mcpAuthorizationRefusalPage(
				"The sign-in response is not from this relay.",
			);
		const clearCookie = { "set-cookie": cookie(state.i, "", 0) };
		const refuse = (error: AuthorizationRedirectError, description: string) =>
			refuseToClient(state.r, state.s, error, description, clearCookie);
		if (state.x <= now()) return refuse("access_denied", "the sign-in expired");
		const nonce = browserCookie(request, state.i);
		if (nonce === undefined || !sameDigest(digestOf(nonce), state.b))
			return refuse(
				"access_denied",
				"the sign-in was started in another browser",
			);
		if (url.searchParams.has("error"))
			return refuse("access_denied", "GitHub sign-in was declined");
		const code = single(url.searchParams, "code");
		if (code === undefined)
			return refuse("server_error", "GitHub returned no code");
		const userToken = await githubUserToken(code);
		if (userToken === undefined)
			return refuse("server_error", "GitHub refused the sign-in");
		const signedIn = await options.ownerLogin.signIn(userToken);
		if (signedIn === "not_configured")
			return refuse(
				"temporarily_unavailable",
				"the relay has no owner account",
			);
		if (signedIn === "not_owner")
			return refuse("access_denied", "the GitHub user does not own this relay");
		const authorizationCode = sealer.seal("code", {
			c: state.c,
			a: signedIn.accountId,
			u: signedIn.github.id,
			l: signedIn.github.login,
			r: state.r,
			h: state.h,
			x: now() + RELAY_MCP_OAUTH_CODE_SECONDS * 1000,
		});
		return backToClient(
			state.r,
			{ code: authorizationCode, state: state.s, iss: origin },
			clearCookie,
		);
	}

	function issueTokens(owner: z.infer<typeof RefreshPayload>): Response {
		const refreshToken = sealer.seal("refresh", {
			c: owner.c,
			a: owner.a,
			u: owner.u,
			l: owner.l,
			x: now() + RELAY_MCP_OAUTH_REFRESH_TOKEN_SECONDS * 1000,
		});
		return json(
			200,
			toJson(
				RelayMcpOauthTokenSchema,
				create(RelayMcpOauthTokenSchema, {
					accessToken: options.ownerLogin.accountCredential(
						owner.a,
						RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS,
					),
					tokenType: "Bearer",
					expiresIn: RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS,
					refreshToken,
				}),
			),
		);
	}

	function redeemCode(form: URLSearchParams, clientDigest: string): Response {
		const code = unsealed(CodePayload, "code", single(form, "code"));
		if (
			code === undefined ||
			code.x <= now() ||
			!sameDigest(code.c, clientDigest)
		)
			return oauthError(
				400,
				"invalid_grant",
				"the authorization code is invalid or expired",
			);
		const redirectUri = absentOrSingle(form, "redirect_uri");
		if (
			redirectUri === false ||
			(redirectUri !== undefined && redirectUri !== code.r)
		)
			return oauthError(
				400,
				"invalid_grant",
				"redirect_uri does not match the authorization",
			);
		const verifier = single(form, "code_verifier");
		if (
			verifier === undefined ||
			!PKCE_VALUE.test(verifier) ||
			!sameDigest(digestOf(verifier), code.h)
		)
			return oauthError(
				400,
				"invalid_grant",
				"the PKCE code_verifier does not match",
			);
		return issueTokens(code);
	}

	async function refresh(
		form: URLSearchParams,
		clientDigest: string,
	): Promise<Response> {
		const previous = unsealed(
			RefreshPayload,
			"refresh",
			single(form, "refresh_token"),
		);
		if (
			previous === undefined ||
			previous.x <= now() ||
			!sameDigest(previous.c, clientDigest)
		)
			return oauthError(
				400,
				"invalid_grant",
				"the refresh token is invalid or expired",
			);
		const account = await options.ownerLogin.recheck({
			accountId: previous.a,
			github: { id: previous.u, login: previous.l },
		});
		if (account === undefined)
			return oauthError(
				400,
				"invalid_grant",
				"the GitHub user no longer owns this relay",
			);
		return issueTokens(previous);
	}

	async function token(request: Request): Promise<Response> {
		const form = await boundedForm(request);
		if (form === undefined)
			return oauthError(
				400,
				"invalid_request",
				"send a form-encoded token request",
			);
		const clientId = single(form, "client_id");
		if (clientId === undefined || registeredClient(clientId) === undefined)
			return oauthError(401, "invalid_client", "the client is not registered");
		const target = absentOrSingle(form, "resource");
		if (target === false || (target !== undefined && target !== resource))
			return oauthError(400, "invalid_target", `resource must be ${resource}`);
		const clientDigest = digestOf(clientId);
		switch (single(form, "grant_type")) {
			case "authorization_code":
				return redeemCode(form, clientDigest);
			case "refresh_token":
				return refresh(form, clientDigest);
			default:
				return oauthError(
					400,
					"unsupported_grant_type",
					"grant_type must be authorization_code or refresh_token",
				);
		}
	}

	function methodNotAllowed(allowed: string): Response {
		return json(405, { error: "method not allowed" }, { allow: allowed });
	}

	return Object.freeze({
		async handle(request: Request): Promise<Response | undefined> {
			const url = new URL(request.url);
			const path = url.pathname;
			const cors =
				path === RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH ||
				path === `${RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH}/mcp` ||
				path === RELAY_MCP_OAUTH_AUTHORIZATION_SERVER_PATH ||
				path === RELAY_MCP_OAUTH_REGISTER_PATH ||
				path === RELAY_MCP_OAUTH_TOKEN_PATH;
			if (cors && request.method === "OPTIONS")
				return new Response(null, { status: 204, headers: CORS_HEADERS });
			try {
				switch (path) {
					case RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH:
					case `${RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH}/mcp`:
						return request.method === "GET"
							? protectedResource()
							: methodNotAllowed("GET, OPTIONS");
					case RELAY_MCP_OAUTH_AUTHORIZATION_SERVER_PATH:
						return request.method === "GET"
							? authorizationServer()
							: methodNotAllowed("GET, OPTIONS");
					case RELAY_MCP_OAUTH_REGISTER_PATH:
						return request.method === "POST"
							? await register(request)
							: methodNotAllowed("POST, OPTIONS");
					case RELAY_MCP_OAUTH_AUTHORIZE_PATH:
						if (request.method === "GET") return authorizeRequest(url);
						if (request.method === "POST")
							return await authorizeConsent(request);
						return methodNotAllowed("GET, POST");
					case RELAY_MCP_OAUTH_CALLBACK_PATH:
						return request.method === "GET"
							? await callback(request, url)
							: methodNotAllowed("GET");
					case RELAY_MCP_OAUTH_TOKEN_PATH:
						return request.method === "POST"
							? await token(request)
							: methodNotAllowed("POST, OPTIONS");
					default:
						return undefined;
				}
			} catch {
				return oauthError(
					500,
					"server_error",
					"the relay could not complete the request",
				);
			}
		},
	});
}
