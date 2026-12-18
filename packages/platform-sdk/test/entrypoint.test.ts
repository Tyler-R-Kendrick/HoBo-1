import { readFileSync } from "node:fs";
import * as implementation from "@hobo/stations";
import * as published from "@hobo-labs/platform-sdk";
import {
	type ReleaseOperatorOptions,
	releaseOperator,
} from "@hobo-labs/platform-sdk/operators";
import { expect, it } from "vitest";
import * as api from "../index.js";
import { usePublishedRelease } from "./operator-consumer.js";

it("exposes the contracted entry point without duplicating its implementation", () => {
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/entrypoint.pact.json", import.meta.url),
			"utf8",
		),
	);
	const { package_name, symbol } = pact.interactions[0].response.body;
	expect(package_name).toBe("@hobo-labs/platform-sdk");
	expect(symbol).toBe("station");
	expect(api.station).toBeTypeOf("function");
	expect(api.station).toBe(implementation.station);
});

it("uses the authenticated operators subpath without exposing mutations through the root", async () => {
	expect(published).not.toHaveProperty("releaseOperator");
	const app = "checkout";
	const releaseId = `sha256:${"a".repeat(64)}`;
	const targetId = `sha256:${"b".repeat(64)}`;
	const operationId = `sha256:${"c".repeat(64)}`;
	const planId = `sha256:${"d".repeat(64)}`;
	const item = { app, releaseId, version: "1.1.1" };
	const paths: string[] = [];
	let denied = false;
	const authenticated: ReleaseOperatorOptions = {
		app,
		deadlineMs: Date.now() + 30000,
		signal: new AbortController().signal,
		async transport(path, init) {
			const headers = new Headers(init.headers);
			headers.set("authorization", "Bearer fixture-session");
			if (
				!headers.has("authorization") ||
				init.redirect !== "error" ||
				!init.signal
			)
				throw new Error("Authentication or cancellation missing");
			paths.push(`${init.method} ${path}`);
			if (path === "/v1/cd/releases?app=checkout&limit=1")
				return Response.json({ ok: true, value: { v: 1, items: [item] } });
			if (path === "/v1/cd/actions/propose") {
				const common = {
					v: 1,
					app,
					subjectId: releaseId,
					observedAt: 1234,
					evidenceRefs: [targetId],
				};
				if (denied)
					return Response.json(
						{
							...common,
							decision: "denied",
							reason: "CONFLICT",
							remediation:
								"Compare the current operation and its original request.",
						},
						{ status: 409 },
					);
				return Response.json(
					{
						...common,
						decision: "accepted",
						reason: "ACCEPTED",
						operationId,
						remediation: "Follow the durable operation to observe completion.",
					},
					{ status: 202 },
				);
			}
			if (path === `/v1/cd/operations/${operationId}`)
				return Response.json({
					ok: true,
					value: {
						v: 1,
						...item,
						planId,
						operationId,
						state: "accepted",
						stateVersion: 2,
					},
				});
			throw new Error("Unrecognized public operator route");
		},
	};
	expect(await usePublishedRelease(authenticated, targetId)).toBe("accepted");
	denied = true;
	expect(await usePublishedRelease(authenticated, targetId)).toEqual({
		denied: "CONFLICT",
		review: "Compare the current operation and its original request.",
	});
	expect(paths).toEqual([
		"GET /v1/cd/releases?app=checkout&limit=1",
		"POST /v1/cd/actions/propose",
		`GET /v1/cd/operations/${operationId}`,
		"GET /v1/cd/releases?app=checkout&limit=1",
		"POST /v1/cd/actions/propose",
	]);
	expect(() => {
		// @ts-expect-error
		releaseOperator({
			app,
			signal: authenticated.signal,
			deadlineMs: authenticated.deadlineMs,
		});
	}).toThrow(TypeError);
});
