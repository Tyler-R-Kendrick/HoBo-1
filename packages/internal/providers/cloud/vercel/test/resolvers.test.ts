import type {
	HttpTransport,
	ResolveRequest,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import { ResolverError } from "@hobo/core";
import {
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";
import { describe, expect, it } from "vitest";
import {
	VERCEL_BLOB_PRODUCT_ID,
	VERCEL_EDGE_CONFIG_PRODUCT_ID,
	VERCEL_GIT_FUNCTION_PRODUCT_ID,
	VERCEL_PROJECT_PRODUCT_ID,
	VERCEL_RESOLVED_PRODUCT_IDS,
	VERCEL_RESOLVER_TRANSPORT_POLICY,
	VERCEL_STATIC_DEPLOY_PRODUCT_ID,
	VERCEL_UNRESOLVED_PRODUCT_IDS,
	type VercelResolverOptions,
	vercelResolverRegistry,
	vercelResolvers,
} from "../src/index.js";

const CREDENTIAL_REF = "hobo-token://vercel/deploy";

/** A CAS journal that remembers claims, so a retry can recognise its own
 * creation the way a durable journal does. */
function memoryCasJournal() {
	const entries = new Map<
		string,
		{ digest: string; status: "pending" | "acknowledged" | "uncertain" }
	>();
	type Key = { readonly mutationId: string; readonly requestDigest: string };
	const status = ({ mutationId, requestDigest }: Key) => {
		const entry = entries.get(mutationId);
		if (entry === undefined) return "missing" as const;
		// Inspect and claim must name the same request, as a durable journal does.
		if (entry.digest !== requestDigest) throw new Error("digest conflict");
		return entry.status === "acknowledged"
			? ("acknowledged" as const)
			: ("uncertain" as const);
	};
	return {
		persistence: "durable-cas" as const,
		inspect: async (input: Key) => ({ status: status(input) }),
		claim: async (input: Key) => {
			const prior = status(input);
			if (prior !== "missing") return { status: prior };
			entries.set(input.mutationId, {
				digest: input.requestDigest,
				status: "pending",
			});
			return { status: "claimed" as const };
		},
		acknowledge: async (mutationId: string, digest: string) => {
			entries.set(mutationId, { digest, status: "acknowledged" });
		},
		uncertain: async (mutationId: string, digest: string) => {
			entries.set(mutationId, { digest, status: "uncertain" });
		},
	};
}

function options(
	overrides: {
		readonly resolveCredential?: (ref: string) => Promise<string>;
		readonly teamId?: string;
		readonly verifyUnlinkedProject?: VercelResolverOptions["verifyUnlinkedProject"];
		readonly verifyProjectDeletion?: VercelResolverOptions["verifyProjectDeletion"];
		readonly verifyProjectControl?:
			| VercelResolverOptions["verifyProjectControl"]
			| null;
	} = {},
) {
	return {
		mutationJournal: memoryCasJournal(),
		resolveCredential:
			overrides.resolveCredential ?? (async () => "vercel-api-token-value"),
		...(overrides.teamId !== undefined
			? { teamId: overrides.teamId }
			: undefined),
		...(overrides.verifyUnlinkedProject
			? { verifyUnlinkedProject: overrides.verifyUnlinkedProject }
			: undefined),
		...(overrides.verifyProjectDeletion
			? { verifyProjectDeletion: overrides.verifyProjectDeletion }
			: undefined),
	};
}

function resolverFor(
	productId: string,
	overrides: Parameters<typeof options>[0] = {},
) {
	const projectDefaults =
		productId === VERCEL_PROJECT_PRODUCT_ID
			? {
					teamId: "team_hobo",
					...(overrides.verifyProjectControl === null
						? undefined
						: {
								verifyProjectControl:
									overrides.verifyProjectControl ?? (async () => true),
							}),
				}
			: {};
	const resolver = vercelResolvers({
		...projectDefaults,
		...options(overrides),
	}).find((candidate) => candidate.productId === productId);
	if (resolver === undefined) {
		throw new Error(`no resolver registered for ${productId}`);
	}
	return resolver;
}

function projectRequest(
	overrides: Partial<ResolveRequest> = {},
): ResolveRequest {
	return {
		ref: {
			slot: "web",
			productId: VERCEL_PROJECT_PRODUCT_ID,
			logicalId: "storefront",
			...overrides.ref,
		},
		desired: {
			framework: "nextjs",
			operationId: "fixture-op",
			...overrides.desired,
		},
		credentialRef: overrides.credentialRef ?? CREDENTIAL_REF,
		...(overrides.observed !== undefined
			? { observed: overrides.observed }
			: undefined),
	};
}

function edgeConfigRequest(
	overrides: Partial<ResolveRequest> = {},
): ResolveRequest {
	return {
		ref: {
			slot: "kv",
			productId: VERCEL_EDGE_CONFIG_PRODUCT_ID,
			logicalId: "flags",
			...overrides.ref,
		},
		desired: { ...overrides.desired },
		credentialRef: overrides.credentialRef ?? CREDENTIAL_REF,
		...(overrides.observed !== undefined
			? { observed: overrides.observed }
			: undefined),
	};
}

type Handler = (request: TransportRequest) => TransportResponse;

function json(status: number, body: JsonValue): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}

function notFound(): TransportResponse {
	return json(404, { error: { code: "not_found", message: "not found" } });
}

type RecordedTransport = {
	readonly transport: HttpTransport;
	readonly calls: TransportRequest[];
};

function recorded(handler: Handler): RecordedTransport {
	const calls: TransportRequest[] = [];
	return {
		calls,
		transport: async (request) => {
			calls.push(request);
			return handler(request);
		},
	};
}

/** Replies with the same canned response to every call. */
function always(response: TransportResponse): Handler {
	return () => response;
}

/** In-memory stand-in for `/v9/projects`. Never touches the network. */
function projectApi(seed: readonly JsonObject[] = []): Handler {
	const store = new Map<string, JsonObject>();
	for (const entry of seed)
		store.set(String(entry.id), { accountId: "team_hobo", ...entry });
	let sequence = store.size;
	return (request) => {
		const url = new URL(request.url);
		const segments = url.pathname.split("/").filter((part) => part.length > 0);
		const key = segments[2];
		const body =
			request.body === undefined ? {} : parseJsonObject(request.body);
		if (request.method === "POST" && key === undefined) {
			sequence += 1;
			const gitRepository = isJsonObject(body.gitRepository)
				? body.gitRepository
				: undefined;
			const repo = isJsonString(gitRepository?.repo)
				? gitRepository.repo.split("/")
				: [];
			const created = {
				...body,
				accountId: "team_hobo",
				id: `prj_${sequence}`,
				...(repo.length === 2
					? {
							link: { type: "github", org: repo[0] ?? "", repo: repo[1] ?? "" },
						}
					: undefined),
			};
			store.set(created.id, created);
			return json(200, created);
		}
		const target =
			key === undefined
				? undefined
				: [...store.values()].find((entry) => {
						const idOrName = decodeURIComponent(key);
						return entry.id === idOrName || entry.name === idOrName;
					});
		if (target === undefined) return notFound();
		if (request.method === "POST" && segments[3] === "link") {
			if (target.link) return json(409, { error: "already linked" });
			const repo = isJsonString(body.repo) ? body.repo.split("/") : [];
			const updated = {
				...target,
				link: {
					type: body.type ?? "",
					org: repo[0] ?? "",
					repo: repo[1] ?? "",
				},
			};
			store.set(String(target.id), updated);
			return json(200, updated);
		}
		if (request.method === "GET") return json(200, target);
		if (request.method === "PATCH") {
			const updated = { ...target, ...body, id: target.id };
			store.set(String(target.id), updated);
			return json(200, updated);
		}
		if (request.method === "DELETE") {
			store.delete(String(target.id));
			return { status: 204, headers: {}, body: "" };
		}
		return json(405, { error: { code: "bad_method", message: "unsupported" } });
	};
}

/** In-memory stand-in for the documented Global Config family. */
function edgeConfigApi(seed: readonly JsonObject[] = []): Handler {
	const store = new Map<string, JsonObject>();
	for (const entry of seed) store.set(String(entry.id), { ...entry });
	let sequence = store.size;
	return (request) => {
		const url = new URL(request.url);
		const segments = url.pathname.split("/").filter((part) => part.length > 0);
		const key = segments[2];
		const body =
			request.body === undefined ? {} : parseJsonObject(request.body);
		if (key === undefined) {
			if (request.method === "GET") return json(200, [...store.values()]);
			sequence += 1;
			const created = {
				...body,
				id: `ecfg_${sequence}`,
				ownerId: "team_hobo",
			};
			store.set(created.id, created);
			return json(201, created);
		}
		const target = store.get(decodeURIComponent(key));
		if (target === undefined) return notFound();
		if (request.method === "GET") return json(200, target);
		if (request.method === "PUT") {
			const updated = { ...target, ...body, id: target.id };
			store.set(String(target.id), updated);
			return json(200, updated);
		}
		if (request.method === "DELETE") {
			store.delete(String(target.id));
			return { status: 204, headers: {}, body: "" };
		}
		return json(405, { error: { code: "bad_method", message: "unsupported" } });
	};
}

async function codeOf(run: () => Promise<void>): Promise<string> {
	try {
		await run();
	} catch (error) {
		if (error instanceof ResolverError) return error.code;
		throw error;
	}
	return "NO_ERROR_THROWN";
}

async function messageOf(run: () => Promise<void>): Promise<string> {
	try {
		await run();
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
	return "NO_ERROR_THROWN";
}

describe("vercel resolver registry", () => {
	it("registers exactly the products it can converge", () => {
		const registry = vercelResolverRegistry(options());
		expect(registry.list().map((entry) => entry.productId)).toEqual([
			VERCEL_BLOB_PRODUCT_ID,
			"vercel.cron/v1",
			VERCEL_EDGE_CONFIG_PRODUCT_ID,
			VERCEL_GIT_FUNCTION_PRODUCT_ID,
			VERCEL_PROJECT_PRODUCT_ID,
			"vercel.queues/v1",
			"vercel.sandbox-host/v1",
			"vercel.schedules/v1",
			VERCEL_STATIC_DEPLOY_PRODUCT_ID,
		]);
		expect(registry.get(VERCEL_PROJECT_PRODUCT_ID)?.providerId).toBe("vercel");
		for (const productId of VERCEL_UNRESOLVED_PRODUCT_IDS) {
			expect(registry.get(productId)).toBeUndefined();
		}
	});

	it("declares the resolved half, and the declaration matches the registry", () => {
		// The other four provider packages publish both halves, and anything
		// reporting coverage across providers reads the pair uniformly. Vercel
		// exported only the unresolved half, so such a reader saw it as
		// zero-of-two instead of two-of-four. Asserting the declaration against
		// the registry is what keeps the new constant from becoming a second,
		// drifting answer to a question the registry already answers.
		const listed = vercelResolverRegistry(options())
			.list()
			.map((entry) => entry.productId)
			.sort();
		expect([...VERCEL_RESOLVED_PRODUCT_IDS].sort()).toEqual(listed);
		// Resolved and unresolved are disjoint and together cover the catalog.
		for (const productId of VERCEL_RESOLVED_PRODUCT_IDS) {
			expect(VERCEL_UNRESOLVED_PRODUCT_IDS).not.toContain(productId);
		}
	});

	it("refuses a request for another product", async () => {
		const { transport } = recorded(projectApi());
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
					projectRequest({
						ref: {
							slot: "bucket",
							productId: "vercel.blob/v1",
							logicalId: "assets",
						},
					}),
					transport,
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});
});

describe("vercel.project/v1 resolver", () => {
	it("creates a Git-linked project and requires adoption for an unpinned retry", async () => {
		const f = recorded(projectApi());
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
		});
		const request = projectRequest({
			desired: {
				repository: "Hobo-Labs/HoBo",
				rootDirectory: "apps/cli",
				operationId: "deploy-1",
			},
		});
		const first = await resolver.reconcile(request, f.transport);
		expect(first).toMatchObject({
			action: "create",
			outputs: { repository: "Hobo-Labs/HoBo" },
		});
		const create = f.calls.find((call) => call.method === "POST");
		expect(new URL(create?.url ?? "").pathname).toBe("/v11/projects");
		expect(parseJsonObject(create?.body ?? "{}").gitRepository).toEqual({
			type: "github",
			repo: "Hobo-Labs/HoBo",
		});
		expect(f.calls.at(-1)?.method).toBe("GET");
		expect((await resolver.reconcile(request, f.transport)).action).toBe(
			"adopt",
		);
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("links an existing unlinked project exactly once", async () => {
		const f = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "nextjs",
				},
			]),
		);
		const approvals: unknown[] = [];
		const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyUnlinkedProject: async (scope) => {
				approvals.push(scope);
				return true;
			},
		});
		const input = projectRequest({
			desired: { repository: "Hobo-Labs/HoBo", operationId: "deploy-1" },
		});
		expect((await r.reconcile(input, f.transport)).outputs.repository).toBe(
			"Hobo-Labs/HoBo",
		);
		const link = f.calls.find((call) => call.method === "POST");
		expect(new URL(link?.url ?? "").pathname).toBe("/v9/projects/prj_9/link");
		expect(parseJsonObject(link?.body ?? "{}")).toEqual({
			type: "github",
			repo: "Hobo-Labs/HoBo",
		});
		await r.reconcile(input, f.transport);
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
		expect(approvals).toEqual([
			{
				teamId: "team_hobo",
				projectId: "prj_9",
				repository: "Hobo-Labs/HoBo",
				operationId: "deploy-1",
			},
			{
				teamId: "team_hobo",
				projectId: "prj_9",
				repository: "Hobo-Labs/HoBo",
				operationId: "deploy-1",
			},
		]);
	});
	it("re-reads the project before linking and refuses a link made concurrently", async () => {
		for (const repo of ["HoBo", "Other"]) {
			const inner = projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "nextjs",
				},
			]);
			let gets = 0;
			const f = recorded((call) => {
				const result = inner(call);
				if (call.method !== "GET" || ++gets < 2) return result;
				// Someone links the project between observation and the link POST.
				const body = parseJsonObject(result.body);
				return {
					...result,
					body: JSON.stringify(
						Object.assign(Object.create(null), body, {
							link: { type: "github", org: "Hobo-Labs", repo },
						}),
					),
				};
			});
			const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
				teamId: "team_hobo",
				verifyUnlinkedProject: async () => true,
			});
			await expect(
				r.reconcile(
					projectRequest({
						desired: { repository: "Hobo-Labs/HoBo", operationId: "deploy-1" },
					}),
					f.transport,
				),
			).rejects.toThrow(/linked concurrently|different Git repository/u);
			expect(f.calls.every((call) => call.method === "GET")).toBe(true);
		}
	});
	it("does not patch or link an unlinked project without exact independent authorization", async () => {
		for (const proof of [undefined, async () => false]) {
			const f = recorded(
				projectApi([
					{
						id: "prj_9",
						name: "storefront",
						accountId: "team_hobo",
						framework: "remix",
					},
				]),
			);
			const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
				teamId: "team_hobo",
				...(proof ? { verifyUnlinkedProject: proof } : undefined),
			});
			const input = projectRequest({
				desired: { repository: "Hobo-Labs/HoBo", operationId: "deploy-1" },
			});
			await expect(r.reconcile(input, f.transport)).rejects.toThrow(
				/adoption and Git-link authorization/u,
			);
			expect(f.calls.every((call) => call.method === "GET")).toBe(true);
		}
	});
	it("rechecks project-link authorization immediately before the native link", async () => {
		const f = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "nextjs",
				},
			]),
		);
		let checks = 0;
		const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyUnlinkedProject: async () => ++checks === 1,
		});
		await expect(
			r.reconcile(
				projectRequest({
					desired: { repository: "Hobo-Labs/HoBo", operationId: "deploy-1" },
				}),
				f.transport,
			),
		).rejects.toThrow(/adoption and Git-link authorization/u);
		expect(checks).toBe(2);
		expect(f.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("refuses to modify or delete a project linked to a different repository", async () => {
		const f = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "remix",
					link: { type: "github", org: "Other", repo: "other" },
				},
			]),
		);
		const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectDeletion: async () => true,
		});
		const input = projectRequest({
			ref: {
				slot: "web",
				productId: VERCEL_PROJECT_PRODUCT_ID,
				logicalId: "storefront",
				physicalId: "prj_9",
			},
			desired: { repository: "Hobo-Labs/HoBo", operationId: "delete-1" },
		});
		await expect(r.reconcile(input, f.transport)).rejects.toThrow(
			/different Git repository/u,
		);
		await expect(r.delete(input, f.transport)).rejects.toThrow(
			/different Git repository/u,
		);
		expect(f.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("handles a single provider Git-link record and refuses ambiguous multiple links", async () => {
		const row = { type: "github", org: "Hobo-Labs", repo: "HoBo" };
		const input = projectRequest({ desired: { repository: "Hobo-Labs/HoBo" } });
		const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, { teamId: "team_hobo" });
		const linked = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "nextjs",
					link: [row],
				},
			]),
		);
		expect((await r.reconcile(input, linked.transport)).action).toBe("adopt");
		const ambiguous = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "nextjs",
					link: [row, row],
				},
			]),
		);
		await expect(r.reconcile(input, ambiguous.transport)).rejects.toThrow(
			/different Git repository/u,
		);
		expect(ambiguous.calls.every((call) => call.method === "GET")).toBe(true);
	});
	it("recovers a lost Git project creation response by observing the existing linked project", async () => {
		const inner = projectApi();
		let lost = false;
		const f = recorded((call) => {
			const result = inner(call);
			if (call.method === "POST" && !lost) {
				lost = true;
				throw new Error("lost response");
			}
			return result;
		});
		const actions: string[] = [];
		const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectControl: async (scope) => {
				actions.push(scope.action);
				return true;
			},
		});
		const input = projectRequest({
			desired: { repository: "Hobo-Labs/HoBo", operationId: "deploy-1" },
		});
		await expect(r.reconcile(input, f.transport)).rejects.toThrow();
		// A lost response leaves the create uncertain: it proves nothing about who
		// made the same-name project, so recovery stays adoption.
		expect((await r.reconcile(input, f.transport)).action).toBe("adopt");
		expect(actions).toEqual(["adopt"]);
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("requires adoption when the readback after acknowledged creation failed", async () => {
		const inner = projectApi();
		let created = false;
		let failed = false;
		const f = recorded((call) => {
			const result = inner(call);
			if (call.method === "POST") created = true;
			else if (created && !failed) {
				failed = true;
				throw new Error("readback lost");
			}
			return result;
		});
		const actions: string[] = [];
		const r = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectControl: async (scope) => {
				actions.push(scope.action);
				return true;
			},
		});
		const input = projectRequest({
			desired: { repository: "Hobo-Labs/HoBo", operationId: "deploy-1" },
		});
		await expect(r.reconcile(input, f.transport)).rejects.toThrow();
		// An acknowledgement does not bind the project later found by name.
		expect((await r.reconcile(input, f.transport)).action).toBe("adopt");
		expect(actions).toEqual(["adopt"]);
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("treats a same-name project as adoption when this operation's journal never created it", async () => {
		const f = recorded(projectApi());
		const input = projectRequest({ desired: { operationId: "deploy-1" } });
		await resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
		}).reconcile(input, f.transport);
		const actions: string[] = [];
		const other = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectControl: async (scope) => {
				actions.push(scope.action);
				return true;
			},
		});
		expect((await other.reconcile(input, f.transport)).action).toBe("adopt");
		const observedOnly = projectRequest({
			desired: { operationId: "deploy-2" },
			observed: { id: "prj_1" },
		});
		expect((await other.reconcile(observedOnly, f.transport)).action).toBe(
			"adopt",
		);
		expect(actions).toEqual(["adopt", "adopt"]);
	});
	it("requires adoption authority if an acknowledged project is replaced", async () => {
		const original = projectApi();
		const replacement = projectApi([
			{ id: "prj_other", name: "storefront", framework: "nextjs" },
		]);
		let replaced = false;
		const f = recorded((call) => (replaced ? replacement : original)(call));
		const actions: string[] = [];
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectControl: async (scope) => {
				actions.push(scope.action);
				return scope.action === "observe";
			},
		});
		const input = projectRequest({
			desired: { operationId: "deploy-replace" },
		});
		expect((await resolver.reconcile(input, f.transport)).physicalId).toBe(
			"prj_1",
		);
		replaced = true;
		await expect(resolver.reconcile(input, f.transport)).rejects.toThrow(
			/project control authorization/u,
		);
		expect(actions).toEqual(["adopt"]);
		expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("does not create a project it could not manage afterwards", async () => {
		for (const [teamId, desired] of [
			[undefined, { operationId: "deploy-1" }],
			// The fixture default supplies an operation ID; drop it.
			["team_hobo", { operationId: undefined }],
		] as const) {
			const f = recorded(projectApi());
			const r = vercelResolvers({
				...options(teamId ? { teamId } : {}),
				verifyProjectControl: async () => true,
			}).find((candidate) => candidate.productId === VERCEL_PROJECT_PRODUCT_ID);
			await expect(
				r?.reconcile(projectRequest({ desired }), f.transport),
			).rejects.toThrow(/team scope and an operation ID/u);
			expect(f.calls.every((call) => call.method === "GET")).toBe(true);
		}
	});
	it("creates a project when none exists", async () => {
		const { transport, calls } = recorded(projectApi());
		const outcome = await resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
			projectRequest(),
			transport,
		);
		expect(outcome.action).toBe("create");
		expect(outcome.physicalId).toBe("prj_1");
		expect(outcome.outputs.name).toBe("storefront");
		expect(outcome.contract).toBe("hobo.resource-resolver/v1");
		expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
		for (const call of calls) {
			expect(call.url.startsWith("https://api.vercel.com/")).toBe(true);
		}
	});

	it("creates exactly once when reconciled twice", async () => {
		const { transport, calls } = recorded(projectApi());
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID);
		const first = await resolver.reconcile(projectRequest(), transport);
		const second = await resolver.reconcile(projectRequest(), transport);
		expect(second.physicalId).toBe(first.physicalId);
		expect(second.action).toBe("adopt");
		expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});

	it("reports noop when the request already names the resource", async () => {
		const { transport, calls } = recorded(
			projectApi([{ id: "prj_9", name: "storefront", framework: "nextjs" }]),
		);
		const outcome = await resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
			projectRequest({
				ref: {
					slot: "web",
					productId: VERCEL_PROJECT_PRODUCT_ID,
					logicalId: "storefront",
					physicalId: "prj_9",
				},
			}),
			transport,
		);
		expect(outcome.action).toBe("noop");
		expect(outcome.physicalId).toBe("prj_9");
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
	});

	it("applies mutable deltas to an existing project", async () => {
		const { transport, calls } = recorded(
			projectApi([{ id: "prj_9", name: "storefront", framework: "remix" }]),
		);
		const outcome = await resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
			projectRequest({
				desired: { framework: "nextjs", buildCommand: "pnpm build" },
			}),
			transport,
		);
		expect(outcome.action).toBe("update");
		expect(outcome.physicalId).toBe("prj_9");
		expect(outcome.outputs.framework).toBe("nextjs");
		expect(calls.map((call) => call.method)).toEqual(["GET", "PATCH"]);
	});

	it("reads an existing project and reports absence as undefined", async () => {
		const present = recorded(projectApi([{ id: "prj_9", name: "storefront" }]));
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID);
		const found = await resolver.read?.(projectRequest(), present.transport);
		expect(found?.physicalId).toBe("prj_9");
		const empty = recorded(projectApi());
		expect(
			await resolver.read?.(projectRequest(), empty.transport),
		).toBeUndefined();
	});

	it("deletes, and treats an already-absent project as deleted", async () => {
		const { transport, calls } = recorded(
			projectApi([{ id: "prj_9", name: "storefront", accountId: "team_hobo" }]),
		);
		const approved: unknown[] = [];
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectDeletion: async (scope) => {
				approved.push(scope);
				return true;
			},
		});
		const request = projectRequest({
			ref: {
				slot: "web",
				productId: VERCEL_PROJECT_PRODUCT_ID,
				logicalId: "storefront",
				physicalId: "prj_9",
			},
			desired: { operationId: "delete-1" },
		});
		await resolver.delete(request, transport);
		await resolver.delete(request, transport);
		expect(calls.map((call) => call.method)).toEqual(["GET", "DELETE", "GET"]);
		expect(approved).toEqual([
			{ teamId: "team_hobo", projectId: "prj_9", operationId: "delete-1" },
		]);
	});

	it("does not delete an existing project selected only by name", async () => {
		const { transport, calls } = recorded(
			projectApi([{ id: "prj_9", name: "storefront", accountId: "team_hobo" }]),
		);
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
		});
		await expect(resolver.delete(projectRequest(), transport)).rejects.toThrow(
			/physical ID and independent deletion authorization/u,
		);
		expect(calls.every((call) => call.method !== "DELETE")).toBe(true);
	});

	it("does not delete a pinned project without approval for the exact scope", async () => {
		for (const proof of [undefined, async () => false]) {
			const { transport, calls } = recorded(
				projectApi([
					{ id: "prj_9", name: "storefront", accountId: "team_hobo" },
				]),
			);
			const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
				teamId: "team_hobo",
				...(proof ? { verifyProjectDeletion: proof } : undefined),
			});
			const request = projectRequest({
				ref: {
					slot: "web",
					productId: VERCEL_PROJECT_PRODUCT_ID,
					logicalId: "storefront",
					physicalId: "prj_9",
				},
				desired: { operationId: "delete-1" },
			});
			await expect(resolver.delete(request, transport)).rejects.toThrow(
				/deletion authorization/u,
			);
			expect(calls.every((call) => call.method !== "DELETE")).toBe(true);
		}
	});

	it("does not adopt or update a same-name project without independent control evidence", async () => {
		const { transport, calls } = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "remix",
				},
			]),
		);
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectControl: null,
		});
		await expect(
			resolver.reconcile(
				projectRequest({ desired: { operationId: "deploy-1" } }),
				transport,
			),
		).rejects.toThrow(/project control authorization/u);
		await expect(
			resolver.read?.(
				projectRequest({ desired: { operationId: "deploy-1" } }),
				transport,
			),
		).rejects.toThrow(/project control authorization/u);
		expect(calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("rechecks project control before an update and binds it to the requested intent", async () => {
		const { transport, calls } = recorded(
			projectApi([
				{
					id: "prj_9",
					name: "storefront",
					accountId: "team_hobo",
					framework: "remix",
				},
			]),
		);
		const approvals: unknown[] = [];
		const resolver = resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
			verifyProjectControl: async (scope) => {
				approvals.push(scope);
				return scope.action !== "update";
			},
		});
		await expect(
			resolver.reconcile(
				projectRequest({ desired: { operationId: "deploy-1" } }),
				transport,
			),
		).rejects.toThrow(/project control authorization/u);
		expect(approvals).toEqual([
			{
				teamId: "team_hobo",
				projectId: "prj_9",
				operationId: "deploy-1",
				action: "adopt",
				desired: { framework: "nextjs", operationId: "deploy-1" },
			},
			{
				teamId: "team_hobo",
				projectId: "prj_9",
				operationId: "deploy-1",
				action: "update",
				desired: { framework: "nextjs", operationId: "deploy-1" },
			},
		]);
		expect(calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("carries teamId onto every call when the token is team scoped", async () => {
		const { transport, calls } = recorded(projectApi());
		await resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
			teamId: "team_hobo",
		}).reconcile(projectRequest(), transport);
		for (const call of calls) {
			expect(call.url).toContain("teamId=team_hobo");
		}
	});

	it("never sends the credential anywhere but the authorization header", async () => {
		const { transport, calls } = recorded(projectApi());
		await resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
			projectRequest(),
			transport,
		);
		for (const call of calls) {
			expect(call.headers.authorization).toBe("Bearer vercel-api-token-value");
			expect(call.url).not.toContain("vercel-api-token-value");
			expect(call.body ?? "").not.toContain("vercel-api-token-value");
		}
	});
	it("does not expose credential material in a transport failure", async () => {
		const transport: HttpTransport = async () => {
			throw new Error("failed with vercel-api-token-value");
		};
		await expect(
			resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
				projectRequest(),
				transport,
			),
		).rejects.toThrow("Vercel API transport failed");
	});
});

describe("vercel.edge-config/v1 resolver", () => {
	it("creates an edge config when the list has no matching slug", async () => {
		const { transport, calls } = recorded(edgeConfigApi());
		const outcome = await resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID).reconcile(
			edgeConfigRequest(),
			transport,
		);
		expect(outcome.action).toBe("create");
		expect(outcome.physicalId).toBe("ecfg_1");
		expect(outcome.outputs.slug).toBe("flags");
		expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
	});

	it("creates exactly once when reconciled twice", async () => {
		const { transport, calls } = recorded(edgeConfigApi());
		const resolver = resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID);
		const first = await resolver.reconcile(edgeConfigRequest(), transport);
		const second = await resolver.reconcile(edgeConfigRequest(), transport);
		expect(second.physicalId).toBe(first.physicalId);
		expect(second.action).toBe("adopt");
		expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});

	it("renames an edge config the request already names", async () => {
		const { transport, calls } = recorded(
			edgeConfigApi([{ id: "ecfg_9", slug: "old-flags" }]),
		);
		const outcome = await resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID).reconcile(
			edgeConfigRequest({
				ref: {
					slot: "kv",
					productId: VERCEL_EDGE_CONFIG_PRODUCT_ID,
					logicalId: "flags",
					physicalId: "ecfg_9",
				},
			}),
			transport,
		);
		expect(outcome.action).toBe("update");
		expect(outcome.outputs.slug).toBe("flags");
		expect(calls.map((call) => call.method)).toEqual(["GET", "PUT"]);
	});

	it("reads by id and by discovered slug", async () => {
		const { transport } = recorded(
			edgeConfigApi([{ id: "ecfg_9", slug: "flags" }]),
		);
		const resolver = resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID);
		expect(
			(await resolver.read?.(edgeConfigRequest(), transport))?.physicalId,
		).toBe("ecfg_9");
		const empty = recorded(edgeConfigApi());
		expect(
			await resolver.read?.(edgeConfigRequest(), empty.transport),
		).toBeUndefined();
	});

	it("deletes by discovered id and succeeds when nothing is there", async () => {
		const { transport, calls } = recorded(
			edgeConfigApi([{ id: "ecfg_9", slug: "flags" }]),
		);
		const resolver = resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID);
		await resolver.delete(edgeConfigRequest(), transport);
		await resolver.delete(edgeConfigRequest(), transport);
		expect(calls.map((call) => call.method)).toEqual([
			"GET",
			"GET",
			"DELETE",
			"GET",
		]);
	});

	it("treats a 404 on an explicitly named delete as success", async () => {
		const { transport } = recorded(always(notFound()));
		await expect(
			resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID).delete(
				edgeConfigRequest({
					ref: {
						slot: "kv",
						productId: VERCEL_EDGE_CONFIG_PRODUCT_ID,
						logicalId: "flags",
						physicalId: "ecfg_gone",
					},
				}),
				transport,
			),
		).resolves.toBeUndefined();
	});
});

describe("vercel resolver failure modes", () => {
	it("maps a vercel error body to a redacted provider refusal", async () => {
		const { transport } = recorded(
			always(
				json(403, {
					error: {
						code: "forbidden",
						message: "token sk-live-ABCDEFGH1234 cannot create projects",
					},
				}),
			),
		);
		const run = () =>
			resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
				projectRequest(),
				transport,
			);
		expect(await codeOf(run)).toBe("RESOLVER_PROVIDER_REJECTED");
		const message = await messageOf(run);
		expect(message).toContain("forbidden");
		expect(message).toContain("[redacted]");
		expect(message).not.toContain("sk-live-ABCDEFGH1234");
	});

	it("maps a non-JSON success body to an unparseable output", async () => {
		const { transport } = recorded((request) =>
			request.method === "GET"
				? notFound()
				: { status: 200, headers: {}, body: "<html>nope</html>" },
		);
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
					projectRequest(),
					transport,
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("maps a success body missing a documented field to unparseable", async () => {
		const { transport } = recorded((request) =>
			request.method === "GET" ? notFound() : json(200, { name: "storefront" }),
		);
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
					projectRequest(),
					transport,
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("maps a non-array list body to unparseable", async () => {
		const { transport } = recorded(always(json(200, { edgeConfigs: [] })));
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_EDGE_CONFIG_PRODUCT_ID).reconcile(
					edgeConfigRequest(),
					transport,
				),
			),
		).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});

	it("refuses a credentialRef that is not a locator", async () => {
		const { transport } = recorded(projectApi());
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
					projectRequest({ credentialRef: "vercel-token" }),
					transport,
				),
			),
		).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
	});

	it("refuses a locator whose scheme is not a registered custody scheme", async () => {
		const { transport } = recorded(projectApi());
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
					projectRequest({ credentialRef: "https://example.test/token" }),
					transport,
				),
			),
		).toBe("RESOLVER_CREDENTIAL_NOT_A_REF");
	});

	it("refuses when custody cannot answer for the locator", async () => {
		const { transport } = recorded(projectApi());
		const rejecting = {
			resolveCredential: async () => {
				throw new Error("no such secret");
			},
		};
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID, rejecting).reconcile(
					projectRequest(),
					transport,
				),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
		const message = await messageOf(() =>
			resolverFor(VERCEL_PROJECT_PRODUCT_ID, rejecting).reconcile(
				projectRequest(),
				transport,
			),
		);
		expect(message).toContain("deposit");
	});

	it("refuses when custody returns an empty value", async () => {
		const { transport } = recorded(projectApi());
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID, {
					resolveCredential: async () => "   ",
				}).reconcile(projectRequest(), transport),
			),
		).toBe("RESOLVER_CREDENTIAL_MISSING");
	});

	it("refuses a desired setting of the wrong type rather than dropping it", async () => {
		const { transport } = recorded(projectApi());
		expect(
			await codeOf(() =>
				resolverFor(VERCEL_PROJECT_PRODUCT_ID).reconcile(
					projectRequest({ desired: { framework: 7 } }),
					transport,
				),
			),
		).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});

	it("keeps the transport guard pointed at the documented endpoints", () => {
		expect(VERCEL_RESOLVER_TRANSPORT_POLICY.allowedHosts).toEqual([
			"api.vercel.com",
		]);
		expect(VERCEL_RESOLVER_TRANSPORT_POLICY.allowedPathPrefixes).toEqual([
			"/v1/global-config",
			"/v1/storage/stores",
			"/v9/projects",
			"/v11/projects",
		]);
	});
});
