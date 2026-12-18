export * from "@hobo/ci-agent-core/git";

import { createGitWorkspace as createWorkspace } from "@hobo/ci-agent-core/git";
import { DEFAULT_COMMIT_IDENTITY } from "./config.js";
export function createGitWorkspace(
	options: Parameters<typeof createWorkspace>[0],
) {
	return createWorkspace({
		identity: DEFAULT_COMMIT_IDENTITY,
		authHost: "https://github.com/",
		authUser: "x-access-token",
		...options,
	});
}
