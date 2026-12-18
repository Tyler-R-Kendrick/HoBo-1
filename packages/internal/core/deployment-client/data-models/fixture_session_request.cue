package deploymentclient

#FixtureSessionRequest: {
	tenant:    string & !=""
	subject:   string & !=""
	issued_at: string & =~"Z$"
}
