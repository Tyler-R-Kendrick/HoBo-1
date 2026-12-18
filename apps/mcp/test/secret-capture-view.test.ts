import type { JsonObject, JsonValue } from "@hobo/core/json";
import { isJsonObject } from "@hobo-labs/core/json-value";
import { afterEach, describe, expect, it } from "vitest";
import {
	CAPTURE_SECRET_TOOL,
	createSecretCaptureApp,
	renderSecretCaptureHtml,
	SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY,
	type SecretCaptureApp,
	type SecretCaptureOutcome,
	SUBMIT_SECRET_VALUE_TOOL,
} from "../src/index.js";
import { memoryConnector, SPECS, synthetic } from "./secret-capture-support.js";

const APPS = { apps: true, formElicitation: false, urlElicitation: false };

type FakeElement = {
	id: string;
	hidden: boolean;
	textContent: string;
	value: string;
	maxLength: number;
	htmlFor: string;
	classList: { toggle: () => void };
	focus: () => void;
	setAttribute: () => void;
	scrollHeight: number;
	listeners: Map<string, (event: { preventDefault: () => void }) => void>;
	addEventListener: (
		type: string,
		listener: (event: { preventDefault: () => void }) => void,
	) => void;
};

type HostMessage = JsonObject & { id?: number; method?: string };

function fakeElement(id: string, text = ""): FakeElement {
	const listeners = new Map();
	return {
		id,
		hidden: false,
		textContent: text,
		value: "",
		maxLength: 0,
		htmlFor: "",
		classList: { toggle: () => undefined },
		focus: () => undefined,
		setAttribute: () => undefined,
		scrollHeight: 100,
		listeners,
		addEventListener: (type, listener) => listeners.set(type, listener),
	};
}

function mountView() {
	const html = renderSecretCaptureHtml({ mode: "mcp-app" });
	const config =
		/<script type="application\/json" id="hobo-capture-config">(.*?)<\/script>/su.exec(
			html,
		)?.[1] ?? "";
	const script = /<script>(\(function \(\) \{.*\}\)\(\);)<\/script>/su.exec(
		html,
	)?.[1];
	if (script === undefined) throw new Error("the page carries its script");
	const elements = new Map<string, FakeElement>([
		["hobo-capture-config", fakeElement("hobo-capture-config", config)],
		["capture-form", { ...fakeElement("capture-form"), hidden: true }],
	]);
	const document = {
		documentElement: fakeElement("html"),
		getElementById(id: string) {
			const known = elements.get(id) ?? fakeElement(id);
			elements.set(id, known);
			return known;
		},
	};
	const awaited = new Map<string, (message: HostMessage) => void>();
	const parent = {
		postMessage: (message: HostMessage) => {
			if (message.method !== undefined) awaited.get(message.method)?.(message);
		},
	};
	let onMessage:
		| ((event: { source: object; data: JsonValue }) => void)
		| undefined;
	const window = {
		parent,
		addEventListener: (
			_type: string,
			listener: (event: { source: object; data: JsonValue }) => void,
		) => {
			onMessage = listener;
		},
	};
	new Function(
		"window",
		"document",
		"globalThis",
		"TextEncoder",
		"btoa",
		script,
	)(window, document, { crypto: globalThis.crypto }, TextEncoder, btoa);
	return {
		element: (id: string) => document.getElementById(id),
		posted(method: string): Promise<HostMessage> {
			return new Promise((resolve) => awaited.set(method, resolve));
		},
		fromHost(data: JsonValue) {
			onMessage?.({ source: parent, data });
		},
		submit() {
			elements.get("capture-form")?.listeners.get("submit")?.({
				preventDefault: () => undefined,
			});
		},
	};
}

function toolResult(outcome: SecretCaptureOutcome): JsonObject {
	if (outcome.kind !== "result") throw new Error("expected a tool result");
	return JSON.parse(JSON.stringify(outcome.result));
}

const apps: SecretCaptureApp[] = [];
afterEach(async () => {
	while (apps.length > 0) await apps.pop()?.close();
});

describe("the MCP App view", () => {
	it("reads its form token and key from the result _meta and submits with that token", async () => {
		const store = memoryConnector();
		const app = createSecretCaptureApp({
			specs: SPECS,
			connector: store.connector,
		});
		apps.push(app);
		const opened = toolResult(
			await app.callTool(
				CAPTURE_SECRET_TOOL,
				{ name: "HOBO_CI_WEBHOOK_SECRET" },
				APPS,
			),
		);
		const view = mountView();
		view.fromHost({
			jsonrpc: "2.0",
			method: "ui/notifications/tool-result",
			params: opened,
		});
		expect(view.element("capture-form").hidden).toBe(false);
		const value = synthetic("SYNTHETIC-webhook", 24);
		view.element("capture-line").value = value;
		const posted = view.posted("tools/call");
		view.submit();
		const call = await posted;
		const params = isJsonObject(call.params) ? call.params : {};
		const args = isJsonObject(params.arguments) ? params.arguments : {};
		const form = isJsonObject(opened._meta)
			? opened._meta[SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY]
			: undefined;
		expect(params.name).toBe(SUBMIT_SECRET_VALUE_TOOL);
		expect(isJsonObject(form) && args.formToken === form.formToken).toBe(true);
		const answer = await app.callTool(SUBMIT_SECRET_VALUE_TOOL, args, APPS);
		expect(toolResult(answer).isError).toBe(false);
		const read = await store.runtime.access("HOBO_CI_WEBHOOK_SECRET");
		expect(read.status === "ok" && read.material).toBe(value);
	});

	it("shows no form for a result that carries no view-only form", () => {
		const view = mountView();
		view.fromHost({
			jsonrpc: "2.0",
			method: "ui/notifications/tool-result",
			params: {
				structuredContent: {
					ticketId: "cap_AAAAAAAAAAAAAAAAAAAAAA",
					name: "DEPLOY_TOKEN",
					key: { kty: "EC", crv: "P-256", x: "x", y: "y" },
				},
			},
		});
		expect(view.element("capture-form").hidden).toBe(true);
		expect(view.element("capture-waiting").hidden).toBe(false);
	});
});
