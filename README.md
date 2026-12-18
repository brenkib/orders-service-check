# orders-service-check

A black-box check for the payment webhook endpoint of [orders-service](https://github.com/brenkib/orders-service).

`check.mjs` plays the part of Kestrel, the payment provider, against a running server. It sends webhook deliveries the way the provider would and reports which situations leave an order in the wrong status.

## Run it

Needs Node 18 or newer. There are no dependencies to install.

Start orders-service first (`npm run dev`, with `.env` copied from `.env.example`), then:

```sh
node check.mjs
```

| Option     | Default                         |                                                  |
| ---------- | ------------------------------- | ------------------------------------------------ |
| `--base`   | `http://localhost:3000`         | Where the server is listening                    |
| `--path`   | `/webhooks/kestrel`             | Where the webhook endpoint is mounted            |
| `--secret` | the sandbox secret from orders-service's `.env.example` | Signing secret used for the requests |
| `--rounds` | `20`                            | How many orders the concurrency check runs on    |

```sh
node check.mjs --base http://localhost:4000 --path /hooks/kestrel
```

## What it checks

Each check creates its own order through `POST /orders`, delivers events to the webhook endpoint, then reads the order back through `GET /orders/:id` and compares its status. The server can be in any state when you start.

A check passes when the order ends in the expected status **and** every delivery was acknowledged with `2xx` within 4 attempts.

Before the checks start, one correctly signed payment event is sent as a probe. If the endpoint answers `404` or `405`, the run stops with exit code 2.

### Core checks

| # | Check | What is sent | Order must end | A failure usually means |
| - | ----- | ------------ | -------------- | ----------------------- |
| 1 | Payment marks the order paid | One `payment.succeeded` | `paid` | The happy path does not work, or signature verification rejects valid requests |
| 2 | Refund after payment marks the order refunded | `payment.succeeded`, then `payment.refunded` | `refunded` | Refunds are not handled |
| 3 | Same event delivered twice in a row | The same `payment.succeeded` event twice, one after the other | `paid` | The second copy is answered with an error (for example "cannot go from paid to paid") and is never acknowledged |
| 4 | Refund arrives before the payment it refunds | `payment.refunded` first, then its `payment.succeeded` | `refunded` | The late payment overwrote the refund, or the early refund was acknowledged and thrown away |
| 5 | Old payment event redelivered after the refund | `payment.succeeded`, `payment.refunded`, then the first event again | `refunded` | The redelivery moved the order from refunded back to paid, or it is rejected forever |
| 6 | Payment and refund arrive at the same moment | `payment.succeeded` and `payment.refunded` in parallel, on 20 orders at once | `refunded` on all 20 | Two requests read the same status and the last write wins |
| 7 | Same event delivered five times at the same moment | Five parallel copies of one `payment.succeeded` | `paid` | Concurrent duplicates collide and some keep failing instead of being acknowledged |
| 8 | Declined attempt leaves the order pending | One `payment.failed` | `pending` | A declined attempt changed the order, or the event is not acknowledged |
| 9 | Declined attempt, then a successful one | `payment.failed`, then `payment.succeeded` | `paid` | The declined attempt left the order in a state that blocks the later payment |
| 10 | Event types we do not handle are acknowledged | `payment.dispute_opened` (a type the docs do not list) and `payout.paid` (no order id at all) | `pending` | Unknown types are answered with an error, or the handler crashes on an event without `data.metadata.order_id` |

### Bonus checks

These send a single delivery with no retries. They pass when the answer is **not** `2xx` and the order is still `pending`.

| # | Check | What is sent | A failure means |
| - | ----- | ------------ | --------------- |
| 1 | Forged signature is rejected | `payment.succeeded` signed with the wrong secret | The signature is not verified |
| 2 | Signature older than 5 minutes is rejected | `payment.succeeded` signed correctly, 10 minutes ago | The timestamp in the signature is not checked |

### What it does not check

- Whether processed events survive a restart, or are shared between several instances of the server.
- Events for an order that does not exist, and payments for a cancelled order.
- Anything about the code itself: tests, structure, logging.

## How it delivers

- Requests are signed like real deliveries, over a body that is not compact JSON.
- A delivery that is not answered with `2xx` is sent again, up to 4 attempts. Rejecting an event so that the provider retries it is therefore a valid strategy.
- A delivery that is never acknowledged fails the check, even when the order ends in the right status. The real provider would keep retrying it and eventually disable the endpoint.

## Output

One `PASS` or `FAIL` line per check, with the reason under each failure, then a summary:

```
Core: 10/10 passed. Bonus: 2/2 passed.
```

| Exit code |                                                              |
| --------- | ------------------------------------------------------------ |
| `0`       | Everything passed                                            |
| `1`       | At least one check failed                                    |
| `2`       | The server could not be reached, or there is no endpoint at `--path` |

If a correctly signed delivery is answered `400`, `401` or `403`, the check prints a note before the results. The usual causes are a signature computed over re-serialised JSON instead of the raw body, or a different secret (pass it with `--secret`).
