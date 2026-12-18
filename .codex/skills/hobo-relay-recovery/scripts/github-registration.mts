import { z } from "zod";
import { accountPattern, slugPattern } from "./github-names.mts";
import { production } from "./observe.mts";

export const registrationSchema = z.object({
	id: z.number().int().positive().safe(),
	client_id: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
	slug: z.string().regex(slugPattern),
	owner: z.object({
		login: z.string().regex(accountPattern),
		type: z.enum(["User", "Organization"]),
		id: z.number().int().positive().safe(),
	}),
	permissions: z
		.object({ organization_self_hosted_runners: z.string().optional() })
		.optional(),
	external_url: z.enum([production, production + "/"]),
});
const search = z.object({
	incomplete_results: z.literal(false),
	items: z
		.array(
			z.object({
				number: z.number().int().positive().safe(),
				repository_url: z.string(),
				pull_request: z.object({}),
				user: z.object({ type: z.literal("Bot"), login: z.string() }),
			}),
		)
		.length(1),
});
type Read = (path: string, signal: AbortSignal) => Promise<unknown>;
export async function previousActivity(
	repo: string,
	slug: string,
	read: Read,
	signal: AbortSignal,
) {
	const registration = registrationSchema.parse(
		await read("/apps/" + slug, signal),
	);
	if (registration.slug.toLowerCase() !== slug.toLowerCase()) return;
	const q = "repo:" + repo + " is:pr author:app/" + slug;
	const {
		items: [pull],
	} = search.parse(
		await read("/search/issues?per_page=1&q=" + encodeURIComponent(q), signal),
	);
	if (
		pull.repository_url.toLowerCase() !==
			"https://api.github.com/repos/" + repo.toLowerCase() ||
		pull.user.login.toLowerCase() !== slug.toLowerCase() + "[bot]"
	)
		return;
	return {
		slug: registration.slug,
		owner: registration.owner.login,
		number: pull.number,
		...(registration.permissions?.organization_self_hosted_runners === "write"
			? { organizationRunners: true as const }
			: {}),
	};
}
