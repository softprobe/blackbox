defmodule TravelCapture.ElixirApi do
  require OpenTelemetry.Tracer, as: Tracer

  def with_span(name, kind, work), do: Tracer.with_span(name, %{kind: kind}, do: work.())
  defdelegate set_attributes(attributes), to: Tracer
end

defmodule TravelCapture.Policy do
  @max_body_bytes 1_048_576
  @masked ~w(cardNumber cvv documentNumber)
  @inbound %{
    "/api/flights/search" =>
      {~w(fromCity toCity departureDate returnDate tripType cabinClass passengerInfo adults children infants),
       ~w(flights flightId fareId)},
    "/api/flights/book" =>
      {~w(flightId fareId passengers documentNumber), ~w(bookingId confirmationNumber)},
    "/api/flights/payandissue" =>
      {~w(bookingId amount currency paymentMethod paymentDetails cardNumber cvv),
       ~w(bookingId status)},
    "/api/flights/orders/query" =>
      {~w(confirmationNumber), ~w(bookingId confirmationNumber status paymentInfo paymentStatus)}
  }
  @outbound %{
    "/v1/payments/authorize" =>
      {~w(bookingId amount currency paymentMethod), ~w(status authorizationId)},
    "/v1/notifications/confirmation" =>
      {~w(bookingId confirmationNumber eventType), ~w(delivered)}
  }

  def server_fields(path), do: Map.get(@inbound, path)
  def client_fields(path), do: Map.get(@outbound, path)

  def span(api, path, kind, work) do
    api.with_span("POST " <> path, kind, fn ->
      api.set_attributes(%{
        "http.request.method" => "POST",
        "http.route" => path,
        "url.path" => path
      })

      case :otel_baggage.get_all()["sp.session.id"] do
        {session, _metadata} when byte_size(session) > 0 ->
          api.set_attributes(%{"session.id" => session})

        _ ->
          :ok
      end

      work.()
    end)
  end

  def status(api, status), do: api.set_attributes(%{"http.response.status_code" => status})

  def body(api, direction, bytes, fields) when is_binary(bytes) or is_list(bytes) do
    with true <- IO.iodata_length(bytes) <= @max_body_bytes,
         {:ok, data} when is_map(data) <- Jason.decode(IO.iodata_to_binary(bytes)) do
      approved = data |> select(fields) |> Jason.encode!()
      api.set_attributes(%{"http.#{direction}.body.content" => approved})
    else
      _ -> :ok
    end
  end

  def body(_api, _direction, _bytes, _fields), do: :ok

  defp select(map, fields) when is_map(map) do
    map
    |> Map.take(fields)
    |> Map.new(fn {key, value} ->
      {key, if(key in @masked, do: "[REDACTED]", else: select(value, fields))}
    end)
  end

  defp select(list, fields) when is_list(list), do: Enum.map(list, &select(&1, fields))
  defp select(value, _fields), do: value
end

defmodule TravelCapture.BodyAdapter do
  @behaviour Plug.Conn.Adapter
  alias TravelCapture.Policy

  def read_req_body({{adapter, state}, api, request, response}, options) do
    case adapter.read_req_body(state, options) do
      {result, data, updated} when result in [:ok, :more] ->
        if result == :ok, do: Policy.body(api, "request", data, request)
        {result, data, {{adapter, updated}, api, request, response}}

      error ->
        error
    end
  end

  def send_resp({{adapter, state}, api, request, response}, status, headers, body) do
    Policy.status(api, status)
    if status in 200..299, do: Policy.body(api, "response", body, response)
    {:ok, sent, updated} = adapter.send_resp(state, status, headers, body)
    {:ok, sent, {{adapter, updated}, api, request, response}}
  end

  # Capture applies only to the four JSON routes. Pass other Plug adapter calls through.
  def send_file({{adapter, state}, api, request, response}, status, headers, path, offset, length) do
    {:ok, sent, updated} = adapter.send_file(state, status, headers, path, offset, length)
    {:ok, sent, {{adapter, updated}, api, request, response}}
  end

  def send_chunked({{adapter, state}, api, request, response}, status, headers) do
    {:ok, sent, updated} = adapter.send_chunked(state, status, headers)
    {:ok, sent, {{adapter, updated}, api, request, response}}
  end

  def chunk({{adapter, state}, api, request, response}, body) do
    case adapter.chunk(state, body) do
      {:ok, sent, updated} -> {:ok, sent, {{adapter, updated}, api, request, response}}
      result -> result
    end
  end

  def inform({{adapter, state}, api, request, response}, status, headers) do
    case adapter.inform(state, status, headers) do
      {:ok, updated} -> {:ok, {{adapter, updated}, api, request, response}}
      result -> result
    end
  end

  def upgrade({{adapter, state}, api, request, response}, protocol, options) do
    case adapter.upgrade(state, protocol, options) do
      {:ok, updated} -> {:ok, {{adapter, updated}, api, request, response}}
      result -> result
    end
  end

  def get_peer_data({{adapter, state}, _, _, _}), do: adapter.get_peer_data(state)
  def get_sock_data({{adapter, state}, _, _, _}), do: adapter.get_sock_data(state)
  def get_ssl_data({{adapter, state}, _, _, _}), do: adapter.get_ssl_data(state)
  def get_http_protocol({{adapter, state}, _, _, _}), do: adapter.get_http_protocol(state)
end

defmodule TravelCapture.Router do
  alias TravelCapture.{BodyAdapter, Policy}

  def init(api), do: {api, TravelOta.Router.init([])}

  def call(conn, {api, router_opts}) do
    if conn.method == "POST" do
      case Policy.server_fields(conn.request_path) do
        {request, response} ->
          incoming = :otel_propagator_text_map.extract(conn.req_headers)

          try do
            Policy.span(api, conn.request_path, :server, fn ->
              wrapped = %{conn | adapter: {BodyAdapter, {conn.adapter, api, request, response}}}
              result = TravelOta.Router.call(wrapped, router_opts)
              {BodyAdapter, {original, _, _, _}} = result.adapter
              %{result | adapter: original}
            end)
          after
            :otel_ctx.detach(incoming)
          end

        nil ->
          TravelOta.Router.call(conn, router_opts)
      end
    else
      TravelOta.Router.call(conn, router_opts)
    end
  end
end

defmodule TravelCapture.ReqAdapter do
  alias TravelCapture.Policy

  def run(request) do
    api = Application.fetch_env!(:travel_capture, :api)
    fields = Policy.client_fields(request.url.path)

    case {request.method, request.url.host, fields} do
      {:post, host, {in_fields, out_fields}} when host in ["127.0.0.1", "localhost"] ->
        Policy.span(api, request.url.path, :client, fn ->
          Policy.body(api, "request", request.body, in_fields)

          instrumented =
            Enum.reduce(:otel_propagator_text_map.inject([]), request, fn {key, value}, acc ->
              Req.Request.put_header(acc, key, value)
            end)

          case Req.Finch.run(instrumented) do
            {_, %Req.Response{status: status, body: body}} = result ->
              Policy.status(api, status)
              if status in 200..299, do: Policy.body(api, "response", body, out_fields)
              result

            error ->
              error
          end
        end)

      _ ->
        Req.Finch.run(request)
    end
  end
end

[language] = System.argv()

api =
  case language do
    "elixir" -> TravelCapture.ElixirApi
    "erlang" -> :travel_capture_erlang
  end

for app <- [:ssl, :plug_cowboy, :req, :jason, :opentelemetry_exporter, :opentelemetry] do
  {:ok, _} = Application.ensure_all_started(app)
end

Application.put_env(:travel_capture, :api, api)
Req.default_options(adapter: TravelCapture.ReqAdapter)

port = System.get_env("SERVER_PORT", "8081") |> String.to_integer()

{:ok, _} =
  Supervisor.start_link(
    [
      %{
        id: TravelOta.Contacts,
        start: {Agent, :start_link, [fn -> %{} end, [name: TravelOta.Contacts]]}
      },
      {Plug.Cowboy,
       scheme: :http, plug: {TravelCapture.Router, api}, options: [ip: {127, 0, 0, 1}, port: port]}
    ],
    strategy: :one_for_one
  )

Process.sleep(:infinity)
