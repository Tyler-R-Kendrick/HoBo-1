import {
	discoverGithub,
	payload,
	type GithubDiscovery,
	type GithubDiscoveryOptions,
} from "./github-discovery.mts";

import { previousActivity } from "./github-registration.mts";
import { parseTarget } from "./github-target.mts";
type Target = Pick<GithubDiscoveryOptions, "repo" | "ownerType"> & {
	slug?: string;
};
const connector = "chatgpt-codex-connector";

export async function inventory(
	target: Target,
	signal: AbortSignal,
	send: typeof fetch = fetch,
): Promise<GithubDiscovery> {
	if (!parseTarget(target))
		return { state: "unknown", code: "GITHUB_INVALID_TARGET", complete: false };
	const { repo, ownerType, slug } = target;
	const read = (path: string, signal: AbortSignal) =>
		send("https://api.github.com" + path, {
			method: "GET",
			redirect: "error",
			cache: "no-store",
			signal,
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2026-03-10",
			},
		});
	if (slug?.toLowerCase() === connector)
		return {
			state: "unknown",
			code: "GITHUB_IDENTITY_MISMATCH",
			complete: false,
		};
	const result = await discoverGithub({
		repo,
		ownerType,
		signal,
		app: slug ? { slug } : undefined,
		allowViewerFallback: true,
		inventory: read,
	});
	if (signal.aborted)
		return { state: "unknown", code: "GITHUB_CANCELLED", complete: false };
	const previous =
		result.state === "unknown" || result.state === "unconfigured"
			? await previousActivity(
					repo,
					slug ?? "hobo-ci",
					async (path, deadline) =>
						payload(await read(path, deadline), deadline),
					AbortSignal.any([signal, AbortSignal.timeout(9000)]),
				).catch(() => undefined)
			: undefined;
	return {
		...result,
		previous,
		candidates: result.candidates?.filter(
			(app) => app.slug.toLowerCase() !== connector,
		),
	};
}
