import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import OpenTelemetryApi
import OpenTelemetryProtocolExporterHttp
import OpenTelemetrySdk

private struct HeaderSetter: Setter {
    func set(carrier: inout [String: String], key: String, value: String) {
        carrier[key] = value
    }
}

final class Capture {
    struct Exchange {
        let traceID: String
        let spanID: String
        let status: Int
        let request: [String: Any]
        let response: [String: Any]
    }

    private let provider: TracerProviderSdk
    private let tracer: Tracer
    private(set) var exchanges: [String: Exchange] = [:]
    let sessionID = UUID().uuidString.lowercased()

    private let approvedFields: Set<String> = [
        "fromcity", "tocity", "departuredate", "triptype", "cabinclass",
        "passengerinfo", "adults", "children", "infants",
        "flights", "flightid", "flightnumber", "airlinecode", "departureairport", "arrivalairport",
        "departuretime", "arrivaltime", "fareoptions", "fareid", "price", "currency",
        "passengers", "passengertype", "documenttype", "contactinfo",
        "confirmationnumber", "bookingid", "paymentmethod", "paymentdetails", "paymentinfo",
        "amount", "status", "paymentstatus", "ticketnumber", "tickets",
    ]

    private let privateFields: Set<String> = [
        "documentnumber", "cardnumber", "cardholdername", "expirydate", "cvv", "cvc",
        "email", "phone", "address", "billingaddress", "billingpostalcode",
        "firstname", "lastname", "passengerlastname", "nationality",
    ]

    init(endpoint: URL) {
        let exporter = OtlpHttpTraceExporter(endpoint: endpoint)
        provider = TracerProviderSdk(
            resource: Resource(attributes: ["service.name": .string("travel-ota-swift")]),
            spanProcessors: [BatchSpanProcessor(spanExporter: exporter)]
        )
        tracer = provider.get(instrumentationName: "demo-ota.swift")
    }

    func flush() {
        provider.forceFlush(timeout: 15)
        provider.shutdown()
    }

    func send(_ request: URLRequest, using session: URLSession) async throws -> (Data, URLResponse) {
        let path = request.url?.path ?? ""
        let span = tracer.spanBuilder(spanName: "POST")
            .setSpanKind(spanKind: .client)
            .setAttribute(key: "http.request.method", value: "POST")
            .setAttribute(key: "url.path", value: path)
            .setAttribute(key: "session.id", value: sessionID)
            .startSpan()
        defer { span.end() }

        var request = request
        var headers: [String: String] = [:]
        W3CTraceContextPropagator().inject(spanContext: span.context, carrier: &headers, setter: HeaderSetter())
        headers["baggage"] = "sp.session.id=\(sessionID)"
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }

        let input = try approvedJSON(request.httpBody ?? Data())
        try setBody(span, "http.request.body", input)
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse {
            span.setAttribute(key: "http.response.status_code", value: http.statusCode)
            if (200..<300).contains(http.statusCode) {
                let output = try approvedJSON(data)
                try setBody(span, "http.response.body", output)
                exchanges[path] = Exchange(traceID: span.context.traceId.hexString, spanID: span.context.spanId.hexString,
                                           status: http.statusCode, request: input, response: output)
            }
        }
        return (data, response)
    }

    private func approvedJSON(_ data: Data) throws -> [String: Any] {
        let parsed = try JSONSerialization.jsonObject(with: data)
        guard let root = redact(parsed) as? [String: Any] else { throw TravelAPIError.invalidResponse }
        return root
    }

    private func redact(_ value: Any) -> Any {
        if let object = value as? [String: Any] {
            return Dictionary(uniqueKeysWithValues: object.compactMap { key, item -> (String, Any)? in
                let field = key.lowercased()
                if privateFields.contains(field) { return (key, "[REDACTED]") }
                guard approvedFields.contains(field) else { return nil }
                return (key, redact(item))
            })
        }
        if let array = value as? [Any] { return array.map(redact) }
        return value
    }

    private func setBody(_ span: Span, _ key: String, _ value: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: value)
        if data.count <= 64 * 1024 {
            span.setAttribute(key: key, value: String(decoding: data, as: UTF8.self))
        }
    }
}
