import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { generate } from "selfsigned";

type CertificatePems = Awaited<ReturnType<typeof generate>>;

function expiresTomorrow(): Date {
	return new Date(Date.now() + 86_400_000);
}

async function localhostCertificate(ca?: {
	key: string;
	cert: string;
}): Promise<CertificatePems> {
	const options: NonNullable<Parameters<typeof generate>[1]> = {
		algorithm: "sha256",
		notAfterDate: expiresTomorrow(),
		extensions: [
			{
				name: "subjectAltName",
				altNames: [
					{ type: 2, value: "localhost" },
					{ type: 7, ip: "127.0.0.1" },
				],
			},
		],
	};
	if (ca !== undefined) {
		options.ca = ca;
	}
	return generate([{ name: "commonName", value: "localhost" }], options);
}

function pemWithTrailingNewline(pem: string) {
	return pem.endsWith("\n") ? pem : `${pem}\n`;
}

function writeCertificate(
	directory: string,
	keyName: string,
	certificateName: string,
	pems: CertificatePems,
) {
	const key = join(directory, keyName);
	const certificate = join(directory, certificateName);
	writeFileSync(key, pemWithTrailingNewline(pems.private), { mode: 0o600 });
	writeFileSync(certificate, pemWithTrailingNewline(pems.cert));
	return { key, certificate };
}

export async function writeLocalhostCertificate(directory: string) {
	return writeCertificate(
		directory,
		"key.pem",
		"certificate.pem",
		await localhostCertificate(),
	);
}

export async function writeCaSignedLocalhostCertificate(directory: string) {
	const authority = await generate(
		[{ name: "commonName", value: "hobo-l16-test-ca" }],
		{
			algorithm: "sha256",
			notAfterDate: expiresTomorrow(),
			extensions: [
				{ name: "basicConstraints", cA: true, critical: true },
				{
					name: "keyUsage",
					keyCertSign: true,
					cRLSign: true,
					critical: true,
				},
			],
		},
	);
	const server = await localhostCertificate({
		key: authority.private,
		cert: authority.cert,
	});
	const paths = writeCertificate(directory, "server.key", "server.pem", server);
	const ca = join(directory, "ca.pem");
	writeFileSync(ca, pemWithTrailingNewline(authority.cert));
	return { ca, cert: paths.certificate, key: paths.key };
}
