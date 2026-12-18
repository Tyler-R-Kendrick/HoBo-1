import {
	claimablePublicResourceId,
	createClaimableResourceResolver,
	type ResolveOutcome,
	type ResolveRequest,
} from "@hobo/core";
import { isJsonString } from "@hobo/core/json-value";
import type { ParsedSecretRef, SecretRef, SecretValue } from "./secret-ref.js";

type Composition = Parameters<typeof createClaimableResourceResolver>[0];
export type ClaimableConfig = Pick<
	Composition,
	"scope" | "repository" | "journal" | "clock" | "retire"
>;
export function claimableProvider<Input extends { idempotencyKey: string }>(
	config: ClaimableConfig,
	{
		providerId,
		productId,
		parseSecretRef,
		input,
		resolveSecret,
		provision,
		observe,
		providerIdempotentCreate,
	}: {
		providerId: string;
		productId: string;
		parseSecretRef: (ref: string) => ParsedSecretRef;
		input: (request: ResolveRequest) => Promise<Input>;
		resolveSecret: (ref: SecretRef) => Promise<SecretValue>;
		provision: (
			request: ResolveRequest,
			resource: Input,
		) => Promise<ResolveOutcome>;
		observe: (
			request: ResolveRequest,
			initial: ResolveOutcome,
			resource: Input,
			native: string,
		) => Promise<ResolveOutcome>;
		providerIdempotentCreate?: true;
	},
) {
	async function privateCall<T>(work: () => Promise<T>): Promise<T> {
		try {
			return await work();
		} catch {
			throw new Error(
				`${providerId} claimable provider outcome is unconfirmed; native capability details are private`,
			);
		}
	}
	async function nativeId(
		initial: ResolveOutcome,
		operationKey: string,
	): Promise<string> {
		const ref = initial.outputs.nativeIdentityRef;
		if (!isJsonString(ref))
			throw new Error("anonymous resource lacks native identity custody");
		const native = (await resolveSecret(parseSecretRef(ref).ref)).expose();
		if (
			(await claimablePublicResourceId(native, operationKey)) !==
			initial.physicalId
		)
			throw new Error("anonymous native identity custody changed");
		return native;
	}
	const retire = config.retire;

	return createClaimableResourceResolver({
		...config,
		...(retire
			? {
					retire: (request, initial, context) =>
						privateCall(() => retire(request, initial, context)),
				}
			: undefined),
		async bindingFingerprint(request) {
			const resource = await input(request);
			return claimablePublicResourceId(
				"operation-binding",
				resource.idempotencyKey,
			);
		},
		providerId,
		productId,
		...(providerIdempotentCreate ? { providerIdempotentCreate } : undefined),
		async validate(request) {
			await input(request);
		},
		async provision(request) {
			return privateCall(async () => provision(request, await input(request)));
		},
		async observe(request, initial) {
			return privateCall(async () => {
				const resource = await input(request);
				return observe(
					request,
					initial,
					resource,
					await nativeId(initial, resource.idempotencyKey),
				);
			});
		},
	});
}
