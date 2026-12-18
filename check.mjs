#!/usr/bin/env node
// Interviewer-side check. Plays the part of Kestrel against the candidate's
// running server and reports which delivery situations leave an order in the
// wrong status. No dependencies; needs Node 18 or newer.
//
//   node check.mjs
//   node check.mjs --base http://localhost:3000 --path /webhooks/kestrel --secret <signing secret>
//
// It creates its own orders through POST /orders, so the server can be in any
// state. Like Kestrel, it re-sends a delivery that was not answered with 2xx
// (up to 4 attempts), so "reject it and let the provider retry" is treated
// fairly.
import { createHmac, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://localhost:3000' },
    path: { type: 'string', default: '/webhooks/kestrel' },
    secret: { type: 'string', default: 'kwsec_sandbox_9f2c41d7a6b84e03b5e8c1d2' },
    rounds: { type: 'string', default: '20' },
  },
});
const ROUNDS = Number(opt.rounds);
const MAX_ATTEMPTS = 4;

// Kestrel does not send compact JSON (", " and ": " separators).
function kestrelJson(value) {
  if (Array.isArray(value)) return `[${value.map(kestrelJson).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .map(([key, inner]) => `${JSON.stringify(key)}: ${kestrelJson(inner)}`)
      .join(', ')}}`;
  }
  return JSON.stringify(value);
}

let eventClock = Math.floor(Date.now() / 1000) - 3600;

function makeEvent(type, orderId, extra = {}) {
  return {
    id: `evt_${randomBytes(8).toString('hex')}`,
    type,
    created: eventClock++,
    livemode: false,
    data: {
      payment_id: `pay_${orderId.replace(/\W/g, '').slice(-12)}`,
      amount: 4200,
      currency: 'eur',
      ...extra,
      metadata: { order_id: orderId },
    },
  };
}

async function post(event, { attempt = 1, signWith = opt.secret, signedAt = Date.now() } = {}) {
  const body = kestrelJson(event);
  const t = Math.floor(signedAt / 1000);
  const v1 = createHmac('sha256', signWith).update(`${t}.${body}`).digest('hex');
  try {
    const res = await fetch(opt.base + opt.path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Kestrel-Webhooks/1.0',
        'kestrel-delivery-id': `dlv_${randomBytes(8).toString('hex')}`,
        'kestrel-delivery-attempt': String(attempt),
        'kestrel-signature': `t=${t},v1=${v1}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0; // timeout or connection error
  }
}

const acked = (status) => status >= 200 && status < 300;

/**
 * Delivers a schedule the way Kestrel would. `steps` is a list of steps; the
 * events inside one step are sent at the same moment. Deliveries that were not
 * acknowledged are sent again after everything else.
 * Returns the events that were never acknowledged.
 */
async function deliver(steps) {
  let retry = [];
  for (const step of steps) {
    const statuses = await Promise.all(step.map((event) => post(event)));
    statuses.forEach((status, i) => {
      if (!acked(status)) retry.push({ event: step[i], attempt: 2, last: status });
    });
  }
  const unacked = [];
  while (retry.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const next = [];
    for (const item of retry) {
      const status = await post(item.event, { attempt: item.attempt });
      if (acked(status)) continue;
      if (item.attempt >= MAX_ATTEMPTS) unacked.push({ ...item, last: status });
      else next.push({ event: item.event, attempt: item.attempt + 1, last: status });
    }
    retry = next;
  }
  return unacked;
}

async function newOrder() {
  const res = await fetch(`${opt.base}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      customerEmail: 'check@example.com',
      items: [{ sku: 'CHECK-1', quantity: 1, unitPriceCents: 4200 }],
    }),
  });
  if (res.status !== 201) throw new Error(`POST /orders answered ${res.status}`);
  return (await res.json()).id;
}

async function statusOf(orderId) {
  const res = await fetch(`${opt.base}/orders/${orderId}`);
  return res.ok ? (await res.json()).status : `HTTP ${res.status}`;
}

function describeUnacked(unacked) {
  if (unacked.length === 0) return null;
  const codes = [...new Set(unacked.map((u) => (u.last === 0 ? 'no answer' : u.last)))].join(', ');
  return `${unacked.length} delivery(ies) never acknowledged after ${MAX_ATTEMPTS} attempts (last answer: ${codes}); Kestrel would keep retrying and eventually disable the endpoint`;
}

/** Runs one schedule against a fresh order and compares the final status. */
async function expectStatus(expected, buildSteps) {
  const orderId = await newOrder();
  const unacked = await deliver(buildSteps(orderId));
  const actual = await statusOf(orderId);
  const problems = [];
  if (actual !== expected) problems.push(`order ended "${actual}", expected "${expected}"`);
  const unackedNote = describeUnacked(unacked);
  if (unackedNote) problems.push(unackedNote);
  return problems;
}

const scenarios = [
  {
    name: 'Payment marks the order paid',
    run: () => expectStatus('paid', (o) => [[makeEvent('payment.succeeded', o)]]),
  },
  {
    name: 'Refund after payment marks the order refunded',
    run: () =>
      expectStatus('refunded', (o) => [
        [makeEvent('payment.succeeded', o)],
        [makeEvent('payment.refunded', o)],
      ]),
  },
  {
    name: 'Same event delivered twice in a row',
    run: () =>
      expectStatus('paid', (o) => {
        const paid = makeEvent('payment.succeeded', o);
        return [[paid], [paid]];
      }),
  },
  {
    name: 'Refund arrives before the payment it refunds',
    run: () =>
      expectStatus('refunded', (o) => {
        const paid = makeEvent('payment.succeeded', o);
        const refunded = makeEvent('payment.refunded', o);
        return [[refunded], [paid]];
      }),
  },
  {
    name: 'Old payment event redelivered after the refund',
    run: () =>
      expectStatus('refunded', (o) => {
        const paid = makeEvent('payment.succeeded', o);
        const refunded = makeEvent('payment.refunded', o);
        return [[paid], [refunded], [paid]];
      }),
  },
  {
    name: `Payment and refund arrive at the same moment (${ROUNDS} orders)`,
    run: async () => {
      const results = await Promise.all(
        Array.from({ length: ROUNDS }, () =>
          expectStatus('refunded', (o) => [
            [makeEvent('payment.succeeded', o), makeEvent('payment.refunded', o)],
          ]),
        ),
      );
      const bad = results.filter((problems) => problems.length > 0);
      return bad.length === 0 ? [] : [`${bad.length} of ${ROUNDS} orders wrong, e.g. ${bad[0].join('; ')}`];
    },
  },
  {
    name: 'Same event delivered five times at the same moment',
    run: () =>
      expectStatus('paid', (o) => {
        const paid = makeEvent('payment.succeeded', o);
        return [[paid, paid, paid, paid, paid]];
      }),
  },
  {
    name: 'Declined attempt leaves the order pending',
    run: () =>
      expectStatus('pending', (o) => [
        [makeEvent('payment.failed', o, { failure_code: 'card_declined' })],
      ]),
  },
  {
    name: 'Declined attempt, then a successful one',
    run: () =>
      expectStatus('paid', (o) => [
        [makeEvent('payment.failed', o, { failure_code: 'card_declined' })],
        [makeEvent('payment.succeeded', o)],
      ]),
  },
  {
    name: 'Event types we do not handle are acknowledged',
    run: async () => {
      const problems = await expectStatus('pending', (o) => [
        [makeEvent('payment.dispute_opened', o)],
        [
          {
            id: `evt_${randomBytes(8).toString('hex')}`,
            type: 'payout.paid',
            created: eventClock++,
            livemode: false,
            data: { payout_id: 'po_check', amount: 19399, currency: 'eur' },
          },
        ],
      ]);
      return problems;
    },
  },
  {
    name: 'Forged signature is rejected',
    bonus: true,
    run: async () => {
      const orderId = await newOrder();
      const status = await post(makeEvent('payment.succeeded', orderId), { signWith: 'not-the-secret' });
      const after = await statusOf(orderId);
      const problems = [];
      if (acked(status)) problems.push(`answered ${status} to a request signed with the wrong secret`);
      if (after !== 'pending') problems.push(`order became "${after}" from a forged event`);
      return problems;
    },
  },
  {
    name: 'Signature older than 5 minutes is rejected',
    bonus: true,
    run: async () => {
      const orderId = await newOrder();
      const status = await post(makeEvent('payment.succeeded', orderId), {
        signedAt: Date.now() - 10 * 60 * 1000,
      });
      const after = await statusOf(orderId);
      const problems = [];
      if (acked(status)) problems.push(`answered ${status} to a request signed 10 minutes ago`);
      if (after !== 'pending') problems.push(`order became "${after}" from a stale request`);
      return problems;
    },
  },
];

// ---- preflight ---------------------------------------------------------

let probeOrder;
try {
  probeOrder = await newOrder();
} catch (err) {
  console.error(`Cannot create an order at ${opt.base}: ${err.message}`);
  console.error('Is the server running? Pass --base if it is on another port.');
  process.exit(2);
}
const probe = await post(makeEvent('payment.succeeded', probeOrder));
if (probe === 404 || probe === 405) {
  console.error(`No webhook endpoint at POST ${opt.path} (answered ${probe}).`);
  console.error('Pass --path if the candidate mounted it somewhere else.');
  process.exit(2);
}
if (probe === 400 || probe === 401 || probe === 403) {
  console.log(
    `Note: a correctly signed delivery was answered ${probe}. If everything below fails, the usual cause is\n` +
      'a signature computed over re-serialised JSON instead of the raw body, or a different secret (--secret).\n',
  );
}

// ---- run ----------------------------------------------------------------

let failedCore = 0;
let failedBonus = 0;
for (const scenario of scenarios) {
  let problems;
  try {
    problems = await scenario.run();
  } catch (err) {
    problems = [`check crashed: ${err.message}`];
  }
  const label = scenario.bonus ? ' (bonus)' : '';
  if (problems.length === 0) {
    console.log(`PASS  ${scenario.name}${label}`);
  } else {
    console.log(`FAIL  ${scenario.name}${label}`);
    for (const problem of problems) console.log(`        ${problem}`);
    if (scenario.bonus) failedBonus++;
    else failedCore++;
  }
}

const core = scenarios.filter((s) => !s.bonus).length;
const bonus = scenarios.length - core;
console.log(`\nCore: ${core - failedCore}/${core} passed. Bonus: ${bonus - failedBonus}/${bonus} passed.`);
process.exit(failedCore + failedBonus > 0 ? 1 : 0);
