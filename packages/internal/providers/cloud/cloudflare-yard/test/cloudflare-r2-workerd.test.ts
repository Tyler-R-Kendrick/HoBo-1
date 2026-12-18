import { expect, it } from "vitest";
import { workerModuleSource } from "./worker-module-source.js";
import { createWorkerd } from "./workerd.js";

it("runs the actual bounded object client and proxy over workerd R2 and service bindings", async () => {
	const source = (name: string) => workerModuleSource(name);
	const protocol = {
		type: "ESModule" as const,
		path: "cloudflare-r2-protocol.js",
		contents: source("cloudflare-r2-protocol"),
	};
	const dependencies = [
		"async-boundary",
		"worker-boundary",
		"code-unit-order",
		"cloudflare-capacity",
		"cloudflare-native-promise",
		"cloudflare-native-await",
		"cloudflare-byte-stream",
		"cloudflare-web-options",
		"cloudflare-wit-bytes",
	].map((name) => ({
		type: "ESModule" as const,
		path: `${name}.js`,
		contents: source(name),
	}));
	const app = `import { createCloudflareR2Store } from './cloudflare-r2-client.js';
	import { createCloudflareR2WitHost } from './cloudflare-r2-wit.js';
	import { cloudflareR2Digest } from './cloudflare-r2-protocol.js';
	export default {async fetch(request,env) {
		const path=new URL(request.url).pathname;
		const store=createCloudflareR2Store(env.PROXY,['read','write','delete']);
		const wit=createCloudflareR2WitHost(store);
		try {
			if(path==='/wit-write') {const body=new Uint8Array([3,4]); return Response.json(await wit.write({name:'wit',contentType:'text/plain',size:2n,digest:await cloudflareR2Digest(body.buffer),body}));}
			if(path==='/wit-read') {const result=await wit.read('wit'); return Response.json(result.tag==='ok'&&result.val?{tag:result.tag,size:String(result.val.size),body:[...result.val.body]}:result);}
			if(path==='/wit-delete') return Response.json(await wit.delete('wit'));
			if(path==='/wit-denied') return Response.json(await createCloudflareR2WitHost(createCloudflareR2Store(env.PROXY,['read'])).delete('wit'));
			if(path==='/write') {const body=new Uint8Array([0,255,7]); await store.write({name:'雪',contentType:'text/plain; charset=utf-8',size:body.byteLength,digest:await cloudflareR2Digest(body.buffer),body});return new Response(null,{status:204});}
			if(path==='/read') {const value=await store.read('雪');return Response.json(value&&{...value,body:[...value.body]});}
			if(path==='/without-content-type') {await store.read('missing-type');return new Response('unexpected');}
			if(path==='/external') {const value=await store.read('external');return Response.json(value&&{...value,body:[...value.body]});}
			if(path==='/empty') {const value=await store.read('empty');return Response.json(value&&{...value,body:[...value.body]});}
			if(path==='/large') {await store.read('large');return new Response('unexpected');}
			if(path==='/denied') return env.READER.fetch('https://hobo-r2.internal/delete',{method:'POST',headers:{'x-hobo-r2-key':'external'}});
			if(path==='/delete') {await store.delete('雪');return new Response(null,{status:204});}
			return new Response(null,{status:404});
		} catch(error) {return Response.json({code:error.code},{status:500});}
	}}`;
	const proxyModules = [
		{
			type: "ESModule" as const,
			path: "cloudflare-r2-proxy.js",
			contents: source("cloudflare-r2-proxy"),
		},
		protocol,
		...dependencies,
	];
	const workerd = createWorkerd({
		compatibilityDate: "2026-01-01",
		workers: [
			{
				name: "app",
				modules: [
					{ type: "ESModule", path: "app.js", contents: app },
					{
						type: "ESModule",
						path: "cloudflare-r2-client.js",
						contents: source("cloudflare-r2-client"),
					},
					{
						type: "ESModule",
						path: "cloudflare-r2-wit.js",
						contents: source("cloudflare-r2-wit"),
					},
					protocol,
					...dependencies,
				],
				serviceBindings: { PROXY: "proxy", READER: "reader" },
			},
			{
				name: "proxy",
				modules: proxyModules,
				r2Buckets: { HOBO_R2_BUCKET: "objects" },
				bindings: { HOBO_R2_ALLOW: "delete,read,write" },
			},
			{
				name: "reader",
				modules: proxyModules,
				r2Buckets: { HOBO_R2_BUCKET: "objects" },
				bindings: { HOBO_R2_ALLOW: "read" },
			},
		],
	});
	try {
		const bucket = await workerd.getR2Bucket("HOBO_R2_BUCKET", "proxy");
		await bucket.put("missing-type", new Uint8Array([4]));
		await bucket.put("external", new Uint8Array([8]), {
			httpMetadata: { contentType: "text/plain" },
		});
		await bucket.put("empty", new Uint8Array(), {
			httpMetadata: { contentType: "application/octet-stream" },
		});
		await bucket.put("large", new Uint8Array(1_048_577), {
			httpMetadata: { contentType: "application/octet-stream" },
		});
		const get = (path: string) =>
			workerd.dispatchFetch(`http://localhost${path}`);
		expect(await (await get("/wit-write")).json()).toEqual({ tag: "ok" });
		expect(await (await get("/wit-read")).json()).toEqual({
			tag: "ok",
			size: "2",
			body: [3, 4],
		});
		expect(await (await get("/wit-denied")).json()).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(await (await get("/wit-delete")).json()).toEqual({ tag: "ok" });
		const written = await get("/write");
		expect(written.status, await written.clone().text()).toBe(204);
		expect(await (await get("/read")).json()).toMatchObject({
			name: "雪",
			contentType: "text/plain; charset=utf-8",
			size: 3,
			body: [0, 255, 7],
		});
		expect(await (await get("/without-content-type")).json()).toEqual({
			code: "R2_METADATA_UNSUPPORTED",
		});
		expect(await (await get("/external")).json()).toMatchObject({
			name: "external",
			contentType: "text/plain",
			size: 1,
			body: [8],
		});
		expect(await (await get("/empty")).json()).toMatchObject({
			name: "empty",
			size: 0,
			body: [],
		});
		expect(await (await get("/large")).json()).toEqual({
			code: "R2_OBJECT_TOO_LARGE",
		});
		expect((await get("/denied")).status).toBe(403);
		expect((await get("/delete")).status).toBe(204);
		expect(await bucket.get("雪")).toBeNull();
	} finally {
		await workerd.dispose();
	}
}, 60_000);
