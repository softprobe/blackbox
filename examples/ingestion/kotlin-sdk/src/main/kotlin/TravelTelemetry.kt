@file:OptIn(io.opentelemetry.kotlin.ExperimentalApi::class)

package com.example.travel

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import io.opentelemetry.kotlin.OpenTelemetry
import io.opentelemetry.kotlin.context.CurrentContextStorageMode
import io.opentelemetry.kotlin.createOpenTelemetry
import io.opentelemetry.kotlin.propagation.TextMapGetter
import io.opentelemetry.kotlin.tracing.SpanKind
import io.opentelemetry.kotlin.tracing.StatusData
import io.opentelemetry.kotlin.tracing.export.batchSpanProcessor
import io.opentelemetry.kotlin.tracing.export.otlpHttpSpanExporter
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.web.servlet.FilterRegistrationBean
import org.springframework.context.ApplicationContextInitializer
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.http.HttpRequest
import org.springframework.http.client.BufferingClientHttpRequestFactory
import org.springframework.http.client.ClientHttpRequestInterceptor
import org.springframework.http.client.ClientHttpRequestExecution
import org.springframework.http.client.ClientHttpResponse
import org.springframework.util.ReflectionUtils
import org.springframework.web.client.RestTemplate
import org.springframework.web.filter.OncePerRequestFilter
import org.springframework.web.util.ContentCachingRequestWrapper
import org.springframework.web.util.ContentCachingResponseWrapper
import java.util.Collections

private const val MAX_BODY_BYTES = 64 * 1024
private val routes = setOf(
    "/api/flights/search", "/api/flights/book",
    "/api/flights/orders/query", "/api/flights/payandissue",
)
private val sandboxRoutes = setOf("/v1/payments/authorize", "/v1/notifications/confirmation")
private val maskedFields = setOf("documentnumber", "cardnumber", "cvv", "cvc", "password", "secret")
private val json = ObjectMapper()

class TravelTelemetry : ApplicationContextInitializer<ConfigurableApplicationContext> {
    override fun initialize(context: ConfigurableApplicationContext) {
        val otlpEndpoint = checkNotNull(System.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
        val key = checkNotNull(System.getenv("INGESTION_KEY"))
        val otel = createOpenTelemetry {
            serviceName = "travel-ota"
            context { storageMode = CurrentContextStorageMode.THREAD_LOCAL }
            propagator { composite(w3cTraceContext(), w3cBaggage()) }
            tracerProvider {
                export {
                    batchSpanProcessor(otlpHttpSpanExporter {
                        endpoint = otlpEndpoint
                        headers = { mapOf("Authorization" to "Bearer $key") }
                    })
                }
            }
        }
        val filter = FilterRegistrationBean(TravelTracingFilter(otel))
        routes.forEach { filter.addUrlPatterns(it) }
        context.beanFactory.registerSingleton("travelKotlinTracingFilter", filter)

        val sandboxTracing = SandboxTracing(otel)
        context.beanFactory.addBeanPostProcessor(object : BeanPostProcessor {
            override fun postProcessAfterInitialization(bean: Any, beanName: String): Any {
                if (beanName == "downstreamGatewayClient") {
                    // The plain demo constructs this client directly. Applications can register
                    // the interceptor on their RestTemplate when they configure the client.
                    val field = checkNotNull(ReflectionUtils.findField(bean.javaClass, "restTemplate"))
                    ReflectionUtils.makeAccessible(field)
                    val client = ReflectionUtils.getField(field, bean) as RestTemplate
                    client.requestFactory = BufferingClientHttpRequestFactory(client.requestFactory)
                    client.interceptors = client.interceptors + sandboxTracing
                }
                return bean
            }
        })
    }
}

private class TravelTracingFilter(private val otel: OpenTelemetry) : OncePerRequestFilter() {
    private val tracer = otel.tracerProvider.getTracer("travel.kotlin.sdk")
    private val requestHeaders = object : TextMapGetter<HttpServletRequest> {
        override fun keys(carrier: HttpServletRequest): Collection<String> =
            Collections.list(carrier.headerNames)
        override fun get(carrier: HttpServletRequest, key: String): String? = carrier.getHeader(key)
        override fun getAll(carrier: HttpServletRequest, key: String): List<String> =
            Collections.list(carrier.getHeaders(key))
    }

    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        if (request.method != "POST") {
            chain.doFilter(request, response)
            return
        }
        val parent = otel.propagator.extract(otel.context.root(), request, requestHeaders)
        val span = tracer.startSpan("POST ${request.requestURI}", parent, SpanKind.SERVER)
        span.setStringAttribute("http.request.method", request.method)
        span.setStringAttribute("http.route", request.requestURI)
        parent.extractBaggage().getValue("sp.session.id")?.let { span.setStringAttribute("session.id", it) }

        val input = ContentCachingRequestWrapper(request, MAX_BODY_BYTES)
        val output = ContentCachingResponseWrapper(response)
        val scope = parent.storeSpan(span).attach()
        try {
            chain.doFilter(input, output)
        } finally {
            try {
                span.setLongAttribute("http.response.status_code", output.status.toLong())
                input.contentAsByteArray.approvedJson()?.let { span.setStringAttribute("http.request.body", it) }
                if (output.contentSize <= MAX_BODY_BYTES) {
                    output.contentAsByteArray.approvedJson()?.let { span.setStringAttribute("http.response.body", it) }
                }
            } finally {
                scope.detach()
                span.end()
                output.copyBodyToResponse()
            }
        }
    }
}

private class SandboxTracing(private val otel: OpenTelemetry) : ClientHttpRequestInterceptor {
    private val tracer = otel.tracerProvider.getTracer("travel.kotlin.sdk")

    override fun intercept(
        request: HttpRequest, body: ByteArray, next: ClientHttpRequestExecution,
    ): ClientHttpResponse {
        if (request.uri.path !in sandboxRoutes) {
            return next.execute(request, body)
        }
        val parent = otel.context.current()
        val span = tracer.startSpan("POST ${request.uri.path}", parent, SpanKind.CLIENT)
        span.setStringAttribute("http.request.method", request.method.name())
        span.setStringAttribute("url.path", request.uri.path)
        body.approvedJson()?.let { span.setStringAttribute("http.request.body", it) }
        otel.propagator.inject(parent.storeSpan(span), request.headers) { headers, key, value ->
            headers.set(key, value)
        }
        return try {
            next.execute(request, body).also { response ->
                span.setLongAttribute("http.response.status_code", response.statusCode.value().toLong())
                response.body.readNBytes(MAX_BODY_BYTES + 1).approvedJson()?.let {
                    span.setStringAttribute("http.response.body", it)
                }
            }
        } catch (exception: Exception) {
            span.setStatus(StatusData.Error(null))
            throw exception
        } finally {
            span.end()
        }
    }
}

private fun ByteArray.approvedJson(): String? =
    if (isEmpty() || size > MAX_BODY_BYTES) null else runCatching {
        json.readTree(this)?.let { root ->
            mask(root)
            json.writeValueAsString(root)
        }
    }.getOrNull()

private fun mask(node: JsonNode) {
    when (node) {
        is ObjectNode -> node.fields().forEachRemaining { (key, child) ->
            if (key.lowercase() in maskedFields) node.put(key, "[REDACTED]") else mask(child)
        }
        else -> if (node.isArray) node.forEach(::mask)
    }
}
