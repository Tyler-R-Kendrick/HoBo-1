// Accept: "The realizers pass the Realizer conformance suite."
import type { HttpTransport, JsonObject } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	type KubeImageChange,
	karmadaRealizer,
	kubeImageRealizer,
	ocmRealizer,
} from "../src/index.js";
import { parseJsonText, stringAt } from "../src/json.js";
import { FakeKarmada, FakeOcmHub } from "./fake-hub.js";
import { credentials, ctx, karmadaConfig, ocmConfig } from "./fixtures.js";
import { describeRealizerConformance } from "./realizer-conformance.js";

describeRealizerConformance("ocmRealizer", () => {
	const hub = new FakeOcmHub();
	return {
		hub,
		realizer: (sink) =>
			ocmRealizer({
				config: ocmConfig({ "camp-a": "cluster-a" }),
				http: hub.transport,
				credentials: credentials(),
				...(sink !== undefined ? { telemetry: sink } : undefined),
			}),
		settle: () => hub.agent(),
	};
});

describeRealizerConformance("karmadaRealizer", () => {
	const hub = new FakeKarmada();
	return {
		hub,
		realizer: (sink) =>
			karmadaRealizer({
				config: karmadaConfig({ "camp-a": "member-a" }),
				http: hub.transport,
				credentials: credentials(),
				...(sink !== undefined ? { telemetry: sink } : undefined),
			}),
		settle: () => hub.schedule(),
	};
});

const change: KubeImageChange = {
	campId: "camp-a",
	server: "https://a.example",
	clusterUid: "cluster-a",
	namespace: "shop",
	name: "web",
	uid: "deployment-a",
	container: "app",
	resourceVersion: "10",
	previousImage: `registry.example/shop/web@sha256:${"a".repeat(64)}`,
	image: `registry.example/shop/web@sha256:${"b".repeat(64)}`,
};

function imageFixture() {
	const requests: string[] = [];
	const patches: string[] = [];
	const grants: string[] = [];
	const profiles: string[] = [];
	const state = {
		image: change.previousImage,
		resourceVersion: 10,
		clusterUid: change.clusterUid,
		uid: change.uid,
		observedGeneration: 3,
		readyReplicas: 1,
		actual: change.image,
		old: false,
		ready: true,
		foreign: false,
		manager: "",
		gitops: false,
		watch: 0,
		uncertain: false,
		conflict: false,
		revoke: false,
		seenAccess: false,
		selector: true,
		os: "linux",
		arch: "amd64",
		malformed: false,
		duplicate: false,
		listItemKind: "typed" as "typed" | "omitted" | "foreign",
	};
	const listItemType = (kind: string) =>
		state.listItemKind === "omitted"
			? {}
			: state.listItemKind === "foreign"
				? { apiVersion: "v1", kind: "Secret" }
				: { kind };
	const path = "/apis/apps/v1/namespaces/shop/deployments/web";
	const deployment = () => ({
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: {
			name: "web",
			namespace: "shop",
			uid: state.uid,
			resourceVersion: String(state.resourceVersion),
			generation: 3,
			annotations: state.gitops
				? { "argocd.argoproj.io/tracking-id": "shop:web" }
				: null,
			managedFields: [{ manager: state.manager }],
		},
		spec: {
			replicas: 1,
			template: {
				spec: {
					containers: [
						{ name: "sidecar", image: "helper" },
						{ name: "app", image: state.image },
						...(state.duplicate ? [{ name: "app", image: state.image }] : []),
					],
					nodeSelector: state.selector
						? { "kubernetes.io/os": state.os, "kubernetes.io/arch": state.arch }
						: null,
				},
			},
		},
		status: {
			observedGeneration: state.observedGeneration,
			replicas: 1,
			readyReplicas: state.readyReplicas,
			updatedReplicas: 1,
			availableReplicas: 1,
		},
	});
	function pod(uid: string, image: string, actual: string, owner: string) {
		return {
			...listItemType("Pod"),
			metadata: {
				uid,
				namespace: "shop",
				ownerReferences: [{ kind: "ReplicaSet", uid: owner, controller: true }],
			},
			spec: { containers: [{ name: "app", image }] },
			status: {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
				containerStatuses: [
					{
						name: "app",
						ready: state.ready,
						imageID: `docker-pullable://${actual}`,
					},
				],
			},
		};
	}
	const response = (body: JsonObject, status = 200) => ({
		status,
		headers: {},
		body: JSON.stringify(body),
	});
	const http: HttpTransport = async (request) => {
		const url = new URL(request.url);
		requests.push(`${request.method} ${request.url}`);
		if (request.headers.authorization === "fixture-session")
			state.seenAccess = true;
		if (url.origin !== change.server) return response({}, 403);
		if (url.pathname === "/api/v1/namespaces/kube-system")
			return response({
				kind: "Namespace",
				metadata: { name: "kube-system", uid: state.clusterUid },
			});
		if (url.pathname === path && request.method === "PATCH") {
			const body = request.body ?? "";
			patches.push(body);
			if (state.conflict) return response({}, 409);
			if (request.headers["content-type"] !== "application/json-patch+json")
				return response({}, 415);
			const operations = parseJsonText(body);
			state.image = Array.isArray(operations)
				? (stringAt(operations.at(-1), "value") ?? "")
				: "";
			state.resourceVersion++;
			if (state.uncertain) throw new Error("fixture-session");
			return response(deployment());
		}
		if (request.method !== "GET") return response({}, 405);
		if (url.pathname === path) return response(deployment());
		if (url.searchParams.has("watch")) {
			state.watch++;
			throw new Error("fixture-session");
		}
		if (url.pathname === "/apis/apps/v1/namespaces/shop/replicasets")
			return response({
				kind: "ReplicaSetList",
				items: ["old", "current"].map((uid) => ({
					...listItemType("ReplicaSet"),
					metadata: {
						namespace: "shop",
						uid,
						ownerReferences: [
							{
								kind: "Deployment",
								uid: state.foreign ? "other" : change.uid,
								controller: true,
							},
						],
					},
				})),
			});
		if (url.pathname === "/api/v1/namespaces/shop/pods") {
			if (state.malformed) return response({ kind: "PodList", items: [null] });
			return response({
				kind: "PodList",
				items: [
					pod("current", state.image, state.actual, "current"),
					pod("unrelated", change.previousImage, change.previousImage, "other"),
					...(state.old
						? [
								pod(
									"retiring",
									change.previousImage,
									change.previousImage,
									"old",
								),
							]
						: []),
				],
			});
		}
		return response({}, 404);
	};
	const realizer = kubeImageRealizer({
		tenant: ctx.tenant,
		http,
		profiles: {
			async access(campId) {
				profiles.push(campId);
				return {
					server:
						campId === change.campId ? change.server : "https://b.example",
					headers: { authorization: "fixture-session" },
				};
			},
		},
		async authorize(action, request) {
			grants.push(action);
			return (
				request.campId === change.campId &&
				request.namespace === change.namespace &&
				!(state.revoke && grants.length > 1)
			);
		},
	});
	return { state, requests, patches, grants, profiles, realizer };
}

describe("Deployment image realizer", () => {
	it("does not resolve a cluster until a scoped operation is authorized", async () => {
		const { realizer, profiles, requests } = imageFixture();
		expect(profiles).toEqual([]);
		for (const input of [
			{ ...change, campId: "camp-b" },
			{ ...change, namespace: "other" },
		])
			await expect(realizer.propose(input, ctx)).rejects.toMatchObject({
				code: "kube-image-denied",
			});
		await expect(
			realizer.apply(change, { ...ctx, tenant: "other" }),
		).rejects.toMatchObject({ code: "kube-image-denied" });
		expect(profiles).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("keeps extra input fields out of proposals and evidence", async () => {
		const { realizer, profiles } = imageFixture();
		const unexpected = { ...change, credentials: "fixture-session" };
		await expect(realizer.propose(unexpected, ctx)).rejects.toMatchObject({
			code: "kube-name-invalid",
		});
		expect(profiles).toEqual([]);
	});

	it("pins exactly the reviewed slot on one cluster, rechecks grants and restores under a fresh version", async () => {
		const { realizer, state, requests, patches, profiles, grants } =
			imageFixture();
		const proposal = await realizer.propose(change, ctx);
		const expected = [
			{ op: "test", path: "/metadata/uid", value: change.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: "10" },
			{
				op: "test",
				path: "/spec/template/spec/containers/1/name",
				value: "app",
			},
			{
				op: "test",
				path: "/spec/template/spec/containers/1/image",
				value: change.previousImage,
			},
			{
				op: "replace",
				path: "/spec/template/spec/containers/1/image",
				value: change.image,
			},
		];
		expect(proposal).toMatchObject({
			state: "proposed",
			weightedTraffic: false,
			patch: expected,
		});
		expect(patches).toEqual([]);
		if (proposal.state !== "proposed")
			throw new Error("Missing scoped proposal");
		expect(proposal.actions.map((a) => a.operation)).toEqual([
			"inspect",
			"deploy",
			"restore",
		]);
		for (const capability of proposal.actions)
			expect(capability).toMatchObject({
				type: "oci",
				unit: "assignments",
				percentages: [100],
				arch: "x64",
				recovery: "restore",
			});
		expect(JSON.stringify(proposal)).not.toContain("fixture-session");
		expect(await realizer.apply(proposal.change, ctx)).toEqual({
			state: "accepted",
			image: change.image,
			resourceVersion: "11",
		});
		expect(requests.filter((entry) => entry.startsWith("PATCH "))).toEqual([
			"PATCH https://a.example/apis/apps/v1/namespaces/shop/deployments/web",
		]);
		expect(new Set(profiles)).toEqual(new Set(["camp-a"]));
		expect(grants).toEqual(["propose", "apply", "apply"]);
		expect(state.seenAccess).toBe(true);
		expect(parseJsonText(patches[0] ?? "")).toEqual(expected);
		await expect(realizer.restore(change, "10", ctx)).rejects.toMatchObject({
			code: "kube-conflict",
		});
		expect(patches).toHaveLength(1);
		expect(await realizer.restore(change, "11", ctx)).toMatchObject({
			state: "accepted",
			image: change.previousImage,
			resourceVersion: "12",
		});
		expect(parseJsonText(patches[1] ?? "")).toEqual([
			expected[0],
			{ op: "test", path: "/metadata/resourceVersion", value: "11" },
			expected[2],
			{
				op: "test",
				path: "/spec/template/spec/containers/1/image",
				value: change.image,
			},
			{
				op: "replace",
				path: "/spec/template/spec/containers/1/image",
				value: change.previousImage,
			},
		]);
		expect(state.image).toBe(change.previousImage);
	});

	it.each([
		[{ resourceVersion: "9" }, "kube-conflict"],
		[{ uid: "moved" }, "kube-conflict"],
		[{ container: "missing" }, "kube-conflict"],
		[{ server: "https://b.example" }, "kube-cluster-unmapped"],
		[{ clusterUid: "other" }, "kube-cluster-unmapped"],
		[{ image: "registry.example/shop/web:latest" }, "kube-image-unpinned"],
		[
			{ previousImage: "registry.example/shop/web:latest" },
			"kube-image-unpinned",
		],
	] as const)("refuses a mismatched precondition %o", async (fields, code) => {
		const { realizer, patches } = imageFixture();
		await expect(
			realizer.apply({ ...change, ...fields }, ctx),
		).rejects.toMatchObject({ code });
		expect(patches).toHaveLength(0);
	});

	it.each([
		["argocd", true, ""],
		["flux", false, "kustomize-controller"],
		["controller", false, "terraform"],
	] as const)("hands off to %s", async (owner, gitops, manager) => {
		const { realizer, state, patches } = imageFixture();
		Object.assign(state, { gitops, manager });
		const handoff = { state: "handoff", owner };
		expect(await realizer.propose(change, ctx)).toEqual(handoff);
		expect(await realizer.apply(change, ctx)).toEqual(handoff);
		expect(patches).toHaveLength(0);
	});

	it("refuses duplicate slots and a grant revoked before PATCH", async () => {
		const { state, realizer, patches, grants } = imageFixture();
		state.duplicate = true;
		await expect(realizer.apply(change, ctx)).rejects.toMatchObject({
			code: "kube-conflict",
		});
		state.duplicate = false;
		grants.length = 0;
		state.revoke = true;
		await expect(realizer.apply(change, ctx)).rejects.toMatchObject({
			code: "kube-image-denied",
		});
		expect(grants).toEqual(["apply", "apply"]);
		expect(patches).toHaveLength(0);
	});

	it("re-lists after a watch interruption and observes both rollouts independently", async () => {
		const { realizer, state, patches } = imageFixture();
		await realizer.apply(change, ctx);
		const observed = await realizer.observe(
			{ ...change, resourceVersion: "11" },
			ctx,
			true,
		);
		expect(observed).toMatchObject({
			state: "available",
			ready: true,
			weightedTraffic: false,
			exposure: {
				state: "complete",
				unit: "assignments",
				numerator: 1,
				denominator: 1,
			},
		});
		expect(JSON.stringify(observed)).not.toContain("fixture-session");
		expect(state.watch).toBe(1);
		expect(patches).toHaveLength(1);
		await realizer.restore(change, "11", ctx);
		const inverse = {
			...change,
			previousImage: change.image,
			image: change.previousImage,
			resourceVersion: "12",
		};
		expect(await realizer.observe(inverse, ctx)).toMatchObject({
			ready: false,
		});
		state.actual = change.previousImage;
		expect(await realizer.observe(inverse, ctx)).toMatchObject({
			ready: true,
			image: change.previousImage,
		});
		expect(patches).toHaveLength(2);
	});

	it.each([
		{ observedGeneration: 2 },
		{ readyReplicas: 0 },
		{ actual: change.previousImage },
		{ ready: false },
		{ foreign: true },
	])("holds exposure for %o", async (fields) => {
		const { state, realizer } = imageFixture();
		Object.assign(state, fields, { image: change.image });
		expect(await realizer.observe(change, ctx)).toMatchObject({
			state: "accepted",
			ready: false,
			weightedTraffic: false,
		});
	});

	it("counts retiring pods across replica sets and fails closed on incomplete evidence", async () => {
		const { state, realizer } = imageFixture();
		Object.assign(state, { old: true, image: change.image });
		expect(await realizer.observe(change, ctx)).toMatchObject({
			state: "accepted",
			ready: false,
			exposure: {
				unit: "assignments",
				state: "partial",
				numerator: 1,
				denominator: 2,
			},
		});
		state.malformed = true;
		await expect(realizer.observe(change, ctx)).rejects.toMatchObject({
			code: "kube-response-invalid",
		});
	});

	it("reads API server lists whose items omit kind and refuses a foreign item kind", async () => {
		const { state, realizer } = imageFixture();
		Object.assign(state, {
			old: true,
			image: change.image,
			listItemKind: "omitted",
		});
		expect(await realizer.observe(change, ctx)).toMatchObject({
			state: "accepted",
			exposure: { state: "partial", numerator: 1, denominator: 2 },
		});
		state.listItemKind = "foreign";
		await expect(realizer.observe(change, ctx)).rejects.toMatchObject({
			code: "kube-response-invalid",
		});
	});

	it("never retries an ambiguous PATCH and observes acceptance independently", async () => {
		const { state, realizer, patches } = imageFixture();
		state.uncertain = true;
		expect(await realizer.apply(change, ctx)).toEqual({ state: "uncertain" });
		expect(await realizer.observe(change, ctx)).toMatchObject({
			state: "available",
		});
		await expect(realizer.apply(change, ctx)).rejects.toMatchObject({
			code: "kube-conflict",
		});
		expect(patches).toHaveLength(1);
	});

	it.each([{ selector: false }, { os: "windows" }, { arch: "386" }])(
		"refuses apply and restore for unsupported platform %o",
		async (fields) => {
			const { state, realizer, patches } = imageFixture();
			Object.assign(state, fields);
			expect(await realizer.propose(change, ctx)).toMatchObject({
				actions: [],
			});
			await expect(realizer.apply(change, ctx)).rejects.toMatchObject({
				code: "kube-conflict",
			});
			state.image = change.image;
			await expect(realizer.restore(change, "10", ctx)).rejects.toMatchObject({
				code: "kube-conflict",
			});
			expect(patches).toHaveLength(0);
		},
	);

	it("never forces a conflicting update on a supported platform", async () => {
		const { state, realizer, patches } = imageFixture();
		state.arch = "arm64";
		state.conflict = true;
		await expect(realizer.apply(change, ctx)).rejects.toMatchObject({
			code: "kube-conflict",
		});
		expect(patches).toHaveLength(1);
	});
});
