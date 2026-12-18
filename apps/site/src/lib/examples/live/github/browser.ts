import type { JsonObject } from "../../../json-inspect.js";
import { githubURL } from "../client.js";

export function browserGitHub(base: string) {
	let worker: Worker | undefined;
	function clear() {
		worker?.terminate();
		worker = undefined;
	}
	function request<T>(action: string, body: JsonObject = {}): Promise<T> {
		worker ??= new Worker(base + "browser/github.js", {
			type: "module",
		});
		const runtime = worker;
		return new Promise((resolve, reject) => {
			const { port1, port2 } = new MessageChannel();
			function finish() {
				clearTimeout(timer);
				runtime.removeEventListener("error", failed);
				port1.close();
			}
			function failed() {
				finish();
				clear();
				reject(
					new Error(
						"GitHub didn’t respond. Reload to reconnect. Check Actions before repeating a run.",
					),
				);
			}
			const timer = setTimeout(failed, 90000);
			runtime.addEventListener("error", failed);
			port1.onmessage = ({ data }) => {
				finish();
				if (data.error) reject(new Error(data.error));
				else resolve(data.value);
			};
			runtime.postMessage({ action, body }, [port2]);
		});
	}

	async function authorize(
		organization: string,
		cancel: HTMLButtonElement,
		installUrl?: string,
	) {
		const popup = window.open("about:blank", "_blank");
		if (!popup) throw new Error("Allow a new GitHub tab, then try again.");
		popup.opener = null;
		const doc = popup.document;
		doc.title = "HoBo · GitHub";
		doc.body.textContent = "Opening GitHub…";
		let channel: BroadcastChannel | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const data = installUrl
				? undefined
				: await request<{ url: string; manifest: string }>("register", {
						organization,
					});
			const url = githubURL(data?.url ?? installUrl ?? "");
			await new Promise<void>((resolve, reject) => {
				function listen(link: string, action: "callback" | "installed") {
					const state = new URL(link).searchParams.get("state");
					if (!state || !/^[0-9a-f]{64}$/.test(state))
						throw Error("Missing GitHub confirmation.");
					channel?.close();
					const current = new BroadcastChannel("hobo-install-" + state);
					channel = current;
					current.onmessage = async ({ data }) => {
						if (data?.state !== state) return;
						current.onmessage = null;
						try {
							const body: JsonObject =
								action === "callback"
									? { state, code: data.code }
									: { state, installation_id: data.installation_id };
							const returned = await request<{ location: string }>(
								action,
								body,
							);
							if (current !== channel) return;
							const redirect = new URL(returned.location);
							if (
								redirect.origin === "https://github.com" &&
								action === "callback"
							) {
								current.postMessage({ next: githubURL(redirect.href) });
								listen(redirect.href, "installed");
							} else {
								current.postMessage({ done: true });
								resolve();
							}
						} catch (err) {
							reject(err);
						}
					};
				}
				listen(url, data ? "callback" : "installed");
				timer = setTimeout(
					() => reject(new Error("GitHub setup expired. Connect again.")),
					600000,
				);
				cancel.hidden = false;
				cancel.onclick = () =>
					reject(new Error("GitHub setup stopped. No test was sent."));
				if (!data) {
					popup.location.replace(url);
					return;
				}
				const form = doc.createElement("form");
				form.method = "POST";
				form.action = url;
				const field = doc.createElement("input");
				field.type = "hidden";
				field.name = "manifest";
				field.value = data.manifest;
				form.append(field);
				doc.body.replaceChildren(form);
				form.submit();
			});
		} catch (error) {
			if (!channel && !popup.closed) popup.close();
			throw error;
		} finally {
			channel?.close();
			channel = undefined;
			clearTimeout(timer);
			cancel.onclick = null;
			cancel.hidden = true;
		}
	}
	return { request, authorize, clear };
}
