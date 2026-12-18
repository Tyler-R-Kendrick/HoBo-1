import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import {
	type CdCampRealizer,
	CdDeliveryFlow,
	type CdVerificationGate,
	UnsupportedDeliveryFlow,
} from "../../domain/cd/index.js";

export type CdCampRealizerService = Layer.Success<
	ReturnType<typeof CdCampRealizer.toLayer>
>;

export type CdVerificationGateService = Layer.Success<
	ReturnType<typeof CdVerificationGate.toLayer>
>;

export type CdDeliveryFlowService = Layer.Success<
	ReturnType<typeof CdDeliveryFlow.toLayer>
>;

export const DefaultFailClosedDeliveryFlowLayer: Layer.Layer<CdDeliveryFlowService> =
	CdDeliveryFlow.toLayer(
		Effect.succeed({
			publishRevision: ({ flowKind, flowTarget }) =>
				Effect.fail(new UnsupportedDeliveryFlow({ flowKind, flowTarget })),
			observePullRequest: ({ flowKind, flowTarget }) =>
				Effect.fail(new UnsupportedDeliveryFlow({ flowKind, flowTarget })),
			observeConvergence: ({ flowKind, flowTarget }) =>
				Effect.fail(new UnsupportedDeliveryFlow({ flowKind, flowTarget })),
			rollbackRevision: ({ flowKind, flowTarget }) =>
				Effect.fail(new UnsupportedDeliveryFlow({ flowKind, flowTarget })),
		}),
	);
