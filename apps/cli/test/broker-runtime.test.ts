import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoBindleProviderSelection } from "@hobo/bindles";
import { loadBindleDefinition } from "@hobo/commands";
import { must } from "@hobo/core/total-access";
import { afterEach, describe, expect, it } from "vitest";
import { initBareMetalYard } from "../src/bare-metal-yard.js";
import {
	describeBrokerRuntime,
	resolveEmbeddedBindlePlacement,
} from "../src/broker-runtime.js";
import { createComposedHoboCli } from "../src/cli.js";
import { ensureEmbeddedBroker } from "../src/index.js";
import { temporaryHelloBindle } from "./helpers/temporary-hello-bindle.js";

const helloBindleDir = fileURLToPath(
	new URL("../../../examples/hello-bindle", import.meta.url),
);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

describe("embedded broker-runtime", () => {
	it("hello-bindle has no provider pins (defaults only)", async () => {
		const definition = await loadBindleDefinition(helloBindleDir);
		expect(definition).not.toBeNull();
		expect(() =>
			assertNoBindleProviderSelection(must(definition, "definition")),
		).not.toThrow();
	});

	it("places hello-bindle via yard-first broker and selects camp inside yard", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-broker-place-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		initBareMetalYard({ hoboHome, componentHost: "local" });
		const definition = must(
			await loadBindleDefinition(helloBindleDir),
			"(await loadBindleDefinition(helloBindleDir))",
		);
		const placement = await resolveEmbeddedBindlePlacement({
			definition,
			hoboHome,
		});
		expect(placement.outcome).toBe("resolved");
		expect(placement.campId).toMatch(/camp:dev/);
		expect(placement.providerId.length).toBeGreaterThan(0);
		expect(placement.yardPlacement?.selectedYardId).toBeTruthy();
	}, 120_000);

	it("rejects bindle provider selection (.with cloud provider)", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-broker-pin-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		await ensureEmbeddedBroker({ hoboHome, preferWasmSandbox: false });
		const definition = must(
			await loadBindleDefinition(helloBindleDir),
			"(await loadBindleDefinition(helloBindleDir))",
		);
		const pinned = {
			...definition,
			resources: {
				...definition.resources,
				api: {
					...must(definition.resources.api, "definition.resources.api"),
					annotations: [
						{
							provider: "no-such-cloud-provider",
							option: "region",
							config: { region: "us-east-1" },
						},
					],
				},
			},
		};
		const placement = await resolveEmbeddedBindlePlacement({
			definition: pinned,
			hoboHome,
		});
		expect(placement.outcome).toBe("rejected");
		expect(placement.message).toMatch(
			/bindle-provider-selection-forbidden|no-such-cloud-provider|Provider selection belongs on a Yard/,
		);
		expect(
			placement.remediation?.some((r) =>
				/Yard|provider selection|\.with/i.test(r),
			),
		).toBe(true);
	});

	it("hobo up configures local hosting from a fresh home before deploying a Bindle", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-broker-up-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const projectDir = await temporaryHelloBindle(helloBindleDir);
		cleanups.push(() => rm(projectDir, { recursive: true, force: true }));
		const cli = createComposedHoboCli();
		cleanups.push(async () => {
			await cli.run(["down", "--json"], { cwd: projectDir });
		});
		const up = await cli.run(["up", "--home", hoboHome, "--json"], {
			cwd: projectDir,
		});
		expect(JSON.parse(up.stdout), up.stdout).toMatchObject({
			ok: true,
			code: "HOBO_OK",
			data: {
				mode: "local",
				bindleName: "hello-bindle",
				brokerId: expect.stringMatching(/^broker:local\//),
				campId: expect.stringMatching(/camp:dev/),
				componentHost: "local",
				providerId: "@hobo/provider-local-host",
				persistent: true,
				probe: { status: 200 },
			},
		});
		expect(describeBrokerRuntime(hoboHome)).toMatchObject({
			yard: {
				kind: "bare-metal",
				name: "local",
				componentHost: "local",
				providerId: "local",
			},
			broker: {
				brokerId: expect.stringMatching(/^broker:local\//),
				preferredComponentHost: "local",
			},
		});
	}, 180_000);
});
