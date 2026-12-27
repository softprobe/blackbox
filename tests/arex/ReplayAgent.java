package io.softprobe.foundation.services;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.sun.net.httpserver.HttpServer;
import io.softprobe.agent.bootstrap.Config;
import io.softprobe.agent.bootstrap.SpAuthHeaders;
import io.softprobe.agent.bootstrap.replay.MqReplayDriver;
import io.softprobe.agent.bootstrap.replay.MqReplayDriverRegistry;
import io.softprobe.agent.bootstrap.trace.ReplaySignatureConfig;
import io.softprobe.agent.bootstrap.trace.ReplaySignatureVerifier;
import io.softprobe.agent.bootstrap.trace.TraceContextPropagator;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** Run with the Java agent's foundation test classpath and a disposable local blackbox serve. */
public final class ReplayAgent {
    private static final String APP = "dispatch-verification";
    private static final String HOST = "order-consumer";
    private static final Gson GSON = new Gson();
    private static final HttpClient CLIENT = HttpClient.newHttpClient();
    private static String origin;

    private static JsonObject send(String path, Object payload) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(origin + path))
                .timeout(Duration.ofSeconds(10)).header("Content-Type", "application/json");
        if (path.startsWith("/api/replay/mq/") || path.startsWith("/api/config/agent/")) {
            request.header("Authorization", SpAuthHeaders.authorizationHeaderValue());
        }
        if (payload != null) {
            request.POST(HttpRequest.BodyPublishers.ofString(GSON.toJson(payload)));
        }
        var response = CLIENT.send(request.build(), HttpResponse.BodyHandlers.ofString());
        require(response.statusCode() == 200, "unexpected status for " + path);
        return GSON.fromJson(response.body(), JsonObject.class);
    }

    private static void require(boolean ok, String why) {
        if (!ok) throw new AssertionError(why);
    }

    private static String plan(String tid, String category, String operation, String target) throws Exception {
        var pinned = send("/api/storage/edit/pinned/add", Map.of(
                "appId", APP, "traceId", tid, "spanId", "1122334455667788",
                "categoryType", Map.of("name", category, "entryPoint", true), "operationName", operation,
                "targetRequest", Map.of("body", "{\"order\":17}", "attributes",
                        Map.of("Queue", "orders", "HttpMethod", "POST", "RequestPath", "/orders"))));
        require(pinned.get("body").getAsBoolean(), "could not pin case");
        return send("/api/createPlan", Map.of("appId", APP, "targetEnv", target,
                "caseIds", List.of(tid), "sourceProvider", "Pinned"))
                .getAsJsonObject("data").get("planId").getAsString();
    }

    private static void verifyPull() throws Exception {
        var received = new AtomicInteger();
        var tid = "abcdaabbccdd11223344556677889911";
        var driver = new MqReplayDriver() {
            public String name() { return "OrderConsumer"; }
            public List<String> knownQueues() { return List.of("orders"); }
            public String replayInPlan(String queue, String record, String body,
                                       String rid, String planId, String segment) {
                require(queue.equals("orders") && body.equals("{\"order\":17}"), "unexpected order");
                require(record.equals(tid) && segment.equals("1122334455667788"), "wrong recording");
                require(rid.length() == 16 && !planId.isBlank(), "missing replay binding");
                received.incrementAndGet();
                return "delivered: order 17";
            }
        };
        MqReplayDriverRegistry.register(driver);
        var service = new MqReplayPullService((path, json) -> {
            JsonObject reply = send(path, GSON.fromJson(json, JsonObject.class));
            require(reply.get("result").getAsInt() == 1, "rejected " + path);
            return new MqReplayPullService.Response(200, GSON.toJson(reply));
        }, new MqReplayPullService.Identity() {
            public String appId() { return APP; }
            public String host() { return HOST; }
            public String agentVersion() { return "contract"; }
        });
        send("/api/config/agent/agentStatus", Map.of("appId", APP, "host", HOST,
                "mqReplayDrivers", MqReplayPullService.driverNames()));
        String id = plan(tid, "QMessageConsumer", "deliver_order", "mq://" + HOST);
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            service.pollOnce(1);
            JsonObject result = send("/v1/arex/replay-plans/"+id, null);
            String status = result.getAsJsonObject("plan").get("status").getAsString();
            require(!"failed".equals(status), result.get("items").toString());
            if ("completed".equals(status)) {
                require(received.get() == 1 && service.pollOnce(1) == 0, "delivered the wrong number of times");
                require(result.getAsJsonArray("items").size() == 1, "missing receipt");
                var item = result.getAsJsonArray("items").get(0).getAsJsonObject();
                require("passed".equals(item.get("status").getAsString()), "delivery did not pass");
                System.out.println("Java MQ delivered exactly one recorded order. Plan completed.");
                return;
            }
            Thread.sleep(25);
        }
        throw new AssertionError("agent did not complete delivery");
    }

    private static void verifySignatures() throws Exception {
        var config = send("/api/config/agent/load", Map.of("appId", APP, "host", HOST))
                .getAsJsonObject("body").getAsJsonObject("extendField");
        var fields = new java.util.HashMap<String, String>();
        config.entrySet().forEach(e -> fields.put(e.getKey(), e.getValue().getAsString()));
        ReplaySignatureConfig.applyServiceConfig(fields);
        var keys = ReplaySignatureConfig.current();
        require(keys.getState() == ReplaySignatureConfig.State.ENFORCE, "expected signed replay");
        var jwks = send("/api/config/agent/replay-sig/jwks", null);
        String kid = jwks.get("activeKid").getAsString();
        var jwk = jwks.getAsJsonArray("keys").get(0).getAsJsonObject();
        var pub = (java.security.interfaces.ECPublicKey) keys.getKeysByKid().get(kid);
        require(pub != null && jwk.get("kid").getAsString().equals(kid), "key mismatch");
        for (var name : List.of("x", "y")) {
            var bytes = java.util.Base64.getUrlDecoder().decode(jwk.get(name).getAsString());
            var coord = name.equals("x") ? pub.getW().getAffineX() : pub.getW().getAffineY();
            require(new java.math.BigInteger(1, bytes).equals(coord), "key coordinate mismatch");
        }
        String tid = "ab1234567890abcdef12345678901234";
        var seen = new CompletableFuture<Boolean>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/orders", exchange -> {
            try (exchange) {
                var ctx = TraceContextPropagator.INSTANCE.extract(exchange.getRequestHeaders()::getFirst);
                long now = System.currentTimeMillis()/1000;
                require(ctx.isReplay() && tid.equals(ctx.getRecordTraceId()), "wrong recorded trace");
                require(ReplaySignatureVerifier.verify(ctx, APP, now, "http").isAllowed(), "unsigned replay");
                require(!ReplaySignatureVerifier.verify(ctx, APP+"-other", now, "http").isAllowed(), "wrong app accepted");
                require(!ReplaySignatureVerifier.verify(ctx, APP, now+3600, "http").isAllowed(), "expired replay accepted");
                require(!ReplaySignatureVerifier.verifyRaw(ctx.getReplaySig(), keys.getKeysByKid(),
                        ctx.getReplayId(), tid.replace('a','b'), "replay", keys.getEnvId(), APP, now)
                        .isAllowed(), "wrong recording accepted");
                exchange.sendResponseHeaders(200,-1);
                seen.complete(true);
            } catch (Throwable t) {
                seen.completeExceptionally(t);
            }
        });
        server.start();
        try {
            plan(tid, "Servlet", "POST /orders", "http://127.0.0.1:"+server.getAddress().getPort());
            seen.get(5, TimeUnit.SECONDS);
            System.out.println("Java verifier accepted HTTP replay with matching config and JWKS. Wrong app, trace and expiry rejected.");
        } finally {
            server.stop(0);
        }
    }

    public static void main(String[] args) throws Exception {
        origin = args[0];
        System.setProperty("sp.api.url", origin);
        System.setProperty("sp.app.id", APP);
        Config.update(false, APP, List.of(), Map.of(), Set.of(), Set.of(), 0, 0, true,
                List.of(), List.of(), false);
        verifySignatures();
        verifyPull();
    }
}
