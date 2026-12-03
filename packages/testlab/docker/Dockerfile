# syntax=docker/dockerfile:1
ARG NODE_VERSION=required
FROM node:${NODE_VERSION}-bookworm-slim
ARG PNPM_VERSION
LABEL io.ipab.testlab.image="1"
ENV CI=1 DO_NOT_TRACK=1 WRANGLER_SEND_METRICS=false
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl iproute2 iputils-ping \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=registry \
    npm_config_registry="$(cat /run/secrets/registry)" npm install --global "pnpm@${PNPM_VERSION}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents apps/*/package.json bundles/*/package.json packages/*/package.json test/*/package.json ./
COPY --parents scripts/prepare.mjs ./
RUN --mount=type=secret,id=registry --mount=type=cache,target=/root/.local/share/pnpm/store \
    PNPM_CONFIG_REGISTRY="$(cat /run/secrets/registry)" \
    PNPM_CONFIG_FETCH_TIMEOUT=60000 PNPM_CONFIG_FETCH_RETRIES=2 \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm exec turbo run build --filter=@ipab/cli... \
    && chmod -R a+rX /workspace/apps/cli/dist \
    && chmod a+x /workspace/apps/cli/dist/main.js \
    && ln -s /workspace/apps/cli/dist/main.js /usr/local/bin/ipab
RUN mkdir -p /opt/testlab /opt/testlab/seed /opt/testlab/tls \
    && cp packages/testlab/docker/*.mjs /opt/testlab/ \
    && chown -R node:node /opt/testlab
ENV HOME=/home/lab IPAB_STATE_DIR=/home/lab/state \
    IPAB_POINTERS_SERVICE=https://variables.test:8787 \
    npm_config_offline=true npm_config_audit=false npm_config_fund=false \
    PATH=/home/lab/state/kubo-bin:${PATH}
RUN mkdir -p /home/lab && chown node:node /home/lab
USER node
RUN node /opt/testlab/prepare.mjs
ARG TLS_NONCE
RUN test -n "$TLS_NONCE" \
    && openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
       -keyout /opt/testlab/tls/key.pem -out /opt/testlab/tls/cert.pem \
       -subj "/CN=variables.test" -addext "subjectAltName=DNS:variables.test" \
    && chmod 600 /opt/testlab/tls/key.pem
ENV NODE_EXTRA_CA_CERTS=/opt/testlab/tls/cert.pem \
    SSL_CERT_FILE=/opt/testlab/tls/cert.pem
WORKDIR /home/lab
ENTRYPOINT ["node", "/opt/testlab/entry.mjs"]
