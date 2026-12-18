package secret_store_claim

#Kind: "auth-md" | "cloudflare-temporary" | "infisical-self-hosted" | "infisical-cloud-attach" | "1password-attach" | "bitwarden-attach"

#Https: string & =~"^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$"

#Id: string & =~"^[A-Za-z0-9_-]{1,64}$"

#SecretStoreBinding: {
	kind:                        #Kind
	endpoint:                    #Https & !~"@"
	projectId:                   #Id
	environment:                 string & =~"^[a-z0-9][a-z0-9_-]{0,63}$"
	secretPath:                  string & =~"^/([A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*)?$"
	relayIdentityId:             #Id
	deployIdentityId:            #Id & !=relayIdentityId
	deployCredentialIdentityId?: "" | (#Id & !=relayIdentityId & !=deployIdentityId)
	vercelTeamId?:               string & =~"^team_[A-Za-z0-9]{1,64}$"
	claimBundleId:               string & =~"^[a-z0-9][a-z0-9:._-]{0,127}$"
	claimState:                  "pending" | "claimed"
	deployOidcSubject?:          "" | (#GithubSubjectPrefix & =~":environment:hobo-ci-app-credentials$")
	deployProjectId?:            "" | (#Id & !=projectId)
	if deployProjectId != "" {
		deployCredentialIdentityId: #Id & !=relayIdentityId & !=deployIdentityId
		deployOidcSubject:          #GithubSubjectPrefix & =~":environment:hobo-ci-app-credentials$"
	}
	if deployCredentialIdentityId != "" {
		deployProjectId: #Id & !=projectId
	}
}

#GithubSubjectPrefix: string & =~"^repo:[A-Za-z0-9-]{1,39}(@[0-9]{1,20})?/[A-Za-z0-9._-]{1,100}(@[0-9]{1,20})?" & !~"[*?]"

#GithubRepository: {
	id:    int & >0
	name:  string & =~"^[A-Za-z0-9._-]{1,100}$"
	owner: #GithubRepositoryOwner
	...
}

#GithubRepositoryOwner: {
	login: string & =~"^[A-Za-z0-9-]{1,39}$"
	id:    int & >0
	...
}

#GithubOidcSubjectTemplate: {
	use_default:            bool
	include_claim_keys?:    [...string & =~"^[A-Za-z0-9_]{1,64}$"]
	use_immutable_subject?: bool
	sub_claim_prefix?:      #GithubSubjectPrefix & =~"^[^:]+:[^:]+$"
	...
}

#ClaimAdapter: #SecretStoreBinding
