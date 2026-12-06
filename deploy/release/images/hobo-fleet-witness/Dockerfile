# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=hobo-ci-worker:local
ARG HOBO_NODE_RUNTIME_IMAGE=node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_NODE_RUNTIME_IMAGE}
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
