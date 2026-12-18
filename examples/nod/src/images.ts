export const revision = "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5";

export const images = {
	server: `nod-server:${revision}`,
	workspace: `nod-workspace:${revision}`,
	browser: `nod-browser:${revision}`,
	node: "node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20",
	postgres:
		"postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb",
	inference:
		"ghcr.io/ggml-org/llama.cpp@sha256:4c7b1ebd19b5c6c39eed1e2205e51fb02553345e7e9d852bb9ebbebf3afead3e",
} as const;
