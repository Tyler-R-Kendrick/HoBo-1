# syntax=docker/dockerfile:1.19
# HoBo Fleet peer-to-peer relay: iroh-relay 1.4.1, the
# release the pinned @number0/iroh binding is built against. Release staging
# (scripts/release/push-release-service-image.mts) downloads it from the iroh
# release and checks it against pinned SHA-256 values (the same pins as
# .github/workflows/fleet-integration.yml), so the build context holds only the
# verified binary. Configuration is a mounted iroh-relay.toml
# (deploy/fleet/relay/iroh-relay.toml). It needs no host OCI runtime.
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:local
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
USER root
RUN mkdir -p /etc/hobo-fleet-relay
COPY iroh-relay /usr/local/bin/iroh-relay
WORKDIR /etc/hobo-fleet-relay
EXPOSE 8443 8080 7842/udp
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo Fleet relay" \
      org.opencontainers.image.description="Peer-to-peer relay for HoBo fleet devices (iroh-relay 1.4.1)" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/iroh-relay"]
CMD ["--config-path", "/etc/hobo-fleet-relay/iroh-relay.toml"]
