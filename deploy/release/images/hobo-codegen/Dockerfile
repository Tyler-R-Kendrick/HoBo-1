# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:local
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
ENV NODE_COMPILE_CACHE=/work/app/.node-compile-cache NODE_COMPILE_CACHE_PORTABLE=1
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
