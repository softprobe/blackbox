"""Standalone downstream travel services. Only unmarked searches should reach them."""

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def record(**event):
    line = json.dumps({"ms": time.time_ns() // 1_000_000, **event})
    os.write(1, (line + "\n").encode())


def ordinary_search():
    offer = {
        "OfferID": "offer-CT900",
        "OwnerCode": "CT",
        "JourneyOverview": {
            "FlightNumber": "CT900",
            "Departure": {
                "IATA_LocationCode": "LHR",
                "CityName": "London",
                "DateTime": "2035-03-02T08:00:00",
            },
            "Arrival": {
                "IATA_LocationCode": "CDG",
                "CityName": "Paris",
                "DateTime": "2035-03-02T10:15:00",
            },
        },
        "OfferItem": [
            {
                "OfferItemID": "ordinary",
                "Price": {"TotalAmount": {"Value": "100", "CurCode": "USD"}},
                "FareDetail": {"CabinClass": "ECONOMY", "FareBrand": "Standard"},
            }
        ],
    }
    response = {"OffersGroup": {"CarrierOffers": [{"Offer": offer}]}}
    return json.dumps({"IATA_AirShoppingRS": {"Response": response}}).encode()


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body=b"{}"):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        path = self.path.split("?", 1)[0]
        record(
            provider=self.server.server_port,
            method=self.command,
            path=path,
            bound="sp.session.id" in self.headers.get("baggage", "")
            or "mode:replay" in self.headers.get("tracestate", ""),
        )
        if (
            self.server.server_port == 8084
            and self.command == "POST"
            and path == "/ndc/v21.3/airshopping"
        ):
            return self.reply(200, ordinary_search())
        self.reply(502)

    do_GET = do_HEAD = do_OPTIONS = do_PUT = do_DELETE = do_PATCH = do_POST


if __name__ == "__main__":
    servers = [
        ThreadingHTTPServer(("0.0.0.0", port), Endpoint) for port in (8082, 8083, 8084)
    ]
    for server in servers[:-1]:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    servers[-1].serve_forever()
