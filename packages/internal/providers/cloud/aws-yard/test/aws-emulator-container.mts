export function motoEmulatorEnvironment(endpoint: string | undefined) {
	return {
		HOBO_ALCHEMY_KMS_EMULATOR: endpoint,
		HOBO_ALCHEMY_MOTO_ENDPOINT: endpoint,
	};
}

type EmulatorExecutable =
	| { readonly kind: "mount"; readonly path: string }
	| { readonly kind: "volume"; readonly name: string };

export function stageAwsEmulatorArgs(
	name: string,
	image: string,
	digest: string,
	packageSize: number,
): string[] {
	return [
		"run",
		"--rm",
		"-i",
		"--name",
		`${name}-stage`,
		"--network",
		"none",
		"--read-only",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--tmpfs",
		`/tmp:rw,noexec,nosuid,nodev,size=${Math.ceil(packageSize / 1_048_576)}m`,
		"--mount",
		`type=volume,source=${name},target=/stage,volume-nocopy`,
		image,
		"sh",
		"-euc",
		'cat > /tmp/aws.deb && printf "%s  /tmp/aws.deb\\n" "$1" | sha256sum -c - && dpkg-deb -x /tmp/aws.deb /stage && test -x /stage/opt/aws-emulator/bin/aws-emulator',
		"stage-aws-emulator",
		digest,
	];
}

export function awsEmulatorRunArgs(
	name: string,
	image: string,
	executable: EmulatorExecutable,
): string[] {
	if (
		executable.kind === "mount" &&
		(!executable.path.startsWith("/") || executable.path.includes(","))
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
	args.push(
		"--mount",
		executable.kind === "mount"
			? `type=bind,source=${executable.path},target=/usr/local/bin/aws-emulator,readonly`
			: `type=volume,source=${executable.name},target=/verified,readonly,volume-nocopy`,
	);
	args.push(
		image,
		executable.kind === "mount"
			? "/usr/local/bin/aws-emulator"
			: "/verified/opt/aws-emulator/bin/aws-emulator",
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
