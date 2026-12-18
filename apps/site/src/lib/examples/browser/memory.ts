import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
import type { Inspectable } from "../../json-inspect.js";
import { parseTasks, type Task } from "./tasks.js";
export type Topic = "todo" | "agent";
export type RecordState = { revision: number; value: Task[] };

export function memory(base: string, kind: Topic = "todo") {
	let temporary = false;
	let current: RecordState = { revision: 0, value: [] };
	let pending = Promise.resolve();
	function request(tasks?: Task[]) {
		const transaction = () =>
			new Promise<RecordState>((resolve, reject) => {
				const worker = new Worker(base + "browser/state.js", {
					type: "module",
				});
				const timeout = setTimeout(
					() => finish(new Error("Storage timed out. Reopen the list.")),
					12000,
				);
				function finish(error: Error | null, result?: RecordState) {
					clearTimeout(timeout);
					worker.terminate();
					if (error || !result)
						reject(error ?? new Error("Storage unavailable."));
					else resolve(result);
				}
				worker.onerror = () =>
					finish(new Error("Could not open the local database."));
				worker.onmessage = ({ data }) =>
					finish(data.error ? new Error(data.error) : null, data.result);
				worker.postMessage({ kind, revision: current.revision, tasks });
			});
		return navigator.locks
			? navigator.locks.request("hobo-examples", transaction)
			: transaction();
	}
	async function open(persistent = true) {
		if (!persistent || placementBlocker("actor", await inspectDevice()))
			temporary = true;
		else {
			try {
				current = await request();
			} catch (error) {
				if (
					error instanceof Error &&
					/denied|not allowed|unavailable|securityerror/i.test(error.message)
				)
					temporary = true;
				else throw error;
			}
		}
		return current.value;
	}
	function save(input: Inspectable) {
		const operation = pending.then(async () => {
			const tasks = parseTasks(input);
			current = temporary
				? { revision: current.revision + 1, value: tasks }
				: await request(tasks);
		});
		pending = operation.catch(() => {});
		return operation;
	}
	return {
		open,
		save,
		get value() {
			return current.value;
		},
		get durable() {
			return !temporary;
		},
		get idle() {
			return pending;
		},
	};
}
