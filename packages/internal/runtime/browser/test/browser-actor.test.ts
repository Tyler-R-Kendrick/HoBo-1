import { expect, it } from "vitest";
import { browserActor, createBrowserEventStore } from "../src/index.js";

it("restores changes after a snapshot, rejecting stale writes without blocking later updates", async () => {
	const store = await createBrowserEventStore({
		partitionId: "actor-test",
		allowTransient: true,
	});
	const open = () =>
		browserActor<number>(store, "count:1", 0, (value) => {
			if (!Number.isSafeInteger(Number(value)) || value !== Number(value))
				throw new Error("Expected a number");
			return value;
		});
	try {
		const actor = open();
		const first = actor.update(0, (n) => n + 1);
		const stale = actor.update(0, (n) => n + 10);
		await expect(first).resolves.toEqual({ revision: 1, value: 1 });
		await expect(stale).rejects.toThrow("changed");
		for (let revision = 1; revision < 19; revision++)
			await actor.update(revision, (n) => n + 1);
		expect(await open().read()).toEqual({ revision: 19, value: 19 });
	} finally {
		store.close();
	}
});
