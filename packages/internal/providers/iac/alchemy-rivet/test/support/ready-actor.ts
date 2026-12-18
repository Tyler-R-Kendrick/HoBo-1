const withinSetupDeadline = async <T>(
	promise: PromiseLike<T>,
	deadline: number,
): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Rivet setup timed out")),
					Math.max(0, deadline - Date.now()),
				);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
};

import { isJsonObject } from "@hobo/core/json";

type Handle = {
	fetch: (path: string, options: RequestInit) => PromiseLike<Response>;
};
type ActorClient<T extends Handle> = {
	getOrCreate(key: string[]): { resolve(): PromiseLike<string> };
	getForId(actorId: string): T;
};
async function resolveId<T extends Handle>(
	client: ActorClient<T>,
	key: string[],
	deadline: number,
) {
	while (true) {
		try {
			return await withinSetupDeadline(
				client.getOrCreate(key).resolve(),
				deadline,
			);
		} catch (error) {
			if (
				!isJsonObject(error) ||
				error.group !== "depot" ||
				error.code !== "overloaded" ||
				Date.now() >= deadline
			)
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
	}
}
export async function readyStore<T extends Handle>(
	store: ActorClient<T>,
	key: string[],
) {
	const deadline = Date.now() + 30_000;
	const actorId = await resolveId(store, key, deadline);
	const handle = store.getForId(actorId);
	while (Date.now() < deadline) {
		try {
			const response = await withinSetupDeadline(
				handle.fetch("/health", {
					method: "GET",
					redirect: "error",
					signal: AbortSignal.timeout(1_000),
				}),
				deadline,
			);
			const body = await withinSetupDeadline(response.json(), deadline);
			if (response.status === 404 && body.error === "not-found") return actorId;
		} catch {
			void handle;
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	throw new Error(
		"Rivet actor was not ready within the bounded setup deadline",
	);
}

export async function readyWeb<T extends Handle>(combinedWeb: ActorClient<T>) {
	const deadline = Date.now() + 30_000;
	const webId = await resolveId(combinedWeb, ["tenant-a"], deadline);
	const web = combinedWeb.getForId(webId);
	let webReady = false;
	while (Date.now() < deadline) {
		try {
			const response = await withinSetupDeadline(
				web.fetch("/ready", {
					method: "GET",
					redirect: "error",
					headers: { authorization: "http-test" },
					signal: AbortSignal.timeout(1000),
				}),
				deadline,
			);
			if (response.status === 200 && (await response.text()) === "ready") {
				webReady = true;
				break;
			}
		} catch {
			webReady = false;
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	if (!webReady) throw new Error("Rivet HTTP actor did not become ready");
	return web;
}
