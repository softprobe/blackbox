ARG DEMO_IMAGE
FROM ${DEMO_IMAGE}

ENV OTEL_SERVICE_NAME=travel-ota
WORKDIR /opt/travel-capture
COPY mix.exs mix.lock ./
RUN mix deps.get --only prod
COPY src ./src
RUN mix compile
COPY launch.exs ./

ARG BEAM_API=elixir
RUN case "${BEAM_API}" in elixir|erlang) ;; *) exit 1;; esac \
    && printf '#!/bin/sh\ncd /opt/travel-ota\nexec elixir -pa "/opt/travel-capture/_build/prod/lib/*/ebin" -pa "/opt/travel-ota/_build/prod/lib/*/ebin" /opt/travel-capture/launch.exs %s\n' "${BEAM_API}" > /usr/local/bin/travel-ota
