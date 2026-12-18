import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { gitRepositoryEnvironment } from "@hobo/ci-agent-core/git";
import { createEmulator } from "emulate";
import { buildSchema, type GraphQLSchema, graphql } from "graphql";

const API = "https://api.github.com";
const MAINTAINER_TOKEN = "emulated-maintainer-token";
const UNSIGNED_COMMITS = ["-c", "commit.gpgsign=false"] as const;
const FIXED_IDENTITY = {
	GIT_AUTHOR_NAME: "Maintainer",
	GIT_AUTHOR_EMAIL: "maintainer@example.com",
	GIT_COMMITTER_NAME: "Maintainer",
	GIT_COMMITTER_EMAIL: "maintainer@example.com",
	GIT_AUTHOR_DATE: "1794312000 +0000",
	GIT_COMMITTER_DATE: "1794312000 +0000",
};
const FAILED_CONCLUSIONS = new Set([
	"failure",
	"timed_out",
	"cancelled",
	"startup_failure",
	"action_required",
]);

let githubSchema: GraphQLSchema | undefined;
function publishedGithubSchema(): GraphQLSchema {
	githubSchema ??= buildSchema(
		gunzipSync(
			readFileSync(
				new URL("../../contracts/github-schema.graphql.gz", import.meta.url),
			),
		).toString("utf8"),
	);
	return githubSchema;
}

type Json =
	| string
	| number
	| boolean
	| null
	| readonly Json[]
	| { readonly [key: string]: Json };
type GraphqlRequestBody = {
	query: string;
	variables?: { readonly [name: string]: Json };
};

type RestPull = {
	number: number;
	node_id: string;
	draft: boolean;
	created_at: string;
	labels: { name: string }[];
	head: { ref: string; sha: string; repo: { full_name: string } | null };
	base: { ref: string; repo: { full_name: string } };
};
type RestCheckRun = {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	output: { title: string | null; summary: string | null };
};
type RestAnnotation = { path: string; message: string; start_line: number };

export type EmulatedGithub = Awaited<ReturnType<typeof startEmulatedGithub>>;

export async function startEmulatedGithub(options: {
	owner: string;
	name: string;
	mergeQueueBranches?: readonly string[];
}) {
	const repository = `${options.owner}/${options.name}`;
	const appId = 4242;
	const installationId = 7;
	const emulator = await createEmulator({
		service: "github",
		port: 0,
		seed: {
			github: {
				users: [{ login: "maintainer" }],
				orgs: [
					{
						login: options.owner,
						members: [{ login: "maintainer", role: "admin" }],
					},
				],
				tokens: {
					[MAINTAINER_TOKEN]: {
						login: "maintainer",
						scopes: ["repo", "admin:org"],
					},
				},
				repos: [
					{
						owner: options.owner,
						name: options.name,
						default_branch: "main",
						auto_init: false,
					},
				],
				apps: [
					{
						app_id: appId,
						slug: "hobo-ci",
						name: "HoBo CI",
						permissions: {
							contents: "write",
							pull_requests: "write",
							issues: "write",
							checks: "read",
							administration: "read",
							metadata: "read",
						},
						installations: [
							{
								installation_id: installationId,
								account: options.owner,
								repository_selection: "all",
							},
						],
					},
				],
			},
		},
	});
	const privateKey =
		emulator.generatedSecrets.find(
			(secret) =>
				secret.kind === "github.app_private_key" && secret.id === String(appId),
		)?.value ?? "";
	const workspace = mkdtempSync(join(tmpdir(), "hobo-emulated-github-"));
	const remote = join(workspace, "remote.git");
	const mergeQueue: { number: number; headSha: string; enqueuedAt: string }[] =
		[];
	const labelEvents = new Map<number, { name: string; at: string }[]>();
	const commitStatuses = new Map<
		string,
		{ context: string; state: string; description: string }[]
	>();
	const rulesetRequiredChecks = new Map<string, string[]>();
	const mirrored = new Set<string>();
	const mergeQueueBranches = new Set(options.mergeQueueBranches ?? ["main"]);

	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", [...UNSIGNED_COMMITS, ...args], {
			cwd,
			encoding: "utf8",
			env: { ...gitRepositoryEnvironment(), ...FIXED_IDENTITY },
		}).trim();
	git(workspace, "init", "-q", "--bare", remote);

	async function rest<T>(
		method: string,
		path: string,
		body?: Json,
		token = MAINTAINER_TOKEN,
	): Promise<{ status: number; json: T }> {
		const response = await fetch(`${emulator.url}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"Content-Type": "application/json",
			},
			body: body === undefined ? null : JSON.stringify(body),
		});
		const text = await response.text();
		return { status: response.status, json: text ? JSON.parse(text) : {} };
	}
	const repoPath = `/repos/${repository}`;

	async function mirrorTree(tree: string): Promise<void> {
		if (mirrored.has(tree)) return;
		const entries = git(remote, "ls-tree", tree)
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [meta = "", path = ""] = line.split("\t");
				const [mode = "", type = "", sha = ""] = meta.split(" ");
				return { mode, type, sha, path };
			});
		for (const entry of entries) {
			if (entry.type === "tree") await mirrorTree(entry.sha);
			else
				await rest("POST", `${repoPath}/git/blobs`, {
					content: execFileSync("git", ["cat-file", "blob", entry.sha], {
						cwd: remote,
						env: gitRepositoryEnvironment(),
					}).toString("base64"),
					encoding: "base64",
				});
		}
		const created = await rest<{ sha: string }>(
			"POST",
			`${repoPath}/git/trees`,
			{ tree: entries },
		);
		if (created.json.sha !== tree)
			throw new Error(`emulated GitHub stored tree ${tree} differently`);
		mirrored.add(tree);
	}

	async function mirrorCommit(commit: string): Promise<void> {
		if (mirrored.has(commit)) return;
		const raw = execFileSync("git", ["cat-file", "commit", commit], {
			cwd: remote,
			encoding: "utf8",
			env: gitRepositoryEnvironment(),
		});
		const headerEnd = raw.indexOf("\n\n");
		const header = raw.slice(0, headerEnd).split("\n");
		const message = raw.slice(headerEnd + 2);
		const field = (name: string) =>
			header
				.filter((line) => line.startsWith(`${name} `))
				.map((line) => line.slice(name.length + 1));
		const person = (line = "") => {
			const parsed = /^(.*) <(.*)> (\d+) \+0000$/.exec(line);
			if (!parsed)
				throw new Error("emulated GitHub mirrors only UTC, unsigned commits");
			return {
				name: parsed[1] ?? "",
				email: parsed[2] ?? "",
				date: new Date(Number(parsed[3]) * 1000)
					.toISOString()
					.replace(".000Z", "Z"),
			};
		};
		if (header.some((line) => line.startsWith("gpgsig")))
			throw new Error("emulated GitHub mirrors only unsigned commits");
		const parents = field("parent");
		for (const parent of parents) await mirrorCommit(parent);
		const tree = field("tree")[0] ?? "";
		await mirrorTree(tree);
		const created = await rest<{ sha: string }>(
			"POST",
			`${repoPath}/git/commits`,
			{
				message,
				tree,
				parents,
				author: person(field("author")[0]),
				committer: person(field("committer")[0]),
			},
		);
		if (created.json.sha !== commit)
			throw new Error(`emulated GitHub stored commit ${commit} differently`);
		mirrored.add(commit);
	}

	async function openPulls(): Promise<RestPull[]> {
		const pulls = await rest<RestPull[]>(
			"GET",
			`${repoPath}/pulls?state=open&per_page=100`,
		);
		return Promise.all(
			pulls.json.map(
				async (pull) =>
					(await rest<RestPull>("GET", `${repoPath}/pulls/${pull.number}`))
						.json,
			),
		);
	}

	async function syncGitToGithub(): Promise<void> {
		const branches = git(
			remote,
			"for-each-ref",
			"--format=%(refname:short) %(objectname)",
			"refs/heads",
		)
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [branch = "", sha = ""] = line.split(" ");
				return { branch, sha };
			});
		for (const { branch, sha } of branches) {
			await mirrorCommit(sha);
			const existing = await rest("GET", `${repoPath}/git/ref/heads/${branch}`);
			if (existing.status === 404)
				await rest("POST", `${repoPath}/git/refs`, {
					ref: `refs/heads/${branch}`,
					sha,
				});
			else
				await rest("PATCH", `${repoPath}/git/refs/heads/${branch}`, {
					sha,
					force: true,
				});
		}
		for (const pull of await openPulls()) {
			const head = branches.find((branch) => branch.branch === pull.head.ref);
			if (head)
				git(remote, "update-ref", `refs/pull/${pull.number}/head`, head.sha);
		}
	}

	const pushedHead = (pull: RestPull) =>
		git(
			remote,
			"for-each-ref",
			"--format=%(objectname)",
			`refs/heads/${pull.head.ref}`,
		) || pull.head.sha;

	function pullRequestView(pull: RestPull) {
		return {
			id: pull.node_id,
			number: pull.number,
			headRefOid: pushedHead(pull),
			headRefName: pull.head.ref,
			baseRefName: pull.base.ref,
			isCrossRepository: pull.head.repo?.full_name !== pull.base.repo.full_name,
			isDraft: pull.draft,
			createdAt: pull.created_at,
			labels: () => ({ nodes: pull.labels.map(({ name }) => ({ name })) }),
			files: async () => {
				const files = await rest<{ filename: string }[]>(
					"GET",
					`${repoPath}/pulls/${pull.number}/files?per_page=100`,
				);
				return {
					nodes: files.json.map(({ filename }) => ({ path: filename })),
					pageInfo: { hasNextPage: false },
				};
			},
			timelineItems: () => ({
				nodes: (labelEvents.get(pull.number) ?? []).map((event) => ({
					__typename: "LabeledEvent",
					createdAt: event.at,
					label: { name: event.name },
				})),
			}),
		};
	}

	async function statusCheckRollup(oid: string, token: string) {
		const runs = await rest<{
			total_count: number;
			check_runs: RestCheckRun[];
		}>(
			"GET",
			`${repoPath}/commits/${oid}/check-runs?per_page=50`,
			undefined,
			token,
		);
		const listedRuns = runs.status === 200 ? runs.json.check_runs : [];
		const latestRuns = [...listedRuns]
			.sort((left, right) => right.id - left.id)
			.filter(
				(run, index, sorted) =>
					sorted.findIndex((other) => other.name === run.name) === index,
			);
		const latestStatuses = [...(commitStatuses.get(oid) ?? [])]
			.reverse()
			.filter(
				(status, index, sorted) =>
					sorted.findIndex((other) => other.context === status.context) ===
					index,
			);
		if (latestRuns.length === 0 && latestStatuses.length === 0) return null;
		const pending =
			latestRuns.some((run) => run.status !== "completed") ||
			latestStatuses.some((status) => status.state === "pending");
		const failed =
			latestRuns.some((run) => FAILED_CONCLUSIONS.has(run.conclusion ?? "")) ||
			latestStatuses.some((status) => status.state === "failure");
		const errored = latestStatuses.some((status) => status.state === "error");
		const state = pending
			? "PENDING"
			: failed
				? "FAILURE"
				: errored
					? "ERROR"
					: "SUCCESS";
		return {
			state,
			contexts: {
				pageInfo: {
					hasNextPage: runs.status === 200 && runs.json.total_count > 50,
				},
				nodes: [
					...latestStatuses.map((status) => ({
						__typename: "StatusContext",
						context: status.context,
						state: status.state.toUpperCase(),
						description: status.description,
					})),
					...latestRuns.map((run) => ({
						__typename: "CheckRun",
						name: run.name,
						conclusion: run.conclusion ? run.conclusion.toUpperCase() : null,
						title: run.output.title,
						summary: run.output.summary,
						annotations: async () => {
							const annotations = await rest<
								RestAnnotation[] | { check_annotations: RestAnnotation[] }
							>(
								"GET",
								`${repoPath}/check-runs/${run.id}/annotations`,
								undefined,
								token,
							);
							const listed = Array.isArray(annotations.json)
								? annotations.json
								: annotations.json.check_annotations;
							return {
								nodes: listed.map((annotation) => ({
									path: annotation.path,
									message: annotation.message,
									location: { start: { line: annotation.start_line } },
								})),
							};
						},
					})),
				],
			},
		};
	}

	function repositoryView(token: string) {
		return {
			defaultBranchRef: async () => ({
				name: (await rest<{ default_branch: string }>("GET", repoPath)).json
					.default_branch,
			}),
			ref: async ({ qualifiedName }: { qualifiedName: string }) => {
				const branch = qualifiedName.replace(/^refs\/heads\//, "");
				const found = await rest<{ object: { sha: string } }>(
					"GET",
					`${repoPath}/git/ref/heads/${branch}`,
				);
				if (found.status !== 200) return null;
				return {
					target: { __typename: "Commit", oid: found.json.object.sha },
					branchProtectionRule: async () => {
						const protection = await rest<{
							required_status_checks?: { contexts: string[] } | null;
						}>(
							"GET",
							`${repoPath}/branches/${branch}/protection`,
							undefined,
							token,
						);
						if (protection.status !== 200) return null;
						const required = protection.json.required_status_checks;
						return {
							requiresStatusChecks: Boolean(required),
							requiredStatusCheckContexts: required?.contexts ?? [],
						};
					},
					rules: () => ({
						nodes: (rulesetRequiredChecks.has(branch)
							? [rulesetRequiredChecks.get(branch) ?? []]
							: []
						).map((contexts) => ({
							type: "REQUIRED_STATUS_CHECKS",
							parameters: {
								__typename: "RequiredStatusChecksParameters",
								requiredStatusChecks: contexts.map((context) => ({ context })),
							},
						})),
					}),
				};
			},
			mergeQueue: ({ branch }: { branch: string }) =>
				mergeQueueBranches.has(branch)
					? {
							entries: async () => {
								const pulls = await openPulls();
								return {
									nodes: mergeQueue.flatMap((entry, position) => {
										const pull = pulls.find(
											(open) => open.number === entry.number,
										);
										return pull
											? [
													{
														position,
														enqueuedAt: entry.enqueuedAt,
														pullRequest: pullRequestView(pull),
													},
												]
											: [];
									}),
								};
							},
						}
					: null,
			pullRequests: async ({ labels }: { labels: string[] }) => {
				const queued = new Set(mergeQueue.map((entry) => entry.number));
				const pulls = (await openPulls())
					.filter((pull) =>
						labels.every((label) =>
							pull.labels.some((applied) => applied.name === label),
						),
					)
					.filter((pull) => !queued.has(pull.number))
					.sort((a, b) => a.created_at.localeCompare(b.created_at));
				return { nodes: pulls.map(pullRequestView) };
			},
			object: async ({ oid }: { oid: string }) => ({
				__typename: "Commit",
				statusCheckRollup: () => statusCheckRollup(oid, token),
			}),
		};
	}

	async function pullByNodeId(id: string): Promise<RestPull> {
		const pull = (await openPulls()).find((open) => open.node_id === id);
		if (!pull) throw new Error("Could not resolve to a PullRequest");
		return pull;
	}

	const resolvers = {
		repository: (
			{ owner, name }: { owner: string; name: string },
			context: { token: string },
		) =>
			`${owner}/${name}` === repository ? repositoryView(context.token) : null,
		enqueuePullRequest: async ({
			input,
		}: {
			input: { pullRequestId: string; expectedHeadOid: string };
		}) => {
			const pull = await pullByNodeId(input.pullRequestId);
			const head = pushedHead(pull);
			if (head !== input.expectedHeadOid)
				throw new Error("The pull request's head moved since it was read");
			if (!mergeQueue.some((entry) => entry.number === pull.number))
				mergeQueue.push({
					number: pull.number,
					headSha: head,
					enqueuedAt: new Date().toISOString(),
				});
			return {
				mergeQueueEntry: {
					position: mergeQueue.findIndex(
						(entry) => entry.number === pull.number,
					),
				},
			};
		},
		addComment: async (
			{ input }: { input: { subjectId: string; body: string } },
			context: { token: string },
		) => {
			const pull = await pullByNodeId(input.subjectId);
			const posted = await rest(
				"POST",
				`${repoPath}/issues/${pull.number}/comments`,
				{ body: input.body },
				context.token,
			);
			if (posted.status !== 201)
				throw new Error("Resource not accessible by integration");
			return { clientMutationId: null };
		},
	};

	const graphqlRequests: string[] = [];
	async function answerGraphql(request: Request): Promise<Response> {
		const token = (request.headers.get("Authorization") ?? "").replace(
			/^Bearer /,
			"",
		);
		const body: GraphqlRequestBody = await request.json();
		graphqlRequests.push(
			/^\s*(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? "",
		);
		await syncGitToGithub();
		const result = await graphql({
			schema: publishedGithubSchema(),
			source: body.query,
			variableValues: body.variables,
			rootValue: resolvers,
			contextValue: { token },
		});
		return Response.json(result);
	}

	const routedFetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		if (request.url === `${API}/graphql`) return answerGraphql(request);
		if (request.url.startsWith(`${API}/`))
			return fetch(
				new Request(request.url.replace(API, emulator.url), request),
			);
		return fetch(request);
	};

	return {
		repository,
		appId: String(appId),
		privateKey,
		installationId,
		remote,
		mergeQueue,
		graphqlRequests,
		fetch: routedFetch,
		rest,
		syncGitToGithub,
		commit(branch: string, files: Record<string, string>, from?: string) {
			const start = from ?? branch;
			const parent =
				git(
					remote,
					"for-each-ref",
					"--format=%(objectname)",
					`refs/heads/${start}`,
				) || undefined;
			const index = join(workspace, "index");
			const withIndex = (...args: string[]) =>
				execFileSync("git", [...UNSIGNED_COMMITS, ...args], {
					cwd: remote,
					encoding: "utf8",
					env: {
						...gitRepositoryEnvironment(),
						...FIXED_IDENTITY,
						GIT_INDEX_FILE: index,
					},
				}).trim();
			rmSync(index, { force: true });
			if (parent) withIndex("read-tree", parent);
			for (const [path, text] of Object.entries(files)) {
				const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
					cwd: remote,
					input: text,
					encoding: "utf8",
					env: gitRepositoryEnvironment(),
				}).trim();
				withIndex(
					"update-index",
					"--add",
					"--cacheinfo",
					`100644,${blob},${path}`,
				);
			}
			const tree = withIndex("write-tree");
			const commit = withIndex(
				"commit-tree",
				tree,
				...(parent ? ["-p", parent] : []),
				"-m",
				`change ${branch}`,
			);
			git(remote, "update-ref", `refs/heads/${branch}`, commit);
			return commit;
		},
		async openPullRequest(head: string, base = "main") {
			await syncGitToGithub();
			const created = await rest<{ number: number }>(
				"POST",
				`${repoPath}/pulls`,
				{
					title: head,
					head,
					base,
				},
			);
			if (created.status !== 201)
				throw new Error(
					`emulated GitHub refused the pull request (${created.status})`,
				);
			await syncGitToGithub();
			return created.json.number;
		},
		async label(number: number, name: string) {
			await rest("POST", `${repoPath}/issues/${number}/labels`, {
				labels: [name],
			});
			labelEvents.set(number, [
				...(labelEvents.get(number) ?? []),
				{ name, at: new Date().toISOString() },
			]);
		},
		requireChecksByRuleset(branch: string, contexts: string[]) {
			rulesetRequiredChecks.set(branch, contexts);
		},
		async setCommitStatus(
			sha: string,
			context: string,
			state: "pending" | "success" | "failure" | "error",
			description: string,
		) {
			await syncGitToGithub();
			commitStatuses.set(sha, [
				...(commitStatuses.get(sha) ?? []),
				{ context, state, description },
			]);
		},
		requireStatusChecks(branch: string, contexts: string[]) {
			return rest("PUT", `${repoPath}/branches/${branch}/protection`, {
				required_status_checks: { strict: false, contexts },
				enforce_admins: false,
				required_pull_request_reviews: null,
				restrictions: null,
			});
		},
		async completeCheck(
			headSha: string,
			conclusion: string,
			output: {
				title: string;
				summary: string;
				annotations?: { path: string; line: number; message: string }[];
			},
		) {
			await syncGitToGithub();
			return rest("POST", `${repoPath}/check-runs`, {
				name: "test",
				head_sha: headSha,
				status: "completed",
				conclusion,
				output: {
					title: output.title,
					summary: output.summary,
					annotations: (output.annotations ?? []).map((annotation) => ({
						path: annotation.path,
						start_line: annotation.line,
						end_line: annotation.line,
						annotation_level: "failure",
						message: annotation.message,
					})),
				},
			});
		},
		async comments(number: number) {
			return (
				await rest<{ body: string; user: { login: string } }[]>(
					"GET",
					`${repoPath}/issues/${number}/comments`,
				)
			).json;
		},
		async pull(number: number) {
			return (await rest<RestPull>("GET", `${repoPath}/pulls/${number}`)).json;
		},
		branchSha(branch: string) {
			return git(remote, "rev-parse", `refs/heads/${branch}`);
		},
		async close() {
			await emulator.close();
			rmSync(workspace, { recursive: true, force: true });
		},
	};
}
