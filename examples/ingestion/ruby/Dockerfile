ARG DEMO_IMAGE
FROM ${DEMO_IMAGE}

ENV BUNDLE_GEMFILE=/opt/blackbox-ruby/Gemfile \
    OTEL_SERVICE_NAME=travel-ota \
    OTEL_METRICS_EXPORTER=none \
    OTEL_LOGS_EXPORTER=none

COPY Gemfile Gemfile.lock /opt/blackbox-ruby/
RUN bundle install --frozen
COPY capture.rb config.ru /opt/blackbox-ruby/
COPY --chmod=0755 run /usr/local/bin/travel-ota
