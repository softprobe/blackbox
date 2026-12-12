require "delegate"
require "json"
require "net/http"

module TravelCapture
  MAX_BODY_BYTES = 1_048_576
  REDACTED_FIELDS = %w[documentNumber cardNumber cvv].freeze
  INCOMING = {
    "/api/flights/search" => [
      %w[fromCity toCity departureDate returnDate tripType cabinClass passengerInfo adults children infants],
      %w[flights flightId fareId]
    ],
    "/api/flights/book" => [
      %w[flightId fareId passengers passengerInfo documentNumber],
      %w[bookingId confirmationNumber]
    ],
    "/api/flights/payandissue" => [
      %w[bookingId amount currency paymentMethod paymentDetails cardNumber cvv],
      %w[bookingId status]
    ],
    "/api/flights/orders/query" => [
      %w[confirmationNumber],
      %w[confirmationNumber status]
    ]
  }.freeze
  OUTGOING = {
    [8082, "/v1/payments/authorize"] => [
      %w[bookingId amount currency paymentMethod],
      %w[status authorizationId]
    ],
    [8083, "/v1/notifications/confirmation"] => [
      %w[bookingId confirmationNumber eventType],
      %w[delivered]
    ]
  }.freeze

  def self.incoming?(env)
    env["REQUEST_METHOD"] == "POST" && INCOMING.key?(env["PATH_INFO"])
  end

  def self.attach_session(span)
    session_id = OpenTelemetry::Baggage.value("sp.session.id")
    span.set_attribute("session.id", session_id) if session_id && !session_id.empty?
  end

  def self.project(value, fields)
    case value
    when Hash
      value.slice(*fields).each_with_object({}) do |(key, child), selected|
        selected[key] = REDACTED_FIELDS.include?(key) ? "[REDACTED]" : project(child, fields)
      end
    when Array
      value.map { |child| project(child, fields) }
    else
      value
    end
  end

  def self.attach_body(span, direction, body, fields)
    return unless body.is_a?(String) && body.bytesize <= MAX_BODY_BYTES

    payload = JSON.parse(body)
    return unless payload.is_a?(Hash) || payload.is_a?(Array)

    span.set_attribute("http.#{direction}.body.content", JSON.generate(project(payload, fields)))
  rescue JSON::ParserError, JSON::GeneratorError
    nil
  end

  class ObservedInput < SimpleDelegator
    def initialize(input)
      super(input)
      @captured = String.new(encoding: Encoding::BINARY)
    end

    def read(*args)
      result = __getobj__.read(*args)
      if @captured && result
        if @captured.bytesize + result.bytesize <= MAX_BODY_BYTES
          @captured << result
        else
          @captured = nil
        end
      end
      result
    end

    attr_reader :captured
  end

  class RackBodies
    def initialize(app)
      @app = app
    end

    def call(env)
      return @app.call(env) unless TravelCapture.incoming?(env)

      span = OpenTelemetry::Trace.current_span
      return @app.call(env) unless span.recording?

      route = env.fetch("PATH_INFO")
      request_fields, response_fields = INCOMING.fetch(route)
      TravelCapture.attach_session(span)
      span.set_attribute("http.route", route)
      input = ObservedInput.new(env.fetch("rack.input"))
      env["rack.input"] = input
      @app.call(env).tap do |status, _headers, response|
        TravelCapture.attach_body(span, "request", input.captured, request_fields)
        if status.between?(200, 299) && response.is_a?(Array) && response.sum(&:bytesize) <= MAX_BODY_BYTES
          TravelCapture.attach_body(span, "response", response.join, response_fields)
        end
      end
    ensure
      env["rack.input"] = input.__getobj__ if input
    end
  end

  module OutgoingBodies
    def request(request, body = nil, &block)
      span = OpenTelemetry::Trace.current_span
      return super unless started? && span.recording?

      TravelCapture.attach_session(span)
      path = request.path.split("?", 2).first
      fields = OUTGOING[[port, path]] if address == "127.0.0.1" && request.method == "POST"
      return super unless fields

      span.set_attribute("http.route", path)
      TravelCapture.attach_body(span, "request", body || request.body, fields[0])
      super.tap do |response|
        if response.is_a?(Net::HTTPSuccess) && !block
          TravelCapture.attach_body(span, "response", response.body, fields[1])
        end
      end
    end
  end
end
