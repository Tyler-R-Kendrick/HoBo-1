import { createElement } from "react";
import { expect, it } from "vitest";
import contract from "../contracts/pacts/react-entrypoint.pact.json" with {
	type: "json",
};
import { reactEntrypoint } from "../src/index.js";

for (const { description, request, response } of contract.interactions) {
	it(description, async () => {
		const handle = reactEntrypoint(async (req) => {
			const name = new URL(req.url).searchParams.get("name");
			return createElement("p", null, "Hello " + name);
		})();
		const result = await handle(
			new Request(new URL(request.path, "https://app.test"), {
				method: request.method,
			}),
		);
		expect(result.status).toBe(response.status);
		expect(result.headers.get("content-type")).toBe(
			response.headers["content-type"],
		);
		expect(await result.text()).toBe(response.body);
	});
}

it("propagates loader errors to the app's HTTP boundary", async () => {
	const error = new Error("page loader failed");
	const handle = reactEntrypoint(() => Promise.reject(error))();
	await expect(handle(new Request("https://app.test"))).rejects.toBe(error);
});
