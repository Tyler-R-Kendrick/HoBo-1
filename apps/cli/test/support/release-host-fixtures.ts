import { createHash } from "node:crypto";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { type HttpTransport, stableDigest } from "@hobo-labs/core";
import { z } from "zod";
import type { HostedBinding } from "../../src/cd-release-host-adapters.js";
import { parseJsonValue } from "../../src/json.js";

const hash = (input: string) => sha256Digest(Buffer.from(input));
const script = "checkout";
const account = "123456789012",
	region = "us-east-1";
const role = `arn:aws:iam::${account}:role/hosting`;
const arn = `arn:aws:lambda:${region}:${account}:function:shop`;
const owner = hash("owner");
const credentialRef = "owner://RELEASE";
const site = "https://checkout.netlify.app";
const cloudId = (n: number) =>
	`00000000-1111-2222-3333-${String(n).padStart(12, "0")}`;
const worker = {
	accountId: "a".repeat(32),
	scriptName: script,
	versionId: cloudId(1),
	moduleDigest: hash("previous"),
	bindingsDigest: stableDigest([]),
	etag: "before",
};
const candidate = {
	...worker,
	versionId: cloudId(2),
	moduleDigest: hash("candidate"),
	etag: "after",
};
export const imageHash = hash("image");
const image = `${account}.dkr.ecr.${region}.amazonaws.com/shop@${imageHash}`;
const previousImage = `registry.example/shop@${hash("old")}`;
export const zip = Buffer.from([80, 75, 3, 4, 0, 255, 7, 9]);
export const html = Buffer.from([0, 1, 255, 0, 3]);
const change = {
	campId: "west",
	server: "https://a.example",
	clusterUid: "cluster-a",
	namespace: "shop",
	name: "web",
	uid: "deployment-a",
	container: "app",
	resourceVersion: "10",
	previousImage,
	image,
};
type Route = "netlify" | "vercel" | "cloudflare" | "zip" | "image" | "cluster";
const shared = { memberKey: "frontend", credentialRef };
const base = { app: "shop", campId: "west", environment: "production" };
export function selection(route: Route): HostedBinding {
	switch (route) {
		case "netlify":
			return {
				...shared,
				provider: "netlify",
				target: {
					...base,
					provider: "netlify",
					account: "north",
					project: "store",
					resourceId: site,
				},
				alias: site,
				deployId: "preview",
			};
		case "vercel":
			return {
				...shared,
				provider: "vercel",
				target: {
					...base,
					provider: "vercel",
					account: "team_owned",
					project: "prj_owned",
					resourceId: "shop.example",
				},
				domains: ["shop.example"],
			};
		case "cloudflare":
			return {
				...shared,
				provider: "cloudflare",
				target: {
					...base,
					provider: "cloudflare",
					account: worker.accountId,
					project: script,
					resourceId: script,
				},
				previous: worker,
				candidate,
			};
		case "cluster":
			return {
				memberKey: shared.memberKey,
				provider: "kubernetes",
				target: {
					...base,
					provider: "kubernetes",
					account: change.clusterUid,
					project: change.namespace,
					resourceId: change.uid,
				},
				change,
			};
		default:
			return {
				memberKey: shared.memberKey,
				provider: "aws-lambda",
				target: {
					...base,
					provider: "aws-lambda",
					account,
					project: region,
					resourceId: "shop",
				},
				function: {
					account,
					region,
					name: "shop",
					alias: "live",
					ownershipRef: owner,
					credentialRef,
					executionRoleArn: role,
					architecture: "arm64",
					memoryMb: 512,
					timeoutSeconds: 30,
					reservedConcurrency: 2,
					estimatedCostMinor: 50,
					costCeilingMinor: 50,
					currency: "USD",
				},
				artifact:
					route === "zip"
						? {
								kind: "zip",
								digest: sha256Digest(zip),
								runtime: "nodejs22.x",
								handler: "index.handler",
							}
						: { kind: "image", digest: imageHash, imageUri: image },
			};
	}
}
export const cases = [
	{
		route: "netlify",
		operation: "publish",
		previous: "stable",
		state: "stable",
		type: "static",
		observed: "preview",
	},
	{
		route: "vercel",
		operation: "promote",
		previous: "dpl_old",
		state: "dpl_old",
		type: "staged",
		observed: "dpl_next",
	},
	{
		route: "cloudflare",
		operation: "shift",
		previous: worker.versionId,
		state: cloudId(30),
		type: "worker",
		observed: candidate.versionId,
	},
	{
		route: "image",
		operation: "deploy",
		previous: "7",
		state: "revision-1",
		type: "oci",
		observed: "8",
	},
	{
		route: "zip",
		operation: "publish",
		previous: "7",
		state: "revision-1",
		type: "lambda",
		observed: "8",
	},
	{
		route: "cluster",
		operation: "deploy",
		previous: previousImage,
		state: "10",
		type: "oci",
		observed: image,
	},
] as const;
export type Case = (typeof cases)[number];

export function routes(item: Case) {
	const { route } = item;
	const calls: string[] = [],
		writes: string[] = [];
	const promoted = new Set(["dpl_old"]);
	let job: {
		fromDeploymentId: string;
		toDeploymentId: string;
		type: string;
		jobStatus: string;
		requestedAt: number;
	} | null = null;
	let versions = [{ version_id: worker.versionId, percentage: 100 }];
	const state = {
		offline: false,
		disconnect: false,
		marker: "",
		updated: false,
	};
	const access = (method: string, url: URL) => {
		if (state.offline) throw new Error("Connection interrupted.");
		calls.push(url.hostname);
		if (method !== "GET") {
			writes.push(method);
			state.updated = true;
			if (state.disconnect) state.offline = true;
		}
	};
	const published = new Set(["stable"]);
	const drafts = new Map([["preview", html]]);
	let active = "stable";
	const deployment = (id: string) => ({
		id,
		site_id: "store",
		locked: false,
		title: "approved",
		state: "ready",
		deploy_ssl_url: `https://${id}--checkout.netlify.app`,
		draft: !published.has(id),
		required: [],
	});
	const fetchImpl: typeof fetch = async (input, init) => {
		if (route !== "netlify") throw new Error("Unexpected provider");
		const request = new Request(input, init);
		const url = new URL(request.url);
		access(request.method, url);
		if (url.hostname !== "api.netlify.com") {
			if (request.headers.has("authorization"))
				throw new Error("Unexpected credential");
			const id = url.origin === site ? active : url.hostname.split("--")[0];
			const bytes = id && drafts.get(id);
			return bytes && url.pathname === "/index.html"
				? new Response(bytes)
				: new Response(null, { status: 404 });
		}
		if (request.headers.get("authorization") !== "Bearer scoped-token")
			throw new Error("Wrong credential");
		if (url.pathname.endsWith("/sites/store"))
			return Response.json({
				id: "store",
				name: "checkout",
				account_id: "north",
				ssl_url: site,
				published_deploy: deployment(active),
				build_settings: {},
			});
		const id = url.pathname.split("/deploys/")[1]?.split("/")[0];
		const bytes = id && drafts.get(id);
		if (!id || !bytes) throw new Error("Missing deployment");
		if (request.method === "POST" && url.pathname.endsWith("/restore")) {
			active = id;
			published.add(id);
		}
		if (url.pathname.endsWith("/files"))
			return Response.json([
				{
					path: "/index.html",
					size: bytes.length,
					sha: createHash("sha1").update(bytes).digest("hex"),
				},
			]);
		return Response.json(deployment(id));
	};
	const reply = <T extends object>(body: T, status = 200) => ({
		status,
		body: JSON.stringify(body),
		headers: {},
	});
	const http: HttpTransport = async (request) => {
		const url = new URL(request.url);
		const { pathname: path } = url;
		access(request.method, url);
		if (route === "vercel" && url.hostname === "api.vercel.com") {
			const current = job?.toDeploymentId ?? "dpl_old";
			if (request.method === "POST") {
				const next = path.split("/").at(-1);
				if (!next) throw new Error("Missing deployment");
				const type = path.includes("/promote/") ? "promote" : "rollback";
				if ((type === "rollback") !== promoted.has(next))
					throw new Error("Invalid Vercel change");
				promoted.add(next);
				job = {
					fromDeploymentId: current,
					toDeploymentId: next,
					type,
					jobStatus: "succeeded",
					requestedAt: 1734050000000 + writes.length,
				};
				return reply({}, 202);
			}
			if (path.endsWith("/domains"))
				return reply({
					domains: [{ name: "shop.example", verified: true }],
					pagination: { next: null },
				});
			if (path.includes("/aliases/"))
				return reply({
					alias: "shop.example",
					projectId: "prj_owned",
					deploymentId: current,
				});
			if (path.includes("/projects/"))
				return reply({
					id: "prj_owned",
					accountId: "team_owned",
					targets: { production: { id: current, readyState: "READY" } },
					autoAssignCustomDomains: false,
					lastAliasRequest: job,
				});
			const id = path.split("/").at(-1);
			return reply({
				id,
				projectId: "prj_owned",
				team: { id: "team_owned" },
				target: "production",
				readyState: "READY",
				readySubstate: id && promoted.has(id) ? "PROMOTED" : "STAGED",
				url: "shop.vercel.app",
			});
		}
		if (route === "cloudflare" && url.hostname === "api.cloudflare.com") {
			const ok = <T extends object>(result: T) =>
				reply({ success: true, result, errors: [], messages: [] });
			if (path.endsWith("/deployments")) {
				if (request.method === "POST") {
					const data = z
						.object({
							annotations: z.object({ "workers/message": z.string() }),
							versions: z.array(
								z.object({ version_id: z.string(), percentage: z.number() }),
							),
						})
						.parse(parseJsonValue(request.body ?? ""));
					state.marker = data.annotations["workers/message"];
					versions = data.versions;
					return ok({ id: cloudId(30 + writes.length) });
				}
				return ok({
					deployments: [
						{
							id: cloudId(30 + writes.length),
							created_on: "2026-01-01T00:00:00Z",
							strategy: "percentage",
							annotations: { "workers/message": state.marker },
							versions,
						},
					],
				});
			}
			const id = path.split("/").at(-1);
			return ok({
				id,
				resources: {
					bindings: [],
					script: {
						etag: id === worker.versionId ? worker.etag : candidate.etag,
						named_handlers: [],
					},
					script_runtime: {
						migration_tag: "v1",
						compatibility_date: "2026-01-01",
						compatibility_flags: [],
					},
				},
			});
		}
		if (
			(route === "image" || route === "zip") &&
			url.hostname === `lambda.${region}.amazonaws.com`
		) {
			if (path.endsWith("/versions")) {
				if (request.method === "POST") {
					state.marker = z
						.object({ Description: z.string() })
						.parse(parseJsonValue(request.body ?? "")).Description;
					return reply({ Version: "8" }, 201);
				}
				return reply({
					Versions: state.marker
						? [{ Version: "8", Description: state.marker }]
						: [],
				});
			}
			if (path.endsWith("/aliases/live"))
				return reply({
					AliasArn: `${arn}:live`,
					Name: "live",
					FunctionVersion: "7",
					RevisionId: "a1",
				});
			const version = url.searchParams.get("Qualifier");
			return reply({
				Configuration: {
					FunctionName: "shop",
					FunctionArn: version ? `${arn}:${version}` : arn,
					...(route === "zip"
						? {
								PackageType: "Zip",
								Runtime: "nodejs22.x",
								Handler: "index.handler",
							}
						: { PackageType: "Image" }),
					Role: role,
					MemorySize: 512,
					Timeout: 30,
					Architectures: ["arm64"],
					State: "Active",
					LastUpdateStatus: "Successful",
					RevisionId: "revision-1",
					CodeSha256: createHash("sha256").update(zip).digest("base64"),
					Version: version ?? "$LATEST",
					Description: state.marker,
				},
				Code: { ImageUri: image, ResolvedImageUri: image },
				Concurrency: { ReservedConcurrentExecutions: 2 },
				Tags: { "hobo:owner": owner },
			});
		}
		if (route === "cluster" && url.hostname === "a.example") {
			if (path.endsWith("/kube-system"))
				return reply({
					kind: "Namespace",
					metadata: { name: "kube-system", uid: change.clusterUid },
				});
			if (path.endsWith("/replicasets"))
				return reply({ kind: "ReplicaSetList", items: [] });
			if (path.endsWith("/pods")) return reply({ kind: "PodList", items: [] });
			return reply({
				apiVersion: "apps/v1",
				kind: "Deployment",
				metadata: {
					name: change.name,
					namespace: change.namespace,
					uid: change.uid,
					resourceVersion: state.updated ? "11" : "10",
					generation: 3,
					managedFields: [],
				},
				spec: {
					replicas: 1,
					template: {
						spec: {
							containers: [
								{ name: "app", image: state.updated ? image : previousImage },
							],
							nodeSelector: {
								"kubernetes.io/os": "linux",
								"kubernetes.io/arch": "arm64",
							},
						},
					},
				},
				status: {
					observedGeneration: 3,
					replicas: 1,
					readyReplicas: 0,
					updatedReplicas: 1,
					availableReplicas: 0,
				},
			});
		}
		throw new Error("Unexpected provider");
	};
	return { calls, writes, http, fetchImpl, state, drafts };
}
