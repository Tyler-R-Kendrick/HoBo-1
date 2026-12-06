# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=hobo-ci-worker:local
ARG HOBO_NODE_RUNTIME_IMAGE=node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_NODE_RUNTIME_IMAGE}
ENV NODE_ENV=production HOBO_CODEGEN_PACKAGES_ROOT=/work
WORKDIR /work
USER root
RUN mkdir -p /work/out && chown 1000:1000 /work/out
COPY --chown=1000:1000 app /work/app
ENV PATH="/work/app/bin:${PATH}"
VOLUME ["/work"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo schema-tools codegen" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
ENTRYPOINT ["hobo-codegen"]
CMD ["--help"]
