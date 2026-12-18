import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { captureAwsHttpGraph } from "../src/aws-http-graph.js";
import { withAwsDynamoDurableTopicBus } from "../src/aws-topic-bus-mapper.js";
import { withAwsDynamoDurableTopic } from "../src/aws-topic-mapper.js";

describe("AWS topic application graph", () => {
	it("captures the selected publisher and rejects missing runtime choices", () => {
		const definition = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			return {
				events,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events),
			};
		});
		const selected = withAwsDynamoDurableTopic(definition, { events: true });
		expect(captureAwsHttpGraph(selected, "web").bindings).toEqual([
			{
				name: "events",
				kind: "topic",
				environment: "HOBO_RESOURCE_0",
				allow: ["publish"],
			},
		]);
		expect(() => captureAwsHttpGraph(definition, "web")).toThrow(
			"explicit runtime choice",
		);
	});

	it("rejects subscribers until their complete bus membership is selected", () => {
		const definition = bindle("shop", (b) => {
			const events = b.topic().allow("subscribe");
			return {
				events,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events),
			};
		});
		const selected = withAwsDynamoDurableTopic(definition, { events: true });
		expect(() => captureAwsHttpGraph(selected, "web")).toThrow(
			"operation is unsupported",
		);
	});

	it("captures the complete sorted membership of a declared shared bus", () => {
		const definition = bindle("shop", (b) => {
			const orders = b.topic().allow("publish");
			const dead = b.topic().allow("publish");
			return {
				orders,
				dead,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(orders, dead),
			};
		});
		const selected = withAwsDynamoDurableTopicBus(definition, [
			"orders",
			"dead",
		]);
		expect(
			captureAwsHttpGraph(selected, "web").bindings.map(
				(entry) => entry.busTopics,
			),
		).toEqual([
			["dead", "orders"],
			["dead", "orders"],
		]);
	});
});
