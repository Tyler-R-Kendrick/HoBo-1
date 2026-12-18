import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	type AlchemySourceFence,
	captureAlchemySourceFence,
} from "@hobo/iac-alchemy/source-fence";
import {
	isRivetAsyncKvBinding,
	type RivetAsyncKvBinding,
} from "./rivet-kv-runtime.js";
import { rivetOwnData } from "./rivet-source-boundary.js";
import {
	bindRivetStandaloneSource,
	type RivetStandaloneSource,
	rivetStandaloneResource,
} from "./rivet-standalone.js";

export {
	createRivetAsyncKvClient,
	type RivetAsyncKvResult,
	type RivetAsyncKvTransport,
	type RivetAsyncKvTransportClaim,
} from "./rivet-kv-client.js";
export type { RivetAsyncKvOperation } from "./rivet-kv-protocol.js";
export {
	RIVET_ASYNC_KV_CAPABILITIES,
	RIVET_ASYNC_KV_LIMITS,
} from "./rivet-kv-protocol.js";
export type {
	RivetAsyncKvAuthorization,
	RivetAsyncKvBinding,
	RivetAsyncKvContext,
	RivetAsyncKvOptions,
} from "./rivet-kv-runtime.js";
export {
	createRivetAsyncKvActor,
	isRivetAsyncKvBinding,
} from "./rivet-kv-runtime.js";

export type RivetAsyncKvSource = RivetStandaloneSource<RivetAsyncKvBinding>;

export function bindRivetAsyncKvSource(
	input: RivetAsyncKvSource,
): RivetAsyncKvSource {
	const inputFence = rivetOwnData<AlchemySourceFence>(input, "sourceFence");
	const sourceFence = captureAlchemySourceFence(inputFence);
	if (!sourceFence)
		throw new AlchemyIacError(
			"RIVET_SOURCE_UNVERIFIED",
			"the key-value actor requires an immutable source and artifact fence",
		);
	return bindRivetStandaloneSource(
		input,
		(binding) =>
			isRivetAsyncKvBinding(binding) &&
			binding.semanticDigest === sourceFence.environmentDigest,
		"key-value actor",
	);
}

export function rivetAsyncKvResource(input: RivetAsyncKvSource) {
	const source = bindRivetAsyncKvSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetAsyncKvBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"key-value actor",
		"rivet-async-kv",
	);
}
