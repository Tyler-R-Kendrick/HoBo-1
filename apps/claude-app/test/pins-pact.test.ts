import { describe, expect, it } from "vitest";
import pact from "../contracts/pins.pact.json" with { type: "json" };
import {
	listPins,
	type PinStore,
	pinDashboard,
	removePin,
	savePin,
} from "../src/index.js";

type Content =
	(typeof pact.interactions)[number]["request"]["contents"]["content"];

function recordingStore(docs: readonly unknown[] = []) {
	const calls: { path: string; record?: unknown; deleted?: boolean }[] = [];
	const store: PinStore = {
		collection: (path) => ({
			get: async () => {
				calls.push({ path });
				return { docs: docs.map((doc) => ({ data: () => doc })) };
			},
		}),
		doc: (path) => ({
			set: async (record) => {
				calls.push({ path, record });
			},
			delete: async () => {
				calls.push({ path, deleted: true });
			},
		}),
	};
	return { store, calls };
}

async function run(content: Content) {
	if ("docs" in content) {
		const { store, calls } = recordingStore(content.docs);
		const pins = await listPins(store, content.userId);
		return { path: calls[0]?.path, ids: pins.map((pin) => pin.id) };
	}
	const { store, calls } = recordingStore();
	if ("program" in content)
		await savePin(
			store,
			content.userId,
			pinDashboard(
				content.title,
				content.request,
				content.program,
				content.pinnedAtMs,
			),
		);
	else await removePin(store, content.userId, content.id);
	return calls[0];
}

describe("Claude app pinned dashboards Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			expect(await run(interaction.request.contents.content)).toEqual(
				answer.contents.content,
			);
		});
});
