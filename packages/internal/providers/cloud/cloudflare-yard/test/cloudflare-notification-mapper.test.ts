/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import {
	cloudflareEmailNotificationMapper,
	withCloudflareEmailNotification,
} from "../src/cloudflare-notification-mapper.js";
import type { CloudflareBindleEntrypoint } from "../src/cloudflare-runtime.js";

it("maps a notification to Alchemy SendEmail and attaches it using SendBinding", async () => {
	const entrypoint = () => "ok";
	const bindle = {
		name: "app",
		requirements: {},
		resources: {
			mail: {
				kind: "notify",
				name: "mail",
				stableId: "notify:mail",
				declaredAllow: ["send"],
				dependsOn: [],
				annotations: [],
			},
			web: {
				kind: "web",
				name: "web",
				stableId: "web:web",
				declaredAllow: [],
				dependsOn: ["notify"],
				annotations: [],
			},
		},
		edges: [{ from: "web", to: "mail" }],
		entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
	};
	const grant = {
		sender: "sender@example.com",
		recipient: "recipient@example.com",
		defaultSubject: "Notice",
		grantEpoch: `sha256:${"a".repeat(64)}`,
		resourceEpoch: `sha256:${"b".repeat(64)}`,
	};
	const selected = withCloudflareEmailNotification(
		bindle,
		{ mail: true },
		grant,
	);
	const registry = {
		notify: cloudflareEmailNotificationMapper(),
		web: {
			resourceTypes: ["Cloudflare.Worker"],
			operations: [],
			annotations: [],
			bindsEntrypoint: true,
			build: (input: {
				entrypoint: typeof entrypoint;
				bindingDependencies: Record<string, { type: string }>;
			}) =>
				Effect.gen(function* () {
					expect(input.bindingDependencies.mail?.type).toBe(
						"Cloudflare.Email.SendEmail",
					);
					const primary = yield* Worker("web", { main: "app.ts" });
					return {
						primary,
						resources: [primary],
						boundDependencies: ["mail"],
						boundEntrypoint: input.entrypoint,
					};
				}),
		},
	};
	const stack = {
		name: "App",
		stage: "test",
		resources: {},
		bindings: {},
		actions: {},
	};
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy<typeof entrypoint, Record<string, never>, never>(
			selected,
			registry as never,
			{
				assessRequirements: () => ({ status: "supported" }),
			},
		).pipe(Effect.provideService(StackContext, stack)),
	);
	expect(Object.keys(stack.resources)).toEqual(["web"]);
	expect(mapped.bindings.mail?.descriptor).toMatchObject({
		kind: "Cloudflare.Email.SendEmail",
		name: "HOBO_NOTIFY_mail",
		destinationAddress: grant.recipient,
		allowedSenderAddresses: [grant.sender],
	});
	expect(stack.bindings).toMatchObject({
		web: [
			{
				sid: "HOBO_NOTIFY_mail",
				data: {
					bindings: [
						{
							type: "send_email",
							name: "HOBO_NOTIFY_mail",
							destinationAddress: grant.recipient,
							allowedSenderAddresses: [grant.sender],
						},
					],
				},
			},
		],
	});
});
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

it("maps an application module through the standard Cloudflare Worker mapper", async () => {
	const { fileURLToPath } = await import("node:url");
	const { cloudflareBindleMappers } = await import("../src/cloudflare.js");
	const { application } = await import(
		"./fixtures/cloudflare-notification-app.js"
	);
	const path = fileURLToPath(
		new URL("./fixtures/cloudflare-notification-app.ts", import.meta.url),
	);
	const mappers = cloudflareBindleMappers({
		workerModules: { web: path },
		sourceFence: {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:source",
			verify: () => true,
		},
	});
	const stack = {
		name: "App",
		stage: "test",
		resources: {},
		bindings: {},
		actions: {},
	};
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy<
			CloudflareBindleEntrypoint,
			Record<string, never>,
			never
		>(application, mappers as never, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.provideService(StackContext, stack)),
	);
	expect(mapped.primary.web?.Type).toBe("Cloudflare.Worker");
	expect(mapped.bindings.mail?.type).toBe("Cloudflare.Email.SendEmail");
	expect(stack.bindings).toMatchObject({
		web: [
			{
				sid: "HOBO_NOTIFY_mail",
				data: { bindings: [{ type: "send_email", name: "HOBO_NOTIFY_mail" }] },
			},
		],
	});
});
