import { createKernel } from "unkernel/web";

async function run() {
	const response = await fetch("./busybox.tgz");
	if (!response.ok) throw new Error("Could not download the container.");
	const layer = new Uint8Array(await response.arrayBuffer());
	const hash = await crypto.subtle.digest("SHA-256", layer);
	const hex = Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	if (
		hex !== "61debed77f7e72fe616a3e1979fb25c09fd55c1ef465ff2e3dfb0d7a9d52e96b"
	)
		throw new Error("The container image could not be verified.");
	const start = performance.now();
	const machine = await createKernel({
		memoryMiB: 128,
		aslr: true,
		mounts: { "/mnt/oci": { "layer.tgz": layer } },
	});
	try {
		const kernel = await machine.exec("uname", ["-smr"]);
		if (kernel.exitCode !== 0) throw new Error("Linux did not start.");
		self.postMessage({ step: kernel.stdout.trim() });
		const script = String.raw`mkdir -p /tmp/orders && cd /tmp/orders &&
tar -xzf /mnt/oci/layer.tgz &&
unshare -f -m -p -n chroot /tmp/orders /bin/awk '{sum+=$1} END {print NR, sum}'`;
		const result = await machine.exec("sh", ["-c", script], {
			input: "12\n18\n9\n",
		});
		if (result.exitCode !== 0)
			throw new Error("The container stopped without a result.");
		const answer = result.stdout.trim();
		if (answer !== "3 39")
			throw new Error("The result didn’t match the expected total.");
		const [first, second] = answer.split(" ");
		self.postMessage({
			result: first + " orders, $" + second + " total",
			kernel: kernel.stdout.trim(),
			time: Math.round(performance.now() - start),
		});
	} finally {
		machine.stop();
	}
}
self.onmessage = () =>
	void run().catch((e) => self.postMessage({ error: e.message }));
