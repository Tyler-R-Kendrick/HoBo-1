# syntax=docker/dockerfile:1.19
ARG HOBO_CLI_CANDIDATE=hobo-cli:candidate
ARG HOBO_RELEASE_VERSION=dev
ARG HOBO_RELEASE_REVISION=local

FROM ${HOBO_CLI_CANDIDATE}
ARG HOBO_RELEASE_VERSION
ARG HOBO_RELEASE_REVISION
LABEL org.opencontainers.image.title="HoBo MCP server" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${HOBO_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${HOBO_RELEASE_REVISION}"
VOLUME ["/home/hobo/.hobo"]
ENTRYPOINT ["hobo-mcp"]
CMD []
