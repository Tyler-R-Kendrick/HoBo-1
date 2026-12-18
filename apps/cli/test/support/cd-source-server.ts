import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { APPLICATION_DECLARATION_HASH } from "@hobo/cd-core/ingest";
import { isJsonString } from "../../src/json.js";
import { published } from "./cd-release-inputs.js";

const {
	archive,
	fixture,
	dist,
	digest,
	version,
	mediaType,
	plain,
	repository,
} = published;
const api = "https://api.github.com/repos/north/shop";
export const index = "https://cdn.example.org/output/index.json";
const ci = "https://handoff.example.test/run-12";
const npm = "https://packages.example.org/team/shop";
const git = "https://git.example.org/shop.git";
const s3 =
	"https://objects.example.test/publisher-outputs/shop/site.tgz?versionId=saved";
const artifact = {
	id: 72,
	name: "site.tgz",
	state: "uploaded",
	size: archive.byteLength,
	digest,
};
const result = JSON.stringify({
	id: "run-12",
	repository,
	runAttempt: 2,
	result: {
		id: "run-12",
		status: "passed",
		artifacts: [
			{ path: "site.tgz", sha256: digest.slice(7) },
			{
				path: "declaration.json",
				sha256: APPLICATION_DECLARATION_HASH.slice(7),
			},
		],
	},
});
export async function servePublishedSources() {
	const reads: string[] = [];
	const denied: string[] = [];
	let moved = false;
	let sourceOnly = false;
	const responses = new Map(published.routes);
	responses.set(`${ci}/result`, result);
	responses.set(`${ci}/declaration.json`, plain.toString("latin1"));
	responses.set(`${ci}/site.tgz`, archive.toString("latin1"));
	responses.set(
		index,
		JSON.stringify([
			{
				version,
				url: fixture.location,
				digest,
				size: archive.length,
				mediaType,
			},
		]),
	);
	responses.set(fixture.location, archive.toString("latin1"));
	responses.set(s3, archive.toString("latin1"));
	responses.set(api, JSON.stringify({ id: 42, full_name: "north/shop" }));
	responses.set(
		`${api}/releases/10/assets?per_page=100&page=1`,
		JSON.stringify([artifact]),
	);
	responses.set(`${api}/releases/assets/72`, archive.toString("latin1"));
	function advance() {
		const tag = moved ? "2.0.0" : version;
		responses.set(
			npm,
			JSON.stringify({
				name: "shop",
				"dist-tags": { latest: tag },
				versions: {
					[version]: sourceOnly
						? { name: "shop", version, scripts: { install: "build" } }
						: { name: "shop", version, dist },
				},
			}),
		);
		responses.set(
			`${api}/releases/10`,
			JSON.stringify({
				id: 10,
				tag_name: moved ? "v2" : "v1",
				draft: false,
				prerelease: false,
				immutable: true,
			}),
		);
		responses.set(
			`${git}/info/refs?service=git-upload-pack`,
			fixture.git.hello,
		);
		responses.set(
			"https://registry.example.org/v2/team/shop/manifests/latest",
			moved ? "{}" : fixture.document,
		);
	}
	advance();
	async function route(req: IncomingMessage, res: ServerResponse) {
		const url = `https://${req.url?.slice(1)}`;
		const method = req.method ?? "";
		reads.push(`${method} ${url}`);
		let bytes = method === "GET" ? responses.get(url) : undefined;
		if (url === s3) {
			if (
				req.headers["x-amz-expected-bucket-owner"] !== "111122223333" ||
				!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")
			)
				bytes = undefined;
			res.setHeader("x-amz-version-id", "saved");
		}
		if (url.startsWith(api) && !req.headers.authorization) bytes = undefined;
		if (
			url === `${git}/git-upload-pack` &&
			method === "POST" &&
			req.headers["git-protocol"] === "version=2"
		) {
			const command = await collect(req);
			const objects = sourceOnly ? fixture.directory.git : fixture.git;
			if (command.includes("command=ls-refs")) bytes = objects.refs;
			else if (command.includes("command=fetch"))
				bytes = command.includes("filter blob:limit=")
					? objects.body
					: objects.metadata;
		}
		if (bytes === undefined) {
			denied.push(`${method} ${url}`);
			res.writeHead(404);
			res.end();
			return;
		}
		const binary =
			url.startsWith(git) ||
			url.endsWith(".tgz") ||
			url === s3 ||
			url.endsWith("/assets/72") ||
			url.endsWith(`/blobs/${digest}`);
		const body = Buffer.from(bytes, binary ? "latin1" : "utf8");
		res.writeHead(200, {
			"content-length": String(body.byteLength),
			"content-type":
				url.endsWith(".tgz") || url === s3
					? mediaType
					: url.startsWith(git)
						? "application/x-git-upload-pack-result"
						: "application/json",
		});
		res.end(body);
	}
	const server = createServer((req, res) => {
		void route(req, res).catch(() => res.destroy());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || isJsonString(address))
		throw new Error("Missing isolated source port");
	const origin = `http://127.0.0.1:${address.port}`;
	let closed = false;
	return {
		reads,
		denied,
		moveTag() {
			moved = true;
			advance();
		},
		onlyRecipe() {
			sourceOnly = true;
			responses.set(
				fixture.location,
				JSON.stringify({ scripts: { build: "compile" } }),
			);
			advance();
		},
		async transfer(url: string, init: RequestInit = {}) {
			if (closed) throw new Error("No upstream");
			const remote = new URL(url);
			if (
				remote.protocol !== "https:" ||
				remote.username ||
				remote.password ||
				remote.hash
			)
				throw new Error("Unexpected source URL");
			const local = `${origin}/${remote.host}${remote.pathname}${remote.search}`;
			const response = await fetch(local, { ...init, redirect: "error" });
			if (response.url !== local || response.redirected)
				throw new Error("Unexpected fixture redirect");
			return new Response(response.body, response);
		},
		async close() {
			if (closed) return;
			closed = true;
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		},
	};
}
async function collect(req: IncomingMessage) {
	let body = "";
	for await (const chunk of req) {
		body += Buffer.from(chunk).toString("latin1");
		if (body.length > 65536) throw new Error("Oversized Git command");
	}
	return body;
}
