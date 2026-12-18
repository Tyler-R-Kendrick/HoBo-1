import {
	parseStatusScope,
	type StatusSiteSlug,
	toStatusPageModel,
	writeStatusSite,
} from "../src/index.js";

export function unplannedPagesCannotBeWritten() {
	const model = toStatusPageModel(undefined, {
		scope: parseStatusScope({ kind: "project", id: "shop", label: "Shop" }),
		evaluatedAt: "2026-08-17T00:00:00.000Z",
	});
	writeStatusSite({
		rootDir: "site",
		// @ts-expect-error
		pages: [{ model, slug: "INVALID" }],
	});
	writeStatusSite({
		rootDir: "site",
		// @ts-expect-error
		plan: { entries: [{ model, slug: "INVALID" }] },
	});
	// @ts-expect-error
	const slug: StatusSiteSlug = "INVALID";
	return slug;
}
