package data_models

#BrokerConnector: {
	kind: "agent37"
	settings: {
		workspaceId: string & !=""
		apiOrigin?:  "https://api.agent37.com" | "https://api.agent37.com/"
		execOrigin?: "https://sandbox.agent37.app" | "https://sandbox.agent37.app/"
		[string]:    string
	}
	...
}
