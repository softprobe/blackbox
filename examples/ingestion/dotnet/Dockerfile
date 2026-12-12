ARG DEMO_IMAGE
FROM mcr.microsoft.com/dotnet/sdk:10.0@sha256:aff8e56307cc2389d1b07d60a2d9512402361d445be6e24630e1edf89ae50bcd AS build
WORKDIR /src/travel-ota
COPY . ./
RUN dotnet publish TravelOta.csproj -c Release -o /out/travel-ota

FROM ${DEMO_IMAGE}
ENV OTEL_SERVICE_NAME=travel-ota \
    OTEL_METRICS_EXPORTER=none \
    OTEL_LOGS_EXPORTER=none
COPY --from=build /out/travel-ota /opt/travel-ota
