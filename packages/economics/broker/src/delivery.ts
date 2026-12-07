import type { JsonObject } from "@hobo/core/json";
import type { DeliveryTicket } from "./planes.js";

// public-contract: current broker.DeliverySubmitted body schema.
export const DELIVERY_SUBMITTED_SCHEMA =
	"hobo.broker.delivery-submitted/v1" as const;

export function deliverySubmittedBody(input: {
	readonly requestId: string;
	readonly brokerId: string;
	readonly ticket: DeliveryTicket;
}): JsonObject {
	const { ticket } = input;
	return {
		schema: DELIVERY_SUBMITTED_SCHEMA,
		requestId: input.requestId,
		brokerId: input.brokerId,
		reconcilerMode: ticket.reconcilerMode,
		...(ticket.publisher !== undefined
			? { publisher: ticket.publisher }
			: undefined),
		...(ticket.promotionId !== undefined
			? { promotionId: ticket.promotionId }
			: undefined),
		target: ticket.target,
	};
}
