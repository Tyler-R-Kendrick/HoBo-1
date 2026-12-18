import type { APIRoute } from "astro";
import { appDirectory } from "../../lib/examples/directory-source.js";

export const GET: APIRoute = async () =>
	Response.json((await appDirectory()).directory);
