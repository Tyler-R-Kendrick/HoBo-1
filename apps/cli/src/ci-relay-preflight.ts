import { HOBO_CI_COMPONENTS } from "@hobo/cd-core/compose";
import type { OwnerChannel } from "@hobo/ci";
import {
	RELAY_SETUP_WRITER_CLIENT_ID,
	RELAY_SETUP_WRITER_CLIENT_SECRET,
	relaySetupForm,
} from "@hobo/ci-gh-actions";
import { type CommandResult, loadBindleDefinition } from "@hobo/commands";
import {
	acceptRelaySetupValue,
	createInfisicalRelaySetupWriter,
	parseBitwardenBinding,
	parseBundledStoreCoordinates,
	RELAY_SETUP_ENTRIES,
	type RelayConfigGaps,
	relayConfigurationGaps,
} from "@hobo/relay/preflight";
import type { ParsedInfisicalBinding } from "@hobo/secrets-infisical";
import { capability } from "@hobo-labs/core";
import { z } from "zod";
import type { RelayPlacement } from "./ci-relay-yard.js";
import type { SecretStoreBindingStore } from "./ci-secret-store.js";
import { type JsonObject, parseJsonObject } from "./json.js";

type PreflightOwner = Pick<
	OwnerChannel,
	"askForm" | "privateCaptureAllowed" | "canConfirm" | "storeSettings"
>;
export interface RelayPreflight {
	readonly placement: RelayPlacement;
	readonly store: SecretStoreBindingStore | undefined;
	readonly text: string | undefined;
	readonly owner?: PreflightOwner | undefined;
	readonly fetch?: typeof fetch | undefined;
}

const Answer = z.object({
	action: z.literal("accept"),
	content: z.record(z.string(), z.string()),
});
function reject(
	code: string,
	message: string,
	gaps?: RelayConfigGaps,
): CommandResult {
	return {
		ok: false,
		status: "rejected",
		code,
		message,
		...(gaps
			? { data: { missing: [...gaps.missing], invalid: [...gaps.invalid] } }
			: undefined),
	};
}

function incomplete(gaps: RelayConfigGaps) {
	const details = [
		gaps.missing.length ? `Missing ${gaps.missing.join(", ")}` : "",
		gaps.invalid.length ? `Invalid ${gaps.invalid.join(", ")}` : "",
	].filter(Boolean);
	return reject(
		"HOBO_CI_RELAY_CONFIG_INCOMPLETE",
		details.join(". ") +
			". Complete the private HoBo owner setup for this project. Use hobo ci app create for a missing GitHub App. Run hobo can-deploy again before delivery.",
		gaps,
	);
}

const GapResponse = z.object({
	data: z.object({
		missing: z.array(z.string()),
		invalid: z.array(z.string()),
	}),
});

export function relaySetupRefusal(
	code: string,
	output: JsonObject | undefined,
	formAvailable: boolean,
) {
	const refused = { ok: false, status: "rejected", code };
	switch (code) {
		case "HOBO_CI_RELAY_CONFIG_INCOMPLETE": {
			const parsed = GapResponse.safeParse(output);
			const known = (names: readonly string[]) =>
				RELAY_SETUP_ENTRIES.filter((entry) => names.includes(entry.name)).map(
					(entry) => entry.name,
				);
			return {
				...refused,
				action: formAvailable
					? "complete-private-setup"
					: "secure-owner-form-required",
				message:
					"The relay configuration is incomplete. Complete setup through HoBo's private owner channel and recheck with hobo can-deploy.",
				...(parsed.success
					? {
							data: {
								missing: known(parsed.data.data.missing),
								invalid: known(parsed.data.data.invalid),
							},
						}
					: undefined),
			};
		}
		case "HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED":
			return {
				...refused,
				action: "reconcile-store-operation",
				message:
					"The configuration write is unverified. Check the selected store with hobo can-deploy before retrying.",
			};
		case "HOBO_CI_RELAY_PROJECTION_REQUIRED":
			return {
				...refused,
				action: "connect-projection",
				message:
					"Connect the Bitwarden projection host to the existing CI owner session.",
			};
		case "HOBO_CI_RELAY_PLACEMENT_INVALID":
			return {
				...refused,
				action: "check-placement",
				message:
					"Check the production origin and runtime projection in the relay Yard.",
			};
		case "HOBO_CI_SECRET_STORE_NOT_CONNECTED":
		case "HOBO_CI_SECRET_STORE_BINDING_INVALID":
		case "HOBO_CI_SECRET_STORE_SESSION_REQUIRED":
		case "HOBO_CI_RELAY_CONFIG_UNVERIFIED":
			return {
				...refused,
				action: "choose-secret-store",
				message:
					"Use choose_secret_store in the current CI session and verify read access to the bound relay folder.",
			};
		default:
			return undefined;
	}
}

async function complete(
	input: RelayPreflight,
	binding: ParsedInfisicalBinding,
	gaps: RelayConfigGaps,
	inspect: (proposed?: ReadonlyMap<string, string>) => Promise<RelayConfigGaps>,
): Promise<CommandResult | undefined> {
	const owner = input.owner;
	const settings = owner?.storeSettings;
	if (
		owner?.privateCaptureAllowed !== true ||
		!owner.askForm ||
		!owner.canConfirm?.() ||
		!settings?.runStoreWrite
	)
		return incomplete(gaps);
	const names = [...gaps.missing, ...gaps.invalid];
	const fields = RELAY_SETUP_ENTRIES.filter((entry) =>
		names.includes(entry.name),
	);
	if (fields.length !== names.length) return incomplete(gaps);
	settings.assertCurrent?.();
	const form = relaySetupForm(fields);
	const result = Answer.safeParse(
		await owner.askForm(parseJsonObject(JSON.stringify(form))),
	);
	if (!result.success) return incomplete(gaps);
	const content = result.data.content;
	const clientId = content[RELAY_SETUP_WRITER_CLIENT_ID]?.trim();
	const clientSecret = content[RELAY_SETUP_WRITER_CLIENT_SECRET];
	if (
		!clientId ||
		!clientSecret ||
		clientId.length > 256 ||
		clientSecret.length < 16 ||
		clientSecret.length > 512
	)
		return incomplete(gaps);
	const accepted = new Map<string, string>();
	for (const { name } of fields) {
		const value = acceptRelaySetupValue(name, content[name] ?? "");
		if (
			!value ||
			(name === "HOBO_CI_PUBLIC_URL" &&
				value !== input.placement.productionOrigin)
		)
			return incomplete(gaps);
		accepted.set(name, value);
	}
	const writer = createInfisicalRelaySetupWriter(
		binding,
		input.fetch ? { fetch: input.fetch } : {},
	);
	try {
		const rejected = await settings.runStoreWrite(async () => {
			settings.assertCurrent?.();
			if ((await input.store?.read()) !== input.text)
				throw new Error("Binding changed");
			const current = await inspect();
			if (
				current.missing.join() !== gaps.missing.join() ||
				current.invalid.join() !== gaps.invalid.join()
			)
				throw new Error("Configuration changed");
			const candidate = await inspect(accepted);
			if (candidate.missing.length || candidate.invalid.length)
				return candidate;
			settings.assertCurrent?.();
			try {
				await writer({ clientId, clientSecret }, accepted);
				settings.recordStoreChange?.();
			} catch (error) {
				settings.markUncertainWrite?.();
				throw error;
			}
			return undefined;
		});
		if (rejected) return incomplete(rejected);
	} catch {
		return reject(
			"HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED",
			"HoBo could not confirm the private configuration update. Recheck the selected store with hobo can-deploy before retrying.",
		);
	}
	settings.assertCurrent?.();
	const after = await inspect();
	if ((await input.store?.read()) !== input.text)
		throw new Error("Binding changed");
	return after.missing.length || after.invalid.length
		? incomplete(after)
		: undefined;
}

export async function relayPreflight(
	input: RelayPreflight,
): Promise<CommandResult | undefined> {
	const { placement, store, text } = input;
	const origin = placement.productionOrigin;
	if (
		!origin ||
		!placement.bindings.some(
			(row) =>
				row.selected && row.profile === capability.secretRef.runtimeProjection,
		) ||
		(placement.settings.has("HOBO_CI_CONFIG_SERVICE") &&
			placement.settings.get("HOBO_CI_CONFIG_SERVICE") !== "infisical")
	)
		return reject(
			"HOBO_CI_RELAY_PLACEMENT_INVALID",
			"Production requires a public origin and the runtime configuration binding. Remove any conflicting config service override.",
		);
	if (!text)
		return reject(
			"HOBO_CI_SECRET_STORE_NOT_CONNECTED",
			"Connect the relay binding through hobo ci secret-store connect in the owner's private session.",
		);
	try {
		const binding = parseBitwardenBinding(text);
		if (binding) {
			if (
				binding.environment !== "production" ||
				!placement.bindings.some(
					(row) =>
						row.selected &&
						row.profile === capability.secretRef.runtimeProjection &&
						row.productId === "bitwarden.secrets-manager/v1" &&
						row.connectivityId === "vercel.oidc-projection/v1",
				) ||
				binding.vercelProjectName !== placement.project ||
				placement.settings.has("HOBO_CI_CONFIG_SERVICE")
			)
				return reject(
					"HOBO_CI_RELAY_PLACEMENT_INVALID",
					"The Bitwarden projection requires the bound production project without a configuration override.",
				);
			if (
				!store?.readBitwardenRelay ||
				!store.pinBitwardenDeployment ||
				(await store.read()) !== text
			)
				return reject(
					"HOBO_CI_RELAY_PROJECTION_REQUIRED",
					"Connect the trusted Bitwarden projection host for this CI session before deployment.",
				);
			const gaps = relayConfigurationGaps(
				await store.readBitwardenRelay(),
				origin,
			);
			if ((await store.read()) !== text) throw Error("Binding changed");
			return gaps.missing.length || gaps.invalid.length
				? incomplete(gaps)
				: undefined;
		}
		const coordinates = parseBundledStoreCoordinates(text);
		const check = store?.inspectRelay;
		if (!coordinates || !check || (await store.read()) !== text)
			return reject(
				"HOBO_CI_RELAY_CONFIG_UNVERIFIED",
				"HoBo cannot verify the runtime folder. Use choose_secret_store for this project's CI session and authorize read access to the bound relay folder.",
			);
		const inspect = (proposed?: ReadonlyMap<string, string>) =>
			check(coordinates.binding, origin, proposed);
		const gaps = await inspect();
		if (!gaps.missing.length && !gaps.invalid.length) {
			if ((await store.read()) !== text) throw new Error("Binding changed");
			return;
		}
		return await complete(input, coordinates.binding, gaps, inspect);
	} catch {
		return reject(
			"HOBO_CI_RELAY_CONFIG_UNVERIFIED",
			"HoBo could not verify the bound runtime folder. Use choose_secret_store to reconnect the CI session and check read access before retrying.",
		);
	}
}

export async function checkRelayDeployment(
	cwd: string,
	ownerEntries: () =>
		| import("./owner-store-session.js").OwnerStoreEntries
		| undefined,
) {
	const definition = await loadBindleDefinition(cwd);
	if (definition?.name !== HOBO_CI_COMPONENTS.relay.bindle) return;
	const { loadRelayYard, loadRelayJoinedYards, resolveRelayPlacement } =
		await import("./ci-relay-yard.js");
	const {
		ownerSecretStoreBindingStore,
		readSecretStoreBindingText,
		SecretStoreBindingRefusal,
		parseOwnerStoreBinding,
	} = await import("./ci-secret-store.js");
	try {
		const yard = await loadRelayYard(cwd);
		if (!yard)
			return reject(
				"HOBO_CI_RELAY_PLACEMENT_INVALID",
				"The relay has no deployment Yard.",
			);
		const entries = ownerEntries();
		const store = entries ? ownerSecretStoreBindingStore(entries) : undefined;
		const text = await readSecretStoreBindingText(store);
		const binding =
			text === undefined ? undefined : parseBitwardenBinding(text);
		if (text !== undefined && !binding) parseOwnerStoreBinding(text);
		const placement = resolveRelayPlacement(
			yard,
			"production",
			await loadRelayJoinedYards(
				cwd,
				yard,
				binding ? "bitwardenRelayJunction" : undefined,
			),
		);
		return await relayPreflight({ placement, store, text });
	} catch (error) {
		if (error instanceof SecretStoreBindingRefusal)
			return reject(error.code, error.message);
		return reject(
			"HOBO_CI_RELAY_CONFIG_UNVERIFIED",
			"HoBo could not verify production placement and the owner's runtime binding.",
		);
	}
}
