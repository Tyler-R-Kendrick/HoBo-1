package ghactions

import (
	"list"
	"strings"
)

#RelayMcpOauthSealed:             string & =~"^[A-Za-z0-9_-]+$" & strings.MinRunes(40) & strings.MaxRunes(4096)
#RelayMcpOauthOrigin:             string & =~"^https?://[A-Za-z0-9.:\\[\\]-]{1,255}$"
#RelayMcpOauthRedirectUri:        #RelayMcpOauthHttpsRedirect | #RelayMcpOauthLoopbackRedirect | #RelayMcpOauthPrivateUseRedirect
#RelayMcpOauthHttpsRedirect:      string & =~"^https://[^\\s#]{1,392}$"
#RelayMcpOauthLoopbackRedirect:   string & =~"^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]{1,5})?(/[^\\s#]{0,370})?$"
#RelayMcpOauthPrivateUseRedirect: string & =~"^[a-z][a-z0-9+.-]*:[^\\s#]{1,380}$" & !~"^(https?|javascript|data|file|vbscript|blob|about|wss?|ftp):"

#RelayMcpOauthProtectedResource: {
	resource:                 string & =~"^https?://[A-Za-z0-9.:\\[\\]-]{1,255}/mcp$"
	authorization_servers:    [#RelayMcpOauthOrigin]
	bearer_methods_supported: ["header"]
}

#RelayMcpOauthAuthorizationServer: {
	issuer:                                #RelayMcpOauthOrigin
	authorization_endpoint:                string & =~"^https?://[A-Za-z0-9.:\\[\\]-]{1,255}/oauth/authorize$"
	token_endpoint:                        string & =~"^https?://[A-Za-z0-9.:\\[\\]-]{1,255}/oauth/token$"
	registration_endpoint:                 string & =~"^https?://[A-Za-z0-9.:\\[\\]-]{1,255}/oauth/register$"
	response_types_supported:              ["code"]
	grant_types_supported:                 ["authorization_code", "refresh_token"]
	code_challenge_methods_supported:      ["S256"]
	token_endpoint_auth_methods_supported: ["none"]
}

#RelayMcpOauthClientRegistration: {
	redirect_uris:               [#RelayMcpOauthRedirectUri, ...#RelayMcpOauthRedirectUri] & list.MaxItems(4)
	client_name?:                string & =~"^.{1,80}$"
	token_endpoint_auth_method?: "none"
	grant_types?:                [...("authorization_code" | "refresh_token")]
	response_types?:             [..."code"]
}

#RelayMcpOauthClient: {
	client_id:                  #RelayMcpOauthSealed
	client_id_issued_at:        int & >0
	redirect_uris:              [#RelayMcpOauthRedirectUri, ...#RelayMcpOauthRedirectUri] & list.MaxItems(4)
	client_name?:               string & =~"^.{1,80}$"
	token_endpoint_auth_method: "none"
	grant_types:                ["authorization_code", "refresh_token"]
	response_types:             ["code"]
}

#RelayMcpOauthToken: {
	access_token:  #RelayMcpOauthSealed
	token_type:    "Bearer"
	expires_in:    int & >0 & <=3600
	refresh_token: #RelayMcpOauthSealed
}

#RelayMcpOauthError: {
	error:              "invalid_request" | "invalid_client" | "invalid_grant" | "unsupported_grant_type" | "invalid_redirect_uri" | "invalid_client_metadata" | "invalid_target" | "server_error" | "temporarily_unavailable"
	error_description?: string & =~"^[\\x20-\\x21\\x23-\\x5B\\x5D-\\x7E]{1,200}$"
}

#RelayMcpOauth: *#RelayMcpOauthMessage | #Onboarding

#RelayMcpOauthMessage: #RelayMcpOauthProtectedResource | #RelayMcpOauthAuthorizationServer | *#RelayMcpOauthClientRegistration | #RelayMcpOauthClient | #RelayMcpOauthToken | #RelayMcpOauthError
