import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function motoEmulatorEnvironment(endpoint: string | undefined) {
	return {
		HOBO_ALCHEMY_KMS_EMULATOR: endpoint,
		HOBO_ALCHEMY_MOTO_ENDPOINT: endpoint,
	};
}

export function prepareAwsEmulatorImage(
	scratch: string,
	executable: string,
	baseImage: string,
): string {
	const context = join(scratch, "docker-context");
	mkdirSync(context);
	copyFileSync(executable, join(context, "aws-emulator"));
	writeFileSync(
		join(context, "Dockerfile"),
		`FROM ${baseImage}\nCOPY --chmod=0755 aws-emulator /usr/local/bin/aws-emulator\n`,
	);
	return context;
}

export function awsEmulatorRunArgs(
	name: string,
	shared?: { readonly executable: string; readonly image: string },
): string[] {
	if (
		shared &&
		(!shared.executable.startsWith("/") || shared.executable.includes(","))
	)
		throw new Error(
			"Shared emulator path must be absolute and cannot contain a comma",
		);
	const args = [
		"run",
		"-d",
		"--rm",
		"--name",
		name,
		"--read-only",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--tmpfs",
		"/root:rw,noexec,nosuid,size=128m",
		"--tmpfs",
		"/tmp:rw,noexec,nosuid,size=128m",
		"--publish",
		"127.0.0.1::9297",
	];
	if (shared)
		args.push(
			"--mount",
			`type=bind,source=${shared.executable},target=/usr/local/bin/aws-emulator,readonly`,
		);
	args.push(
		shared?.image ?? name,
		"/usr/local/bin/aws-emulator",
		"--bind",
		"0.0.0.0",
		"--port",
		"9297",
		"--auth",
		"off",
		"--telemetry",
		"off",
		"--idle-timeout",
		"900",
	);
	return args;
}
