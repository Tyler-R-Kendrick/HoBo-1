import { z } from "zod";

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/u);
const projection = z.strictObject({
	kind: z.literal("bitwarden-oidc"),
	endpoint: z
		.string()
		.max(261)
		.regex(
			/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u,
		)
		.refine(
			(value) => !/\.(?:localhost|local|internal|home|arpa)$/u.test(value),
		),
	vercelTeamId: z.string().regex(/^team_[a-zA-Z0-9]{1,100}$/u),
	vercelTeamSlug: slug,
	vercelProjectId: z.string().regex(/^prj_[a-zA-Z0-9]{1,100}$/u),
	vercelProjectName: slug,
	environment: z.enum(["production", "preview"]),
});

export type BitwardenBinding = Readonly<z.infer<typeof projection>>;
export function bitwardenAudience(binding: BitwardenBinding): string {
	return `${binding.endpoint}/v1/hobo/relay-config`;
}

export function parseBitwardenBinding(
	text: string,
): BitwardenBinding | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (
			!z.object({ kind: z.literal("bitwarden-oidc") }).safeParse(value).success
		)
			return undefined;
		const parsed = projection.safeParse(value);
		if (parsed.success) return Object.freeze(parsed.data);
	} catch {
		throw new Error("Invalid relay binding");
	}
	throw new Error("Invalid Bitwarden workload binding");
}
