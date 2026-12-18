package alchemycontracts

#SourceFenceEvidence: {
	source_digest:      string & =~"^sha256:[a-f0-9]{64}$"
	environment_digest: string & =~"^sha256:[a-f0-9]{64}$"
	proof_ref:          string & !=""
}
