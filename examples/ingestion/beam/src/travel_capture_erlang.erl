-module(travel_capture_erlang).
-include_lib("opentelemetry_api/include/otel_tracer.hrl").
-export([with_span/3, set_attributes/1]).

with_span(Name, Kind, Work) ->
    ?with_span(Name, #{kind => Kind}, fun(_Span) -> Work() end).

set_attributes(Attributes) ->
    ?set_attributes(Attributes).
