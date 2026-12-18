package signin

#HttpsEndpoint: string & =~"^https://[^/?#[:space:]@]+(/[^#[:space:]]*)?$"

#OidcDiscovery: {
	issuer:                 #HttpsEndpoint & !~"[?#]"
	authorization_endpoint: #HttpsEndpoint
	token_endpoint:         #HttpsEndpoint
	jwks_uri:               #HttpsEndpoint
	...
}
