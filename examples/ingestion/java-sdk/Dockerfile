ARG DEMO_IMAGE
FROM docker.io/library/maven:3.9.11-eclipse-temurin-21@sha256:6fdc855a6ed81d288ca7ca37ac6ff5e9308b612485c0801d70b25a858c83d237 AS build
WORKDIR /src
COPY pom.xml ./
COPY src ./src
RUN mvn -B clean package

FROM ${DEMO_IMAGE}
COPY --from=build /src/target/travel-java-sdk-1.0.0.jar /opt/travel-java-sdk/
COPY --from=build /src/target/dependency /opt/travel-java-sdk/dependency
ENV APP_JAVA_OPTS="-Dloader.path=/opt/travel-java-sdk/dependency,/opt/travel-java-sdk/travel-java-sdk-1.0.0.jar -Dcontext.initializer.classes=com.example.travel.TravelTelemetry -cp /app.jar org.springframework.boot.loader.launch.PropertiesLauncher" \
    OTEL_SERVICE_NAME=travel-ota \
    OTEL_TRACES_EXPORTER=otlp \
    OTEL_METRICS_EXPORTER=none \
    OTEL_LOGS_EXPORTER=none
