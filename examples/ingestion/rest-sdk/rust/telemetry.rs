use axum::{extract::Request, http::HeaderMap, middleware::Next, response::Response};
use opentelemetry::{
    Context, KeyValue,
    baggage::BaggageExt,
    global,
    propagation::TextMapPropagator,
    trace::{FutureExt, SpanKind, Status, TraceContextExt, Tracer},
};
use opentelemetry_http::{HeaderExtractor, HeaderInjector};
use opentelemetry_sdk::{
    Resource,
    propagation::{BaggagePropagator, TraceContextPropagator},
    trace::SdkTracerProvider,
};
use serde_json::Value;

pub fn start() -> Result<SdkTracerProvider, Box<dyn std::error::Error>> {
    let exporter = opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .build()?;
    let provider = SdkTracerProvider::builder()
        .with_resource(Resource::builder().with_service_name("travel-ota").build())
        .with_batch_exporter(exporter)
        .build();
    global::set_tracer_provider(provider.clone());
    Ok(provider)
}

pub async fn inbound(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let headers = HeaderExtractor(request.headers());
    let parent = TraceContextPropagator::new().extract(&headers);
    let parent = BaggagePropagator::new().extract_with_context(&parent, &headers);
    let context = http_span(&parent, path, SpanKind::Server);
    let response = next.run(request).with_context(context.clone()).await;
    status(&context, response.status().as_u16());
    response
}

pub fn outbound(path: &str, body: &Value) -> (Context, HeaderMap) {
    let context = http_span(&Context::current(), path, SpanKind::Client);
    let mut headers = HeaderMap::new();
    TraceContextPropagator::new().inject_context(&context, &mut HeaderInjector(&mut headers));
    payload(&context, "http.request.body", body);
    (context, headers)
}

fn http_span(parent: &Context, path: &str, kind: SpanKind) -> Context {
    let tracer = global::tracer("demo-ota-rust");
    let span = tracer
        .span_builder(format!("POST {path}"))
        .with_kind(kind)
        .with_attributes([
            KeyValue::new("http.request.method", "POST"),
            KeyValue::new("url.path", path.to_owned()),
        ])
        .start_with_context(&tracer, parent);
    let context = parent.with_span(span);
    if let Some(session_id) = context.baggage().get("sp.session.id") {
        context
            .span()
            .set_attribute(KeyValue::new("session.id", session_id.to_string()));
    }
    context
}

pub fn status(context: &Context, status: u16) {
    context.span().set_attribute(KeyValue::new(
        "http.response.status_code",
        i64::from(status),
    ));
    if status >= 400 {
        context
            .span()
            .set_status(Status::error(format!("HTTP {status}")));
    }
}

pub fn payload(context: &Context, key: &'static str, body: &Value) {
    let mut approved = body.clone();
    redact_demo_fields(&mut approved);
    context
        .span()
        .set_attribute(KeyValue::new(key, approved.to_string()));
}

fn redact_demo_fields(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for (name, field) in fields {
                match name.to_ascii_lowercase().as_str() {
                    "cardnumber" | "cvv" | "cardholdername" | "cardexpiry" | "identitydocid"
                    | "documentnumber" | "email" | "emailaddress" | "recipientemail" | "phone"
                    | "phonenumber" | "firstname" | "lastname" | "passengerlastname"
                    | "givenname" | "surname" => *field = Value::String("[REDACTED]".into()),
                    _ => redact_demo_fields(field),
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(redact_demo_fields),
        _ => {}
    }
}
