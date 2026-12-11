# syntax=docker/dockerfile:1
ARG NODE_VERSION=required
FROM node:${NODE_VERSION}-bookworm-slim
ARG PNPM_VERSION
LABEL io.ipab.testlab.image="1"
ENV CI=1 DO_NOT_TRACK=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates iproute2 iputils-ping \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=registry \
    npm_config_registry="$(cat /run/secrets/registry)" npm install --global "pnpm@${PNPM_VERSION}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents apps/*/package.json bundles/*/package.json packages/*/package.json test/*/package.json ./
COPY --parents scripts/prepare.mjs ./
COPY patches ./patches
RUN --mount=type=secret,id=registry --mount=type=cache,target=/root/.local/share/pnpm/store \
    PNPM_CONFIG_REGISTRY="$(cat /run/secrets/registry)" \
    PNPM_CONFIG_FETCH_TIMEOUT=60000 PNPM_CONFIG_FETCH_RETRIES=2 \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm exec turbo run build --filter=@ipab/cli... \
    && chmod -R a+rX /workspace/apps/cli/dist \
    && chmod a+x /workspace/apps/cli/dist/main.js \
    && ln -s /workspace/apps/cli/dist/main.js /usr/local/bin/ipab
RUN mkdir -p /opt/testlab \
    && cp packages/testlab/docker/*.mjs /opt/testlab/ \
    && chown -R node:node /opt/testlab
ENV HOME=/home/lab IPAB_STATE_DIR=/home/lab/state \
    npm_config_offline=true npm_config_audit=false npm_config_fund=false
RUN mkdir -p /home/lab && chown node:node /home/lab
USER node
RUN node /opt/testlab/prepare.mjs
WORKDIR /home/lab
ENTRYPOINT ["node", "/opt/testlab/entry.mjs"]
