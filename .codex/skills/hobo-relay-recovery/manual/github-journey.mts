import fc from "fast-check";
import assert from "node:assert/strict";

import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { githubRepo } from "../scripts/github-journey.mts";
import { production } from "../scripts/observe.mts";
import { appKeys } from "../scripts/managed.mts";

import { fixture, repo } from "./github-fixture.mts";
test("only canonical GitHub checkout origins identify the target", () => {
	for (const root of [
		"https://github.com/",
		"git@github.com:",
		"ssh://git@github.com/",
	])
		assert.equal(githubRepo(root + repo + ".git"), repo);
	for (const value of [
		"https://example.org/widget/relay",
		"https://github.com/owner/..",
		"https://github.com/owner/thing?x",
		"https://github.com/owner/thing/another",
		"https://token@github.com/other/repo",
	])
		assert.equal(githubRepo(value), undefined);
});
test("manifest conversion, install, link and restart reuse one verified identity", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "journey-"));
	const record = join(work.path, "receipt");
	const { flow, open, start, state, port } = fixture(record);
	const pinned = open(true);
	for (const step of ["review", "create", "install", "authorize"] as const) {
		assert.equal(await pinned.inspect(step), undefined);
		assert.equal(pinned.get().issue, "REPORTED");
	}
	const { query, browser } = await start();
	const bad = new URLSearchParams(query);
	bad.append("state", "other");
	assert.equal(await flow.callback(query, "wrong"), false);
	assert.equal(await flow.callback(bad, browser), false);
	assert.equal(state.conversions, 0);
	assert.deepEqual(
		await Promise.all([
			flow.callback(query, browser),
			flow.callback(query, browser),
		]),
		[true, false],
	);
	assert.deepEqual([...port.names()].sort(), [...appKeys].sort());
	assert.equal(await flow.callback(query, browser), false);
	assert.equal(state.conversions, 1);
	assert.equal(flow.get().action, "install", JSON.stringify(flow.get()));
	assert.deepEqual(await flow.inspect("install"), {
		kind: "navigate",
		url: "https://github.com/apps/fixture/installations/new",
	});
	assert.equal(await flow.inspect("install"), undefined);
	const resumed = open();
	assert.equal(await resumed.inspect("install"), undefined);
	assert.equal(resumed.get().action, "wait");
	state.installed = true;
	state.ready = false;
	await resumed.inspect();
	assert.equal(resumed.get().phase, "installed");
	assert.equal(resumed.get().action, "check");
	state.ready = true;
	state.principal = false;
	assert.equal(await resumed.inspect("authorize"), undefined);
	assert.equal(state.probes, 0);
	state.principal = true;
	assert.deepEqual(await resumed.inspect("authorize"), {
		kind: "navigate",
		url: production + "/ci/app-registration/existing?repository=widget%2Frelay",
	});
	assert.equal(await resumed.inspect("authorize"), undefined);
	state.linked = true;
	const saved = open();
	const previous = state.probes;
	for (const action of [
		"check",
		"review",
		"create",
		"install",
		"authorize",
	] as const) {
		assert.equal(await saved.inspect(action), undefined);
		assert.equal(saved.get().action, "reuse");
	}
	assert.equal(state.probes, previous);
	assert(await saved.confirm());
	state.configured = false;
	assert(!(await saved.confirm()));
	assert.equal(saved.get().issue, "BINDING");
	state.configured = true;
	state.moved = true;
	assert(!(await saved.confirm()));
	assert.equal(saved.get().action, "check");
	state.moved = false;
	state.suspended = true;
	await saved.inspect();
	assert.equal(saved.get().action, "manage");
	state.denied = true;
	assert.equal(await saved.inspect("install"), undefined);
	assert.equal(saved.get().phase, "unknown");
	assert.equal(state.conversions, 1);
	assert.deepEqual(state.unexpected, []);
});
test("partial, expired and ambiguous creation never retry or persist conversion material", async () => {
	for (const outcome of ["lost", "expired", "race", "restart"]) {
		await using work = await mkdtempDisposable(join(tmpdir(), "journey-"));
		const record = join(work.path, "receipt");
		const { flow, open, start, state, port } = fixture(record);
		state.available = false;
		await flow.inspect("review");
		assert.equal(flow.get().phase, "locked");
		state.available = true;
		state.eligible = false;
		await flow.inspect("review");
		assert.equal(flow.get().phase, "locked");
		state.eligible = true;
		const { query, browser } = await start();
		if (outcome === "expired") state.time += 600001;
		if (outcome === "lost") state.malformed = true;
		if (outcome === "race") await port.put(appKeys[0], "prior");
		assert.equal(
			await (outcome === "restart" ? open() : flow).callback(query, browser),
			false,
		);
		const next = open();
		assert.equal(await next.inspect("review"), undefined);
		assert.equal(await next.inspect("create"), undefined);
		assert.equal(state.conversions, outcome === "lost" ? 1 : 0);
		assert.equal(port.names().length, outcome === "race" ? 1 : 0);
		const pending = await readFile(record + ".github", "utf8");
		for (const secret of [
			query.get("state")!,
			browser,
			"example",
			"PRIVATE KEY",
		])
			assert(!pending.includes(secret));
	}
});

test("arbitrary clicks, time, restarts and unavailable providers never reauthorize a linked target", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "github-traces-"));
	const { flow, open, start, state, port } = fixture(
		join(work.path, "journal"),
	);
	const { query, browser } = await start();
	assert(await flow.callback(query, browser));
	state.installed = true;
	state.linked = true;
	const record = appKeys.map((key) => port.listVersions(key));
	const versions = await Promise.all(record);
	const observation = fc.record({
		step: fc.constantFrom(
			"create" as const,
			"review" as const,
			"check" as const,
			"cancel" as const,
			"authorize" as const,
			"install" as const,
		),
		restart: fc.boolean(),
		denied: fc.boolean(),
		moved: fc.boolean(),
		available: fc.boolean(),
		ready: fc.boolean(),
		suspended: fc.boolean(),
		advance: fc.nat({ max: 1200000 }),
	});
	await fc.assert(
		fc.asyncProperty(
			fc.array(observation, { minLength: 1, maxLength: 12 }),
			async (trace) => {
				let current = open(true);
				for (const { step, restart, advance, ...inputs } of trace) {
					if (restart) current = open(true);
					Object.assign(state, inputs);
					state.time += advance;
					assert.equal(await current.inspect(step), undefined);
					assert(
						!["create", "install", "authorize"].includes(current.get().action),
					);
					if (
						inputs.ready &&
						inputs.available &&
						!inputs.denied &&
						!inputs.suspended &&
						!inputs.moved
					)
						assert.equal(current.get().action, "reuse");
				}
			},
		),
		{ seed: 191469, numRuns: 100 },
	);
	assert.equal(state.conversions, 1);
	assert.equal(state.probes, 0);
	assert.deepEqual(
		await Promise.all(appKeys.map((key) => port.listVersions(key))),
		versions,
	);
	assert.deepEqual(state.unexpected, []);
});
test("target changes cannot carry approvals, select a different App silently or escape a receipt", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "github-change-"));
	const record = join(work.path, "receipt");
	const { flow, start, open, state } = fixture(record);
	const old = flow.get().selection;
	await flow.inspect("review");
	assert(flow.select({ repo, ownerType: "Organization" }, old));
	assert(!flow.select({ repo: "other/repo" }, old));
	assert.equal(await flow.inspect("create"), undefined);
	assert.equal(flow.get().phase, "empty");
	const pending = flow.inspect("review");
	assert(!flow.select({ repo: "other/repo" }, flow.get().selection));
	await pending;
	await flow.inspect("cancel");
	const { query, browser } = await start();
	const change = () =>
		flow.select({ repo: "other/repo" }, flow.get().selection);
	assert(!change());
	assert(!open().select({ repo: "other/repo" }, flow.get().selection));
	assert(await flow.callback(query, browser));
	await flow.inspect("install");
	assert(!change());
	state.installed = true;
	await flow.inspect();
	assert(await flow.confirm());
	assert(flow.select({ repo, slug: "other" }, flow.get().selection));
	assert(!(await flow.confirm()));
	assert.equal(flow.get().action, "check");
	assert(!(await flow.callback(query, browser)));
	assert(flow.select({ repo, ownerType: "User" }, flow.get().selection));
	assert(!(await flow.confirm()));
	assert.equal(flow.get().issue, "OWNER");
	assert(flow.select({ repo, slug: "fixture" }, flow.get().selection));
	assert(await open().confirm());
	assert.equal(state.conversions, 1);
});

test("recovered selections only grant read-only discovery without a matching owner session", async () => {
	await using work = await mkdtempDisposable(
		join(tmpdir(), "github-discovery-"),
	);
	const record = join(work.path, "receipt");
	const selected = {
		repo: "someone/other",
		ownerType: "User" as const,
		slug: "existing",
	};
	const { flow, open, state } = fixture(record, async (target) => {
		assert.deepEqual(target, selected);
		return {
			state: "installed",
			code: "GITHUB_INSTALLED",
			app: { id: "999", slug: "existing" },
			installationId: "45",
		};
	});
	state.available = false;
	assert(flow.select(selected, flow.get().selection));
	const resumed = open(true);
	assert(!resumed.select({ repo }, flow.get().selection));
	for (const step of [
		"check",
		"review",
		"create",
		"install",
		"authorize",
	] as const) {
		assert.equal(await resumed.inspect(step), undefined);
		assert.equal(resumed.get().phase, "installed");
		assert.equal(resumed.get().action, "check");
		assert.equal(resumed.get().observed, "existing");
		assert.equal(
			resumed.get().settings,
			"https://github.com/settings/installations",
		);
		assert(!(await resumed.confirm()));
	}
	assert.equal(state.conversions, 0);
	assert.equal(state.probes, 0);
	assert.deepEqual(
		JSON.parse(await readFile(record + ".github-target", "utf8")),
		{ checkout: repo, target: selected },
	);
});

test("only a GitHub account, repository, optional App slug and account kind can be selected", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "github-names-"));
	const { flow } = fixture(join(work.path, "receipt"));
	const snapshot = flow.get();
	for (const target of [
		{ repo: "owner/.." },
		{ repo: "other/.git" },
		{ repo: "owner/repo?url=evil" },
		{ repo: "evil.com/name" },
		{ repo: "a/b/c" },
		{ repo: "owner/../other" },
		{ repo, slug: "https://evil.com/apps/app" },
		{ repo, slug: "../app" },
		{ repo, origin: "https://evil.com" },
		{ repo, existingApp: false },
		{ repo, slug: "app#t" },
	])
		assert(!flow.select(target, snapshot.selection));
	fc.assert(
		fc.property(
			fc.string({ maxLength: 120 }),
			fc.constantFrom("/", "%", "\\", "?", "#", "\n", "\0"),
			(v, sep) => {
				assert(
					!flow.select({ repo: "owner/" + v + sep + "x" }, snapshot.selection),
				);
				assert(
					!flow.select(
						{ repo, slug: "my" + v + sep + "app" },
						snapshot.selection,
					),
				);
			},
		),
		{ seed: 41948, numRuns: 300 },
	);
	assert.deepEqual(flow.get(), snapshot);
});

test("personal App registration on an organization repository recovers signed identifiers only with the expected runner scope", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "github-owners-"));
	const { flow, state, start, meta } = fixture(join(work.path, "receipt"));
	const { query, browser } = await start();
	assert(await flow.callback(query, browser));
	state.installed = true;
	state.missingIdentifiers = true;
	meta.owner = { login: "maintainer", type: "User", id: 44 };
	meta.permissions = {
		...meta.permissions,
		organization_self_hosted_runners: "write",
	};
	const selected = {
		repo,
		slug: "fixture",
		ownerType: "Organization" as const,
		appOwner: "maintainer",
		organizationRunners: true as const,
	};
	const id = "HOBO_CI_GITHUB_APP_ID";
	for (const input of [
		{ ...selected, appOwner: "widget" },
		{ ...selected, organizationRunners: undefined },
		selected,
	]) {
		assert(flow.select(input, flow.get().selection));
		assert.equal(flow.verifiedField(id), undefined);
		assert.equal(await flow.confirm(), input === selected);
	}
	assert.equal(flow.verifiedField(id), "123");
	assert.equal(flow.verifiedField("HOBO_CI_GITHUB_APP_CLIENT_ID"), "Iv1.test");
	assert.equal(flow.verifiedField("HOBO_CI_GITHUB_APP_PRIVATE_KEY"), undefined);
	state.moved = true;
	assert(!(await flow.confirm()));
	assert.equal(flow.verifiedField(id), undefined);
	assert.equal(state.conversions, 1);
});

test("past App activity prevents a duplicate even if the saved store is empty", async () => {
	await using work = await mkdtempDisposable(join(tmpdir(), "github-prior-"));
	const previous = { slug: "fixture", owner: "maintainer", number: 23 };
	const { flow, state } = fixture(join(work.path, "receipt"), async () => ({
		state: "unknown",
		code: "GITHUB_INCOMPLETE",
		previous,
	}));
	for (const step of ["review", "create", "authorize", "install"] as const) {
		assert.equal(await flow.inspect(step), undefined);
		assert.deepEqual(flow.get().previous, previous);
		assert.equal(flow.get().action, "check");
		assert(!(await flow.confirm()));
	}
	assert.equal(state.conversions, 0);
});
