import type { APIRoute } from "astro";
import { appDirectory } from "../../lib/examples/directory-source.js";

export const GET: APIRoute = async () => {
	const { directory, examples } = await appDirectory();
	const listed = new Set(
		directory.apps
			.filter((app) => app.mode === "browser" && app.check)
			.map((app) => app.id),
	);
	return Response.json(examples.filter((example) => listed.has(example.id)));
};
