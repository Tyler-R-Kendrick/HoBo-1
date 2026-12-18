import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it } from "vitest";
import { policyPack, rule } from "../src/policy.js";
import {
	type AccessContext,
	AccessDenied,
	type AccessInvitation,
	type AccessPermission,
	resourceAccess,
} from "../src/resource-access.js";

const permissions: AccessPermission[] = [
	"read",
	"deploy",
	"configure",
	"restore",
	"export",
	"delete",
];
const viewer: AccessInvitation = {
	recipient: { kind: "user", id: "eve" },
	role: "viewer",
	actions: ["read"],
	purpose: "sensitive-purpose-example",
	expiresAtMs: 3600000,
};
const operator: AccessInvitation = {
	...viewer,
	recipient: { kind: "user", id: "ops" },
	role: "operator",
	actions: ["read", "deploy", "configure", "restore"],
};
const automation: AccessInvitation = {
	...viewer,
	recipient: { kind: "agent", id: "bot" },
	role: "automation",
	actions: ["read", "deploy"],
};

async function withOwner(run: (ctx: AccessContext) => Promise<void>) {
	const dataDir = await mkdtemp(join(tmpdir(), "resource-access-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	const scope = {
		tenant: "one",
		project: "a",
		environment: "prod",
		resource: "app",
	};
	const ctx: AccessContext = {
		scope,
		store,
		now: () => new Date(123).toISOString(),
		tenant: scope.tenant,
		actor: { kind: "user", id: "owner" },
		ownerId: "owner",
		policyPack: policyPack("scope", {}, []),
	};
	try {
		await run(ctx);
	} finally {
		store.close();
		await rm(dataDir, { recursive: true, force: true });
	}
}

it("evaluates each principal across six actions, projects, environments and exact resources", async () => {
	await withOwner(async (ctx) => {
		const owner = resourceAccess(ctx);
		for (const invitation of [viewer, operator, automation]) {
			const { grantId, summary } = await owner.preview(invitation);
			expect(summary).toContain("one/a/prod/app");
			const client = resourceAccess({ ...ctx, actor: invitation.recipient });
			await owner.invite(invitation, grantId);
			await expect(client.authorize("read")).rejects.toThrow(AccessDenied);
			await client.accept(grantId);
		}
		const audit = await owner.audit();
		expect(audit.map((entry) => entry.status)).toEqual([
			"accepted",
			"accepted",
			"accepted",
		]);
		expect(JSON.stringify(audit)).not.toContain(viewer.purpose);
		for (const project of ["a", "b"])
			for (const environment of ["prod", "dev"])
				for (const resource of ["app", "app.child"])
					for (const user of [viewer, operator, automation, undefined]) {
						const scope = { ...ctx.scope, project, environment, resource };
						const api = resourceAccess({
							...ctx,
							scope,
							actor: user?.recipient ?? ctx.actor,
						});
						for (const action of permissions) {
							const allowed =
								!user ||
								(user.actions.includes(action) &&
									project === "a" &&
									environment === "prod" &&
									resource === "app");
							if (allowed)
								await expect(api.authorize(action)).resolves.toMatchObject({
									role: user?.role ?? "owner",
								});
							else
								await expect(api.authorize(action)).rejects.toThrow(
									AccessDenied,
								);
						}
					}
	});
});

it("refuses changed invitations, role escalation, nested jobs and policy denials without writing", async () => {
	await withOwner(async (ctx) => {
		const owner = resourceAccess(ctx);
		const { grantId } = await owner.preview(viewer);
		await expect(owner.invite(operator, grantId)).rejects.toThrow(AccessDenied);
		await expect(
			resourceAccess({
				...ctx,
				actorScopes: ["resource.read", "resource.invite"],
			}).preview(operator),
		).rejects.toThrow(AccessDenied);
		await expect(
			owner.preview({ ...viewer, actions: ["delete"] }),
		).rejects.toThrow(AccessDenied);
		await expect(
			owner.preview({ ...operator, recipient: automation.recipient }),
		).rejects.toThrow(AccessDenied);
		expect(() =>
			resourceAccess({
				...ctx,
				actor: { ...ctx.actor, delegatedBy: operator.recipient },
			}),
		).toThrow(AccessDenied);
		expect(() => resourceAccess({ ...ctx, tenant: "two" })).toThrow(
			AccessDenied,
		);
		const blocked = resourceAccess({
			...ctx,
			policyPack: policyPack("ops", {}, [
				rule("deny", {
					effect: "deny",
					phase: "apply",
					when: { action: "resource.deploy" },
					reason: "not permitted",
				}),
			]),
		});
		await expect(blocked.preview(operator)).rejects.toThrow(AccessDenied);
		await expect(blocked.authorize("deploy")).rejects.toThrow(AccessDenied);
		await expect(
			resourceAccess({ ...ctx, actorScopes: ["resource.read"] }).authorize(
				"deploy",
			),
		).rejects.toThrow(AccessDenied);
		expect(await owner.audit()).toEqual([]);
	});
});

it("checks expiry and revocation across clients and rejects stale preview replay", async () => {
	await withOwner(async (ctx) => {
		const owner = resourceAccess(ctx);
		const { grantId } = await owner.preview(viewer);
		await owner.invite(viewer, grantId);
		const a = resourceAccess({ ...ctx, actor: viewer.recipient });
		const b = resourceAccess({ ...ctx, actor: viewer.recipient });
		await a.accept(grantId);
		expect((await b.authorize("read")).role).toBe("viewer");
		const expired = resourceAccess({
			...ctx,
			actor: viewer.recipient,
			now: () => new Date(viewer.expiresAtMs).toISOString(),
		});
		await expect(expired.authorize("read")).rejects.toThrow(AccessDenied);
		await owner.revoke(grantId);
		await expect(b.authorize("read")).rejects.toThrow(AccessDenied);
		await expect(a.accept(grantId)).rejects.toThrow(AccessDenied);
		await expect(owner.invite(viewer, grantId)).rejects.toThrow(AccessDenied);
		expect(await owner.audit()).toMatchObject([{ grantId, status: "revoked" }]);
	});
});

it("records the invitation contract as a SQLite fact", async () => {
	await withOwner(async (ctx) => {
		const access = resourceAccess(ctx);
		const { grantId } = await access.preview(viewer);
		await access.invite(viewer, grantId);
		const { accessBoundary } = await import("../src/resource-access.js");
		const { events } = await accessBoundary(ctx).read();
		const { default: pact } = await import(
			"../contracts/pacts/sdk-resource-invitations.pact.json"
		);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject(pact.messages[0].contents);
		expect(JSON.stringify(events)).not.toContain(viewer.purpose);
		const broken = resourceAccess({
			...ctx,
			policyPack: {
				id: "broken",
				version: "1",
				rules: [
					{
						id: "deny",
						when: () => {
							throw new Error("unavailable");
						},
						decide: () => ({ effect: "deny", reason: "blocked" }),
					},
				],
			},
		});
		await expect(broken.authorize("deploy")).rejects.toThrow(AccessDenied);
	});
});
