import { createHash } from "node:crypto";
import type { ResourceMutationJournal } from "@hobo/core";
import { isJsonArray, isJsonObject } from "@hobo/core/json-value";
import { type ApiOptions, record, releaseApi } from "./release-api.js";
import {
	conflict,
	encodedPath,
	identifier,
	type NetlifyReleaseFile,
	ReleaseError,
	type ReleaseFailure,
	snapshotFiles,
	verifyServed,
} from "./release-files.js";

type Files = ReadonlyMap<string, Uint8Array>;

type Deployment = Readonly<{
	operationId: string;
	expectedDeployId: string | null;
	files: Files;
}>;

type Retained = Deployment & Readonly<{ deployId: string }>;

export type NetlifyReleaseMutation = Readonly<{
	action: "stage" | "publish" | "restore";
	operationId: string;
	accountId: string;
	siteId: string;
	alias: string;
	expectedDeployId: string | null;
	deployId?: string;
	files: readonly NetlifyReleaseFile[];
}>;

export type NetlifyReleaseOptions = ApiOptions &
	Readonly<{
		mutationJournal: ResourceMutationJournal;
		authorize: (mutation: NetlifyReleaseMutation) => Promise<boolean>;
	}>;

export type NetlifyReleaseResult =
	| Readonly<{ status: ReleaseFailure }>
	| Readonly<{ status: "inspected"; currentDeployId: string | null }>
	| Readonly<{ status: "pending"; deployId: string }>
	| Readonly<{
			status: "staged" | "published" | "restored" | "observed";
			deployId: string;
			files: readonly NetlifyReleaseFile[];
	  }>;

async function attempt(
	operation: () => Promise<NetlifyReleaseResult>,
): Promise<NetlifyReleaseResult> {
	try {
		return await operation();
	} catch (cause) {
		return { status: cause instanceof ReleaseError ? cause.status : "unknown" };
	}
}

type Api = Awaited<ReturnType<typeof releaseApi>>;
type Assets = ReturnType<typeof snapshotFiles>;

async function verify(
	api: Api,
	options: ApiOptions,
	deployId: string,
	assets: Assets,
	origin: string,
) {
	const entries = await api.send("GET", `/deploys/${deployId}/files`);
	assets.verifyInventory(entries, deployId);
	await verifyServed(options.fetchImpl, origin, assets.evidence);
}

async function findDraft(api: Api, title: string) {
	const matches: string[] = [];
	for (let page = 1; page <= 25; page++) {
		const list = await api.send(
			"GET",
			`${api.site}/deploys?page=${page}&per_page=100`,
		);
		if (!isJsonArray(list)) throw new ReleaseError("unknown");
		for (const item of list) {
			if (!isJsonObject(item)) throw new ReleaseError("unknown");
			if (item.title === title) matches.push(api.scoped(item));
		}
		if (list.length < 100) {
			if (matches.length !== 1 || !matches[0])
				throw new ReleaseError("unknown");
			return matches[0];
		}
	}
	throw new ReleaseError("unknown");
}

function intent(
	options: NetlifyReleaseOptions,
	action: NetlifyReleaseMutation["action"],
	input: Deployment,
	assets: Assets,
	deployId?: string,
) {
	const request: NetlifyReleaseMutation = Object.freeze({
		action,
		operationId: input.operationId,
		accountId: options.accountId,
		siteId: options.siteId,
		alias: options.alias,
		expectedDeployId: input.expectedDeployId,
		...(deployId ? { deployId } : undefined),
		files: assets.evidence,
	});
	const journal = options.mutationJournal;
	if (
		!input.operationId ||
		input.operationId.length > 128 ||
		journal.persistence !== "durable-cas"
	)
		throw new ReleaseError("denied");
	const mutationId = JSON.stringify([
		"netlify",
		options.accountId,
		options.siteId,
		input.operationId,
	]);
	const digest = createHash("sha256")
		.update(JSON.stringify(request))
		.digest("hex");
	const requestDigest = `sha256:${digest}`;
	async function authorize() {
		if (!(await options.authorize(request))) throw new ReleaseError("denied");
	}
	return {
		title: `hobo:${digest}`,
		authorize,
		async requireClaim() {
			await authorize();
			const prior = await journal.inspect?.({ mutationId, requestDigest });
			if (!prior || prior.status === "missing")
				throw new ReleaseError("denied");
		},
		async claim() {
			await authorize();
			return (
				(await journal.claim({ mutationId, requestDigest })).status ===
				"claimed"
			);
		},
		async uncertain() {
			await journal.uncertain(mutationId, requestDigest);
		},
		async acknowledge() {
			await journal.acknowledge(mutationId, requestDigest);
		},
	};
}

export function createNetlifyReleaseClient(config: NetlifyReleaseOptions) {
	const options = Object.freeze({ ...config });
	async function observed(api: Api, id: string, assets: Assets) {
		await api.assertCurrent(id);
		await verify(api, options, id, assets, options.alias);
		await api.assertCurrent(id);
	}
	async function stage(
		input: Deployment,
		observe: boolean,
	): Promise<NetlifyReleaseResult> {
		const assets = snapshotFiles(input.files);
		const action = intent(options, "stage", input, assets);
		if (observe) await action.requireClaim();
		const api = await releaseApi(options);
		const site = await api.inspect();
		if (site.currentDeployId !== input.expectedDeployId) conflict();
		let id: string;
		if (!observe && (await action.claim())) {
			await api.assertCurrent(input.expectedDeployId);
			try {
				const draft = record(
					await api.send(
						"POST",
						`${api.site}/deploys?title=${encodeURIComponent(action.title)}`,
						JSON.stringify({ files: assets.manifest, draft: true }),
					),
				);
				id = api.scoped(draft);
			} catch (error) {
				await action.uncertain();
				if (error instanceof ReleaseError && error.status !== "unknown")
					throw error;
				id = await findDraft(api, action.title);
			}
		} else {
			id = await findDraft(api, action.title);
		}
		let deploy = await api.retained(id);
		if (deploy.title !== action.title || deploy.draft !== true) conflict();
		if (!observe && deploy.state === "uploading") {
			const missing = assets.missing(deploy.required);
			for (const asset of missing) {
				await action.authorize();
				await api.assertCurrent(input.expectedDeployId);
				await api.send(
					"PUT",
					`/deploys/${id}/files/${encodedPath(asset.path)}`,
					asset.body,
				);
			}
			deploy = await api.retained(id);
		}
		if (deploy.title !== action.title || deploy.draft !== true) conflict();
		if (deploy.state !== "ready") return { status: "pending", deployId: id };
		const draftOrigin = `https://${id}--${site.name}.netlify.app`;
		if (deploy.deploy_ssl_url !== draftOrigin) conflict();
		await verify(api, options, id, assets, draftOrigin);
		await api.assertCurrent(input.expectedDeployId);
		await action.acknowledge();
		return {
			status: observe ? "observed" : "staged",
			deployId: id,
			files: assets.evidence,
		};
	}
	async function move(
		input: Retained,
		operation: "publish" | "restore",
	): Promise<NetlifyReleaseResult> {
		const assets = snapshotFiles(input.files);
		const id = identifier(input.deployId);
		const action = intent(options, operation, input, assets, id);
		const api = await releaseApi(options);
		const before = await api.inspect();
		if (
			before.currentDeployId !== id &&
			before.currentDeployId !== input.expectedDeployId
		)
			conflict();
		const deploy = await api.retained(id);
		if (deploy.state !== "ready") throw new ReleaseError("unavailable");
		if (before.currentDeployId === id) {
			await action.claim();
		} else {
			if (deploy.draft !== (operation === "publish")) conflict();
			const origin = `https://${id}--${before.name}.netlify.app`;
			if (deploy.deploy_ssl_url !== origin) conflict();
			await verify(api, options, id, assets, origin);
			if (await action.claim()) {
				await api.assertCurrent(input.expectedDeployId);
				try {
					const receipt = record(
						await api.send("POST", `${api.site}/deploys/${id}/restore`),
					);
					api.scoped(receipt, id);
				} catch (error) {
					await action.uncertain();
					if (error instanceof ReleaseError && error.status !== "unknown")
						throw error;
				}
			}
		}
		const current = (await api.inspect()).currentDeployId;
		if (current !== id) {
			if (current !== input.expectedDeployId) conflict();
			throw new ReleaseError("unknown");
		}
		await verify(api, options, id, assets, options.alias);
		await api.assertCurrent(id);
		await action.acknowledge();
		return {
			status: operation === "publish" ? "published" : "restored",
			deployId: id,
			files: assets.evidence,
		};
	}
	return {
		inspect: () =>
			attempt(async () => ({
				status: "inspected",
				currentDeployId: (await (await releaseApi(options)).inspect())
					.currentDeployId,
			})),
		stage: (input: Deployment) => attempt(() => stage({ ...input }, false)),
		observeDraft: (input: Deployment) =>
			attempt(() => stage({ ...input }, true)),
		observe: (deployId: string, files: Files) =>
			attempt(async () => {
				const id = identifier(deployId);
				const assets = snapshotFiles(files);
				await observed(await releaseApi(options), id, assets);
				return { status: "observed", deployId: id, files: assets.evidence };
			}),
		publish: (input: Retained) => attempt(() => move({ ...input }, "publish")),
		restore: (input: Retained) => attempt(() => move({ ...input }, "restore")),
	};
}
