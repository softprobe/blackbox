package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/baggage"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

func startTelemetry(ctx context.Context) (*sdktrace.TracerProvider, error) {
	exporter, err := otlptracehttp.New(ctx)
	if err != nil {
		return nil, err
	}
	provider := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exporter),
		sdktrace.WithResource(resource.NewSchemaless(attribute.String("service.name", "travel-ota"))),
	)
	otel.SetTracerProvider(provider)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))
	return provider, nil
}

func traceRoute(path string, handler http.HandlerFunc) http.Handler {
	return otelhttp.NewHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setSessionID(r.Context())
		trace.SpanFromContext(r.Context()).SetAttributes(attribute.String("url.path", path))
		handler(w, r)
	}), "POST "+path)
}

func setSessionID(ctx context.Context) {
	if value := baggage.FromContext(ctx).Member("sp.session.id").Value(); value != "" {
		trace.SpanFromContext(ctx).SetAttributes(attribute.String("session.id", value))
	}
}

func traceBody(ctx context.Context, key string, body any) {
	span := trace.SpanFromContext(ctx)
	if !span.IsRecording() {
		return
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	if decoder.Decode(&value) != nil {
		return
	}
	redactDemoFields(value)
	if encoded, err = json.Marshal(value); err == nil {
		span.SetAttributes(attribute.String(key, string(encoded)))
	}
}

func redactDemoFields(value any) {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			switch strings.ToLower(key) {
			case "cardnumber", "cvv", "cardholdername", "cardexpiry", "identitydocid",
				"documentnumber", "email", "emailaddress", "recipientemail", "phone",
				"phonenumber", "firstname", "lastname", "passengerlastname", "givenname", "surname":
				typed[key] = "[REDACTED]"
			default:
				redactDemoFields(child)
			}
		}
	case []any:
		for _, child := range typed {
			redactDemoFields(child)
		}
	}
}
