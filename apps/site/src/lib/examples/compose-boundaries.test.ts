import { describe, expect, it } from "vitest";
import type { JsonObject } from "../json-inspect.js";
import { reviewComposeJson } from "./compose-review.js";

const app = (settings: JsonObject) =>
	JSON.stringify({
		services: { web: { image: "nginx", ...settings } },
	});

describe("Compose inventory boundaries", () => {
	it("refuses ambiguous keys at any level before losing a host or storage warning", () => {
		const repeated = [
			'{"services":{"db":{}},"services":{"web":{"image":"nginx"}}}',
			'{"services":{"web":{"privileged":true},"web":{"image":"nginx"}}}',
			'{"services":{"web":{"image":"nginx","volumes":["./private-canary:/data"],"volumes":[]}}}',
			String.raw`{"services":{"web":{"image":"nginx","ports":[{"target":90,"\u0074arget":80}]}}}`,
			String.raw`{"services":{"web":{"image":"nginx","labels":{"😀":"private-canary","\ud83d\ude00":"hidden"}}}}`,
		];
		for (const first of [
			"privileged",
			String.raw`\u0070rivileged`,
			String.raw`privile\u0067ed`,
		])
			for (const last of [
				"privileged",
				String.raw`\u0070rivileged`,
				String.raw`privile\u0067ed`,
			])
				repeated.push(
					`{"services":{"web":{"image":"nginx","${first}":true, "${last}" :false}}}`,
				);
		for (const input of repeated) {
			const review = reviewComposeJson(input);
			expect(review).toEqual({
				ok: false,
				error: "Remove duplicate fields from the Compose JSON export.",
			});
			expect(JSON.stringify(review)).not.toContain("private-canary");
		}
	});

	it("keeps independent objects separate and ignores punctuation inside values", () => {
		const input = JSON.stringify({
			services: Object.fromEntries(
				["api", "worker"].map((id) => [
					id,
					{
						image: "node",
						command: ["node", "--help"],
						labels: { 'a"b': 'private-canary } ] ": { "image":false \\' },
						environment: { 'a"b': null },
						healthcheck: { test: ["CMD", "true"], retries: 2, interval: "10s" },
						ports: [
							{ host_ip: "127.0.0.1", target: 80 },
							{ host_ip: "::1", target: 443 },
						],
					},
				]),
			),
		});
		const review = reviewComposeJson(input);
		expect(review).toMatchObject({
			ok: true,
			blockers: [],
			services: ["api", "worker"].map((name) => ({
				name,
				publishedPorts: [80, 443],
				blockers: [],
			})),
		});
		expect(JSON.stringify(review)).not.toContain("private-canary");
	});

	it("bounds nesting before walking any untrusted service data", () => {
		const depth = 60000;
		const input = `{"services":{"web":{"image":"app","command":${"[".repeat(depth)}0${"]".repeat(depth)}}}}`;
		expect(reviewComposeJson(input)).toMatchObject({ ok: false });
	});

	it("flags malformed settings even if the field names are supported", () => {
		const examples: JsonObject[] = [
			{ command: 42 },
			{ entrypoint: ["private-canary", false] },
			{ healthcheck: true },
			{ healthcheck: { test: ["invalid"] } },
			{ healthcheck: { retries: -1 } },
			{ healthcheck: { disable: "yes" } },
			{ healthcheck: { test: ["NONE", "private-canary"] } },
			{ healthcheck: { timeout: 2 } },
			{ labels: [{ name: "private-canary" }] },
			{ environment: { TOKEN: { key: "private-canary" } } },
			{ restart: false },
			{ hostname: [] },
			{ working_dir: 9 },
			{ user: true },
			{ container_name: null },
			{
				volumes: [{ type: "tmpfs", source: "private-canary", target: "/data" }],
			},
			{ volumes: [{ type: "volume", tmpfs: {}, target: "/data" }] },
		];
		for (const settings of examples) {
			const review = reviewComposeJson(app(settings));
			expect(review.ok && review.services[0]?.blockers.length).toBeGreaterThan(
				0,
			);
			expect(JSON.stringify(review)).not.toContain("private-canary");
		}
	});

	it("retains valid ports without converting malformed host addresses into published services", () => {
		const review = reviewComposeJson(
			app({
				ports: [
					"999.1.2.3:8000:80",
					"[:::4]:8000:81",
					{ host_ip: "private-canary", target: 82 },
					{ host_ip: "10.0.0.256", target: 83 },
					{ app_protocol: true, target: 84 },
					{ name: [], target: 85 },
					"[::1]:8000:86",
					"0.0.0.0:8001:87",
				],
			}),
		);
		expect(review).toMatchObject({
			ok: true,
			services: [
				{
					publishedPorts: [86, 87],
					blockers: ["Review unsupported port mappings."],
				},
			],
		});
		expect(JSON.stringify(review)).not.toContain("private-canary");
	});
});

it("matches decoded field identity across literal and escaped JSON representations", () => {
	const fieldNames = [
		"volumes",
		"privileged",
		"a\\b",
		'a"b',
		"a\nb",
		"[{}]:",
		"π",
		"😀",
	];
	const variants = fieldNames.flatMap((name) => {
		let encoded = "";
		for (let i = 0; i < name.length; i++)
			encoded += "\\u" + name.charCodeAt(i).toString(16).padStart(4, "0");
		return [JSON.stringify(name), `"${encoded}"`].map((key) => ({ name, key }));
	});
	for (const left of variants)
		for (const right of variants) {
			const input = `{"services":{"app":{"image":"app","labels":{${left.key}:"private-canary",\r\n ${right.key}\t:""}}}}`;
			const result = reviewComposeJson(input);
			expect(result.ok).toBe(left.name !== right.name);
			expect(JSON.stringify(result)).not.toContain("private-canary");
		}
});

it("flags malformed project metadata without echoing labels", () => {
	const input = JSON.stringify({
		version: [],
		name: {},
		services: { web: { image: "app" } },
		volumes: { files: { labels: { invalid: ["private-canary"] } } },
		networks: { shared: { labels: false } },
	});
	const result = reviewComposeJson(input);
	expect(result).toMatchObject({
		ok: true,
		blockers: [
			"Review unsupported project settings.",
			"Check the project volume declarations.",
			"Review network drivers, external networks and host access.",
		],
	});
	expect(JSON.stringify(result)).not.toContain("private-canary");
});
