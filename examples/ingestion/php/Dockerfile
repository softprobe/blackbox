ARG DEMO_IMAGE
FROM docker.io/library/composer:2.9@sha256:b09bccd91a78fe8a9ab4b33d707b862e8fe54fec17782e32683ad2a69c46867d AS composer-bin

FROM ${DEMO_IMAGE} AS dependencies
RUN apt-get update \
    && apt-get install -y --no-install-recommends $PHPIZE_DEPS unzip \
    && pecl install opentelemetry-1.5.0 \
    && docker-php-ext-enable opentelemetry \
    && install -D "$(php-config --extension-dir)/opentelemetry.so" /out/opentelemetry.so \
    && rm -rf /var/lib/apt/lists/*
COPY --from=composer-bin /usr/bin/composer /usr/local/bin/composer
WORKDIR /opt/blackbox-php
COPY composer.json composer.lock ./
RUN composer install --no-dev --no-interaction --prefer-dist --classmap-authoritative \
    && composer audit --locked --no-dev

FROM ${DEMO_IMAGE}
ENV OTEL_PHP_AUTOLOAD_ENABLED=true \
    OTEL_SERVICE_NAME=travel-ota \
    OTEL_METRICS_EXPORTER=none \
    OTEL_LOGS_EXPORTER=none
COPY --from=dependencies /out/opentelemetry.so /opt/blackbox-php/opentelemetry.so
RUN printf 'extension=/opt/blackbox-php/opentelemetry.so\n' > "$PHP_INI_DIR/conf.d/blackbox-opentelemetry.ini"
COPY --from=dependencies /opt/blackbox-php/vendor/ /opt/travel-ota/vendor/
COPY capture.php /opt/blackbox-php/capture.php
COPY --chmod=0755 run /usr/local/bin/travel-ota
