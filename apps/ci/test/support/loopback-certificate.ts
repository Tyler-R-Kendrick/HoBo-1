import { createHash, X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generate } from "selfsigned";

function derElement(buffer: Buffer, start: number) {
	let offset = start + 1;
	const first = buffer[offset++];
	if (first === undefined) throw new Error("Invalid certificate DER length");
	let length = first;
	if ((first & 0x80) !== 0) {
		const octets = first & 0x7f;
		if (octets === 0 || octets > 4)
			throw new Error("Invalid certificate DER length");
		length = 0;
		for (let index = 0; index < octets; index++) {
			const octet = buffer[offset++];
			if (octet === undefined)
				throw new Error("Invalid certificate DER length");
			length = length * 256 + octet;
		}
	}
	const end = offset + length;
	if (end > buffer.length) throw new Error("Invalid certificate DER value");
	return { start, content: offset, end };
}

function certificateSubjectHash(certificate: string) {
	const der = new X509Certificate(certificate).raw;
	const certificateElement = derElement(der, 0);
	const tbsCertificate = derElement(der, certificateElement.content);
	let offset = tbsCertificate.content;
	if (der[offset] === 0xa0) offset = derElement(der, offset).end;
	for (let index = 0; index < 4; index++) offset = derElement(der, offset).end;
	const subject = derElement(der, offset);
	const digest = createHash("sha1")
		.update(der.subarray(subject.start, subject.end))
		.digest();
	return digest.readUInt32LE(0).toString(16).padStart(8, "0");
}

function pemWithTrailingNewline(pem: string) {
	return pem.endsWith("\n") ? pem : `${pem}\n`;
}

export async function writeLoopbackCertificate(directory: string) {
	const pems = await generate([{ name: "commonName", value: "localhost" }], {
		algorithm: "sha256",
		keySize: 2048,
		notAfterDate: new Date(Date.now() + 86_400_000),
		extensions: [
			{ name: "basicConstraints", cA: true, critical: true },
			{
				name: "subjectAltName",
				altNames: [{ type: 7, ip: "127.0.0.1" }],
			},
		],
	});
	const key = join(directory, "key.pem");
	const cert = join(directory, "cert.pem");
	const privatePem = pemWithTrailingNewline(pems.private);
	const certPem = pemWithTrailingNewline(pems.cert);
	await Promise.all([
		writeFile(key, privatePem, { mode: 0o600 }),
		writeFile(cert, certPem),
	]);
	return {
		cert,
		tls: { key: privatePem, cert: certPem },
		subjectHash: certificateSubjectHash(certPem),
	};
}
