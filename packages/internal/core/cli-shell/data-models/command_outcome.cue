package clishell

#CommandOutcome: {
	ok:     bool
	status: string & !=""
	code:   string & =~"^HOBO_[A-Z0-9_]+$"
}
