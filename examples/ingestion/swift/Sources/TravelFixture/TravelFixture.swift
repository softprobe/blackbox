import Foundation

private struct OrderRequest: Encodable {
    let confirmationNumber: String
    let passengerLastName: String
}

private struct OrderResponse: Decodable {
    let confirmationNumber: String
    let status: String
}

@main
struct TravelFixture {
    static func main() async throws {
        guard CommandLine.arguments.count == 3,
              let baseURL = URL(string: CommandLine.arguments[1]),
              let traceURL = URL(string: CommandLine.arguments[2]) else {
            throw TravelAPIError.invalidResponse
        }
        let capture = Capture(endpoint: traceURL)
        let client = TravelAPIClient(baseURL: baseURL, capture: capture)
        let from = ISO8601DateFormatter().string(from: Date())
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyy-MM-dd"
        let departure = Calendar.current.date(byAdding: .day, value: 30, to: Date()) ?? Date()

        let search = try await client.search(FlightSearchRequest(
            fromCity: "LHR", toCity: "CDG", departureDate: formatter.string(from: departure),
            tripType: "ONE_WAY", cabinClass: "ECONOMY", passengerInfo: PassengerCounts(adults: 1, children: 0, infants: 0)
        ))
        guard let flight = search.flights.first, let fare = flight.fareOptions.first else {
            throw TravelAPIError.invalidResponse
        }
        let booking = try await client.book(BookingRequest(
            flightId: flight.flightId, fareId: fare.fareId,
            passengers: [Traveler(passengerType: "ADULT", firstName: "Alex", lastName: "Chen",
                                  documentType: "PASSPORT", documentNumber: "SYNTHETIC123", nationality: "US")],
            contactInfo: ContactInfo(phone: "+12025550123", email: "traveler@example.invalid", address: "1 Demo Street")
        ))
        guard let confirmation = booking.confirmationNumber, !confirmation.isEmpty else {
            throw TravelAPIError.invalidBooking
        }
        let payment = try await client.pay(PaymentRequest(
            bookingId: booking.bookingId, paymentMethod: "CREDIT_CARD",
            amount: booking.paymentInfo?.amount ?? fare.price, currency: booking.paymentInfo?.currency ?? fare.currency,
            paymentDetails: PaymentDetails(cardNumber: "4111111111111111", cardHolderName: "Alex Chen",
                                           expiryDate: "12/30", cvv: "123", billingAddress: "1 Demo Street",
                                           billingCity: "San Francisco", billingCountry: "US", billingPostalCode: "94105")
        ))
        guard payment.status == "SUCCESS", payment.bookingId == booking.bookingId else {
            throw TravelAPIError.invalidPayment
        }
        let order: OrderResponse = try await client.post(
            "/api/flights/orders/query", body: OrderRequest(confirmationNumber: confirmation, passengerLastName: "Chen")
        )
        guard order.confirmationNumber == confirmation else {
            throw TravelAPIError.invalidBooking
        }
        let steps = try [
            step(capture, "search", "/api/flights/search", [], ["flightId": flight.flightId]),
            step(capture, "book", "/api/flights/book", ["flightId", "fareId"],
                 ["bookingId": booking.bookingId, "confirmationNumber": confirmation]),
            step(capture, "pay", "/api/flights/payandissue", ["bookingId", "amount", "currency"],
                 ["status": payment.status, "bookingId": booking.bookingId]),
            step(capture, "order lookup", "/api/flights/orders/query", ["confirmationNumber"],
                 ["confirmationNumber": order.confirmationNumber, "status": order.status]),
        ]
        let to = ISO8601DateFormatter().string(from: Date().addingTimeInterval(1))
        capture.flush()
        let json = try JSONSerialization.data(withJSONObject: [
            "session_id": capture.sessionID, "from_iso": from, "to_iso": to, "steps": steps,
        ])
        print(String(decoding: json, as: UTF8.self))
    }

    private static func step(_ capture: Capture, _ name: String, _ route: String,
                             _ requestFields: [String], _ response: [String: String]) throws -> [String: Any] {
        guard let exchange = capture.exchanges[route] else { throw TravelAPIError.invalidResponse }
        let request = requestFields.isEmpty ? exchange.request : exchange.request.filter { requestFields.contains($0.key) }
        return [
            "name": name, "route": route, "trace_id": exchange.traceID, "browser_span_id": exchange.spanID,
            "status": exchange.status, "request_fields": request, "response_fields": response,
        ]
    }
}
