#pragma once

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <iterator>
#include <memory>
#include <string>
#include <string_view>
#include <utility>

#include <curl/curl.h>
#include <httplib.h>
#include <nlohmann/json.hpp>
#include <opentelemetry/baggage/propagation/baggage_propagator.h>
#include <opentelemetry/context/runtime_context.h>
#include <opentelemetry/exporters/otlp/otlp_http_exporter_factory.h>
#include <opentelemetry/sdk/resource/resource.h>
#include <opentelemetry/sdk/trace/batch_span_processor_factory.h>
#include <opentelemetry/sdk/trace/tracer_provider.h>
#include <opentelemetry/sdk/trace/tracer_provider_factory.h>
#include <opentelemetry/trace/context.h>
#include <opentelemetry/trace/propagation/http_trace_context.h>
#include <opentelemetry/trace/provider.h>

namespace telemetry {

namespace otel = opentelemetry;

class Headers final : public otel::context::propagation::TextMapCarrier {
public:
    explicit Headers(const httplib::Headers& incoming) : incoming_(&incoming) {}
    explicit Headers(curl_slist* outgoing) : outgoing_(outgoing, &curl_slist_free_all) {}

    otel::nostd::string_view Get(otel::nostd::string_view key) const noexcept override {
        if (incoming_) {
            try {
                const auto found = incoming_->find(std::string(key.data(), key.size()));
                if (found != incoming_->end()) {
                    return found->second;
                }
            } catch (...) {
            }
        }
        return {};
    }

    void Set(otel::nostd::string_view key, otel::nostd::string_view value) noexcept override {
        try {
            auto line = std::string(key.data(), key.size()) + ": " + std::string(value.data(), value.size());
            if (auto* updated = curl_slist_append(outgoing_.get(), line.c_str())) {
                outgoing_.release();
                outgoing_.reset(updated);
            }
        } catch (...) {
        }
    }

    curl_slist* outgoing() const { return outgoing_.get(); }

private:
    const httplib::Headers* incoming_ = nullptr;
    std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)> outgoing_{nullptr, &curl_slist_free_all};
};

inline std::shared_ptr<otel::sdk::trace::TracerProvider> start() {
    auto exporter = otel::exporter::otlp::OtlpHttpExporterFactory::Create();
    auto processor = otel::sdk::trace::BatchSpanProcessorFactory::Create(
        std::move(exporter), otel::sdk::trace::BatchSpanProcessorOptions{});
    auto resource = otel::sdk::resource::Resource::Create({{"service.name", "travel-ota"}});
    auto provider = std::shared_ptr<otel::sdk::trace::TracerProvider>{
        otel::sdk::trace::TracerProviderFactory::Create(std::move(processor), resource)};
    otel::trace::Provider::SetTracerProvider(otel::nostd::shared_ptr<otel::trace::TracerProvider>{provider});
    return provider;
}

inline otel::context::Context extract(const httplib::Headers& headers) {
    Headers carrier(headers);
    otel::context::Context empty;
    auto context = otel::trace::propagation::HttpTraceContext{}.Extract(carrier, empty);
    return otel::baggage::propagation::BaggagePropagator{}.Extract(carrier, context);
}

inline void inject(Headers& headers) {
    auto context = otel::context::RuntimeContext::GetCurrent();
    otel::trace::propagation::HttpTraceContext{}.Inject(headers, context);
    otel::baggage::propagation::BaggagePropagator{}.Inject(headers, context);
}

inline void redact(nlohmann::json& body) {
    using namespace std::string_view_literals;
    constexpr std::string_view protected_keys[] = {
        "cardnumber"sv, "cvv"sv, "cardholdername"sv, "cardexpiry"sv, "expirydate"sv,
        "identitydocid"sv, "documentnumber"sv, "email"sv, "emailaddress"sv, "recipientemail"sv,
        "phone"sv, "phonenumber"sv, "firstname"sv, "lastname"sv, "passengerlastname"sv,
        "givenname"sv, "surname"sv,
    };
    if (body.is_object()) {
        for (auto& [key, child] : body.items()) {
            auto normalized = key;
            std::transform(normalized.begin(), normalized.end(), normalized.begin(),
                           [](unsigned char character) { return std::tolower(character); });
            if (std::find(std::begin(protected_keys), std::end(protected_keys), normalized) != std::end(protected_keys)) {
                child = "[REDACTED]";
            } else {
                redact(child);
            }
        }
    } else if (body.is_array()) {
        for (auto& child : body) {
            redact(child);
        }
    }
}

class RequestSpan {
public:
    RequestSpan(const std::string& path, otel::trace::SpanKind kind, otel::context::Context parent) {
        otel::trace::StartSpanOptions options;
        options.kind = kind;
        options.parent = parent;
        span_ = otel::trace::Provider::GetTracerProvider()->GetTracer("demo-ota-cpp")
            ->StartSpan("POST " + path, options);
        active_ = otel::context::RuntimeContext::Attach(otel::trace::SetSpan(parent, span_));
        span_->SetAttribute("url.path", path);
        span_->SetAttribute("http.request.method", "POST");
        std::string session;
        if (otel::baggage::GetBaggage(parent)->GetValue("sp.session.id", session)) {
            span_->SetAttribute("session.id", session);
        }
    }

    ~RequestSpan() { span_->End(); }

    void body(otel::nostd::string_view attribute, const nlohmann::json& raw) {
        if (span_->IsRecording()) {
            auto masked = raw;
            redact(masked);
            span_->SetAttribute(attribute, masked.dump());
        }
    }

    void status(long code) {
        span_->SetAttribute("http.response.status_code", static_cast<int64_t>(code));
        if (code >= 400) {
            failed();
        }
    }

    void failed() { span_->SetStatus(otel::trace::StatusCode::kError); }

private:
    otel::nostd::shared_ptr<otel::trace::Span> span_;
    otel::nostd::unique_ptr<otel::context::Token> active_;
};

}  // namespace telemetry
