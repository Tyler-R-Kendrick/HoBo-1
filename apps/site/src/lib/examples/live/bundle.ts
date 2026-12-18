import { appBindle, materialize } from "./bindles.js";
import {
	compilePacking,
	compileRelay,
	greetingHandlers,
} from "./build-worker.js";
import { bookingWorker, campSite } from "./sites.js";
import { todoPage } from "./todo.js";
import type { Provider, Workload } from "./types.js";
import { digest } from "./worker.js";

export async function artifact(
	kind: Workload,
	provider: Provider,
	id: string,
	token: string,
	snapshot?: string,
	packing = false,
	seed: number[] = [],
) {
	if (kind === "workerd") {
		if (provider !== "cloudflare")
			throw new Error("Shared bookings require an actor runtime.");
		return materialize(appBindle(kind, () => bookingWorker(id, seed)));
	}
	if (kind === "native")
		return materialize(
			appBindle(kind, () => campSite(id, provider === "cloudflare", seed)),
		);
	if (kind === "hello" || kind === "todo" || kind === "agent") {
		const helper =
			kind === "agent" || (kind === "todo" && packing)
				? await compilePacking()
				: "";
		const html = materialize(
			appBindle(kind, () =>
				kind === "hello"
					? welcomePage(id)
					: todoPage(id, snapshot, helper, kind === "agent"),
			),
		);
		if (provider === "netlify") return html;
		return `export default { fetch() {
			return new Response(${JSON.stringify(html)}, {headers: {
				"Content-Type":"text/html;charset=utf-8","X-Content-Type-Options":"nosniff","Cache-Control":"no-store"
			}});
		}}`;
	}
	if (provider !== "cloudflare")
		throw new Error("Relays require a server runtime.");
	const config = [kind, id, await digest(token)]
		.map((value) => JSON.stringify(value))
		.join(",");
	const relay = await compileRelay();
	return materialize(
		appBindle(
			kind,
			() => relay + "\nexport default HoBo.relay(" + config + ");",
		),
	);
}

function welcomePage(id: string) {
	if (!/^[a-z0-9-]{1,64}$/iu.test(id))
		throw new Error("Invalid deployment id.");
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <meta name="hobo-build" content="${id}"><title>Welcome · HoBo</title>
 <style>body{margin:12vh auto;padding:1rem;max-width:28rem;font:1.1rem/1.5 system-ui;color:#152322}h1{overflow-wrap:anywhere}form{display:grid;gap:.75rem}input,button{border:2px solid;border-radius:.65rem;padding:.8rem;font:inherit}button{background:#152322;color:white;cursor:pointer}</style>
 <main><h1 aria-live="polite"></h1><form><label for="name">Your name</label>
 <input id="name" maxlength="64" placeholder="Name"><button>Greet</button></form></main>
 <script type="module">
 const handlers=${greetingHandlers()}
 const form=document.querySelector('form')
 function greet(){
 document.querySelector('h1').textContent=handlers.greet({body:{name:document.querySelector('#name').value},response:(_,body)=>body}).greeting
 }
 form.onsubmit=event=>{event.preventDefault();greet()}
 greet()
 </script></html>`;
}
