import { memory } from "../browser/memory.js";
import type { Task } from "../browser/tasks.js";
import { seal } from "../browser/transfer.js";
import { parseExamplesCatalog } from "../catalog-contract.js";
import { mergeBudgetPolicy, resolveDeployPlan } from "../policy-planner.js";
import {
	createBrowserWitStationHost,
	waitForStation,
} from "../runtime/browser-station.js";
import { TARGET_CAPABILITY_PACKS } from "../target-capability-packs.js";
import { formatCopy, post } from "./client.js";
import type { Copy, Provider, Workload } from "./types.js";

type PublishRequest = {
	kind: Workload;
	provider: Provider;
	consent: true;
	seed?: number[];
	snapshot?: string;
};

export async function planApp(
	base: string,
	providers: Provider[],
	binding: "todo" | "hello",
) {
	const response = await fetch(base + "index.json");
	if (!response.ok) throw new Error("Catalog unavailable.");
	const example = parseExamplesCatalog(await response.json()).find(
		(item) => item.id === (binding === "todo" ? "todo-api" : "hello-world"),
	);
	if (example?.deployKind !== "browser-wit")
		throw new Error("This Bindle is unavailable.");
	const targets = (providers.length ? providers : ["browser-wasm"]).map(
		(id) => {
			const yard = example.topology.yards.find((item) => item.targetId === id);
			const pack = Object.entries(TARGET_CAPABILITY_PACKS).find(
				([key]) => key === id,
			)?.[1];
			if (!yard || !pack) throw new Error("Unknown destination.");
			return {
				id,
				yardId: yard.id,
				providerId: yard.providerId,
				resourceClass: pack.resourceClass,
				canHostNow: pack.canHostNow,
				estimatedMonthlySpendUsd: 0,
			};
		},
	);
	const plan = resolveDeployPlan(
		targets,
		mergeBudgetPolicy(example.appPolicy, {
			...example.deploymentPolicy,
			redundancy: targets.length > 1 ? "mirror" : "none",
			maxReplicas: targets.length,
		}),
		example.topology.allowedYardIds ?? example.topology.junction.yardIds,
	);
	if (plan.provision.length !== targets.length)
		throw new Error("A selected cloud is unavailable.");
	return {
		example,
		providers: plan.provision.flatMap(({ target }) =>
			providers.filter((id) => id === target.id),
		),
	};
}

export async function launchApp(
	base: string,
	preview: HTMLElement,
	app: Awaited<ReturnType<typeof planApp>>,
	persistent: boolean,
	temporary: Task[],
	onChange: (value: Task[]) => void,
) {
	const stationId = crypto.randomUUID();
	const list = app.example.ui === "todos" ? memory(base) : undefined;
	if (list) {
		await list.open(persistent);
		if (!list.durable) await list.save(temporary);
	}
	const restored = list?.value ?? [];
	const host = await createBrowserWitStationHost({
		assetBaseUrl: base + "runtime",
		restored,
		exampleId: app.example.id,
		title: app.example.title,
		ui: app.example.ui,
		stationId,
		targetLabel: "This browser",
		runtime: app.example.runtime,
	});
	const frame = document.createElement("iframe");
	frame.title = app.example.title;
	frame.sandbox.add("allow-scripts");
	preview.append(frame);
	try {
		await waitForStation(frame, stationId, host.url);
		preview.hidden = false;
	} catch {
		host.revoke();
		frame.remove();
		throw new Error("Couldn’t start this app here. Reload or choose a cloud.");
	}
	function receive(e: MessageEvent) {
		if (
			!list ||
			e.source !== frame.contentWindow ||
			e.data?.source !== "hobo-tasks" ||
			e.data.stationId !== stationId
		)
			return;
		function reply(detail: string) {
			frame.contentWindow?.postMessage(
				{ stationId, status: "saved", detail },
				"*",
			);
		}
		reply("Saving…");
		void list.save(e.data.tasks).then(
			() => {
				if (!list.durable) onChange(list.value);
				reply(list.durable ? "Saved on this device" : "Temporary list");
			},
			(error) => reply("Not saved. " + error.message),
		);
	}
	window.addEventListener("message", receive);
	return {
		durable: list?.durable ?? false,
		close() {
			window.removeEventListener("message", receive);
			host.revoke();
		},
	};
}

export function deployments(panel: HTMLElement) {
	const records = new Map<string, Copy>();
	const active = () =>
		Array.from(records.values()).filter(
			(c) => Date.parse(c.expiresAt) > Date.now(),
		);
	function find(kind: string, provider: Provider) {
		return active().find((c) => c.kind === kind && c.provider === provider);
	}
	async function load() {
		const { copies } = await post<{ copies: Copy[] }>("list");
		for (const copy of copies) records.set(copy.id, copy);
	}
	async function verify(id: string) {
		const result = await post<Copy>("verify", { id });
		records.set(id, result);
		return result;
	}
	async function publish(
		kind: Workload,
		provider: Provider,
		tasks?: Task[],
		seed?: number[],
	) {
		if (find(kind, provider))
			throw new Error("Check your existing deployment first.");
		const sealed = tasks ? await seal(tasks) : undefined;
		if (sealed) {
			sessionStorage.setItem("hobo-check", "1");
			sessionStorage.removeItem("hobo-check");
		}
		const request: PublishRequest = {
			kind,
			provider,
			consent: true,
		};
		if (seed) request.seed = seed;
		if (sealed) request.snapshot = sealed.snapshot;
		const copy = await post<Copy>("deploy", request);
		if (sealed) sessionStorage.setItem("hobo-key-" + copy.id, sealed.key);
		records.set(copy.id, copy);
		return copy;
	}
	function show(kind: string, refresh: () => void) {
		const copies = active().filter((c) => c.kind === kind);
		panel.hidden = !copies.length;
		panel.replaceChildren(
			...copies.map((copy) =>
				formatCopy(copy, async () => {
					await verify(copy.id);
					refresh();
				}),
			),
		);
	}
	return { load, find, publish, verify, show };
}
