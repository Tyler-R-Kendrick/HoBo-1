import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { prebuiltResource } from "../src/prebuilt.js";

type Deployment = Resource<
	"Yard.Deployment",
	{ digest: string },
	{ uid: string; digest: string }
>;
const Deployment = Resource<Deployment>("Yard.Deployment");

function fixture() {
	let writes = 0;
	let live: { uid: string; digest: string } | undefined;
	const state = inMemoryState();
	const providers = Provider.succeed(Deployment, {
		reconcile: ({ news }) =>
			Effect.sync(() => {
				writes++;
				live = { uid: "service-id", digest: news.digest };
				return live;
			}),
		read: () => Effect.sync(() => live),
		delete: () => Effect.die("Unexpected removal"),
	});
	const open = (
		owner: string,
		digest: string,
		resourceTypes = [Deployment.Type],
		signal = new AbortController().signal,
	) =>
		prebuiltResource({
			name: "prebuilt-test",
			owner,
			mapped: Effect.gen(function* () {
				const app = yield* Deployment("app", { digest });
				return { primary: { app }, resources: [app], bindings: {} };
			}),
			physicalIdAttribute: "uid",
			resourceTypes,
			providers,
			state,
			signal,
		});
	return { open, writes: () => writes };
}

it("reads current resource attributes after reopening and rejects a different owner before writes", async () => {
	const { open, writes } = fixture();
	expect(await open("yard", "one").observe()).toBeUndefined();
	expect(await open("yard", "one").apply()).toBe("service-id");
	const result = await open("yard", "one").observe();
	expect(result?.saved).toMatchObject({
		physicalId: "service-id",
		owner: "yard",
	});
	expect(result?.resources[0]?.actual).toMatchObject({
		uid: "service-id",
		digest: "one",
	});
	await expect(open("another", "two").observe()).rejects.toThrow(
		/owner receipt/,
	);
	await expect(open("another", "two").apply()).rejects.toThrow(/owner receipt/);
	expect(writes()).toBe(1);
});

it("prevents undeclared and canceled writes", async () => {
	const { open, writes } = fixture();
	await expect(open("yard", "one", []).apply()).rejects.toThrow(
		/readable prebuilt/,
	);
	await expect(
		open("yard", "one", [Deployment.Type], AbortSignal.abort()).apply(),
	).rejects.toThrow();
	expect(writes()).toBe(0);
});
