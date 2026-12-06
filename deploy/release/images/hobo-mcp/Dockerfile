# syntax=docker/dockerfile:1.19
ARG HOBO_CLI_CANDIDATE=hobo-cli:candidate
ARG HOBO_TOOLCHAIN_IMAGE=hobo-ci-worker:local
ARG HOBO_NODE_RUNTIME_IMAGE=node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_CLI_CANDIDATE} AS cli

FROM ${HOBO_NODE_RUNTIME_IMAGE}
ENV NODE_ENV=production HOBO_HOME=/home/hobo/.hobo
WORKDIR /home/hobo
USER root
RUN mkdir -p /home/hobo/.hobo && chown 1000:1000 /home/hobo/.hobo
COPY --from=cli --chown=1000:1000 /home/hobo/app /home/hobo/app
ENV PATH="/home/hobo/app/bin:/home/hobo/app/node_modules/.bin:${PATH}"
VOLUME ["/home/hobo/.hobo"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo MCP server" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
ENTRYPOINT ["hobo-mcp"]
CMD []
