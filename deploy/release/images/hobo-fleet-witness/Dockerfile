# syntax=docker/dockerfile:1.19
# HoBo Fleet witness — runtime-only mise toolchain image with the staged
# @hobo/fleet-authority application, running its hobo-fleet-witness binary
#. It co-signs audit checkpoints and proposed trust
# records; it keeps no state of its own. Run it under another account than the
# authority (standalone) or on another host (high availability).
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:local
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
ENV NODE_COMPILE_CACHE=/app/.node-compile-cache NODE_COMPILE_CACHE_PORTABLE=1
ENV NODE_ENV=production
WORKDIR /app
USER root
RUN mkdir -p /etc/hobo-fleet
COPY --chown=1000:1000 app /app
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo Fleet witness" \
      org.opencontainers.image.description="Audit and trust-record co-signer for a HoBo fleet (hobo-fleet-witness)" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "--use-env-proxy", "dist/bin/hobo-fleet-witness.js"]
CMD ["--config", "/etc/hobo-fleet/witness.json"]
