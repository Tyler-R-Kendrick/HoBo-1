import { createGithubAppTransport } from "@hobo/ci-gh-actions";
import { createFlow, type Options } from "./flow.js";

export function createGitHubSession(options: Options = {}) {
	return createFlow(options, createGithubAppTransport);
}
