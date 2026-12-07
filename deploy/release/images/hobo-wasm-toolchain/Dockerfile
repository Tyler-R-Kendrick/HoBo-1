# syntax=docker/dockerfile:1.19
# HoBo plugin carrier — the wasm-toolchain plugin (jco closure) and the secret-store SDK plugins, copied into a mounted HOBO_HOME.
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:carrier
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
ENV HOBO_HOME=/home/hobo/.hobo
WORKDIR /plugins
USER root
RUN mkdir -p /home/hobo/.hobo && chown 1000:1000 /home/hobo/.hobo
COPY plugins /plugins
VOLUME ["/home/hobo/.hobo"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo wasm-toolchain plugin" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
ENTRYPOINT ["/bin/sh"]
CMD ["-c", "mkdir -p \"$HOBO_HOME/plugins\" && for p in /plugins/*; do rm -rf \"$HOBO_HOME/plugins/${p##*/}\" && cp -RP \"$p\" \"$HOBO_HOME/plugins/\" || exit 1; done && ls \"$HOBO_HOME/plugins\""]
