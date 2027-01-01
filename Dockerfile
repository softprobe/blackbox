# Build the native bundle and stage dist/image with `make image`.
FROM node:24-trixie-slim AS twright-dependencies
WORKDIR /work
COPY twright/package.json twright/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM twright-dependencies AS twright-build
COPY twright/tsconfig.json ./
COPY twright/src/ src/
COPY twright/scripts/copy-html-templates.mjs scripts/
COPY twright/recordings/ recordings/
RUN npm run build && test -s dist/qa-server.js && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM debian:trixie-slim AS runtime

RUN apt-get update && apt-get install -y \
    ca-certificates \
    curl \
    unzip \
    libstdc++6 \
    libssl3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY LICENSE NOTICE /app/

COPY dist/image/bin/ /app/bin/
COPY dist/image/lib/ /app/lib/
COPY config/blackbox.yaml /app/config.yaml

RUN ln -sf /app/bin/blackbox /app/softprobe-server && \
    ln -sf /app/bin/blackbox /usr/local/bin/blackbox && \
    ln -sf /app/bin/blackbox /usr/local/bin/softprobe-server && \
    mkdir -p /app/dist && \
    ln -sf /app/lib/ducklake.duckdb_extension /app/dist/ducklake.duckdb_extension && \
    useradd -m -u 1000 softprobe && \
    chown -R softprobe:softprobe /app

COPY --from=twright-build /usr/local/bin/node /usr/local/bin/node
COPY --from=twright-build /work/package.json /app/twright/
COPY --from=twright-build /work/node_modules /app/twright/node_modules
COPY --from=twright-build /work/dist /app/twright/dist

USER softprobe

EXPOSE 8090
EXPOSE 8091
EXPOSE 8092
EXPOSE 8093
EXPOSE 8095
EXPOSE 4317
EXPOSE 4318
EXPOSE 8787

ENV RUST_LOG=info
ENV CONFIG_FILE=/app/config.yaml
ENV PATH="/app/bin:${PATH}"

CMD ["/app/bin/blackbox"]
