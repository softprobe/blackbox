<?php

declare(strict_types=1);

namespace Blackbox\TravelCapture;

use GuzzleHttp\Client;
use GuzzleHttp\HandlerStack;
use OpenTelemetry\API\Baggage\Baggage;
use OpenTelemetry\API\Trace\Span;
use OpenTelemetry\API\Trace\SpanInterface;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\ServerRequestInterface;
use Psr\Http\Message\StreamInterface;
use Psr\Http\Server\RequestHandlerInterface;
use Slim\App;

use function OpenTelemetry\Instrumentation\hook;

require '/opt/travel-ota/vendor/autoload.php';

const MAX_BODY_BYTES = 1_048_576;
const MASKED_FIELDS = ['documentNumber', 'cardNumber', 'cvv'];
const INCOMING = [
    '/api/flights/search' => [
        ['fromCity', 'toCity', 'departureDate', 'returnDate', 'tripType', 'cabinClass', 'passengerInfo', 'adults', 'children', 'infants'],
        ['flights', 'flightId', 'fareId'],
    ],
    '/api/flights/book' => [
        ['flightId', 'fareId', 'passengers', 'passengerInfo', 'documentNumber'],
        ['bookingId', 'confirmationNumber'],
    ],
    '/api/flights/payandissue' => [
        ['bookingId', 'amount', 'currency', 'paymentMethod', 'paymentDetails', 'cardNumber', 'cvv'],
        ['bookingId', 'status'],
    ],
    '/api/flights/orders/query' => [
        ['confirmationNumber'],
        ['confirmationNumber', 'status'],
    ],
];
const OUTGOING = [
    '8082:/v1/payments/authorize' => [
        ['bookingId', 'amount', 'currency', 'paymentMethod'],
        ['status', 'authorizationId'],
    ],
    '8083:/v1/notifications/confirmation' => [
        ['bookingId', 'confirmationNumber', 'eventType'],
        ['delivered'],
    ],
];

function setSession(SpanInterface $span): void
{
    $session = Baggage::getCurrent()->getValue('sp.session.id');
    if ($session !== null && $session !== '') {
        $span->setAttribute('session.id', $session);
    }
}

function approvedFields(mixed $value, array $fields): mixed
{
    if (!is_array($value)) {
        return $value;
    }
    if (array_is_list($value)) {
        return array_map(static fn($child) => approvedFields($child, $fields), $value);
    }

    $selected = [];
    foreach (array_intersect_key($value, $fields) as $field => $child) {
        $selected[$field] = in_array($field, MASKED_FIELDS, true)
            ? '[REDACTED]'
            : approvedFields($child, $fields);
    }

    return $selected;
}

function setBody(SpanInterface $span, string $direction, StreamInterface $body, array $fields): void
{
    if (!$body->isSeekable()) {
        return;
    }

    try {
        $position = $body->tell();
        $body->rewind();
        try {
            $raw = $body->read(MAX_BODY_BYTES + 1);
        } finally {
            $body->seek($position);
        }
        if (strlen($raw) > MAX_BODY_BYTES) {
            return;
        }
        $value = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        if (is_array($value)) {
            $span->setAttribute(
                "http.{$direction}.body.content",
                json_encode(approvedFields($value, array_flip($fields)), JSON_THROW_ON_ERROR)
            );
        }
    } catch (\JsonException | \RuntimeException) {
        // Leave the application in charge of handling its request and response.
    }
}

hook(App::class, 'run', pre: static function (App $app): void {
    $app->add(static function (ServerRequestInterface $request, RequestHandlerInterface $handler): ResponseInterface {
        $span = Span::getCurrent();
        $route = $request->getUri()->getPath();
        $fields = INCOMING[$route] ?? null;
        if (!$span->isRecording() || $request->getMethod() !== 'POST' || $fields === null) {
            return $handler->handle($request);
        }

        setSession($span);
        setBody($span, 'request', $request->getBody(), $fields[0]);
        $response = $handler->handle($request);
        if ($response->getStatusCode() >= 200 && $response->getStatusCode() < 300) {
            setBody($span, 'response', $response->getBody(), $fields[1]);
        }

        return $response;
    });
});

hook(Client::class, '__construct', post: static function (Client $client): void {
    $stack = $client->getConfig('handler');
    if (!$stack instanceof HandlerStack) {
        return;
    }

    $stack->push(static function (callable $handler): callable {
        return static function (RequestInterface $request, array $options) use ($handler) {
            $span = Span::getCurrent();
            if (!$span->isRecording()) {
                return $handler($request, $options);
            }

            setSession($span);
            $uri = $request->getUri();
            $target = $uri->getPort() . ':' . $uri->getPath();
            $fields = OUTGOING[$target] ?? null;
            if ($request->getMethod() !== 'POST' || $uri->getHost() !== '127.0.0.1' || $fields === null) {
                return $handler($request, $options);
            }

            setBody($span, 'request', $request->getBody(), $fields[0]);

            return $handler($request, $options)->then(
                static function (ResponseInterface $response) use ($span, $fields): ResponseInterface {
                    if ($response->getStatusCode() >= 200 && $response->getStatusCode() < 300) {
                        setBody($span, 'response', $response->getBody(), $fields[1]);
                    }

                    return $response;
                }
            );
        };
    }, 'blackbox-approved-bodies');
});

require '/opt/travel-ota/index.php';
