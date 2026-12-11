# Build the native bundle and stage dist/image with `make image`.
FROM debian:trixie-slim AS runtime

RUN apt-get update && apt-get install -y \
    ca-certificates \
    curl \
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

USER softprobe

EXPOSE 8090
EXPOSE 8091
EXPOSE 8092
EXPOSE 8093
EXPOSE 8095
EXPOSE 4317
EXPOSE 4318

ENV RUST_LOG=info
ENV CONFIG_FILE=/app/config.yaml
ENV PATH="/app/bin:${PATH}"

CMD ["/app/bin/blackbox"]
