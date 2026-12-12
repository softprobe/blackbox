defmodule TravelCapture.MixProject do
  use Mix.Project

  def project do
    [
      app: :travel_capture,
      version: "1.0.0",
      elixir: "~> 1.19",
      deps: [
        {:opentelemetry_api, "== 1.5.0"},
        {:opentelemetry, "== 1.7.0"},
        {:opentelemetry_exporter, "== 1.11.0"}
      ]
    ]
  end
end
