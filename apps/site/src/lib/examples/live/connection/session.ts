import {
	isJsonArray,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import type { Options } from "../github/flow.js";
import { createGitHubSession } from "../github/index.js";
import { service } from "./providers.js";
import {
	appEntry,
	entry,
	type OwnerStore,
	type Project,
	personalStore,
} from "./store.js";
import { allowedServices, authorizedWorkload } from "./workload.js";

export function projectConnections(origin: string, send: typeof fetch) {
	let store: OwnerStore | undefined;
	let registration: string | undefined;
	let active:
		| { repo: string; project: Project; allowed: Set<string> }
		| undefined;
	const desktop = origin.startsWith("http://127.0.0.1:");
	const options: Options = {
		returnUrl: origin + "/HoBo/examples/",
		fetch: send,
	};
	if (desktop)
		options.remember = async (record) => {
			registration = record;
			if (store) {
				try {
					await remember(store, record);
				} catch {
					store = undefined;
					throw Error("Could not save the private App.");
				}
			}
		};
	const github = createGitHubSession(options);
	async function remember(target: OwnerStore, record: string) {
		if ((await target.names()).has(appEntry))
			throw Error("App already exists.");
		await target.write(appEntry, record);
		registration = undefined;
	}
	const json = (value: JsonObject) => Response.json(value);
	function clear() {
		store = undefined;
		active = undefined;
		registration = undefined;
	}
	async function unlock(body: JsonObject) {
		if (!desktop || store)
			throw Error("Unlock this store only on your own device.");
		const opened = personalStore(body, send);
		const found = (await opened.names()).has(appEntry);
		if (found) {
			if (github.registered())
				return Response.json(
					{
						error:
							"Disconnect this App before restoring a different connection.",
					},
					{ status: 409 },
				);
			await github.restore(
				await opened.resolve("owner://HOBO_EXAMPLES_GITHUB_APP"),
			);
		} else if (registration) await remember(opened, registration);
		store = opened;
		return json({ restored: found });
	}
	async function verify() {
		const scope = active;
		if (!store || !scope) throw Error("Choose a connected project.");
		const verified = await github.project(scope.repo);
		if (
			verified.repositoryId !== scope.project.repositoryId ||
			verified.installationId !== scope.project.installationId ||
			verified.appId !== scope.project.appId ||
			verified.ownerId !== scope.project.ownerId
		) {
			active = undefined;
			throw Error("Repository access changed.");
		}
		return { store, scope };
	}
	async function handle(action: string, body: JsonObject) {
		if (action === "unlock") return unlock(body);
		if (action === "status")
			return json({ unlocked: !!store, repo: active?.repo ?? "" });
		if (action === "select") {
			active = undefined;
			const repo = body.repo;
			if (!store || !isJsonString(repo))
				throw Error("Connect GitHub and unlock your store.");
			const project = await github.project(repo);
			const names = await store.names();
			const allowed = await allowedServices(store, project, names);
			const enabled = [...allowed];
			const targets = entry(project, "targets");
			const saved = names.has(targets)
				? parseJsonTree(await store.resolve(`owner://${targets}`))
				: [];
			active = { repo, project, allowed };
			return json({ enabled, targets: clouds(saved) });
		}
		const { scope, store: owner } = await verify();
		if (action === "targets") {
			const values = clouds(body.targets);
			await owner.write(
				entry(scope.project, "targets"),
				JSON.stringify(values),
			);
			return json({ targets: values });
		}
		const id = body.provider;
		if (!isJsonString(id) || !service(id)) throw Error("Choose a provider.");
		const allowed = await allowedServices(
			owner,
			scope.project,
			await owner.names(),
		);
		if (action === "save") {
			const value = body.value;
			if (!isJsonString(value) || !/^[!-~]{1,1024}$/u.test(value))
				throw Error("Enter a provider key.");
			await owner.write(entry(scope.project, id), value);
			allowed.add(id);
		} else if (action === "disable") {
			allowed.delete(id);
		} else throw Error("Unknown connection.");
		await owner.write(
			entry(scope.project, "enabled"),
			JSON.stringify([...allowed]),
		);
		scope.allowed = allowed;
		return json({ enabled: Array.from(allowed) });
	}
	async function authorize(body: JsonObject) {
		if (body.saved === undefined) return body;
		const { scope, store: owner } = await verify();
		if (body.repo !== scope.repo) throw Error("Select your active project.");
		return authorizedWorkload(owner, scope.project, body, scope.allowed);
	}
	return { github, clear, handle, authorize };
}
function clouds(value: JsonObject[string] | undefined) {
	if (!isJsonArray(value)) return [];
	return ["cloudflare", "netlify"].filter((id) => value.includes(id));
}
