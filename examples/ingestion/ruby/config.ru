require "rack"
require "opentelemetry/sdk"
require "opentelemetry/exporter/otlp"
require "opentelemetry/instrumentation/rack"
require "opentelemetry/instrumentation/net/http"
require_relative "capture"

Net::HTTP.prepend(TravelCapture::OutgoingBodies)
OpenTelemetry::SDK.configure do |config|
  config.use "OpenTelemetry::Instrumentation::Rack", {
    use_rack_events: false,
    untraced_requests: ->(env) { !TravelCapture.incoming?(env) }
  }
  config.use "OpenTelemetry::Instrumentation::Net::HTTP"
end

use(*OpenTelemetry::Instrumentation::Rack::Instrumentation.instance.middleware_args)
use TravelCapture::RackBodies
run Rack::Builder.parse_file("/opt/travel-ota/config.ru")
