import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";

export function reactEntrypoint(
	render: (request: Request) => ReactNode | Promise<ReactNode>,
): () => (request: Request) => Promise<Response> {
	return () => async (request) => {
		const html = await renderToReadableStream(await render(request), {
			signal: request.signal,
		});
		return new Response(html, {
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	};
}
