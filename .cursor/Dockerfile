# Cursor Cloud Agent image for HoBo.
# Node base + mise (project tools) + optional Grok/Kimi CLIs.
# Do not COPY the repo; Cursor checks it out separately.
FROM node:24-bookworm

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git \
    curl \
    ca-certificates \
    build-essential \
  && rm -rf /var/lib/apt/lists/*

ENV PATH="/root/.local/bin:/usr/local/bin:${PATH}"
RUN curl -fsSL https://mise.run | sh

# Grok Build CLI (tier-1 coding agent).
ENV GROK_BIN_DIR=/usr/local/bin
RUN curl -fsSL https://x.ai/cli/install.sh | bash \
  && /usr/local/bin/grok --version

# Kimi Code CLI (tier-2 fallback when the Grok weekly limit is exceeded).
ARG KIMI_CODE_VERSION=2.1.1
RUN npm install -g "@moonshot-ai/kimi-code@${KIMI_CODE_VERSION}" \
  && kimi --version

USER node
ENV PATH="/home/node/.local/bin:${PATH}"
RUN curl -fsSL https://mise.run | sh

ARG T3_VERSION=0.1.15
ARG T3_RUNTIME_SHA256_X64=ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4
ARG T3_RUNTIME_SHA256_ARM64=e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015
ARG TARGETARCH
RUN set -eux \
	&& case "${TARGETARCH}" in \
		amd64) t3_asset="linux-x64"; t3_sha256="${T3_RUNTIME_SHA256_X64}" ;; \
		arm64) t3_asset="linux-arm64"; t3_sha256="${T3_RUNTIME_SHA256_ARM64}" ;; \
		*) printf '%s\n' "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
	esac \
	&& mkdir -p "/home/node/vendor-cache/v${T3_VERSION}" \
	&& archive="t3-${T3_VERSION}-${t3_asset}.tar.gz" \
	&& curl -fsSL -o "/home/node/vendor-cache/v${T3_VERSION}/${archive}" \
		"https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/${archive}" \
	&& printf '%s  %s\n' "${t3_sha256}" \
		"/home/node/vendor-cache/v${T3_VERSION}/${archive}" \
	| sha256sum -c -
