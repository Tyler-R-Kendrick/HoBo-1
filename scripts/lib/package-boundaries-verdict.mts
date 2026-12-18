import { z } from "zod";

export const BoundaryVerdict = z.object({
	edges: z.array(z.object({ from_path: z.string(), to_path: z.string() })),
	violations: z.array(
		z.object({
			rule: z.string(),
			from_path: z.string(),
			to_path: z.string(),
			effect: z.literal("deny"),
		}),
	),
	errors: z.array(z.string()),
});

export type BoundaryVerdict = z.infer<typeof BoundaryVerdict>;
