package com.example.travel;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.baggage.Baggage;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.propagation.TextMapGetter;
import io.opentelemetry.sdk.autoconfigure.AutoConfiguredOpenTelemetrySdk;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.ApplicationContextInitializer;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpRequest;
import org.springframework.http.client.BufferingClientHttpRequestFactory;
import org.springframework.http.client.ClientHttpRequestExecution;
import org.springframework.http.client.ClientHttpResponse;
import org.springframework.util.ReflectionUtils;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.ContentCachingRequestWrapper;
import org.springframework.web.util.ContentCachingResponseWrapper;

import java.io.IOException;
import java.lang.reflect.Field;
import java.util.Collections;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

public final class TravelTelemetry implements ApplicationContextInitializer<ConfigurableApplicationContext> {
    private static final int MAX_BODY_BYTES = 64 * 1024;
    private static final String SCOPE = "travel.java.sdk";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Set<String> MASKED_FIELDS = Set.of("documentNumber", "cardNumber", "cvv");
    private static final Map<String, BodyFields> BUSINESS_ROUTES = Map.of(
        "/api/flights/search", new BodyFields(
            Set.of("fromCity", "toCity", "departureDate", "returnDate", "tripType", "cabinClass",
                "passengerInfo", "adults", "children", "infants"),
            Set.of("flights", "flightId", "fareId")),
        "/api/flights/book", new BodyFields(
            Set.of("flightId", "fareId", "passengers", "documentNumber"),
            Set.of("bookingId", "confirmationNumber")),
        "/api/flights/orders/query", new BodyFields(
            Set.of("confirmationNumber"),
            Set.of("bookingId", "confirmationNumber", "status", "paymentInfo", "paymentStatus")),
        "/api/flights/payandissue", new BodyFields(
            Set.of("bookingId", "amount", "currency", "paymentMethod", "paymentDetails", "cardNumber", "cvv"),
            Set.of("bookingId", "status"))
    );
    private static final Map<String, BodyFields> SANDBOX_ROUTES = Map.of(
        "/v1/payments/authorize", new BodyFields(
            Set.of("bookingId", "amount", "currency", "paymentMethod"), Set.of("status", "authorizationId")),
        "/v1/notifications/confirmation", new BodyFields(
            Set.of("bookingId", "confirmationNumber", "eventType"), Set.of("delivered"))
    );
    private static final TextMapGetter<HttpServletRequest> REQUEST_HEADERS = new TextMapGetter<>() {
        @Override
        public Iterable<String> keys(HttpServletRequest request) {
            return Collections.list(request.getHeaderNames());
        }

        @Override
        public String get(HttpServletRequest request, String key) {
            return request == null ? null : request.getHeader(key);
        }
    };

    @Override
    public void initialize(ConfigurableApplicationContext context) {
        OpenTelemetry sdk = AutoConfiguredOpenTelemetrySdk.builder().setResultAsGlobal().build().getOpenTelemetrySdk();
        var filter = new FilterRegistrationBean<>(new TravelFilter(sdk));
        filter.setUrlPatterns(BUSINESS_ROUTES.keySet());
        context.getBeanFactory().registerSingleton("travelJavaSdkFilter", filter);
        context.getBeanFactory().addBeanPostProcessor(new BeanPostProcessor() {
            @Override
            public Object postProcessAfterInitialization(Object bean, String name) {
                if ("downstreamGatewayClient".equals(name)) {
                    // The demo owns this client. Applications can register the interceptor when building theirs.
                    Field field = Objects.requireNonNull(ReflectionUtils.findField(bean.getClass(), "restTemplate"));
                    ReflectionUtils.makeAccessible(field);
                    RestTemplate client = (RestTemplate) ReflectionUtils.getField(field, bean);
                    client.setRequestFactory(new BufferingClientHttpRequestFactory(client.getRequestFactory()));
                    client.getInterceptors().add((request, body, next) -> traceSandbox(sdk, request, body, next));
                }
                return bean;
            }
        });
    }

    private static final class TravelFilter extends OncePerRequestFilter {
        private final OpenTelemetry sdk;

        private TravelFilter(OpenTelemetry sdk) {
            this.sdk = sdk;
        }

        @Override
        protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
            String route = request.getRequestURI();
            BodyFields fields = BUSINESS_ROUTES.get(route);
            if (!"POST".equals(request.getMethod()) || fields == null) {
                chain.doFilter(request, response);
                return;
            }
            Context parent = sdk.getPropagators().getTextMapPropagator().extract(Context.root(), request, REQUEST_HEADERS);
            Span span = sdk.getTracer(SCOPE).spanBuilder("POST " + route).setSpanKind(SpanKind.SERVER)
                .setParent(parent).setAttribute("http.route", route).setAttribute("http.request.method", "POST").startSpan();
            attachSession(span, parent);

            var input = new ContentCachingRequestWrapper(request, MAX_BODY_BYTES + 1);
            var output = new ContentCachingResponseWrapper(response);
            try (var scope = parent.with(span).makeCurrent()) {
                chain.doFilter(input, output);
            } catch (IOException | ServletException | RuntimeException error) {
                span.setStatus(StatusCode.ERROR);
                throw error;
            } finally {
                try {
                    recordStatus(span, output.getStatus());
                    captureJson(span, "request", input.getContentAsByteArray(), fields.input());
                    if (output.getStatus() < 400 && output.getContentSize() <= MAX_BODY_BYTES) {
                        captureJson(span, "response", output.getContentAsByteArray(), fields.output());
                    }
                } finally {
                    span.end();
                    output.copyBodyToResponse();
                }
            }
        }
    }

    private static ClientHttpResponse traceSandbox(
        OpenTelemetry sdk, HttpRequest request, byte[] body, ClientHttpRequestExecution next
    ) throws IOException {
        String route = request.getURI().getPath();
        BodyFields fields = SANDBOX_ROUTES.get(route);
        if (!HttpMethod.POST.equals(request.getMethod()) || fields == null) {
            return next.execute(request, body);
        }
        Context parent = Context.current();
        Span span = sdk.getTracer(SCOPE).spanBuilder("POST " + route).setSpanKind(SpanKind.CLIENT)
            .setParent(parent).setAttribute("url.path", route).setAttribute("http.request.method", "POST").startSpan();
        attachSession(span, parent);
        try {
            captureJson(span, "request", body, fields.input());
            sdk.getPropagators().getTextMapPropagator().inject(parent.with(span), request.getHeaders(),
                (headers, key, value) -> headers.set(key, value));
            ClientHttpResponse response = next.execute(request, body);
            try {
                int status = response.getStatusCode().value();
                recordStatus(span, status);
                if (status < 400) {
                    captureJson(span, "response", response.getBody().readNBytes(MAX_BODY_BYTES + 1), fields.output());
                }
                return response;
            } catch (IOException | RuntimeException error) {
                response.close();
                throw error;
            }
        } catch (IOException | RuntimeException error) {
            span.setStatus(StatusCode.ERROR);
            throw error;
        } finally {
            span.end();
        }
    }

    private static void attachSession(Span span, Context parent) {
        String session = Baggage.fromContext(parent).getEntryValue("sp.session.id");
        if (session != null && !session.isBlank()) {
            span.setAttribute("session.id", session);
        }
    }

    private static void recordStatus(Span span, int status) {
        span.setAttribute("http.response.status_code", status);
        if (status >= 500) {
            span.setStatus(StatusCode.ERROR);
        }
    }

    private static void captureJson(Span span, String direction, byte[] bytes, Set<String> fields) {
        if (bytes.length == 0 || bytes.length > MAX_BODY_BYTES) {
            return;
        }
        try {
            JsonNode value = JSON.readTree(bytes);
            if (value != null && value.isObject()) {
                span.setAttribute("http." + direction + ".body.content", JSON.writeValueAsString(approved(value, fields)));
            }
        } catch (IOException ignored) {
            // Only valid JSON from an approved route contributes a payload.
        }
    }

    private static JsonNode approved(JsonNode value, Set<String> fields) {
        if (value.isArray()) {
            var result = JSON.createArrayNode();
            value.forEach(element -> result.add(approved(element, fields)));
            return result;
        }
        if (!value.isObject()) {
            return value;
        }
        var result = JSON.createObjectNode();
        for (var iter = value.fields(); iter.hasNext();) {
            var field = iter.next();
            if (fields.contains(field.getKey())) {
                if (MASKED_FIELDS.contains(field.getKey())) {
                    result.put(field.getKey(), "[REDACTED]");
                } else {
                    result.set(field.getKey(), approved(field.getValue(), fields));
                }
            }
        }
        return result;
    }

    private record BodyFields(Set<String> input, Set<String> output) {}
}
