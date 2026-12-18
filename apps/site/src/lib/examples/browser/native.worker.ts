import { createKernel, domCodeToLinux } from "unkernel/web";

async function open() {
	const response = await fetch("../native/pack-arm64");
	const app = await response.arrayBuffer();
	const hash = await crypto.subtle.digest("SHA-256", app);
	if (
		Array.from(new Uint8Array(hash), (v) =>
			v.toString(16).padStart(2, "0"),
		).join("") !==
		"483e87bb1893418cfe4d5f4f117d6da56341d6e44aa812c17783be327e53050f"
	)
		throw new Error("The native app could not be verified.");
	const vm = await createKernel({
		memoryMiB: 128,
		display: { width: 320, height: 150 },
		aslr: true,
		mounts: { "/mnt/app": { pack: new Uint8Array(app) } },
	});
	try {
		const init = await vm.exec("sh", [
			"-c",
			"cp /mnt/app/pack /tmp/pack && chmod +x /tmp/pack",
		]);
		if (init.exitCode) throw new Error("Could not load the executable.");
		const input = vm.evdev;
		if (!input) throw new Error("Keyboard unavailable.");
		const program = vm.exec("/tmp/pack", []);
		const refresh = async () => {
			const frame = await vm.readFrame();
			if (frame) self.postMessage({ pixels: frame.data });
		};
		self.onmessage = ({ data }) => {
			const key = domCodeToLinux(data);
			if (!key) return;
			input.key(key, true);
			input.key(key, false);
			setTimeout(refresh, 60);
		};
		const timer = setInterval(async () => {
			if (input.keyboardOpen) await refresh();
		}, 300);
		await program;
		clearInterval(timer);
		throw new Error("The native app closed.");
	} finally {
		vm.stop();
	}
}
void open().catch((error) => self.postMessage({ error: error.message }));
