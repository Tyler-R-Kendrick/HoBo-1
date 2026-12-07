# syntax=docker/dockerfile:1.19
# SDK artifact carrier — staged allowlisted package tarballs.
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:carrier
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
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
