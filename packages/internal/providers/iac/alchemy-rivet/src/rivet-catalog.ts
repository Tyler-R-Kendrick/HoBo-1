import {
	type AlchemyPrimitiveMapper,
	type AlchemyPrimitiveSupport,
	describeAlchemyPrimitiveSupport,
} from "@hobo/iac-alchemy/bindle-contract";

const reportHasOwn = Object.hasOwn;
const reportCreate = Object.create;
const reportDefine = Object.defineProperty;
const reportFreeze = Object.freeze;

const RIVET_GAPS: Readonly<Record<string, string>> = Object.freeze({
	api: "No attested Rivet API source was supplied.",
	web: "No attested Rivet web source was supplied.",
	service: "No attested Rivet service source was supplied.",
	kv: "No verified Rivet key-value mapper was supplied; the standalone actor alone does not bind a scoped Bindle dependency. Use createRivetBindleKvMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet (workspace: @hobo/iac-alchemy-rivet).",
	bucket:
		"No verified Rivet bucket mapper was supplied. Use createRivetBindleBucketMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet (workspace: @hobo/iac-alchemy-rivet); blob events, presigned URLs and streaming remain unsupported.",
	queue:
		"No verified Rivet byte-and-attribute WIT queue mapper was supplied. Use createRivetDurableQueueMapper or createRivetHttpWitQueueMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet (workspace: @hobo/iac-alchemy-rivet).",
	topic:
		"No verified Rivet durable topic mapping was supplied. Use createRivetBindleMessagingMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/bindle-messaging-mapper (workspace: @hobo/iac-alchemy-rivet/bindle-messaging-mapper); DurableStream alone does not supply HoBo consumer-group leases, acknowledgements or dead letters.",
	secret:
		"HoBo secret creation, access and configuration bindings are not implemented for Rivet.",
	data: "No verified Rivet document mapper was supplied. Use createRivetDocumentMapper or createRivetHttpDocumentMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet; they support scoped reads and atomic writes, but not query or administration.",
	schedule:
		"No verified Rivet scheduler mapper was supplied. Use createRivetSchedulerMapper from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/scheduler-mapper or createRivetHttpSchedulerMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/http-scheduler-mapper; standalone clients require host binding.",
	project:
		"No Rivet namespace mapper was supplied. Use rivetNamespaceBindleMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/namespace; its project mapping is infrastructure-only and does not bind ownership or resource dependencies.",
	websocket:
		"No verified Rivet Bindle WebSocket mapper was supplied. Use createRivetWebSocketBindleMapper or createRivetWebSocketKvBindleMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet (workspace: @hobo/iac-alchemy-rivet); outbound connections require an endpoint verifier and session replay remains unsupported.",
	job: "No verified Rivet job mapper was supplied. Use createRivetJobMapper from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/job-mapper or createRivetHttpJobMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/http-job-mapper; job completion is not reported.",
	external:
		"Supply a verified external-connection mapper and createRivetExternalPoolMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/external-pool-mapper, or pass externalPool to createRivetBindleMessagingMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet/bindle-messaging-mapper. Native pool bindings require explicit financial coverage.",
	container:
		"Rivet Pool and Services are available, but HoBo container image, endpoint and lifecycle requirements are not bound.",
	"wasm-component":
		"HoBo WASI component execution and imported runtime ports are not mapped for Rivet.",
	flag: "HoBo feature-flag evaluation and mutation are not bound to Rivet.",
	auth: "HoBo identity verification and session operations are not bound to Rivet.",
	crypto:
		"HoBo cryptographic key lifecycle and operations are not bound to Rivet.",
	notify: "HoBo notification delivery is not bound to Rivet.",
	guardrail: "HoBo guardrail evaluation is not bound to Rivet.",
	ui: "No attested Rivet UI HTTP source was supplied; UI rendering and driving are not bound.",
	experiment: "HoBo experiment assignment and analysis are not bound to Rivet.",
	rollout: "HoBo rollout progression and rollback are not bound to Rivet.",
});

const hosting = reportFreeze({
	runtime: "rivet",
	requiresHost: true,
	builtInPricing: false,
	pricingWithoutModel: "unavailable",
	modelSource: "developer-supplied",
} as const);

export interface RivetPrimitiveSupport extends AlchemyPrimitiveSupport {
	readonly hosting: typeof hosting;
	readonly reason: string;
}

export function describeRivetPrimitiveSupport<
	Entrypoint,
	Requirements,
	Services,
>(
	catalog: readonly {
		readonly factory: string;
		readonly allowVerbs: readonly string[];
	}[],
	mappers: Readonly<
		Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>>
	>,
): RivetPrimitiveSupport[] {
	const support = describeAlchemyPrimitiveSupport(catalog, mappers);
	const report: RivetPrimitiveSupport[] = [];
	for (let index = 0; index < support.length; index++) {
		const row = support[index];
		if (row === undefined) throw new Error("support row is unavailable");
		let reason = "";
		if (row.status === "unsupported") {
			const gap = reportHasOwn(RIVET_GAPS, row.kind)
				? RIVET_GAPS[row.kind]
				: undefined;
			reason =
				gap ?? "No Rivet Bindle mapping is implemented for this primitive.";
		} else {
			if (row.unsupportedOperations.length > 0) {
				reason = "Unsupported operations: ";
				for (
					let position = 0;
					position < row.unsupportedOperations.length;
					position++
				) {
					const operation = row.unsupportedOperations[position];
					if (operation === undefined)
						throw new Error("support operation is unavailable");
					if (position > 0) reason += ", ";
					reason += operation;
				}
				reason += ".";
			}
			for (let position = 0; position < row.limitations.length; position++) {
				const limitation = row.limitations[position];
				if (limitation === undefined)
					throw new Error("support limitation is unavailable");
				if (reason.length > 0) reason += " ";
				reason += limitation;
			}
			if (reason.length === 0)
				reason =
					"The supplied mapper declares all catalog operations without additional limitations.";
		}
		const field: PropertyDescriptor = reportCreate(null);
		field.value = { ...row, reason, hosting };
		field.enumerable = true;
		field.configurable = true;
		field.writable = true;
		reportDefine(report, index, reportFreeze(field));
	}
	return report;
}
