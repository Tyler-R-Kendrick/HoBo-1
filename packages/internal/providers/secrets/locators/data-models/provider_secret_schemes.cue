package locators

#ProviderSecretRef: =~"^(vault|op|infisical)://" | =~"^(azure-kv|aws-sm|gcp-sm)://[^#]*$"

#ProviderSecretScheme: {
	scheme:                string & =~"^[a-z][a-z0-9+.-]*$"
	allows_field_selector: bool
}
