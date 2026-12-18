import { readFileSync, realpathSync } from "node:fs";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { applyEgressToProcess, secretStoreLocatorPath } from "@hobo/ci";
import { parseBitwardenBinding } from "@hobo/relay/preflight";
import { fileSettingsStore } from "@hobo/ui-connect";
import { createBitwardenRelayHost } from "./bitwarden-host.js";
import { composeHoboMcp } from "./mcp-serve.js";
import {
	createMcpStdioSession,
	localOperatorAuth,
	serveMcpStdio,
} from "./mcp-stdio.js";
import { ownerGrant } from "./owner-grant.js";
import { ownerTransport } from "./owner-transport.js";

export async function startOwnerService(
	projectDir: string,
	bindingFile: string,
	runtime = "/run/hobo-owner",
	state = "/var/lib/hobo-owner-grants",
) {
	const binding = parseBitwardenBinding(readFileSync(bindingFile, "utf8"));
	if (
		binding?.environment !== "production" ||
		realpathSync(projectDir) !== projectDir
	)
		throw Error("Invalid host configuration");
	const grant = ownerGrant(state, projectDir, binding);
	const projection = createBitwardenRelayHost(binding, undefined, grant.save);
	let connection: Writable | undefined;
	const output = new Writable({
		write(data, _enc, done) {
			connection?.write(data);
			done();
		},
	});
	const owner = composeHoboMcp({
		projectDir,
		output,
		remote: true,
		bitwardenRelay: projection,
	});
	const recover = async () => {
		const configured = await fileSettingsStore(
			secretStoreLocatorPath(projectDir),
		).read();
		if (
			configured.HOBO_SECRET_STORE &&
			configured.HOBO_SECRET_STORE !== "bitwarden"
		)
			return;
		if (
			!(await owner.resumePairedStore()) &&
			configured.HOBO_SECRET_STORE === "bitwarden"
		)
			await owner.sessions.establish(projectDir, "ci");
		const active = owner.sessions.status(projectDir, "ci");
		if (!active.established || active.store !== "Bitwarden") return;
		if (!owner.bitwardenProfile) return;
		const id = grant.read(await owner.bitwardenProfile());
		const pin = owner.sessions.entries(projectDir, "ci").pinBitwardenDeployment;
		if (!id || !pin) return;
		try {
			for (const phase of ["stage", "authorize", "complete"] as const)
				await pin(binding, id, phase);
		} catch {
			await pin(binding, id, "revoke");
		}
	};
	try {
		await recover().catch(() => undefined);
		const stop = await ownerTransport({
			directory: runtime,
			origin: binding.endpoint,
			read: projection.handle,
			control: async (input, target) => {
				connection = target;
				const { session } = owner;
				const reset = () => {
					delete session.notify;
					delete session.request;
					const clean = createMcpStdioSession(
						session.capture,
						session.storeChoice,
					);
					session.support = clean.support;
					session.storeSupport = clean.storeSupport;
				};
				reset();
				try {
					await serveMcpStdio({
						server: owner.server,
						session,
						auth: localOperatorAuth(),
						input,
						output: target,
					});
				} finally {
					connection = undefined;
					reset();
				}
			},
		});
		return async () => {
			projection.close();
			await stop();
			await owner.close();
			output.end();
		};
	} catch (error) {
		await owner.close();
		throw error;
	}
}
async function main() {
	process.umask(0o077);
	applyEgressToProcess(process.env);
	const [project, file] = process.argv.slice(2);
	if (!project || !file || process.argv.length !== 4)
		throw Error("Invalid service arguments");
	const stop = await startOwnerService(project, file);
	let stopping = false;
	const shutdown = () => {
		if (stopping) return;
		stopping = true;
		void stop().catch(() => {
			process.exitCode = 1;
		});
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	void main().catch(() => {
		process.exitCode = 1;
	});
