import { isJsonObject, parseJsonTree } from "../../json-inspect.js";
import { type Deployment, deploymentActions } from "./actions.js";
import { deployCloud } from "./cloud/index.js";
import { projectConnections } from "./connection/session.js";
export function liveSession(
	origin: string,
	deploy = deployCloud,
	send = fetch,
) {
	const connections = projectConnections(origin, send);
	const records = new Map<string, Deployment>();
	let pending = false;
	const action = deploymentActions(records, deploy, send);
	return async (request: Request) => {
		for (const [key, { copy }] of records) {
			if (!(Date.parse(copy.expiresAt) > Date.now())) records.delete(key);
		}
		const path = new URL(request.url).pathname.slice("/api/live/".length);
		if (pending)
			return Response.json(
				{ error: "Finish the current step first." },
				{ status: 409 },
			);
		pending = true;
		try {
			if (path.startsWith("github/")) {
				const response = await connections.github.handle(request);
				if (path === "github/disconnect" && response.ok) connections.clear();
				return response;
			}
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const body = parseJsonTree(await request.text());
			if (!isJsonObject(body)) throw new Error("Invalid request.");
			if (path.startsWith("connection/"))
				return await connections.handle(path.slice(11), body);
			if (path === "run" && body.saved !== undefined) {
				let authorized: Awaited<ReturnType<typeof connections.authorize>>;
				try {
					authorized = await connections.authorize(body);
				} catch {
					return Response.json(
						{
							error:
								"Check the connected repository and unlock its provider in Connections.",
						},
						{ status: 403 },
					);
				}
				try {
					return await action(path, authorized);
				} catch {
					return Response.json(
						{
							error:
								"Saved provider did not complete this request. Check its key, route and budget.",
						},
						{ status: 400 },
					);
				}
			}
			return await action(path, body);
		} catch (error) {
			return Response.json(
				{
					error:
						!path.startsWith("connection/") &&
						error instanceof Error &&
						!(error instanceof SyntaxError) &&
						!(error instanceof TypeError)
							? error.message
							: path.startsWith("connection/")
								? "Couldn’t verify access. Check your store, permissions and GitHub installation."
								: "Couldn’t complete this request.",
				},
				{ status: 400 },
			);
		} finally {
			pending = false;
		}
	};
}
