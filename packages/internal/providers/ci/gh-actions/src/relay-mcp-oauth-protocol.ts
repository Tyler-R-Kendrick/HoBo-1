export {
	type RelayMcpOauthAuthorizationServer,
	RelayMcpOauthAuthorizationServerSchema,
	type RelayMcpOauthClient,
	type RelayMcpOauthClientRegistration,
	RelayMcpOauthClientRegistrationSchema,
	RelayMcpOauthClientSchema,
	type RelayMcpOauthError,
	RelayMcpOauthErrorSchema,
	type RelayMcpOauthProtectedResource,
	RelayMcpOauthProtectedResourceSchema,
	type RelayMcpOauthToken,
	RelayMcpOauthTokenSchema,
} from "./_generated/relay_mcp_oauth_pb.js";

export const RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH =
	"/.well-known/oauth-protected-resource";
export const RELAY_MCP_OAUTH_AUTHORIZATION_SERVER_PATH =
	"/.well-known/oauth-authorization-server";
export const RELAY_MCP_OAUTH_REGISTER_PATH = "/oauth/register";
export const RELAY_MCP_OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const RELAY_MCP_OAUTH_CALLBACK_PATH = "/oauth/callback";
export const RELAY_MCP_OAUTH_TOKEN_PATH = "/oauth/token";
export const RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS = 60 * 60;
export const RELAY_MCP_OAUTH_REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
export const RELAY_MCP_OAUTH_CODE_SECONDS = 60;
export const RELAY_MCP_OAUTH_AUTHORIZATION_SECONDS = 10 * 60;

const RELAY_MCP_OAUTH_PATHS: ReadonlySet<string> = new Set([
	RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH,
	`${RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH}/mcp`,
	RELAY_MCP_OAUTH_AUTHORIZATION_SERVER_PATH,
	RELAY_MCP_OAUTH_REGISTER_PATH,
	RELAY_MCP_OAUTH_AUTHORIZE_PATH,
	RELAY_MCP_OAUTH_CALLBACK_PATH,
	RELAY_MCP_OAUTH_TOKEN_PATH,
]);

export function isRelayMcpOauthPath(pathname: string): boolean {
	return RELAY_MCP_OAUTH_PATHS.has(pathname);
}

export function relayMcpOauthResourceMetadataUrl(publicOrigin: string): string {
	return `${new URL(publicOrigin).origin}${RELAY_MCP_OAUTH_PROTECTED_RESOURCE_PATH}`;
}
