import type { EventEnvelope } from "@hobo/core";
import type { PipelineRecord } from "../_generated/cd_pb.js";
import { AutoPromotion } from "../_generated/cd_pb.js";
import type { AutoPromotionHold } from "../ports.js";
import { isJsonString } from "../windows/journal.js";
import { effectiveSlotNode } from "./origin-slots.js";

type Pending = {
	key: string;
	hold: AutoPromotionHold;
	pin: boolean;
	camps: Set<string>;
};
function keyOf(pipeline: string, node: string, slot: string) {
	return [pipeline, node, slot].join("|");
}

export function manualHolds() {
	const committed = new Map<string, AutoPromotionHold>();
	const pending = new Map<string, Pending>();
	const effective = () => {
		const result = new Map(committed);
		for (const entry of pending.values())
			if (entry.pin) result.set(entry.key, entry.hold);
		return result;
	};
	return {
		begin(
			id: string,
			scope: AutoPromotionHold,
			camps: readonly string[],
			meta: EventEnvelope["meta"],
		) {
			const action = meta?.promotionAction;
			const slot = meta?.promotionSlot;
			if (action === "manual") return true;
			if ((action !== "pin" && action !== "resume") || !isJsonString(slot))
				return false;
			const key = keyOf(scope.pipeline, scope.node, slot);
			pending.set(id, {
				key,
				hold: slot ? { ...scope, slot } : scope,
				pin: action === "pin",
				camps: new Set(camps),
			});
			return true;
		},
		finish(id: string, success: boolean, camps: readonly string[] = []) {
			const entry = pending.get(id);
			if (!entry) return;
			if (success) {
				for (const camp of camps) entry.camps.delete(camp);
				if (entry.camps.size > 0) return;
				if (entry.pin) committed.set(entry.key, entry.hold);
				else committed.delete(entry.key);
			}
			pending.delete(id);
		},
		apply(pipeline: PipelineRecord) {
			const disabled = (hold: AutoPromotionHold) => {
				if (hold.pipeline !== pipeline.name) return false;
				const node = pipeline.nodes.find((n) => n.name === hold.node);
				if (!node) return true;
				const slot = node.originSlots.find((s) => s.name === hold.slot);
				if (hold.slot ? !slot : node.originSlots.length > 0) return true;
				const mode = slot
					? effectiveSlotNode(node, slot).autoPromotion
					: node.autoPromotion;
				return (
					mode === AutoPromotion.DISABLED || mode === AutoPromotion.UNSPECIFIED
				);
			};
			for (const [id, entry] of pending)
				if (disabled(entry.hold)) pending.delete(id);
			for (const [key, hold] of committed)
				if (disabled(hold)) committed.delete(key);
		},
		list() {
			return [...effective().values()];
		},
		blocked(pipeline: string, node: string, slot = "") {
			const key = keyOf(pipeline, node, slot);
			if (committed.has(key)) return true;
			for (const entry of pending.values())
				if (entry.key === key && entry.pin) return true;
			return false;
		},
	};
}
