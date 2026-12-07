# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=hobo-runtime:carrier
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_TOOLCHAIN_IMAGE}
ENV HOBO_SITE_PORT=4321 HOBO_SITE_BASE=/HoBo/
WORKDIR /site
COPY --chown=1000:1000 httpd.conf /site/httpd.conf
COPY --chown=1000:1000 dist /site/dist
EXPOSE 4321
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo docs PWA" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
HEALTHCHECK --interval=15s --timeout=4s --start-period=10s --retries=3 \
    CMD wget -q -T 3 -O /dev/null "http://127.0.0.1:${HOBO_SITE_PORT:-4321}/"
ENTRYPOINT ["/bin/sh", "-c", "base=\"${HOBO_SITE_BASE%/}\"; if [ -n \"$base\" ]; then mkdir -p \"/site/dist${base%/*}\" && ln -sfn /site/dist \"/site/dist$base\" || exit 1; fi; exec httpd -f -v -p \"$HOBO_SITE_PORT\" -h /site/dist -c /site/httpd.conf"]
CMD []
