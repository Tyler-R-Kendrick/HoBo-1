import { describe, expect, it } from "vitest";
import pact from "../contracts/observations.pact.json" with { type: "json" };
import {
	type ObservationWatcher,
	type SourceUpdate,
	type WatchEvent,
	watchObservation,
} from "../src/index.js";

function scriptedWatcher(
	events: Readonly<Record<string, readonly WatchEvent[]>>,
): ObservationWatcher {
	return {
		watchTool(server, _tool, _input, handler) {
			let live = true;
			const script = events[server] ?? [];
			void (async () => {
				for (const event of script) {
					await Promise.resolve();
					if (live) handler(event);
				}
			})();
			return () => {
				live = false;
			};
		},
	};
}

async function settle() {
	for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

describe("Claude app observation Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const { widget, server, events } = interaction.request.contents.content;
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			const updates: SourceUpdate[] = [];
			const stop = watchObservation(
				scriptedWatcher(events as Record<string, readonly WatchEvent[]>),
				widget,
				(update) => updates.push(update),
				server,
			);
			await settle();
			stop();
			expect(
				updates.map(({ status }) =>
					JSON.parse(
						JSON.stringify({
							server: status.server,
							state: status.state,
							reason: status.reason,
							storedAtMs: status.storedAtMs,
						}),
					),
				),
			).toEqual(answer.contents.content.states);
			expect(updates.every(({ status }) => status.widgetId === widget.id)).toBe(
				true,
			);
		});
});
