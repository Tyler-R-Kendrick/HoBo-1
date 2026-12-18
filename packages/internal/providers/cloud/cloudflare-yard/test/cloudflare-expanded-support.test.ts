import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { describeCloudflarePrimitiveSupport } from "../src/cloudflare.js";
import { cloudflareContainerMapper } from "../src/cloudflare-container-mapper.js";
import { cloudflareD1DocumentMapper } from "../src/cloudflare-d1-document-mapper.js";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import { cloudflareD1TopicBusMapper } from "../src/cloudflare-d1-topic-bus.js";

it("points to exported optional mappers without claiming they are selected", () => {
	const cases = [
		["queue", "d1-queue-mapper", "partial"],
		["topic", "d1-topic-bus", "unsupported"],
		["data", "d1-document-mapper", "partial"],
		["schedule", "static-schedule", "unsupported"],
		["container", "container-mapper", "unsupported"],
	] as const;
	const report = describeCloudflarePrimitiveSupport(
		cases.map(([factory]) => ({ factory, allowVerbs: [] })),
	);
	const manifest = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	) as { exports: Record<string, { types: string; default: string }> };
	for (let index = 0; index < cases.length; index++) {
		const entry = cases[index];
		const row = report[index];
		if (!entry || !row) throw new Error("missing support row");
		expect(row.status, entry[0]).toBe(entry[2]);
		expect(row.reason).toContain(
			`@hobo-labs/platform-sdk/providers/cloudflare/${entry[1]}`,
		);
		expect(row.reason).toContain(`@hobo/yard-cloudflare/${entry[1]}`);
		expect(Object.hasOwn(manifest.exports, `./${entry[1]}`)).toBe(true);
	}
});

it("reports operations and limitations of explicitly selected mappers", () => {
	const report = describeCloudflarePrimitiveSupport(
		[
			{ factory: "queue", allowVerbs: ["enqueue", "dequeue"] },
			{ factory: "topic", allowVerbs: ["publish", "subscribe"] },
			{ factory: "data", allowVerbs: ["read", "write", "query"] },
			{ factory: "container", allowVerbs: [] },
		],
		{
			queue: cloudflareD1DurableQueueMapper(),
			topic: cloudflareD1TopicBusMapper(["events", "updates"]),
			data: cloudflareD1DocumentMapper(),
			container: cloudflareContainerMapper(),
		},
	);
	expect(report[0]).toMatchObject({
		supportedOperations: ["enqueue", "dequeue"],
		unsupportedOperations: [],
	});
	expect(report[1]).toMatchObject({
		supportedOperations: ["publish", "subscribe"],
		unsupportedOperations: [],
	});
	expect(report[2]).toMatchObject({
		supportedOperations: ["read", "write"],
		unsupportedOperations: ["query"],
	});
	expect(report[2]?.reason).toContain(
		"query and administration are unsupported",
	);
	expect(report[3]?.reason).toContain("public ingress are not implemented");
});
