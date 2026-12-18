import type { BitwardenBinding } from "@hobo/relay/preflight";
import type { PinBitwardenDeployment } from "./owner-store-session.js";

interface Grant {
	readonly id: string;
	readonly profile: string;
	readonly abort: AbortController;
	readonly read: Parameters<PinBitwardenDeployment>[3];
	handle?: (request: Request) => Promise<Response>;
}

async function loadProjection() {
	return (await import("@hobo/relay")).createBitwardenProjection;
}
export function createBitwardenRelayHost(
	input: BitwardenBinding,
	load = loadProjection,
	completed?: (id: string, profile: string) => void,
) {
	const binding = Object.freeze({ ...input });
	let current: Grant | undefined;
	let pending: Grant | undefined;
	let closed = false;
	const refused = () =>
		new Error("Bitwarden relay deployment is not authorized");
	const pin = async (
		...args: [...Parameters<PinBitwardenDeployment>, string?]
	) => {
		const [target, id, phase, read, profile = ""] = args;
		const { parseBitwardenBinding, parseRelayRuntimeConfig } = await import(
			"@hobo/relay/preflight"
		);
		const expected = parseBitwardenBinding(JSON.stringify(binding));
		if (
			closed ||
			expected?.environment !== "production" ||
			JSON.stringify(parseBitwardenBinding(JSON.stringify(target))) !==
				JSON.stringify(expected) ||
			!/^dpl_[A-Za-z0-9]{1,100}$/u.test(id)
		)
			throw refused();
		if (phase === "revoke") {
			if (pending?.id === id) {
				pending.abort.abort();
				pending = undefined;
			}
			return;
		}
		if (phase === "stage") {
			if (pending?.handle || current?.id === id) throw refused();
			pending?.abort.abort();
			if (completed && !profile) throw refused();
			pending = { id, profile, abort: new AbortController(), read };
			return;
		}
		const grant = pending;
		if (!grant || grant.id !== id || grant.profile !== profile) throw refused();
		if (phase === "complete") {
			if (!grant.handle) throw refused();
			try {
				completed?.(id, profile);
			} catch {
				grant.abort.abort();
				pending = undefined;
				throw refused();
			}
			current?.abort.abort();
			current = grant;
			pending = undefined;
			return;
		}
		if (phase !== "authorize" || grant.handle) throw refused();
		const createBitwardenProjection = await load();
		parseRelayRuntimeConfig(await grant.read());
		if (closed || grant !== pending || grant.handle) throw refused();
		grant.handle = createBitwardenProjection({
			binding: expected,
			deploymentId: id,
			read: grant.read,
			signal: grant.abort.signal,
		});
	};
	return {
		persistent: !!completed,
		binding,
		pin,
		async handle(request: Request): Promise<Response> {
			const active = current;
			if (pending?.handle) {
				const response = await pending.handle(request);
				if (response.status !== 403 || !active) return response;
			}
			if (active?.handle) return active.handle(request);
			return new Response(null, {
				status: 503,
				headers: { "Cache-Control": "private, no-store" },
			});
		},
		close() {
			closed = true;
			current?.abort.abort();
			pending?.abort.abort();
			current = undefined;
			pending = undefined;
		},
	};
}
