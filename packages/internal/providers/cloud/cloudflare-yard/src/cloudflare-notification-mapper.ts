/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { Send, SendBinding, SendEmail } from "@alchemy.run/cloudflare/Email";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import {
	Worker,
	WorkerEnvironment,
} from "@alchemy.run/cloudflare/Workers/Worker";
import {
	AlchemyIacError,
	type AlchemyPrimitiveMapper,
	type BindleForAlchemy,
} from "@hobo/iac-alchemy";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy/adapter-support";
import * as Effect from "effect/Effect";
import {
	type CloudflareNotificationGrant,
	cloudflareNotificationBindingName,
	cloudflareNotificationGrant,
} from "./cloudflare-notification.js";

export function withCloudflareEmailNotification<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
	input: CloudflareNotificationGrant,
): BindleForAlchemy<Entrypoint, Requirements> {
	const grant = cloudflareNotificationGrant(input);
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"notify",
		"Notification",
		Object.freeze({
			provider: "cloudflare",
			option: "send-email",
			config: Object.freeze({ grant, runtime: "worker-js", retries: "none" }),
		}),
	);
}

export function cloudflareEmailNotificationMapper<
	Entrypoint,
	Requirements,
>(): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: [],
		bindingTypes: ["Cloudflare.Email.SendEmail"],
		operations: ["send"],
		annotations: ["cloudflare:send-email"],
		bindsEntrypoint: false,
		limitations: [
			"Email uses a Worker-only binding and requires a host-verified sender, recipient, and pricing coverage. Sends have no automatic retry; reconcile unknown outcomes before retrying.",
		],
		validate(input) {
			const annotation = input.declaration.annotations[0];
			const properties =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				Object.keys(input.dependencyDeclarations).length !== 0 ||
				input.declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "send-email" ||
				!properties ||
				Object.keys(properties).length !== 3 ||
				properties.runtime?.value !== "worker-js" ||
				properties.retries?.value !== "none"
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"email requires an explicit bounded Worker target",
				);
			cloudflareNotificationGrant(properties.grant?.value);
			cloudflareNotificationBindingName(input.declaration.name);
		},
		build: (input) =>
			Effect.gen(function* () {
				const annotation = input.declaration.annotations[0];
				if (annotation === undefined)
					throw new AlchemyIacError(
						"PRIMITIVE_UNSUPPORTED",
						"email configuration is unavailable",
					);
				const grant = cloudflareNotificationGrant(
					Object.getOwnPropertyDescriptor(annotation.config, "grant")?.value,
				);
				const descriptor = yield* SendEmail(
					cloudflareNotificationBindingName(input.declaration.name),
					{
						destinationAddress: grant.recipient,
						allowedSenderAddresses: [grant.sender],
					},
				);
				return {
					resources: [],
					boundDependencies: [],
					binding: {
						type: "Cloudflare.Email.SendEmail",
						bindingId: descriptor.name,
						descriptor,
						attach: (owner) => {
							if (owner.Type !== "Cloudflare.Worker")
								throw new AlchemyIacError(
									"MAPPING_INCOMPLETE",
									"email can only attach to a Cloudflare Worker",
								);
							return Send(descriptor).pipe(
								Effect.asVoid,
								Effect.provide(SendBinding),
								Effect.provideService(Worker.Self, owner as Worker),
								Effect.provideService(WorkerEnvironment, {}),
							) as Effect.Effect<void>;
						},
					},
				};
			}),
	};
	return Object.freeze(mapper);
}
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
