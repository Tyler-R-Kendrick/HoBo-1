import type { Credentials } from "@distilled.cloud/aws/Credentials";
import {
	type BoundaryBox,
	createBoundaryDeferred,
	observeBoundary,
	raceBoundary,
} from "@hobo/iac-alchemy/node-runtime-boundary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Layer from "effect/Layer";

export const AWS_RUNTIME_MAX_IN_FLIGHT = 32;
export const AWS_RUNTIME_DEADLINE_MS = 10_000;
const schedule = setTimeout;
const cancel = clearTimeout;
const freeze = Object.freeze;
const runCallback = Effect.runCallback;
const isSuccess = Exit.isSuccess;
const now = performance.now.bind(performance);

export function createAwsRuntimeBoundary<Operation extends string>(options: {
	readonly layer: Layer.Layer<Credentials | HttpClient.HttpClient>;
	readonly authorize: (operation: Operation, key: string) => boolean;
	readonly denied: () => Error;
	readonly capacity: () => Error;
	readonly unavailable: (operation: Operation) => Error;
}) {
	let inFlight = 0;
	const beforeReturn = (operation: Operation, key: string) => {
		if (!options.authorize(operation, key))
			throw options.unavailable(operation);
	};
	const run = async <T>(
		operation: Operation,
		key: string,
		effect: Effect.Effect<T, unknown, Credentials | HttpClient.HttpClient>,
	): Promise<BoundaryBox<T>> => {
		if (!options.authorize(operation, key)) throw options.denied();
		if (inFlight >= AWS_RUNTIME_MAX_IN_FLIGHT) throw options.capacity();
		inFlight++;
		const completion = createBoundaryDeferred<T>();
		const deadline = createBoundaryDeferred<T>();
		const pending = raceBoundary(completion.promise, deadline.promise);
		const expiresAt = now() + AWS_RUNTIME_DEADLINE_MS;
		let expired = false;
		let armed = false;
		let timer: ReturnType<typeof schedule>;
		try {
			timer = schedule(() => {
				expired = true;
				if (armed) deadline.reject(undefined);
			}, AWS_RUNTIME_DEADLINE_MS);
			armed = true;
		} catch {
			inFlight--;
			throw options.unavailable(operation);
		}
		const cancelTimer = () => {
			try {
				cancel(timer);
			} catch {}
		};
		if (expired || now() >= expiresAt) {
			inFlight--;
			cancelTimer();
			throw options.unavailable(operation);
		}
		try {
			runCallback(effect.pipe(Effect.provide(options.layer)), {
				onExit(exit) {
					inFlight--;
					if (isSuccess(exit)) completion.resolve(exit.value);
					else completion.reject(undefined);
				},
			});
		} catch {
			cancelTimer();
			observeBoundary(
				pending,
				() => {},
				() => {},
			);
			throw options.unavailable(operation);
		}
		try {
			const result = await pending;
			if (expired || now() >= expiresAt) throw options.unavailable(operation);
			beforeReturn(operation, key);
			return result;
		} catch {
			throw options.unavailable(operation);
		} finally {
			cancelTimer();
		}
	};
	return freeze({ run, beforeReturn });
}
