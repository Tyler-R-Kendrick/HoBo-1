# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=hobo-ci-worker:local
ARG HOBO_NODE_RUNTIME_IMAGE=node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_NODE_RUNTIME_IMAGE}
ENV NODE_ENV=production HOBO_SITE_PORT=4321 HOBO_SITE_BASE=/HoBo/
WORKDIR /site
COPY --chown=1000:1000 server.mjs /site/server.mjs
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
    CMD node -e 'fetch(`http://127.0.0.1:${process.env.HOBO_SITE_PORT||4321}/`,{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))'
ENTRYPOINT ["node", "server.mjs"]
CMD []
