import type { PipelineBackend } from "@hobo/ci-core/execution";
import { createWorkspaceBackend } from "@hobo/ci-core/workspace-backend";

export function createActionsBackend(options: {
	workspace: string;
}): PipelineBackend {
	return createWorkspaceBackend({
		...options,
		kind: "gh-actions",
	});
}
