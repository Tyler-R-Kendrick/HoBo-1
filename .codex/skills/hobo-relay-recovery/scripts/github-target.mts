import { randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { z } from "zod";
import {
	accountPattern,
	repositoryPattern,
	slugPattern,
} from "./github-names.mts";

const schema = z
	.strictObject({
		repo: z.string().refine((value) => {
			const [owner, repo, ...rest] = value.split("/");
			return (
				!!owner &&
				!!repo &&
				!rest.length &&
				accountPattern.test(owner) &&
				repositoryPattern.test(repo)
			);
		}),
		ownerType: z.enum(["Organization", "User"]).optional(),
		slug: z.string().regex(slugPattern).optional(),
		appOwner: z.string().regex(accountPattern).optional(),
		organizationRunners: z.literal(true).optional(),
	})
	.refine(
		(target) =>
			!target.organizationRunners || (!!target.slug && !!target.appOwner),
	);
export type GithubTarget = z.infer<typeof schema>;
export function parseTarget(raw: unknown) {
	return schema.safeParse(raw).data;
}
export function savedTarget(record: string, checkout: string) {
	const path = record + ".github-target";
	return {
		read(): GithubTarget {
			try {
				const saved = z.strictObject({
					checkout: z.literal(checkout),
					target: schema,
				});
				return saved.parse(JSON.parse(readFileSync(path, "utf8"))).target;
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ENOENT"
				)
					return { repo: checkout };
				return { repo: "" };
			}
		},
		write(target: GithubTarget) {
			const tmp = path + "." + randomUUID();
			const fd = openSync(tmp, "wx", 0o600);
			try {
				writeFileSync(fd, JSON.stringify({ checkout, target }));
				fsyncSync(fd);
				renameSync(tmp, path);
			} catch (error) {
				unlinkSync(tmp);
				throw error;
			} finally {
				closeSync(fd);
			}
		},
	};
}
