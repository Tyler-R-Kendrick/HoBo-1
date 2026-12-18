import {
	type BrowserRuntimeManifest,
	parseBrowserRuntimeManifest,
} from "../runtime-manifest.js";
import type { BrowserRuntimeDescriptor } from "./guest-source.js";

export { parseBrowserRuntimeManifest } from "../runtime-manifest.js";

export interface BrowserWitStationHost {
	readonly url: string;
	readonly evidence: Pick<
		BrowserRuntimeManifest,
		"componentDigest" | "witWorld" | "toolchain"
	> & { readonly componentModel: true };
	revoke(): void;
}

export interface BrowserWitStationInput {
	readonly expectedSourceDigest?: string;
	readonly assetBaseUrl: string;
	readonly exampleId: string;
	readonly title: string;
	readonly ui: "counter" | "hello" | "notes" | "todos" | "queue" | "saas";
	readonly stationId: string;
	readonly targetLabel: string;
	readonly runtime: BrowserRuntimeDescriptor;
	readonly restored?: readonly { text: string; completed: boolean }[];
}

export async function browserWitRuntimeAvailable(
	assetBaseUrl: string,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	const manifestUrl = new URL(
		`${assetBaseUrl.replace(/\/$/u, "")}/manifest.json`,
		globalThis.document === undefined
			? "https://example.invalid/"
			: document.baseURI,
	);
	try {
		const response = await fetchImpl(manifestUrl, {
			credentials: "same-origin",
		});
		return response.ok;
	} catch {
		return false;
	}
}

export async function createBrowserWitStationHost(
	input: BrowserWitStationInput,
): Promise<BrowserWitStationHost> {
	const manifestUrl = new URL(
		`${input.assetBaseUrl.replace(/\/$/u, "")}/manifest.json`,
		document.baseURI,
	);
	const response = await fetch(manifestUrl, {
		credentials: "same-origin",
		redirect: "error",
		signal: AbortSignal.timeout(30000),
	});
	if (!response.ok) {
		throw new Error(
			`Browser WIT runtime manifest unavailable (${response.status})`,
		);
	}
	const manifest = parseBrowserRuntimeManifest(await response.json());
	if (
		input.expectedSourceDigest !== undefined &&
		manifest.sourceDigest !== input.expectedSourceDigest
	)
		throw new Error("Browser trial source changed");
	const entryBytes = await fetchVerifiedAsset(
		manifest.entryModule,
		manifest,
		manifestUrl,
	);
	const wasmNames = manifest.assets.filter((name) => name.endsWith(".wasm"));
	const wasmAssets = await Promise.all(
		wasmNames.map(async (name) => {
			const bytes = await fetchVerifiedAsset(name, manifest, manifestUrl);
			return {
				name,
				base64: encodeBase64(bytes),
			};
		}),
	);
	const html = buildBrowserWitStationHtml({
		...input,
		entryModuleSource: new TextDecoder().decode(entryBytes),
		wasmAssets,
		manifest,
	});
	const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
	return {
		url,
		evidence: {
			componentModel: true,
			componentDigest: manifest.componentDigest,
			witWorld: manifest.witWorld,
			toolchain: manifest.toolchain,
		},
		revoke: () => URL.revokeObjectURL(url),
	};
}

export function buildBrowserWitStationHtml(
	input: Omit<BrowserWitStationInput, "assetBaseUrl"> & {
		readonly entryModuleSource: string;
		readonly wasmAssets: readonly {
			readonly name: string;
			readonly base64: string;
		}[];
		readonly manifest: BrowserRuntimeManifest;
	},
): string {
	const config = safeJson({
		exampleId: input.exampleId,
		title: input.title,
		ui: input.ui,
		stationId: input.stationId,
		targetLabel: input.targetLabel,
		runtime: input.runtime,
		restored: input.restored,
		componentDigest: input.manifest.componentDigest,
		entryModuleSource: input.entryModuleSource,
		wasmAssets: input.wasmAssets,
	});
	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(input.title)} · ${escapeHtml(input.targetLabel)}</title>
  <style>
    :root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; }
    * { box-sizing: border-box }
    body { margin: 0; color: CanvasText; background: Canvas }
    main { margin: auto; max-width: 38rem; padding: 1rem }
    h1 { margin: 0 0 .8rem; font-size: 1.15rem }
    .controls, .row { display: flex; gap: .5rem; flex-wrap: wrap }
    input, button { font: inherit; color: inherit; border: 2px solid; border-radius: .5rem; padding: .55rem .85rem; min-height: 44px }
    input { min-width: 7rem; flex: 1 1 45%; background: Canvas }
    button { font-weight: 700; background: CanvasText; color: Canvas; cursor: pointer }
    button.secondary { color: CanvasText; background: Canvas }
    button:disabled { opacity: .6; cursor: default }
    .controls input[type=search] { flex-basis: 100% }
    #result.total { font-size: 2.5rem; line-height: 1.1; font-weight: 700; font-variant-numeric: tabular-nums }
    #result :is(ol, ul) { margin: .5rem 0; padding-inline-start: 1.6rem }
    #result ul { list-style: none; padding: 0 }
    #result ul li { display: flex; align-items: center; justify-content: space-between; gap: .5rem }
    #result li { padding-block: .35rem; border-top: 1px solid GrayText }
    #result li button { font-size: .9rem; padding-inline: .55rem }
    #result { display: block; margin-top: .9rem; overflow-wrap: anywhere; white-space: pre-wrap }
    #result label { display: flex; gap: .6rem; align-items: center; min-height: 44px; cursor: pointer }
    #result input { flex: none; min-width: 0; min-height: 0; width: 1.25rem; height: 1.25rem; accent-color: CanvasText }
    input:checked + span { text-decoration: line-through }
    #result.greeting { font-weight: 700; font-size: 1.4rem }
    details { margin-top: 1rem; overflow-wrap: anywhere; font-size: .85rem }
    summary { cursor: pointer; padding: .5rem 0 }
    pre { white-space: pre-wrap }
    .hidden { display: none }
  </style>
</head>
<body>
  <main>
    <h1 id="title"></h1>
    <div class="controls" id="controls"></div>
    <div id="result" role="status">Starting the app…</div>
    <details>
      <summary>Technical details</summary>
      <div>${escapeHtml(input.targetLabel)} · <span id="status">Starting…</span></div>
      <div id="station"></div>
      <div id="proof"></div>
      <pre id="response"></pre>
    </details>
  </main>
  <script type="module">
    const config = ${config};
    const status = document.querySelector("#status");
    const controls = document.querySelector("#controls");
    const result = document.querySelector("#result");
    document.querySelector("#title").textContent = config.ui === "todos" ? "My to-do list" : config.title;
    document.querySelector("#station").textContent = config.stationId;
    document.querySelector("#proof").textContent = "verified WIT runtime · component provenance " + config.componentDigest;

    function route(action) {
      return config.runtime.routes.find((candidate) => candidate.action === action);
    }
    function control(label, run, parent = controls) {
      const element = document.createElement("button");
      element.textContent = label;
      element.addEventListener("click", run);
      parent.append(element);
      return element;
    }
    function button(label, action, body) {
      return control(label, () => call(action, body ? body() : undefined));
    }
    function input(placeholder, type = "text") {
      const element = document.createElement("input");
      element.type = type;
      element.autocomplete = "off";
      element.spellcheck = false;
      element.placeholder = placeholder;
      element.setAttribute("aria-label", placeholder);
      element.addEventListener("keydown", (event) => {
        if (type === "text" && event.key === "Enter" && !event.isComposing) controls.querySelector("button")?.click();
      });
      controls.append(element);
      return element;
    }
    let subtract, reset, search, next;
    let serving = "";
    function showItems(items) {
      const notes = config.ui === "notes";
      const query = search?.value.trim().toLowerCase();
      const rows = query ? items.filter(item => item.text.toLowerCase().includes(query)) : items;
      result.replaceChildren();
      if (notes) {
        if (!rows.length) result.textContent = items.length ? "No matching notes." : "Add your first note above.";
      } else {
        next.disabled = items.length === 0;
        if (serving) {
          const current = document.createElement("strong");
          current.textContent = "Now serving " + serving;
          result.append(current);
        }
        const waiting = document.createElement("div");
        waiting.textContent = items.length ? items.length + " waiting" : "No one is waiting.";
        result.append(waiting);
      }
      if (!rows.length) return;
      const list = document.createElement(notes ? "ul" : "ol");
      for (const item of rows) {
        const row = document.createElement("li");
        const text = document.createElement("span");
        text.textContent = notes ? item.text : item.message;
        row.append(text);
        if (notes) {
          const remove = control("Remove", async () => {
            const removed = await call("delete", { id: item.id });
            if (removed?.status !== 200) return;
            await call("list");
            search.focus({ preventScroll: true });
          }, row);
          remove.className = "secondary";
          remove.setAttribute("aria-label", "Remove " + item.text);
        }
        list.append(row);
      }
      result.append(list);
    }
    async function mountList() {
      const notes = config.ui === "notes";
      const field = input(notes ? "New note" : "Nickname");
      field.maxLength = notes ? 240 : 48;
      control(notes ? "Add note" : "Join line", async () => {
        const value = field.value.trim();
        if (!value) return field.focus();
        const added = notes ? await call("create", { text: value }) : await call("enqueue", { message: value });
        if (!added || added.status >= 400) return;
        field.value = "";
        if (notes) search.value = "";
        await call("list");
        field.focus();
      });
      if (notes) {
        search = input("Search notes", "search");
        search.addEventListener("input", () => call("list"));
      } else {
        next = control("Call next", async () => {
          const called = await call("drain");
          if (called?.status !== 200) return;
          serving = called.body.item?.message ?? "";
          await call("list");
          if (next.disabled) field.focus();
        });
        next.className = "secondary";
      }
      await call("list", undefined, true);
    }
    function show(response) {
      const raw = JSON.stringify(response.body, null, 2);
      document.querySelector("#response").textContent = raw;
      if (response.status >= 400) {
        result.textContent = "That didn’t work. Try again.";
      } else if (config.ui === "counter") {
        const count = response.body.count;
        result.className = "total";
        result.textContent = "Total " + count;
        subtract.disabled = reset.disabled = count === 0;
      } else if (config.ui === "notes" || config.ui === "queue") {
        if (response.body.items) showItems(response.body.items);
      } else if (config.ui === "hello") {
        result.className = "greeting";
        result.textContent = response.body.greeting;
      } else if (config.ui === "todos") {
        if (!response.body.items) return;
        const focused = result.querySelector('input:focus')?.dataset.taskId;
        result.replaceChildren();
        if (!response.body.items.length) result.textContent = "Add your first task above.";
        for (const item of response.body.items) {
          const row = document.createElement("label");
          const box = document.createElement("input");
          box.type = "checkbox";
          box.dataset.taskId = String(item.id);
          box.checked = item.completed;
          box.addEventListener("change", async () => {
            const updated = await call("toggle", { id: item.id });
            if (updated?.status === 200) {box.checked = updated.body.completed;await persist();}
          });
          const text = document.createElement("span");
          text.textContent = item.text;
          row.append(box, text);
          result.append(row);
          if (focused === box.dataset.taskId) box.focus({ preventScroll: true });
        }
      } else {
        result.textContent = raw;
      }
    }
    async function persist(){
     const list=await call("list",undefined,true);
     if(config.restored)parent.postMessage({source:"hobo-tasks",stationId:config.stationId,tasks:list.body.items},"*");
    }
    let component;
    async function call(action, body, required = false) {
      const match = route(action);
      if (!match) {
        if (required) throw new Error("Missing app action");
        return null;
      }
      try {
        const response = component.invoke({
          exampleId: config.exampleId,
          stationId: config.stationId,
          method: match.method,
          path: match.path,
		  bodyJson: JSON.stringify(body ?? {}),
		});
        const parsed = { status: response.status, body: JSON.parse(response.bodyJson) };
        if (required && parsed.status >= 400) throw new Error("The app could not start");
        show(parsed);
        return parsed;
      } catch (error) {
        show({ status: 500, body: { error: error instanceof Error ? error.message : String(error) } });
		if (required) throw error;
        return null;
      }
    }
    async function mountSaasUi() {
      controls.classList.add("hidden");
      const panels = document.createElement("div");
      panels.className = "panels";
      const auth = document.createElement("section");
      auth.className = "panel";
      auth.innerHTML = "<h2>Auth</h2><div class=\\"row\\"></div><div class=\\"row\\"></div>";
      const store = document.createElement("section");
      store.className = "panel";
      store.innerHTML = "<h2>Store</h2><div class=\\"row\\"></div>";
      const admin = document.createElement("section");
      admin.className = "panel hidden";
      admin.innerHTML = "<h2>Admin</h2><div class=\\"row\\"></div>";
      panels.append(auth, store, admin);
      controls.after(panels);
      const authRows = auth.querySelectorAll(".row");
      const email = document.createElement("input");
      email.placeholder = "email";
      email.value = "admin@demo.hobo";
      const password = document.createElement("input");
      password.placeholder = "password";
      password.type = "password";
      password.value = "demo";
      const name = document.createElement("input");
      name.placeholder = "display name";
      authRows[0].append(email, password, name);
      function makeButton(label, action, body, secondary) {
        const element = document.createElement("button");
        element.textContent = label;
        if (secondary) element.classList.add("secondary");
        element.addEventListener("click", async () => {
          const response = await call(action, body());
          if (response) await refreshSaas(response);
        });
        return element;
      }
      authRows[1].append(
        makeButton("Sign up", "signup", () => ({ email: email.value, password: password.value, name: name.value })),
        makeButton("Log in", "login", () => ({ email: email.value, password: password.value })),
        makeButton("Log out", "logout", () => ({}), true),
        makeButton("Me", "me", () => ({}), true),
      );
      const storeRow = store.querySelector(".row");
      storeRow.append(
        makeButton("List products", "listProducts", () => ({})),
        makeButton("Checkout first", "checkout", () => ({ productId: "1" })),
        makeButton("My orders", "listOrders", () => ({}), true),
      );
      admin.querySelector(".row").append(
        makeButton("List users", "adminListUsers", () => ({})),
      );
      async function refreshSaas(last) {
        const me = last?.body?.session ? last : await call("me", {});
        const session = me?.body?.session;
        admin.classList.toggle("hidden", !(session && session.role === "admin"));
        await call("listProducts", {});
      }
      await call("login", { email: "admin@demo.hobo", password: "demo" });
      await refreshSaas(null);
    }

	    try {
	      const objectUrls = [];
	      let moduleSource = config.entryModuleSource;
	      for (const asset of config.wasmAssets) {
	        const binary = atob(asset.base64);
	        const bytes = new Uint8Array(binary.length);
	        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	        const assetUrl = URL.createObjectURL(new Blob([bytes], { type: "application/wasm" }));
	        objectUrls.push(assetUrl);
	        moduleSource = moduleSource.replaceAll("./" + asset.name, assetUrl);
	        moduleSource = moduleSource.replaceAll(asset.name, assetUrl);
	      }
	      const moduleUrl = URL.createObjectURL(new Blob([moduleSource], { type: "text/javascript" }));
	      objectUrls.push(moduleUrl);
	      addEventListener("unload", () => objectUrls.forEach((url) => URL.revokeObjectURL(url)), { once: true });
	      component = await import(moduleUrl);
	      await component.$init;
      if (typeof component.invoke !== "function") throw new Error("WIT invoke export missing");
      if (config.ui === "counter") {
        button("Add one", "increment", () => ({ by: 1 }));
        subtract = button("Subtract one", "increment", () => ({ by: -1 }));
        reset = button("Clear total", "reset");
        subtract.className = reset.className = "secondary";
		await call("read", undefined, true);
      } else if (config.ui === "hello") {
        const name = input("Optional name");
        button("Greet", "greet", () => ({ name: name.value }));
        await call("greet", {}, true);
      } else if (config.ui === "todos") {
        for(const task of config.restored ?? [])await call("create",task,true);
        const text = input("New task");
        text.maxLength=160;
        const saved=document.createElement("small");
        controls.after(saved);
        addEventListener("message",e=>{
         if(e.source!==parent||e.data?.stationId!==config.stationId)return;
         if(e.data.status==="saved")saved.textContent=e.data.detail;
        });
        const add = document.createElement("button");
        add.textContent = "Add task";
        add.addEventListener("click", async () => {
          if (!text.value.trim()) return text.focus();
          const added = await call("create", { text: text.value.trim(), completed: false });
          if (added?.status === 201) {
            text.value = "";
            await persist();
            text.focus();
          }
        });
        controls.append(add);
        await call("list", undefined, true);
      } else if (config.ui === "notes" || config.ui === "queue") {
        await mountList();
      } else if (config.ui === "saas") {
        await mountSaasUi();
      } else {
        throw new Error("Unsupported app");
      }
      status.textContent = "component ready";
      parent.postMessage({ source: "hobo-browser-station", stationId: config.stationId, status: "ready" }, "*");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      status.textContent = "component failed";
      show({ status: 500, body: { error: message } });
      parent.postMessage({ source: "hobo-browser-station", stationId: config.stationId, status: "error", message }, "*");
    }
  </script>
</body>
</html>`;
}

type BrowserWitStationHtmlConfig = {
	readonly exampleId: string;
	readonly title: string;
	readonly ui: BrowserWitStationInput["ui"];
	readonly stationId: string;
	readonly targetLabel: string;
	readonly runtime: BrowserRuntimeDescriptor;
	readonly restored?: readonly { text: string; completed: boolean }[];
	readonly componentDigest: string;
	readonly entryModuleSource: string;
	readonly wasmAssets: readonly {
		readonly name: string;
		readonly base64: string;
	}[];
};

function safeJson(value: BrowserWitStationHtmlConfig): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function encodeBase64(bytes: Uint8Array): string {
	const chunks: string[] = [];
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		chunks.push(
			String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)),
		);
	}
	return btoa(chunks.join(""));
}

async function fetchVerifiedAsset(
	name: string,
	manifest: BrowserRuntimeManifest,
	manifestUrl: URL,
): Promise<Uint8Array> {
	const response = await fetch(new URL(name, manifestUrl), {
		redirect: "error",
		signal: AbortSignal.timeout(60000),
		credentials: "same-origin",
	});
	if (!response.ok) {
		throw new Error(
			`Browser WIT asset ${name} unavailable (${response.status})`,
		);
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	const digest = `sha256:${hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))}`;
	if (digest !== manifest.assetDigests[name]) {
		throw new Error(`Browser WIT asset digest mismatch: ${name}`);
	}
	return bytes;
}

function hex(bytes: Uint8Array): string {
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function waitForStation(
	frame: HTMLIFrameElement,
	stationId: string,
	url: string,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const timeout = window.setTimeout(
			() => done(new Error(`station bootstrap timed out: ${stationId}`)),
			20_000,
		);
		const receive = (event: MessageEvent) => {
			if (
				event.source !== frame.contentWindow ||
				event.data?.source !== "hobo-browser-station" ||
				event.data?.stationId !== stationId
			) {
				return;
			}
			done(
				event.data.status === "ready"
					? undefined
					: new Error(event.data.message ?? `station failed: ${stationId}`),
			);
		};
		function done(error?: Error) {
			window.clearTimeout(timeout);
			window.removeEventListener("message", receive);
			if (error) reject(error);
			else resolve();
		}
		window.addEventListener("message", receive);
		frame.src = url;
	});
}
