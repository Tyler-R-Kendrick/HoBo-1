import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createOpenSesameAwsCredentialResolver } from "../src/index.js";

const credentialRef = "hobo-token://aws/deploy";
const socketPath = "/run/opensesame/agent.sock";
const connectionId = "conn_aws";
const session = {
	Version: 1,
	AccessKeyId: "fake-key",
	SecretAccessKey: "fake-secret",
	SessionToken: "fake-token",
	Expiration: "2099-01-01T00:00:00Z",
};

describe("OpenSesame AWS credential process", () => {
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "hobo-opensesame-aws-"));
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	async function resolver(helperCode: string) {
		const helperPath = join(directory, "opensesame-credential-process");
		await writeFile(helperPath, `#!${process.execPath}\n${helperCode}\n`, {
			mode: 0o700,
		});
		return createOpenSesameAwsCredentialResolver({
			helperPath,
			socketPath,
			connectionId,
			credentialRef,
		});
	}

	it("binds the requested reference to the daemon and returns the session tuple", async () => {
		const resolve = await resolver(`
			if (process.env.OPENSESAME_AGENT_SOCK !== ${JSON.stringify(socketPath)} ||
				process.env.OPENSESAME_AWS_CONNECTION_ID !== ${JSON.stringify(connectionId)} ||
				process.env.AWS_ACCESS_KEY_ID !== undefined) process.exit(1);
			process.stdout.write(${JSON.stringify(JSON.stringify(session))});
		`);

		await expect(resolve(credentialRef)).resolves.toEqual({
			accessKeyId: session.AccessKeyId,
			secretAccessKey: session.SecretAccessKey,
			sessionToken: session.SessionToken,
		});
		await expect(resolve("hobo-token://aws/other")).rejects.toMatchObject({
			code: "binding_invalid",
		});
	});

	it.each([
		{ ...session, Expiration: "2000-01-01T00:00:00Z" },
		{ ...session, SessionToken: "" },
		{ ...session, Version: 2 },
	])("refuses an invalid credential-process session", async (invalid) => {
		const resolve = await resolver(
			`process.stdout.write(${JSON.stringify(JSON.stringify(invalid))});`,
		);
		await expect(resolve(credentialRef)).rejects.toMatchObject({
			code: "aws_sts_unavailable",
		});
	});

	it("does not surface helper output on failure", async () => {
		const resolve = await resolver(
			'process.stderr.write("fake-secret"); process.exit(1);',
		);
		await expect(resolve(credentialRef)).rejects.toMatchObject({
			code: "aws_sts_unavailable",
			message: "the OpenSesame AWS credential helper did not deliver a session",
		});
	});
});
