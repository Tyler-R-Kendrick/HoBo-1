import { execFile } from "node:child_process";
import { z } from "zod";
import { type LocalContainerPlan, socketPath } from "./local-container-plan.js";

export function dockerCommand(
	args: readonly string[],
	stdin?: string,
	timeout = 10000,
) {
	return new Promise<string>((resolve, reject) => {
		const child = execFile(
			"docker",
			["--host", `unix://${socketPath}`, ...args],
			{
				timeout,
				env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout) => {
				if (error)
					reject(
						new Error(
							"The local Docker engine could not complete " +
								args[0] +
								". Check the local engine, approved image IDs and loopback port.",
						),
					);
				else resolve(stdout.trim());
			},
		);
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(stdin);
	});
}

export async function verifyLocalImages(
	{ approval, plan }: LocalContainerPlan,
	run = dockerCommand,
) {
	const services = Object.entries(plan.services);
	const ids = services.map(([name]) => approval.images[name]);
	const lines = await run([
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		...services.map(([, spec]) => spec.image),
	]);
	if (lines !== ids.join("\n"))
		throw new Error("Local container image identity mismatch");
}

function projectFilter(projectName: string) {
	return ["--filter", `label=com.docker.compose.project=${projectName}`];
}
export async function hasLocalVolumes(projectName: string) {
	return (
		(await dockerCommand([
			"volume",
			"ls",
			...projectFilter(projectName),
			"--quiet",
		])) !== ""
	);
}
const container = z.strictObject({
	id: z.string().regex(/^[a-f0-9]{64}$/u),
	image: z.string(),
	name: z.string(),
	approval: z.string(),
	healthy: z.boolean(),
});
const inspectFormat =
	'{"id":{{json .Id}},"image":{{json .Image}},"name":{{json (index .Config.Labels "com.docker.compose.service")}},"approval":{{json (index .Config.Labels "io.hobo.approval")}},"healthy":{{if and .State.Running .State.Health (eq .State.Health.Status "healthy")}}true{{else}}false{{end}}}';

async function members(
	{ projectName, approval, digest }: LocalContainerPlan,
	run = dockerCommand,
) {
	const ids = await run([
		"ps",
		"--all",
		"--quiet",
		"--no-trunc",
		...projectFilter(projectName),
	]);
	const result = new Map<string, z.infer<typeof container>>();
	if (!ids) return result;
	const list = ids.split("\n");
	if (list.some((id) => !/^[a-f0-9]{64}$/u.test(id)))
		throw new Error("Local container identity is missing");
	const output = await run([
		"inspect",
		"--type",
		"container",
		"--format",
		inspectFormat,
		...list,
	]);
	for (const row of output.split("\n")) {
		const member = container.parse(JSON.parse(row));
		if (
			member.approval !== digest ||
			member.image !== approval.images[member.name] ||
			result.has(member.name)
		)
			throw new Error("Unexpected local container project membership");
		result.set(member.name, member);
	}
	return result;
}
export function localContainerEngine(
	input: LocalContainerPlan,
	snapshot: string,
	secrets: Record<string, string>,
	transport: { run: typeof dockerCommand; fetch: typeof fetch } = {
		run: dockerCommand,
		fetch,
	},
) {
	const { projectName, plan, endpoint, approval, digest } = input;
	const primaryUrl = `http://127.0.0.1:${endpoint.port}`;
	const services = Object.fromEntries(
		Object.entries(plan.services).map(([name, spec]) => {
			const environment = Object.fromEntries(
				Object.entries(spec.environment ?? {}).map(([key, value]) => [
					key,
					value.replace(
						/\$\{([A-Z][A-Z0-9_]*)\}/gu,
						(_match, variable: string) => {
							if (variable === "COMPOSE_PROJECT_NAME") return projectName;
							const secret = secrets[variable];
							if (
								!Object.hasOwn(approval.secrets, variable) ||
								!secret ||
								!/^[a-zA-Z0-9+/=]+$/u.test(secret)
							)
								throw new Error("Missing local owner entry");
							return secret;
						},
					),
				]),
			);
			return [
				name,
				{
					...spec,
					image: approval.images[name],
					environment,
					labels: { "io.hobo.approval": digest },
				},
			];
		}),
	);
	const config = JSON.stringify({ ...plan, services });
	const compose = (args: string[], timeout: number) =>
		transport.run(
			[
				"compose",
				"--env-file",
				"/dev/null",
				"--project-directory",
				snapshot,
				"--project-name",
				projectName,
				"--file",
				"-",
				...args,
			],
			config,
			timeout,
		);
	let active: Awaited<ReturnType<typeof members>> | undefined;
	async function probe() {
		const current = await members(input, transport.run);
		const external = current.get(endpoint.name);
		if (
			!external ||
			current.size !== Object.keys(services).length ||
			Array.from(current.values()).some(
				(member) =>
					!member.healthy ||
					(active && active.get(member.name)?.id !== member.id),
			)
		)
			throw new Error("Local container readiness changed");
		const address = await transport.run([
			"port",
			external.id,
			`${endpoint.port}/tcp`,
		]);
		if (address !== `127.0.0.1:${endpoint.port}`)
			throw new Error("Local container port binding changed");
		const response = await transport.fetch(primaryUrl, {
			redirect: "manual",
			signal: AbortSignal.timeout(3000),
		});
		await response.body?.cancel();
		if (response.status < 200 || response.status >= 400)
			throw new Error("Local container HTTP readiness failed");
		active = current;
		return { status: response.status, body: "" };
	}
	async function close() {
		const current = await members(input, transport.run);
		if (
			active &&
			Array.from(current.values()).some(
				(member) => active?.get(member.name)?.id !== member.id,
			)
		)
			throw new Error("Local container identity changed before shutdown");
		await compose(["down", "--timeout", "3"], 60_000);
		if ((await members(input, transport.run)).size)
			throw new Error("Local container shutdown is incomplete");
	}
	return {
		primaryUrl,
		close,
		check: async () =>
			probe().then(
				() => true,
				() => false,
			),
		async start() {
			await verifyLocalImages(input, transport.run);
			await members(input, transport.run);
			try {
				await compose(
					[
						"up",
						"--detach",
						"--wait",
						"--wait-timeout",
						"150",
						"--no-build",
						"--pull",
						"never",
					],
					270_000,
				);
				return await probe();
			} catch (error) {
				await close();
				throw error;
			}
		},
	};
}
