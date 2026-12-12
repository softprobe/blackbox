using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

static class Capture
{
    private const string SourceName = "travel-ota.dotnet.http";
    private static readonly ActivitySource Source = new(SourceName);
    private static readonly JsonSerializerOptions PayloadJson = new(JsonSerializerDefaults.Web);
    private static readonly HashSet<string> PrivateFields = new(StringComparer.OrdinalIgnoreCase)
    {
        "documentNumber", "cardNumber", "cardHolderName", "cardLast4", "cardExpiry",
        "expiryDate", "cvv", "cvc", "email", "recipientEmail", "phone", "password",
        "secret", "firstName", "lastName", "passengerLastName", "GivenName", "Surname",
    };
    private static readonly Dictionary<string, string[]> ServerFields = new()
    {
        ["/api/flights/search"] = ["fromCity", "toCity", "departureDate", "tripType", "cabinClass", "passengerInfo"],
        ["/api/flights/book"] = ["flightId", "fareId", "passengers", "contactInfo"],
        ["/api/flights/orders/query"] = ["confirmationNumber", "passengerLastName"],
        ["/api/flights/payandissue"] = ["bookingId", "amount", "currency", "paymentMethod", "paymentDetails"],
    };

    public static void Configure(WebApplicationBuilder builder)
    {
        var hooks = Environment.GetEnvironmentVariable("DOTNET_STARTUP_HOOKS");
        if (hooks?.Contains("OpenTelemetry.AutoInstrumentation.StartupHook.dll", StringComparison.Ordinal) == true)
            return;

        builder.Services.AddOpenTelemetry()
            .ConfigureResource(resource => resource.AddService("travel-ota"))
            .WithTracing(tracing => tracing
                .AddAspNetCoreInstrumentation(options =>
                {
                    options.Filter = context => HttpMethods.IsPost(context.Request.Method)
                        && ServerFields.ContainsKey(context.Request.Path.ToString());
                })
                .AddSource(SourceName)
                .AddOtlpExporter());
    }

    public static void ServerInput(HttpRequest request, JsonElement input)
    {
        var activity = Activity.Current;
        if (activity is null || !ServerFields.TryGetValue(request.Path.ToString(), out var fields))
            return;

        var session = request.Headers["baggage"].ToString().Split(',')
            .Select(value => value.Trim()).FirstOrDefault(value => value.StartsWith("sp.session.id=", StringComparison.Ordinal));
        if (session is not null)
        {
            var sessionId = Uri.UnescapeDataString(session["sp.session.id=".Length..].Split(';', 2)[0]);
            activity.SetTag("session.id", sessionId);
        }
        activity.SetTag("url.path", request.Path.ToString());
        var selected = input.EnumerateObject()
            .Where(property => fields.Contains(property.Name, StringComparer.Ordinal))
            .ToDictionary(property => property.Name, property => property.Value);
        SetBody(activity, "http.request.body", selected);
    }

    public static void ServerOutput(object output) =>
        SetBody(Activity.Current, "http.response.body", output);

    public static Activity? StartClient(string path, object request)
    {
        var session = Activity.Current?.GetTagItem("session.id");
        var span = Source.StartActivity("POST", ActivityKind.Client);
        span?.SetTag("session.id", session);
        span?.SetTag("http.request.method", "POST");
        span?.SetTag("url.path", path);
        SetBody(span, "http.request.body", request);
        return span;
    }

    public static void ClientStatus(Activity? span, int status)
    {
        span?.SetTag("http.response.status_code", status);
        if (status >= 400)
            span?.SetStatus(ActivityStatusCode.Error);
    }

    public static void ClientOutput(Activity? span, JsonElement output) =>
        SetBody(span, "http.response.body", output);

    private static void SetBody(Activity? span, string key, object data)
    {
        if (span?.IsAllDataRequested != true)
            return;
        var value = JsonSerializer.SerializeToNode(data, PayloadJson);
        Mask(value);
        var encoded = value?.ToJsonString(PayloadJson);
        if (encoded is not null && System.Text.Encoding.UTF8.GetByteCount(encoded) <= 64 * 1024)
            span.SetTag(key, encoded);
    }

    private static void Mask(JsonNode? value)
    {
        if (value is JsonObject item)
        {
            foreach (var key in item.Select(entry => entry.Key).ToArray())
            {
                if (PrivateFields.Contains(key))
                    item[key] = "[REDACTED]";
                else
                    Mask(item[key]);
            }
        }
        else if (value is JsonArray array)
        {
            foreach (var child in array)
                Mask(child);
        }
    }
}
