'use strict';
const assert = require('node:assert/strict');
const { IdempotencyStore, makeCreatePayment, fingerprint } = require('./idempotency');

(async () => {
  let charges = 0;
  const store = new IdempotencyStore();
  const createPayment = makeCreatePayment(store, async () => ({ id: `pay_${++charges}` }));
  const req = { accountId: 'acct_1', idempotencyKey: 'key-123', body: { amount: 2000, currency: 'usd' } };

  const first = await createPayment(req);
  assert.equal(first.status, 201);
  assert.equal(first.replayed, false);

  // Network retry, same key/body, fields serialized in the other order:
  // canonical fingerprint means this still replays, no second charge.
  const retry = await createPayment({ ...req, body: { currency: 'usd', amount: 2000 } });
  assert.equal(retry.status, 201);
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.body, first.body);
  assert.equal(charges, 1);
  assert.equal(
    fingerprint({ a: 1, b: { c: 2, d: 3 } }),
    fingerprint({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(fingerprint({ items: [1, 2] }), fingerprint({ items: [2, 1] }));
  // Types are significant: 5000 and "5000" are different operations.
  assert.notEqual(fingerprint({ amount: 5000 }), fingerprint({ amount: '5000' }));

  // Missing / oversized / non-printable keys are 400 before any charge.
  for (const bad of [undefined, '', 'x'.repeat(256), 'key with spaces', 'kéy']) {
    assert.equal((await createPayment({ ...req, idempotencyKey: bad })).status, 400);
  }
  assert.equal(charges, 1);

  // Same key, different amount: client bug, rejected before charging.
  const reused = await createPayment({ ...req, body: { amount: 9999, currency: 'usd' } });
  assert.equal(reused.status, 422);
  assert.equal(charges, 1);

  // Same key under a different account is a different scope.
  const other = await createPayment({ ...req, accountId: 'acct_2' });
  assert.equal(other.status, 201);
  assert.equal(charges, 2);

  // Parallel duplicates: 20 identical requests race a slow charge.
  // Exactly one executes; the other 19 see the live lease and get 409.
  let parallelCharges = 0;
  const parallel = makeCreatePayment(new IdempotencyStore(), async () => {
    parallelCharges += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { id: 'pay_parallel' };
  });
  const results = await Promise.all(
    Array.from({ length: 20 }, () => parallel(req)));
  assert.equal(parallelCharges, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 19);

  // Lease expiry: a crashed worker's in-progress claim can be taken over,
  // and the stale worker's fencing token can no longer complete/release it.
  let t = 0;
  const leased = new IdempotencyStore({ ttlMs: 1000, leaseMs: 100, now: () => t });
  const claim1 = leased.begin('a', 'POST /payments', 'k', { amount: 1 });
  assert.equal(claim1.action, 'run');
  t = 50; // lease still live
  assert.equal(leased.begin('a', 'POST /payments', 'k', { amount: 1 }).status, 409);
  t = 100; // lease boundary reached: takeover allowed
  const claim2 = leased.begin('a', 'POST /payments', 'k', { amount: 1 });
  assert.equal(claim2.action, 'run');
  assert.notEqual(claim2.token, claim1.token);
  assert.equal(
    leased.complete('a', 'POST /payments', 'k', 201, { id: 'stale' }, claim1.token), false);
  leased.fail('a', 'POST /payments', 'k', claim1.token); // must not release claim2
  assert.equal(leased.begin('a', 'POST /payments', 'k', { amount: 1 }).status, 409);
  assert.equal(
    leased.complete('a', 'POST /payments', 'k', 201, { id: 'pay_new' }, claim2.token), true);

  // Completed TTL runs from completion time, not claim time, and the
  // boundary itself is expired (>=), so reuse at exactly ttlMs is allowed.
  t = 100 + 999; // completed at t=100, ttl 1000: still replayable
  assert.equal(leased.begin('a', 'POST /payments', 'k', { amount: 1 }).action, 'replay');
  t = 100 + 1000;
  assert.equal(leased.begin('a', 'POST /payments', 'k', { amount: 1 }).action, 'run');

  // Expiry end-to-end through the handler, fake clock: one millisecond
  // before the TTL the response still replays with no new charge; at
  // exactly the TTL the key is a new operation and charges again — and
  // after expiry even a different body is legitimate reuse, not a 422.
  let et = 0;
  let expiryCharges = 0;
  const expiryStore = new IdempotencyStore({ ttlMs: 1000, leaseMs: 100, now: () => et });
  const expiryPay = makeCreatePayment(expiryStore, async () => ({ id: `pay_e${++expiryCharges}` }));
  const ereq = { accountId: 'acct_e', idempotencyKey: 'key-exp', body: { amount: 500, currency: 'usd' } };
  assert.equal((await expiryPay(ereq)).body.id, 'pay_e1');
  et = 999;
  const stillReplay = await expiryPay(ereq);
  assert.equal(stillReplay.replayed, true);
  assert.equal(expiryCharges, 1);
  et = 1000; // boundary: expired
  const afterExpiry = await expiryPay({ ...ereq, body: { amount: 700, currency: 'usd' } });
  assert.equal(afterExpiry.status, 201);
  assert.equal(afterExpiry.replayed, false);
  assert.equal(expiryCharges, 2);

  // Mismatch while the first request is still in flight is a 422, not a
  // 409: the client reused the key for a different operation, and
  // telling it to "wait and retry" would hide that bug.
  let releaseCharge;
  const inflight = makeCreatePayment(new IdempotencyStore(), () =>
    new Promise((r) => { releaseCharge = () => r({ id: 'pay_slow' }); }));
  const pending = inflight(req);
  const mismatchInflight = await inflight({ ...req, body: { amount: 1, currency: 'usd' } });
  assert.equal(mismatchInflight.status, 422);
  const sameInflight = await inflight(req);
  assert.equal(sameInflight.status, 409);
  releaseCharge();
  assert.equal((await pending).status, 201);

  // Mixed parallel race: 15 identical + 5 different-body duplicates race
  // one slow charge. Exactly one executes; identical duplicates get
  // 409, different-body duplicates get 422, nobody else charges.
  let mixedCharges = 0;
  const mixed = makeCreatePayment(new IdempotencyStore(), async () => {
    mixedCharges += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { id: 'pay_mixed' };
  });
  const mixedResults = await Promise.all([
    ...Array.from({ length: 15 }, () => mixed(req)),
    ...Array.from({ length: 5 }, () => mixed({ ...req, body: { amount: 9999, currency: 'usd' } })),
  ]);
  assert.equal(mixedCharges, 1);
  assert.equal(mixedResults.filter((r) => r.status === 201).length, 1);
  assert.equal(mixedResults.filter((r) => r.status === 409).length, 14);
  assert.equal(mixedResults.filter((r) => r.status === 422).length, 5);

  // Crash after charging, before completing: worker 1 claims the key,
  // the downstream charge succeeds under its own idempotency key, then
  // worker 1 dies before recording completion. After the lease expires,
  // worker 2 takes over and retries the downstream call with the same
  // downstream key, so the customer is charged exactly once end-to-end,
  // and worker 2's completion is what later retries replay.
  let ct = 0;
  const crashStore = new IdempotencyStore({ ttlMs: 10000, leaseMs: 100, now: () => ct });
  const downstream = new Map(); // downstream provider dedupes by its key
  let realCharges = 0;
  const chargeDownstream = async (downstreamKey) => {
    if (!downstream.has(downstreamKey)) {
      realCharges += 1;
      downstream.set(downstreamKey, { id: `pay_c${realCharges}` });
    }
    return downstream.get(downstreamKey);
  };
  const worker1 = crashStore.begin('acct_c', 'POST /payments', 'key-crash', { amount: 900 });
  assert.equal(worker1.action, 'run');
  const charged = await chargeDownstream('key-crash');
  assert.equal(charged.id, 'pay_c1');
  // worker 1 crashes here: complete() is never called.
  ct = 50; // lease still live: duplicates are told to wait
  assert.equal(crashStore.begin('acct_c', 'POST /payments', 'key-crash', { amount: 900 }).status, 409);
  ct = 100; // lease expired: worker 2 takes over with a new fencing token
  const worker2 = crashStore.begin('acct_c', 'POST /payments', 'key-crash', { amount: 900 });
  assert.equal(worker2.action, 'run');
  const retried = await chargeDownstream('key-crash'); // same downstream key
  assert.equal(retried.id, 'pay_c1'); // replayed downstream, not re-charged
  assert.equal(realCharges, 1);
  assert.equal(crashStore.complete(
    'acct_c', 'POST /payments', 'key-crash', 201, { id: retried.id }, worker2.token), true);
  // The zombie worker 1 waking up cannot overwrite worker 2's result.
  assert.equal(crashStore.complete(
    'acct_c', 'POST /payments', 'key-crash', 201, { id: 'pay_zombie' }, worker1.token), false);
  const replayAfterCrash = crashStore.begin('acct_c', 'POST /payments', 'key-crash', { amount: 900 });
  assert.equal(replayAfterCrash.action, 'replay');
  assert.equal(replayAfterCrash.body.id, 'pay_c1');

  // Failure semantics: a declined card (402) is a final answer and
  // replays without re-attempting; a server error (500) releases the
  // key so the retry executes for real.
  let declineAttempts = 0;
  const declining = makeCreatePayment(new IdempotencyStore(), async () => {
    declineAttempts += 1;
    const err = new Error('card declined');
    err.status = 402; err.code = 'card_declined';
    throw err;
  });
  const declined = await declining(req);
  assert.equal(declined.status, 402);
  const declinedRetry = await declining(req);
  assert.equal(declinedRetry.status, 402);
  assert.equal(declinedRetry.replayed, true);
  assert.equal(declineAttempts, 1);

  let flakyAttempts = 0;
  const flaky = makeCreatePayment(new IdempotencyStore(), async () => {
    flakyAttempts += 1;
    if (flakyAttempts === 1) throw new Error('upstream 500');
    return { id: 'pay_flaky' };
  });
  await assert.rejects(() => flaky(req), /upstream 500/);
  const flakyRetry = await flaky(req);
  assert.equal(flakyRetry.status, 201);
  assert.equal(flakyAttempts, 2);

  // --- Negative controls: prove the assertions above can actually fail.
  // A deliberately broken check-then-act handler (claim AFTER an await,
  // the classic SELECT-then-INSERT race) double-charges under the same
  // 20-way race — so the parallel test is measuring something real,
  // not passing vacuously. Likewise raw JSON.stringify fingerprinting
  // false-422s a reordered retry, and unfenced completion lets a
  // zombie overwrite a takeover. Each broken variant must FAIL the
  // contract the real implementation passes.
  let brokenCharges = 0;
  const brokenSeen = new Set();
  const brokenHandler = async () => {
    if (brokenSeen.has('k')) return { status: 409 };
    await new Promise((r) => setTimeout(r, 5)); // race window
    brokenSeen.add('k');
    brokenCharges += 1;
    return { status: 201 };
  };
  await Promise.all(Array.from({ length: 20 }, () => brokenHandler()));
  assert.ok(brokenCharges > 1, 'negative control: broken handler must double-charge');
  const crypto = require('node:crypto');
  const rawFp = (b) => crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex');
  assert.notEqual(rawFp({ a: 1, b: 2 }), rawFp({ b: 2, a: 1 }),
    'negative control: raw fingerprint must false-mismatch reordered fields');
  assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));

  // --- Combined scenarios (Claude round: interactions, not just rules).
  // (a) Route scope + exact replay shape: same key on another route is
  // a new operation; replay returns the identical status/body object
  // values, including the original resource id.
  const scoped = new IdempotencyStore();
  const s1 = scoped.begin('a', 'POST /payments', 'k', { amount: 1 });
  scoped.complete('a', 'POST /payments', 'k', 201, { id: 'pay_s', amount: 1 }, s1.token);
  assert.equal(scoped.begin('a', 'POST /refunds', 'k', { amount: 1 }).action, 'run');
  const scopedReplay = scoped.begin('a', 'POST /payments', 'k', { amount: 1 });
  assert.equal(scopedReplay.action, 'replay');
  assert.equal(scopedReplay.status, 201);
  assert.deepEqual(scopedReplay.body, { id: 'pay_s', amount: 1 });

  // (b) Expiry boundary under parallelism: at exactly TTL, 20 identical
  // duplicates race the re-execution — still exactly one new charge.
  let pt = 0;
  let boundaryCharges = 0;
  const boundaryPay = makeCreatePayment(
    new IdempotencyStore({ ttlMs: 1000, leaseMs: 100, now: () => pt }),
    async () => { boundaryCharges += 1; await new Promise((r) => setTimeout(r, 10)); return { id: `pay_b${boundaryCharges}` }; });
  assert.equal((await boundaryPay(ereq)).status, 201);
  pt = 1000; // completed record expires exactly now
  const boundaryResults = await Promise.all(Array.from({ length: 20 }, () => boundaryPay(ereq)));
  assert.equal(boundaryCharges, 2); // original + exactly one re-execution
  assert.equal(boundaryResults.filter((r) => r.status === 201).length, 1);
  assert.equal(boundaryResults.filter((r) => r.status === 409).length, 19);

  // (c) Mismatch meets lease takeover: while worker 1's lease is live a
  // different body is 422; after the lease expires the same different
  // body is a fresh claim (the crashed operation never completed, so
  // there is no stored response to protect) — and the zombie's token
  // still cannot complete over it.
  let mt = 0;
  const meetStore = new IdempotencyStore({ ttlMs: 10000, leaseMs: 100, now: () => mt });
  const meet1 = meetStore.begin('a', 'POST /payments', 'k', { amount: 1 });
  mt = 50;
  assert.equal(meetStore.begin('a', 'POST /payments', 'k', { amount: 2 }).status, 422);
  mt = 100; // lease boundary: takeover, even with a different body
  const meet2 = meetStore.begin('a', 'POST /payments', 'k', { amount: 2 });
  assert.equal(meet2.action, 'run');
  assert.equal(meetStore.complete('a', 'POST /payments', 'k', 201, { id: 'zombie' }, meet1.token), false);
  assert.equal(meetStore.complete('a', 'POST /payments', 'k', 201, { id: 'pay_meet' }, meet2.token), true);
  assert.equal(meetStore.begin('a', 'POST /payments', 'k', { amount: 1 }).status, 422);

  // (d) Stored final error + mismatch, and released key + new body:
  // a replayed 402 still 422s a different body; after a 500 releases
  // the key, a different body is legitimate (nothing was stored).
  assert.equal((await declining({ ...req, body: { amount: 1, currency: 'usd' } })).status, 422);
  assert.equal(declineAttempts, 1);
  let relAttempts = 0;
  const releasing = makeCreatePayment(new IdempotencyStore(), async (body) => {
    relAttempts += 1;
    if (relAttempts === 1) throw new Error('upstream 500');
    return { id: `pay_rel_${body.amount}` };
  });
  await assert.rejects(() => releasing(req), /upstream 500/);
  const releasedNewBody = await releasing({ ...req, body: { amount: 777, currency: 'usd' } });
  assert.equal(releasedNewBody.status, 201);
  assert.equal(releasedNewBody.body.amount, 777);

  // 409 carries Retry-After derived from the remaining lease.
  let rt = 0;
  const retryStore = new IdempotencyStore({ leaseMs: 60000, now: () => rt });
  retryStore.begin('a', 'POST /payments', 'k', { amount: 1 });
  rt = 15000;
  const conflict = retryStore.begin('a', 'POST /payments', 'k', { amount: 1 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.retryAfterMs, 45000);

  console.log('PASS: replay, canonical fingerprint, 422 mismatch (completed + in-flight), '
    + 'account scope, 20-way parallel race (1 charge, 19x409), mixed race (14x409, 5x422), '
    + 'lease takeover + fencing, crash-after-charge recovery (1 downstream charge), '
    + 'TTL-from-completion + expiry-boundary reuse, 402 stored/replayed, 500 released, '
    + 'type-significant fingerprint, invalid-key 400, '
    + 'negative controls (broken handler double-charges, raw fingerprint false-mismatches), '
    + 'combined: route scope + replay shape, expiry-boundary parallel race, '
    + 'mismatch-at-lease-takeover, stored-402 mismatch, released-key new body, '
    + '409 Retry-After from remaining lease');
})().catch((err) => { console.error(err); process.exit(1); });
