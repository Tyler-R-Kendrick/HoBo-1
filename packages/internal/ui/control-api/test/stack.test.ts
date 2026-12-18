import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@hobo/core";
import { expect, it, type TestContext } from "vitest";
import { createControlApiServer } from "../src/index.js";
import { stackConsole } from "./support/stack-console.js";

const path = "/v1/operations/stack";
const read = { intent: "status" };
const headers = { "content-type": "application/json", authorization: "owner" };
async function fixture({ onTestFinished }: TestContext) {
	const hoboHome = mkdtempSync(join(tmpdir(), "stack-console-"));
	const { mount, flags, close } = stackConsole(hoboHome);
	const server = await createControlApiServer({ hoboHome, operations: mount });
	onTestFinished(async () => {
		await server.close();
		close();
		rmSync(hoboHome, { recursive: true, force: true });
	});
	const post = (input: JsonObject, extra: Record<string, string> = {}) =>
		fetch(server.url + path, {
			method: "POST",
			headers: { ...headers, ...extra },
			body: JSON.stringify(input),
		});
	return { flags, post, url: server.url };
}

it("serves scoped SDK evidence and executes each confirmed application command", async (ctx) => {
	const { post, flags, url } = await fixture(ctx);
	const spec = await (await fetch(`${url}/v1/openapi.json`)).json();
	expect(spec.paths[path].post.requestBody.required).toBe(true);
	const initial = await post(read, {
		authorization: "",
		cookie: "session=owner",
		origin: url,
	});
	expect(initial.status).toBe(200);
	expect(initial.headers.get("cache-control")).toContain("no-store");
	expect(initial.headers.has("access-control-allow-origin")).toBe(false);
	const status = await initial.json();
	expect(status).toMatchObject({
		status: "observed",
		active: false,
		receipt: null,
		recovery: null,
		review: {
			service: "app",
			generation: "one",
			database: "db",
			domain: "desk.example.org",
			fallback: "old.example.org",
			hold: null,
		},
	});
	const digest = status.review.digest;
	const apply = { intent: "apply", digest, confirm: true };
	const receipt = await (await post(apply)).json();
	expect(receipt).toMatchObject({
		status: "applied",
		active: true,
		receipt: {
			digest,
			certificate: "valid",
			dnsRevision: "published",
			url: "https://desk.example.org",
		},
		recovery: { rpoMet: true, rtoMet: true },
	});
	expect(await (await post(apply)).json()).toEqual(receipt);
	expect(flags).toMatchObject({ prepared: 3, dnsWrites: 1, captures: 1 });
	for (const [intent, result] of [
		["backup", "backed-up"],
		["drill", "drilled"],
	] as const) {
		const proof = await (await post({ intent, digest, confirm: true })).json();
		expect(proof).toMatchObject({
			status: result,
			active: true,
			receipt: receipt.receipt,
			recovery: { rpoMet: true, rtoMet: true },
		});
		expect(JSON.stringify(proof)).not.toMatch(
			/owner-proof|owner:\/\/|sqlite|backupKey|grant_id|secret/i,
		);
	}
});

it("refuses foreign origins, extra fields, unconfirmed writes, stale approvals and read-only sessions", async (ctx) => {
	const { post, flags, url } = await fixture(ctx);
	expect((await fetch(url + path)).status).toBe(405);
	expect(
		(await post(read, { origin: "https://other.example.org" })).status,
	).toBe(403);
	expect((await post(read, { cookie: "session=owner" })).status).toBe(403);
	expect(
		(await post(read, { authorization: "", "x-hobo-principal": "owner" }))
			.status,
	).toBe(403);
	expect((await post(read, { "content-type": "text/plain" })).status).toBe(415);
	expect((await post({ input: "a".repeat(33000) })).status).toBe(413);
	flags.attached = false;
	expect((await post(read)).status).toBe(404);
	flags.attached = true;
	const { review } = await (await post(read)).json();
	for (const intent of ["apply", "backup", "drill"]) {
		const write = { intent, digest: review.digest, confirm: true };
		for (const invalid of [
			{ ...write, confirm: false },
			{ ...write, confirm: "true" },
			{ ...write, digest: "bad" },
			{ ...write, tenant: "other" },
			{ ...write, source: "/tmp/project" },
			{ intent, digest: review.digest },
		]) {
			expect((await post(invalid)).status).toBe(400);
		}
		expect((await post({ ...write, digest: "0".repeat(64) })).status).toBe(409);
	}
	flags.allowWrites = false;
	expect(
		(await post({ intent: "apply", digest: review.digest, confirm: true }))
			.status,
	).toBe(403);
	expect(flags).toMatchObject({ prepared: 0, dnsWrites: 0, captures: 0 });
});

it("rechecks tenant, environment, project, resource, revision and session after asynchronous reads", async (ctx) => {
	const { post, flags } = await fixture(ctx);
	const { review } = await (await post(read)).json();
	const write = { intent: "apply", digest: review.digest, confirm: true };
	for (const field of [
		"tenant",
		"project",
		"environment",
		"resource",
	] as const) {
		const previous = flags.scope[field];
		flags.scope[field] = "other";
		expect((await post(write)).status).toBe(403);
		flags.scope[field] = previous;
	}
	flags.revision = "two";
	expect((await post(write)).status).toBe(409);
	flags.revision = "one";
	flags.age = 300000;
	expect((await post(write)).status).toBe(409);
	flags.age = 0;
	flags.afterDnsRead = () => {
		flags.evidence = "changed";
	};
	expect((await post(write)).status).toBe(409);
	flags.afterDnsRead = () => {
		flags.actor = "other";
	};
	expect((await post(read)).status).toBe(403);
	flags.afterDnsRead = () => {
		flags.authorized = false;
	};
	expect((await post(read)).status).toBe(403);
	expect(flags).toMatchObject({ prepared: 0, dnsWrites: 0, captures: 0 });
});

it("withholds failed provider responses and checks revocation before DNS and Station publication", async (ctx) => {
	const { post, flags } = await fixture(ctx);
	flags.failDns = true;
	const failed = await post(read);
	expect(failed.status).toBe(503);
	expect(await failed.json()).toEqual({
		status: "unavailable",
		reason: "refresh_before_retry",
	});
	flags.failDns = false;
	const { review } = await (await post(read)).json();
	flags.afterCapture = () => {
		flags.authorized = false;
	};
	expect(
		(await post({ intent: "apply", digest: review.digest, confirm: true }))
			.status,
	).toBe(403);
	expect(flags).toMatchObject({ captures: 1, dnsWrites: 0 });
	flags.authorized = true;
	expect(await (await post(read)).json()).toMatchObject({
		active: false,
		receipt: null,
	});
});

it("advertises stack controls only on successful authenticated HTML observations with an attached host", async (ctx) => {
	const { flags, url } = await fixture(ctx);
	const observe = (accept: string) =>
		fetch(`${url}/v1/operations`, {
			method: "POST",
			headers: { ...headers, accept },
			body: JSON.stringify(read),
		});
	const name = "x-hobo-application-stack";
	expect((await observe("application/json")).headers.has(name)).toBe(false);
	expect((await observe("text/html")).headers.get(name)).toBe("available");
	flags.attached = false;
	expect((await observe("text/html")).headers.has(name)).toBe(false);
	flags.attached = true;
	flags.authorized = false;
	const denied = await observe("text/html");
	expect(denied.status).toBe(403);
	expect(denied.headers.has(name)).toBe(false);
});
