/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters */
import { types } from "node:util";
import { synchronousResult } from "./synchronous-result.js";

export interface AsyncComponentLifecycle {
	readonly available: () => boolean;
	readonly occupied: () => boolean;
	readonly fail: () => void;
	starting: boolean;
	unresolved: boolean;
	deadline: number;
}
export interface AsyncComponent<T, Imports> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: Imports) => T | Promise<T>;
}
export interface AsyncComponentOptions<T, Imports, Host> {
	readonly component: AsyncComponent<T, Imports>;
	readonly verify: (
		component: AsyncComponent<T, Imports>,
		host: Host,
	) => boolean;
	readonly timeoutMs?: number;
}
export type AsyncComponentStart<T> =
	| { readonly status: "started"; readonly value: T }
	| { readonly status: "busy" | "unknown" };
const lifecycles = new WeakMap<object, AsyncComponentLifecycle>();
const hostKinds = new WeakMap<object, string>();
const hostRevocations = new WeakMap<object, { revoked: boolean }>();
const latestStarts = new WeakMap<AsyncComponentLifecycle, object>();
const claimedScopes = new WeakSet<AsyncComponentLifecycle>();
const claimedOwners = new WeakMap<
	AsyncComponentLifecycle,
	AsyncComponentStart<unknown>
>();
const retiredStarts = new WeakSet<object>();
const startedBindings = new WeakMap<
	object,
	readonly {
		readonly host: object;
		readonly lifecycle: AsyncComponentLifecycle;
	}[]
>();
const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const now = performance.now.bind(performance);
const schedule = setTimeout;
const cancel = clearTimeout;
const startsWith = String.prototype.startsWith;
const knownAliases = Object.freeze([
	"hobo:feature-flag/evaluation",
	"hobo:keyvalue/store",
	"hobo:blobstore/store",
	"hobo:queue/queue",
	"hobo:durable-messaging/messaging",
	"hobo:websocket/sockets",
	"hobo:notification/notification",
	"hobo:job/job",
	"hobo:scheduler/scheduler",
]);
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const field = descriptor(value, key);
	return field && hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
export function registerAsyncComponentHost(
	host: object,
	lifecycle: AsyncComponentLifecycle,
	kind?: string,
): void {
	lifecycles.set(host, lifecycle);
	hostRevocations.set(host, { revoked: false });
	if (kind !== undefined) hostKinds.set(host, kind);
	else hostKinds.delete(host);
}
export function aliasAsyncComponentHost(
	source: object,
	alias: object,
	kind?: string,
): void {
	const lifecycle = lifecycles.get(source);
	const revocation = hostRevocations.get(source);
	if (!lifecycle || !revocation)
		throw new TypeError("async_component.invalid_host");
	lifecycles.set(alias, lifecycle);
	hostRevocations.set(alias, revocation);
	const actualKind = kind ?? hostKinds.get(source);
	if (actualKind !== undefined) hostKinds.set(alias, actualKind);
	else hostKinds.delete(alias);
}
export function isAsyncComponentHostKind(host: object, kind: string): boolean {
	return hostKinds.get(host) === kind;
}
export function revokeAsyncComponentHost(host: object): void {
	const revocation = hostRevocations.get(host);
	if (!revocation) throw new TypeError("async_component.invalid_host");
	revocation.revoked = true;
	const lifecycle = lifecycles.get(host);
	const owner = lifecycle && claimedOwners.get(lifecycle);
	if (owner) retireStartedAsyncComponent(owner);
}
export function isAsyncComponentHostRevoked(host: object): boolean {
	return hostRevocations.get(host)?.revoked !== false;
}
export function isStartedAsyncComponentForHost(
	start: AsyncComponentStart<unknown>,
	host: object,
): boolean {
	if (start.status !== "started") return false;
	const bindings = startedBindings.get(start);
	if (!bindings) return false;
	let selected = false;
	for (const binding of bindings) {
		if (binding.host === host) selected = true;
		if (
			lifecycles.get(binding.host) !== binding.lifecycle ||
			latestStarts.get(binding.lifecycle) !== start ||
			hostRevocations.get(binding.host)?.revoked !== false ||
			binding.lifecycle.starting ||
			binding.lifecycle.unresolved ||
			!binding.lifecycle.available()
		)
			return false;
	}
	return selected;
}
export function claimStartedAsyncComponent(
	start: AsyncComponentStart<unknown>,
	host: object,
): boolean {
	if (!isStartedAsyncComponentForHost(start, host)) return false;
	const bindings = startedBindings.get(start);
	if (
		!bindings ||
		bindings.some(
			({ lifecycle }) => claimedScopes.has(lifecycle) || lifecycle.occupied(),
		)
	)
		return false;
	for (const { lifecycle } of bindings) {
		claimedScopes.add(lifecycle);
		claimedOwners.set(lifecycle, start);
	}
	return true;
}
export function retireStartedAsyncComponent(
	start: AsyncComponentStart<unknown>,
): void {
	const bindings = startedBindings.get(start);
	if (!bindings || retiredStarts.has(start)) return;
	retiredStarts.add(start);
	for (const { host, lifecycle } of bindings) {
		const revocation =
			lifecycles.get(host) === lifecycle
				? hostRevocations.get(host)
				: undefined;
		if (revocation) revocation.revoked = true;
		lifecycle.unresolved = true;
		try {
			lifecycle.fail();
		} catch {}
	}
}
export interface AsyncComponentBinding {
	readonly host: object;
	readonly interfaceName: string;
	readonly alias: string;
}

export async function startAsyncComponent<T, Imports, Host extends object>(
	host: Host,
	options: AsyncComponentOptions<T, Imports, Host>,
	binding: {
		readonly interfaceName: string;
		readonly alias: string;
		readonly errorPrefix: string;
	},
): Promise<AsyncComponentStart<T>> {
	return startAsyncComponentSet(
		host,
		options,
		[{ host, interfaceName: binding.interfaceName, alias: binding.alias }],
		binding.errorPrefix,
	);
}

export async function startAsyncComponentSet<T, Imports, Host extends object>(
	host: Host,
	options: AsyncComponentOptions<T, Imports, Host>,
	bindings: readonly AsyncComponentBinding[],
	prefix: string,
	strictImports = false,
): Promise<AsyncComponentStart<T>> {
	const suspending =
		typeof WebAssembly === "undefined" || types.isProxy(WebAssembly)
			? undefined
			: descriptor(WebAssembly, "Suspending");
	const promising =
		typeof WebAssembly === "undefined" || types.isProxy(WebAssembly)
			? undefined
			: descriptor(WebAssembly, "promising");
	if (
		!suspending ||
		!hasOwn(suspending, "value") ||
		typeof suspending.value !== "function" ||
		types.isProxy(suspending.value) ||
		!promising ||
		!hasOwn(promising, "value") ||
		typeof promising.value !== "function" ||
		types.isProxy(promising.value)
	)
		throw new Error(`${prefix}.async_unavailable`);
	if (typeof host !== "object" || host === null || types.isProxy(host))
		throw new TypeError(`${prefix}.invalid_component`);
	const scopes: AsyncComponentLifecycle[] = [];
	for (const binding of bindings) {
		const lifecycle = lifecycles.get(binding.host);
		if (!lifecycle || scopes.includes(lifecycle))
			throw new TypeError(`${prefix}.invalid_component`);
		scopes.push(lifecycle);
	}
	if (scopes.length === 0) throw new TypeError(`${prefix}.invalid_component`);
	const component = own(options, "component");
	const verify = own(options, "verify");
	const timeout = own(options, "timeoutMs") ?? 30_000;
	const digest = own(component, "digest");
	const declared = own(component, "imports");
	const instantiate = own(component, "instantiate");
	if (
		typeof timeout !== "number" ||
		!Number.isSafeInteger(timeout) ||
		timeout < 1 ||
		timeout > 300_000 ||
		typeof digest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/u.test(digest) ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof instantiate !== "function" ||
		types.isProxy(instantiate) ||
		types.isProxy(declared) ||
		!Array.isArray(declared)
	)
		throw new TypeError(`${prefix}.invalid_component`);
	const length = descriptor(declared, "length")?.value;
	if (
		!Number.isSafeInteger(length) ||
		length < 0 ||
		length > 64 ||
		Reflect.ownKeys(declared).length !== length + 1
	)
		throw new TypeError(`${prefix}.invalid_component`);
	const imports: string[] = [];
	const matching = bindings.map(() => 0);
	const exact = bindings.map(() => false);
	for (let index = 0; index < length; index++) {
		const item = own(declared, String(index));
		if (typeof item !== "string" || item.length === 0 || item.length > 256)
			throw new TypeError(`${prefix}.invalid_component`);
		for (const alias of knownAliases) {
			if (
				(item === alias || apply(startsWith, item, [`${alias}@`])) &&
				!bindings.some((binding) => binding.alias === alias)
			)
				throw new Error(`${prefix}.async_interface_unverified`);
		}
		for (let previous = 0; previous < imports.length; previous++)
			if (imports[previous] === item)
				throw new TypeError(`${prefix}.invalid_component`);
		Object.defineProperty(imports, String(index), {
			value: item,
			enumerable: true,
			configurable: true,
			writable: true,
		});
		for (let index = 0; index < bindings.length; index++) {
			const binding = bindings[index];
			if (!binding) throw new TypeError(`${prefix}.invalid_component`);
			if (
				item === binding.alias ||
				apply(startsWith, item, [`${binding.alias}@`])
			)
				matching[index] = (matching[index] ?? 0) + 1;
			if (item === binding.interfaceName) exact[index] = true;
		}
	}
	if (matching.some((count) => count !== 1) || exact.some((found) => !found))
		throw new Error(`${prefix}.async_interface_unverified`);
	if (strictImports && imports.length !== bindings.length)
		throw new Error(`${prefix}.async_interface_unverified`);
	const captured = Object.freeze({
		digest,
		imports: Object.freeze(imports),
		instantiate,
	}) as AsyncComponent<T, Imports>;
	let verified = false;
	try {
		verified =
			synchronousResult(apply(verify, undefined, [captured, host])) === true;
	} catch {}
	if (!verified) throw new Error(`${prefix}.async_component_unverified`);
	const revoked = () =>
		bindings.some((binding) => hostRevocations.get(binding.host)?.revoked);
	if (
		revoked() ||
		scopes.some((scope) => scope.unresolved || !scope.available())
	)
		return { status: "unknown" };
	if (
		scopes.some(
			(scope) => scope.starting || scope.occupied() || claimedScopes.has(scope),
		)
	)
		return { status: "busy" };
	const deadline = now() + timeout;
	for (const scope of scopes) {
		scope.starting = true;
		scope.deadline = deadline;
	}
	const entries = Object.create(null) as Imports;
	for (const binding of bindings) {
		Object.defineProperty(entries, binding.interfaceName, {
			value: binding.host,
			enumerable: true,
		});
		if (binding.alias !== binding.interfaceName)
			Object.defineProperty(entries, binding.alias, {
				value: binding.host,
				enumerable: true,
			});
	}
	const table = Object.freeze(entries);
	const fail = () => {
		for (const scope of scopes) {
			scope.unresolved = true;
			scope.fail();
		}
	};
	let finished = false;
	let rejectTimeout: (error: Error) => void = () => {};
	const timedOut = new Promise<never>((_resolve, reject) => {
		rejectTimeout = reject;
	});
	let timer: ReturnType<typeof setTimeout>;
	try {
		timer = schedule(() => {
			if (finished) return;
			fail();
			rejectTimeout(new Error(`${prefix}.start_timeout`));
		}, timeout);
	} catch {
		void timedOut.catch(() => {});
		finished = true;
		fail();
		for (const scope of scopes) scope.starting = false;
		return { status: "unknown" };
	}
	const work = Promise.resolve().then(async () => {
		if (
			revoked() ||
			scopes.some((scope) => !scope.available()) ||
			now() >= deadline
		)
			throw new Error(`${prefix}.start_timeout`);
		const value = await captured.instantiate(table);
		if (
			revoked() ||
			scopes.some((scope) => !scope.available() || scope.occupied()) ||
			now() >= deadline
		)
			throw new Error(`${prefix}.start_unresolved`);
		return value;
	});
	try {
		const value = await Promise.race([work, timedOut]);
		if (
			revoked() ||
			scopes.some((scope) => !scope.available()) ||
			now() >= deadline
		) {
			fail();
			return { status: "unknown" };
		}
		const started = Object.freeze({ status: "started", value } as const);
		startedBindings.set(
			started,
			bindings.map((binding, index) => {
				const lifecycle = scopes[index];
				if (!lifecycle) throw new TypeError(`${prefix}.invalid_component`);
				return Object.freeze({ host: binding.host, lifecycle });
			}),
		);
		for (const scope of scopes) latestStarts.set(scope, started);
		return started;
	} catch {
		fail();
		return { status: "unknown" };
	} finally {
		finished = true;
		for (const scope of scopes) scope.starting = false;
		try {
			cancel(timer);
		} catch {}
	}
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters */
