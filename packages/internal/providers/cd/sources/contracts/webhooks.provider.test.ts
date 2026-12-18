import { create } from "@bufbuild/protobuf";
import {
	FreightSourceRecordSchema,
	SubscriptionKind as Kind,
	type SubscriptionKind,
	SubscriptionRecordSchema,
} from "@hobo/cd-core";
import {
	cloudEventsReceiver,
	createFreightSources,
	createSubscriptionDrivers,
	webhookSecretRef,
} from "@hobo/cd-core/sources";
import { registrySources } from "@hobo/cd-package-registries/sources";
import { describe, expect, it } from "vitest";
import {
	encode,
	isRecord,
	isText,
} from "../../../../cd/core/src/sources/json.js";
import {
	asLedger,
	clock,
	context,
	FakeAuthorizer,
	FakeLedger,
	FakeProvenance,
	MemoryEventStore,
	StaticCredentials,
	type SubscriptionInit,
	TENANT,
} from "../../../../cd/core/test/sources/support.js";
import { webhookReceivers } from "../src/receivers.js";
import webhooksPact from "./sources.webhooks.pact.json" with { type: "json" };

function sub(init: SubscriptionInit) {
	return create(SubscriptionRecordSchema, init);
}

describe("webhook receiver contract (sources.webhooks.pact.json, provider verification)", () => {
	it("answers every contracted sender request as contracted and records no Freight", async () => {
		const time = clock();
		const ledger = new FakeLedger();
		const secrets = new StaticCredentials(
			Object.fromEntries(
				[cloudEventsReceiver, ...webhookReceivers].map(({ id: receiver }) => [
					webhookSecretRef(receiver),
					{ secret: "contract-secret", token: "contract-token" },
				]),
			),
		);
		const sources = createFreightSources({
			registrySources,
			store: new MemoryEventStore(),
			tenant: TENANT,
			now: time.now,
			ledger: asLedger(ledger),
			drivers: createSubscriptionDrivers({
				registrySources,
				http: async () => ({ status: 599, headers: {}, body: "" }),
				credentials: new StaticCredentials({}),
			}),
			provenance: new FakeProvenance(),
			authorizer: new FakeAuthorizer(),
			webhookSecrets: secrets,
			webhookReceivers,
		});
		const ctx = context(time.now);
		const defined: ReadonlyArray<readonly [string, SubscriptionKind, string]> =
			[
				["git-web", Kind.GIT_REPOSITORY, "https://github.com/acme/web.git"],
				["gitlab-web", Kind.GIT_REPOSITORY, "https://gitlab.com/acme/web.git"],
				[
					"bitbucket-web",
					Kind.GIT_REPOSITORY,
					"https://bitbucket.org/acme/web.git",
				],
				["gitea-web", Kind.GIT_REPOSITORY, "https://codeberg.org/acme/web.git"],
				["ghcr-app", Kind.OCI_REPOSITORY, "ghcr.io/acme/app"],
				["harbor-app", Kind.OCI_REPOSITORY, "harbor.example.com/acme/app"],
				["dockerhub-app", Kind.OCI_REPOSITORY, "docker.io/acme/app"],
				[
					"ecr-app",
					Kind.OCI_REPOSITORY,
					"123456789012.dkr.ecr.eu-west-1.amazonaws.com/acme/app",
				],
				["gar-app", Kind.OCI_REPOSITORY, "us-docker.pkg.dev/acme/apps/app"],
			];
		for (const [name, kind, locator] of defined) {
			const outcome = await sources.define(
				create(FreightSourceRecordSchema, {
					name,
					bindle: "web",
					subscriptions: [
						sub(
							kind === Kind.GIT_REPOSITORY
								? { name: "s", kind, locator, branch: "main" }
								: { name: "s", kind, locator },
						),
					],
				}),
				ctx,
			);
			if (!outcome.ok)
				throw new Error(`${name}: ${JSON.stringify(outcome.reasons)}`);
		}
		for (const item of webhooksPact.interactions) {
			const request = item.request;
			const response = await sources.nudge(
				{
					method: request.method,
					path: `${request.path}${"query" in request && isText(request.query) ? `?${request.query}` : ""}`,
					headers: request.headers,
					body: encode(request.body.content),
				},
				ctx,
			);
			expect(response.status, item.description).toBe(item.response.status);
			if (
				"body" in item.response &&
				isRecord(item.response.body) &&
				response.body instanceof Uint8Array
			) {
				expect(
					JSON.parse(new TextDecoder().decode(response.body)),
					item.description,
				).toEqual(JSON.parse(String(item.response.body.content)));
			}
		}
		expect(ledger.calls).toEqual([]);
	});
});
