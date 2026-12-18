# syntax=docker/dockerfile:1.19
# Digest-pinned OS layer for `mise oci build` ([oci].from). System packages, the Actions
# runner bundle and the pinned mise binary (build.sh stages the host's, mise-version.txt);
# Node/pnpm/cue/turbo/betterleaks come from mise.lock tool layers.
# Build from deploy/ci-runner (small context); see build.sh.
#   docker build -f base/Dockerfile -t hobo-ci-runner-base:local .
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

COPY system-packages.txt /tmp/system-packages.txt
RUN apt-get update \
  && grep -v '^#' /tmp/system-packages.txt | grep -v '^[[:space:]]*$' | xargs apt-get install -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* /tmp/system-packages.txt

RUN groupadd --gid 1000 runner \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash runner

ARG RUNNER_VERSION=2.338.2
ARG RUNNER_SHA256_X64=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
ARG RUNNER_SHA256_ARM64=670adb2f268fe21dcbb58b3db0e0aa9d5b3bddfe2c651481336e561ff86de945
ARG TARGETARCH
RUN case "${TARGETARCH:-amd64}" in \
      arm64) runner_arch=arm64; digest="${RUNNER_SHA256_ARM64}" ;; \
      amd64) runner_arch=x64; digest="${RUNNER_SHA256_X64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
  && archive="actions-runner-linux-${runner_arch}-${RUNNER_VERSION}.tar.gz" \
  && url="https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${archive}" \
  && curl -fsSL --retry 3 --retry-connrefused --retry-delay 2 --connect-timeout 15 --max-time 120 "$url" -o "/tmp/${archive}" \
  && echo "${digest}  /tmp/${archive}" | sha256sum -c - \
  && mkdir -p /opt/actions-runner \
  && tar -xzf "/tmp/${archive}" -C /opt/actions-runner \
  && rm "/tmp/${archive}" \
  && chown -R runner:runner /opt/actions-runner \
  && usermod -aG docker runner

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
COPY --chown=runner:runner base/playwright-browsers/ /opt/pw-browsers/

COPY base/mise /usr/local/bin/mise

ARG SJQ_VERSION=0.4.1
ARG SJQ_SHA256_X64=60200bcf5fafda15e2a09cff6f9ef920043f4dd2072d87ef802dbbb6ba277f9b
ARG SJQ_SHA256_ARM64=3b0f91f1199dcac18e83c626b337fb39eaccbcc77f929b22c9e0334f6c35a289
RUN case "${TARGETARCH:-amd64}" in \
      arm64) sjq_suffix=aarch64; digest="${SJQ_SHA256_ARM64}" ;; \
      amd64) sjq_suffix=x86_64; digest="${SJQ_SHA256_X64}" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
  && archive="sjq-linux-${sjq_suffix}.tar.gz" \
  && curl -fsSL "https://github.com/simdjson/sjq/releases/download/v${SJQ_VERSION}/${archive}" -o "/tmp/${archive}" \
  && echo "${digest}  /tmp/${archive}" | sha256sum -c - \
  && tar -xzf "/tmp/${archive}" -C /tmp \
  && install -m 0755 "/tmp/sjq-linux-${sjq_suffix}/sjq" /usr/local/bin/sjq \
  && rm -rf "/tmp/${archive}" "/tmp/sjq-linux-${sjq_suffix}" \
  && sjq --version

USER runner
WORKDIR /home/runner
ENV HOBO_CI_RUNNER_BASE=1
ENV PATH="/opt/actions-runner:${PATH}"

CMD ["sleep", "infinity"]
