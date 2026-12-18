package release

#releaseFreightCredentialRef: string & !~"[\\r\\n]" & =~"^(github-app://[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}|owner://[A-Z][A-Z0-9_]{0,63})$"
#releaseFreightScope:         string & !~"[\\r\\n]" & (=~"^release-probe$" | =~"^cd-realize:[a-z0-9][a-z0-9-]{0,62}(/[a-z0-9][a-z0-9-]{0,62})?$")

#reconcileReasonStructuredScope: {
	credentialRef:  #releaseFreightCredentialRef
	requestedScope: #releaseFreightScope
	detailKind:     "scope-not-allowed" | "credential-unresolved" | "missing-GITHUB_REPOSITORY" | "missing-GITHUB_TOKEN"
}

#reconcileReasonStructuredRepositoryMismatch: {
	credentialRef:  #releaseFreightCredentialRef
	requestedScope: #releaseFreightCredentialRef
	detailKind:     "repository-mismatch"
}

#reconcileReasonStructuredGithubPages: {
	credentialRef:  #releaseFreightCredentialRef
	requestedScope: #releaseFreightScope
	detailKind:     "github-credential-rejected" | "github-permission-missing" | "github-rate-limited" | "github-pages-disabled" | "github-pages-source-mismatch" | "github-ref-not-fast-forward" | "github-pages-build-errored" | "github-pages-deployment-failed" | "github-pages-artifact-unavailable"
}

#ociHttpStatusScope: string & !~"[\\r\\n]" & =~"^(GET|HEAD|POST|PUT|PATCH|DELETE):[1-5][0-9]{2}$"

#reconcileReasonStructuredOci:
	{
		credentialRef:  #releaseFreightCredentialRef
		requestedScope: "foreign-host"
		detailKind:     "oci-upload-foreign-host"
	} | {
		credentialRef:  #releaseFreightCredentialRef
		requestedScope: "blob-upload-path"
		detailKind:     "oci-upload-path"
	} | {
		credentialRef:  #releaseFreightCredentialRef
		requestedScope: #ociHttpStatusScope
		detailKind:     "oci-http-status"
	} | {
		credentialRef:  #releaseFreightCredentialRef
		requestedScope: "over-transport-bound"
		detailKind:     "oci-blob-size"
	} | {
		credentialRef:  #releaseFreightCredentialRef
		requestedScope: "post-upload"
		detailKind:     "oci-blob-not-observed"
	} | {
		credentialRef:  #releaseFreightCredentialRef
		requestedScope: #releaseFreightScope
		detailKind:     "oci-credential-refused"
	}

#reconcileReasonStructured:
	#reconcileReasonStructuredScope |
		#reconcileReasonStructuredRepositoryMismatch |
		#reconcileReasonStructuredGithubPages |
		#reconcileReasonStructuredOci

ReasonStructuredDetail: #reconcileReasonStructured

#ReleaseFreightFields: #reconcileReasonStructured
