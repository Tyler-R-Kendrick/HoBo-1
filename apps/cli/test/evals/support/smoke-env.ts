import path from "node:path";

export function ceremonyProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const config = env.XDG_CONFIG_HOME;
	if (!config) throw new Error("A synthetic config directory is required.");
	const inherited = Object.fromEntries(
		[
			"PATH",
			"HOME",
			"USER",
			"TMPDIR",
			"TMP",
			"TEMP",
			"SYSTEMROOT",
			"WINDIR",
			"COMSPEC",
			"PATHEXT",
			"XDG_CONFIG_HOME",
			"GITHUB_HEAD_REF",
			"HOBO_VERCEL_CLI",
			"HOBO_OWNER_FORM_WAIT_MS",
			"HOBO_TEST_MAX_WORKERS",
			"HOBO_TURBO_CONCURRENCY",
			"HOBO_NODE_OPTIONS",
			"TURBO_CACHE_DIR",
			"HTTPS_PROXY",
			"https_proxy",
			"HTTP_PROXY",
			"http_proxy",
			"NO_PROXY",
			"no_proxy",
			"NODE_EXTRA_CA_CERTS",
		].flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
	);
	return {
		...inherited,
		HOBO_HOME: path.join(config, "hobo"),
		XDG_STATE_HOME: path.join(config, "state"),
		NODE_USE_ENV_PROXY: "1",
		TURBO_CACHE: "local:rw",
		TURBO_TELEMETRY_DISABLED: "1",
		CLAUDE_CODE_REMOTE: "",
		CODESPACES: "",
		GITPOD_WORKSPACE_ID: "",
		CODER: "",
		REMOTE_CONTAINERS: "",
		DEVCONTAINER: "",
		CLOUD_SHELL: "",
		SSH_CONNECTION: "",
	};
}
