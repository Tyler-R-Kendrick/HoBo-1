# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=hobo-ci-worker:local
ARG HOBO_MINIMAL_SHELL_IMAGE=docker.io/library/busybox:1.38@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_MINIMAL_SHELL_IMAGE}
WORKDIR /sdk
USER root
RUN mkdir -p /sdk/out && chown 1000:1000 /sdk/out
COPY --chown=1000:1000 artifacts /sdk/artifacts
VOLUME ["/sdk/out"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo SDK artifact layer" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
ENTRYPOINT ["/bin/sh"]
CMD ["-c", "echo hobo-sdk artifact image; ls -la /sdk/artifacts"]
