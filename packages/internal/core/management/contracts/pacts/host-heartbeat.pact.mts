export const hostPact = {
	consumer: "HoBo outbound host",
	provider: "@hobo/management",
	request: {
		method: "POST",
		path: "/v1/hosts/heartbeat",
		contentType: "application/x-protobuf",
		message: "hobo.management.HostLease",
	},
	interactions: [
		{ state: "enrolled host with authorized certificate", status: 204 },
		{ state: "temporarily unavailable writer", status: 503 },
		{ state: "same generation after writer released", status: 204 },
		{ state: "different tenant", status: 403 },
		{ state: "different principal", status: 403 },
		{ state: "different host", status: 403 },
		{ state: "replaced generation", status: 403 },
		{ state: "approved reconnect", status: 204 },
		{ state: "revoked lease", status: 403 },
	],
} as const;
