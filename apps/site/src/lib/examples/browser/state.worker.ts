import { installWasmSqlite } from "@hobo/data-wasm-sqlite";
import { browserActor, createBrowserEventStore } from "@hobo/runtime-browser";
import { parseTasks, type Task } from "./tasks.js";

type TaskCommand = { kind: "todo" | "agent"; revision: number; tasks?: Task[] };
type TaskReadModel = { revision: number; value: Task[] };
self.onmessage = async ({ data }: MessageEvent<TaskCommand>) => {
	try {
		await installWasmSqlite({ opfs: { name: "hobo-examples", capacity: 6 } });
		const store = await createBrowserEventStore({ partitionId: "examples" });
		try {
			const actor = browserActor(
				store,
				data.kind === "agent" ? "demo:agent" : "demo:tasks",
				[],
				parseTasks,
			);
			const result: TaskReadModel =
				data.tasks === undefined
					? await actor.read()
					: await actor.update(data.revision, () => parseTasks(data.tasks));
			self.postMessage({ result });
		} finally {
			store.close();
		}
	} catch (e) {
		self.postMessage({
			error: e instanceof Error ? e.message : "Storage failed.",
		});
	}
};
