export default {
	worker: {
		name: "hobo-try-station-cloudflare",
		compatibilityDate: "2024-11-01",
		entrypoint: "src/worker.ts",
		env: {
			HOBO_STATION_KIND: { type: "text", value: "anonymous-remote" },
		},
	},
};
