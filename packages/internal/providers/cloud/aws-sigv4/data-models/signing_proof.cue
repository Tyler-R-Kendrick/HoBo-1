package sigv4

#SigV4SigningProof: {
	amz_date:         string & =~"^[0-9]{8}T[0-9]{6}Z$"
	credential_scope: string & =~"^[0-9]{8}/[^/]+/[^/]+/aws4_request$"
	signed_headers:   string & =~"^[a-z0-9-]+(;[a-z0-9-]+)*$"
	signature:        string & =~"^[a-f0-9]{64}$"
}
