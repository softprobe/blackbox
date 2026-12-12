FROM swift:6.4.2-bookworm@sha256:ba9cf5581a1e3995eea88826033863114e2dbca8c0e7f6af1988d7cbb3fdce40 AS build
WORKDIR /fixture
COPY Package.swift Package.resolved ./
RUN swift package resolve --force-resolved-versions
COPY Sources ./Sources
RUN swift build --force-resolved-versions --jobs 4 -c release

FROM swift:6.4.2-bookworm-slim@sha256:c2c63e061d872832ec9df092fd4843f48bf54d966a82a00f0ed8a5f21dd7b9b6
COPY --from=build /fixture/.build/release/TravelFixture /usr/local/bin/swift-travel-fixture
ENTRYPOINT ["/usr/local/bin/swift-travel-fixture"]
