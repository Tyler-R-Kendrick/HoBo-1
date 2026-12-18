import { buildWorkspace, readWorkspace } from "../dev/build-workspace.mts";
import { cliBuildPlan } from "../release/release-freight-cli.mts";
import { buildConcurrencyFromEnv } from "./dependent-tests.mts";
import { spawnTurbo, turboCacheEmpty } from "./turbo-invoke.mts";

function turbo(args: string[]): string {
	const result = spawnTurbo(["run", "build", ...args], process.env);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error || result.status !== 0) {
		if (result.stdout) process.stderr.write(result.stdout);
		throw (
			result.error ??
			new Error(`Turbo build failed with status ${result.status}`)
		);
	}
	return result.stdout;
}

const cli = "--filter=@hobo/cli...";
const budget = buildConcurrencyFromEnv();
const flags = ["--output-logs=new-only", `--concurrency=${budget}`];
const plan =
	turboCacheEmpty() && /^[1-9]\d*$/u.test(budget)
		? cliBuildPlan(turbo([cli, "--dry=json"]))
		: undefined;
if (!plan?.batch) {
	process.stdout.write(turbo([cli, ...flags]));
} else {
	const internal = plan.packages.filter(
		(entry) => !entry.directory.startsWith("external/"),
	);
	const packages = new Map(
		readWorkspace(process.cwd(), true).map((pkg) => [pkg.name, pkg]),
	);
	const workspace = internal.map((entry) => {
		const pkg = packages.get(entry.package);
		if (!pkg || pkg.dir !== entry.directory)
			throw new Error(`Unknown build directory for ${entry.package}`);
		return pkg;
	});
	const external = plan.packages.filter((entry) =>
		entry.directory.startsWith("external/"),
	);
	if (external.length > 0)
		process.stdout.write(
			turbo([
				...external.map((entry) => `--filter=${entry.package}`),
				...flags,
			]),
		);
	await buildWorkspace({
		workspace,
		packages: workspace.map((pkg) => pkg.name),
		builders: Number(budget),
		clean: true,
	});
}
