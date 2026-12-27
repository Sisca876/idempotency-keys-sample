# Idempotency Keys: How to Make a POST Endpoint Safe to Retry

A client sends `POST /payments`, the network drops the response, and the client does the only sensible thing: it retries. Your server now has a problem it created for itself. The first request may already have charged the card. The retry is byte-for-byte identical, so nothing in the request tells you whether this is a new payment or the same payment asking twice.

An idempotency key solves exactly this. The client generates one unique key per intended operation and sends it as a header on every attempt. The server remembers the first result for that key and replays it instead of executing again. This guide builds that mechanism in Node.js, including the three edge cases most tutorials skip: the same key with a different body, a duplicate that arrives while the first request is still running, and key expiry.

Most tutorials stop at "store the key, replay the response" — the happy retry. Real integrations break on the other cases, so this guide treats them as part of the contract, not footnotes.

> **TL;DR contract:** same key + same body replays the original response; same key + different body is `422`, even mid-flight; a duplicate during execution is `409` under a lease, so a crashed worker cannot wedge the key; completed responses replay for 24 hours from completion, then the key is a new operation. Every rule below is asserted by a runnable test.

**Prerequisites:** Node.js 20+, a POST endpoint whose handler you control, and (for the production section) a SQL database. The demo store is in-memory and zero-dependency so every claim can be run with `npm test`.

## The contract, before the code

Document these four rules in your API reference, because clients will code against them:

1. **Scope.** A key is unique per account and per route. The same key value under a different account is a different operation.
2. **Replay.** Same key, same body: return the original status and response body. Do not execute again.
3. **Mismatch.** Same key, different body: reject with `422`. This is a client bug, and silently replaying the old response would hide it.
4. **Expiry.** Keys live for a bounded window, commonly 24 hours. After that, the key may be reused.

A fifth case appears in production whether you document it or not: the duplicate arrives while the first request is still in flight. Returning `409 Conflict` with a `request_in_progress` error tells the client to wait and retry, instead of starting a second execution. That claim needs a lease, not forever: if the first worker crashes mid-charge, an eternal `in_progress` record would block the key until expiry and turn one crash into a day of failed retries.

The whole design is one small state machine. If a proposed change cannot be drawn on it, it probably breaks the contract:

```mermaid
stateDiagram-v2
    [*] --> in_progress: claim (lease + fencing token)
    in_progress --> completed: success or final 4xx
    in_progress --> [*]: 5xx releases claim
    in_progress --> in_progress: lease expires, takeover mints new token
    completed --> [*]: TTL from completion expires
    note right of in_progress
        duplicate, same body: 409 + Retry-After
        different body: 422
    end note
    note right of completed
        duplicate, same body: replay
        different body: 422
    end note
```

Only `in_progress` can be released or taken over; a `completed` record leaves only via TTL expiry. That asymmetry is the contract: a crash is recoverable, a finished answer is stable. And here is the contract as an integrator actually sees it — three requests, one charge:

```http
POST /payments            Idempotency-Key: 9f2c…   {"amount": 5000, "currency": "usd"}
→ 201 Created             {"id": "pay_123", "amount": 5000, "currency": "usd"}

POST /payments            Idempotency-Key: 9f2c…   {"currency": "usd", "amount": 5000}
→ 201 Created             {"id": "pay_123", ...}        ← replay, field order irrelevant

POST /payments            Idempotency-Key: 9f2c…   {"amount": 9000, "currency": "usd"}
→ 422 Unprocessable       {"error": "idempotency_key_reused_with_different_body"}
```

| Situation | Response | Client should |
|---|---|---|
| First request succeeds | `201` + resource | Store the resource ID |
| Retry, same key + same body | Original status + body | Treat as the first response |
| Same key, different body | `422` | Fix the bug; never retry as-is |
| Duplicate while executing | `409 request_in_progress` | Back off, retry with the same key |
| Final client error (e.g. declined) | Stored `4xx`, replayed on retry | Surface the error; new attempt = new key |
| Server error | Key released | Retry with the same key |
| Key older than TTL | Treated as new operation | Only reuse keys inside the documented window |

Why not the simpler designs? Because each one fails a case an integrator will hit in the first month:

| Case | Naive "store key → response" | This contract |
|---|---|---|
| Same key, changed amount | Silently replays the first payment | `422` — the client bug surfaces |
| Duplicate during execution | Races the first request; may execute twice | `409` + `Retry-After`; exactly one execution |
| Worker crashes mid-charge | Key wedged until expiry, or claim deleted and double-charge | Lease takeover with fencing + downstream key: one charge |
| Retry after 24 h | Undefined | Documented new operation |

## Step 1: Fingerprint the body — canonically

To detect "same key, different body" you need a stable fingerprint of the request. Hashing `JSON.stringify(body)` is not stable enough: a retry that serializes the same fields in a different order produces a different hash and a false `422`. Canonicalize first — sort object keys recursively, preserve array order (it is usually significant) — then hash. Types stay significant: `{"amount": 5000}` and `{"amount": "5000"}` fingerprint differently, because they are different operations and the second is probably a client bug worth a `422`, not a silent replay. Hashing the raw request bytes has the opposite problem: it treats that harmless reordering as a different operation. Two scope notes: `undefined` properties are treated as absent (matching JSON serialization), and the fingerprint covers the JSON body only — account and route are already in the key scope, so if your endpoint also reads meaningful query parameters or headers, fold them into the fingerprint or the scope explicitly. For non-JSON bodies, hash the raw bytes instead and accept that byte-level differences are different operations.

```js
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function fingerprint(body) {
  return crypto.createHash('sha256').update(canonical(body)).digest('hex');
}
```

## Step 2: Claim the key before you execute

The order matters. Record the key as `in_progress` *before* running the operation, so a concurrent duplicate sees the claim instead of racing you to the charge.

```js
begin(accountId, route, key, body) {
  const id = `${accountId}\n${route}\n${key}`;
  const now = this.now();
  const existing = this.records.get(id);
  if (existing) {
    const completedExpired =
      existing.state === 'completed' && now - existing.completedAt >= this.ttlMs;
    const leaseExpired =
      existing.state === 'in_progress' && now - existing.claimedAt >= this.leaseMs;
    if (!completedExpired && !leaseExpired) {
      if (existing.fingerprint !== fingerprint(body)) {
        return { action: 'conflict', status: 422,
                 error: 'idempotency_key_reused_with_different_body' };
      }
      if (existing.state === 'in_progress') {
        return { action: 'conflict', status: 409, error: 'request_in_progress' };
      }
      return { action: 'replay', status: existing.status, body: existing.responseBody };
    }
    this.records.delete(id); // expired: claim fresh below
  }
  const token = ++this.generation;
  this.records.set(id, { fingerprint: fingerprint(body),
                         state: 'in_progress', claimedAt: now, token });
  return { action: 'run', token };
}
```

Two details carry the correctness here. First, `begin` is synchronous: check-and-claim cannot interleave inside one process, so twenty parallel duplicates produce exactly one winner. Across processes that guarantee must come from the database — a unique constraint on `(account_id, route, key)` with `INSERT ... ON CONFLICT`, never `SELECT`-then-`INSERT`, which races in exactly the window you are trying to close. Second, the claim is a lease with a fencing token: after `leaseMs` a crashed worker's claim can be taken over, and the takeover mints a new token so the stale worker can no longer complete or release a claim it no longer owns. The demo default is 60 seconds; in production set the lease comfortably above your p99 execution time — takeover while the original is genuinely still charging is the one path that can double-charge, which is also why the downstream payment call should accept its own idempotency key.

## Step 3: Complete, replay, or release

When the operation succeeds, store the status and response body against the key. When it fails with a server error, delete the claim: the client must be free to retry for real, and pinning a `500` response to the key would turn a transient failure into a permanent one.

```js
const gate = store.begin(accountId, 'POST /payments', idempotencyKey, body);
if (gate.action === 'replay')   return { status: gate.status, body: gate.body };
if (gate.action === 'conflict') return { status: gate.status, body: { error: gate.error } };
try {
  const payment = await charge(body);
  const responseBody = { id: payment.id, amount: body.amount, currency: body.currency };
  const stored = store.complete(
    accountId, 'POST /payments', idempotencyKey, 201, responseBody, gate.token);
  return { status: 201, body: responseBody, leaseLost: !stored };
} catch (err) {
  if (err.status >= 400 && err.status < 500) { // final answer: store it
    const body = { error: err.code };
    store.complete(accountId, 'POST /payments', idempotencyKey, err.status, body, gate.token);
    return { status: err.status, body };
  }
  store.fail(accountId, 'POST /payments', idempotencyKey, gate.token);
  throw err;
}
```

One judgment call hides here: which failures get stored? Client errors such as a declined card are final answers, so replaying them is correct. Server errors are not answers at all, so the key is released. State this distinction in your documentation; integrators will ask. Note also where the replay clock starts: the 24-hour TTL runs from *completion*, not from the claim, so a slow operation does not silently shorten the replay window clients were promised. And if `complete` reports the lease was lost, surface that in logs and metrics — it means execution outlived the lease, the exact condition that can double-charge.

## Step 4: Prove it with a test, not a claim

The sample ships with a test that exercises every rule in the contract:

```text
$ npm test
PASS: replay, canonical fingerprint, 422 mismatch (completed + in-flight),
account scope, 20-way parallel race (1 charge, 19x409),
mixed race (14x409, 5x422), lease takeover + fencing,
crash-after-charge recovery (1 downstream charge),
TTL-from-completion + expiry-boundary reuse, 402 stored/replayed, 500 released,
type-significant fingerprint, invalid-key 400,
negative controls (broken handler double-charges, raw fingerprint false-mismatches),
combined: route scope + replay shape, expiry-boundary parallel race,
mismatch-at-lease-takeover, stored-402 mismatch, released-key new body,
409 Retry-After from remaining lease
```

Each contract rule maps to an assertion, not a claim:

| Contract rule | Test evidence |
|---|---|
| Replay + mismatch | Reordered-field retry replays (charge ran once); different body is `422` after completion **and** while in flight; stored `402` still `422`s a different body |
| Parallel duplicates execute once | 20 identical requests race a slow charge: 1 execution, 19× `409` with `Retry-After`; mixed race adds 5 different-body duplicates: 5× `422`; expiry boundary raced by 20 duplicates still re-executes exactly once |
| Crash does not wedge or double-charge | Worker charges downstream, dies before completing; lease takeover retries downstream with the same downstream key → exactly one charge; zombie token cannot overwrite; mismatch is `422` under a live lease but a fresh claim after takeover |
| Expiry + failure semantics | Fake clock: TTL−1ms replays, exactly TTL executes again (different body then legitimate); `402` stored/replayed with one attempt; `500` releases the key and a new body is accepted |
| Tests can actually fail | Negative controls: broken check-then-act handler double-charges under the same race; raw `JSON.stringify` fingerprint false-mismatches reordered fields — both asserted to fail what the real code passes |

The crash case is the one worth stealing. It simulates the worst interleaving — downstream charge succeeded, completion record never written — and asserts the recovery path end-to-end with a fake clock, instead of asserting that a lease constant exists. If your documentation promises these behaviors, a test like this is what keeps the promise true after the next refactor.

## What to document for integrators

- Generate one key per intended operation, typically a UUID, and reuse it only for retries of that operation. A new operation needs a new key, even if every other field is identical.
- Retry on network errors and `409 request_in_progress`, with backoff. Do not retry a `422`; fix the key reuse instead.
- Keys expire 24 hours after the original operation completes, so a retry after that window is a new operation and may charge again.
- The replayed response is the original response, including the original resource ID and status — clients should treat it as success, not as a duplicate to reconcile.
- Field order in the JSON body does not matter; changing any value does. If you need to change the amount, generate a new key and accept that it is a new operation.

## The client half of the contract

Idempotency only works if the client holds up its end: one key per intended operation, generated before the first attempt, reused verbatim on every retry — including after a timeout, which is exactly when the outcome is unknown.

```js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createPayment(body) {
  const key = crypto.randomUUID(); // once per operation, not per attempt
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch('https://api.example.com/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
      });
      if ((res.status === 409 || res.status === 429 || res.status >= 500) && attempt < 5) {
        // 409: still executing. 429/5xx: not a final answer, and the
        // server released (or never took) the claim. Same key either way;
        // honour Retry-After when the server sends it.
        const retryAfter = Number(res.headers.get('Retry-After')) * 1000;
        await sleep(retryAfter || 200 * 2 ** attempt + Math.random() * 100);
        continue;
      }
      return res; // 201 (fresh or replayed), 422, or a final 4xx — all are answers
    } catch (err) {
      if (attempt >= 5) throw err; // network error: outcome unknown, retry same key
      await sleep(200 * 2 ** attempt + Math.random() * 100);
    }
  }
}
```

Two client bugs undo the whole design: generating a fresh key inside the retry loop (every retry becomes a new charge), and reusing one key across different operations (the second operation gets the first one's response, or a `422`). Document both explicitly; integrators make them constantly.

## Operate it: metrics, logs, and key hygiene

An idempotency layer you cannot observe will fail silently. Emit counters for each gate outcome — `run`, `replay`, `conflict_409`, `conflict_422`, `lease_lost` — and alert on two of them: a rising `422` rate means a client is reusing keys wrongly, and any sustained `lease_lost` means execution is outliving the lease, the double-charge precondition. Log the key's hash, never the raw key or request body: keys are bearer-like identifiers for an operation, and bodies contain payment data. Require keys to be unguessable (UUIDv4 or ≥128 bits of entropy) and always scope them to the authenticated account — an unscoped key lets one tenant replay or probe another tenant's operations. Validate the key itself before recording any claim: require 1–255 printable ASCII characters and reject missing, oversized, or non-printable keys with `400 invalid_idempotency_key` on endpoints where a double execution moves money, rather than silently executing unprotected. The attached handler implements exactly that check, and the test suite asserts no charge happens on any invalid key.

Documentation callouts: never store the key *after* executing, replay `5xx`, expire from claim time, fingerprint raw bytes, or treat `409` as final.

## From demo store to production storage

The in-memory `Map` keeps the logic readable; it is not the production design. In production the record lives in your database — one row per `(account_id, route, key)` with a unique constraint, claimed atomically, completed with a token-checked conditional update so fencing survives across processes, and expired by a periodic delete of rows past their TTL (`DELETE FROM idempotency_keys WHERE state = 'completed' AND completed_at < now() - interval '24 hours'`, run hourly; the partial indexes above keep both that delete and lease scans cheap):

```sql
CREATE TABLE idempotency_keys (
  account_id   text NOT NULL,
  route        text NOT NULL,
  key          text NOT NULL,
  fingerprint  text NOT NULL,
  state        text NOT NULL CHECK (state IN ('in_progress', 'completed')),
  token        bigint NOT NULL,
  status       int,
  response     jsonb,
  claimed_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (account_id, route, key)
);

-- Claim: exactly one concurrent request inserts; the rest read the row
-- and branch on fingerprint/state exactly as begin() does above.
INSERT INTO idempotency_keys (account_id, route, key, fingerprint, state, token)
VALUES ($1, $2, $3, $4, 'in_progress', $5)
ON CONFLICT (account_id, route, key) DO NOTHING
RETURNING token;            -- no row returned = duplicate, go read it

-- Duplicate path: read the existing row and branch as begin() does —
-- fingerprint differs → 422; in_progress + live lease → 409;
-- completed + within TTL → replay status/response.
SELECT fingerprint, state, status, response, claimed_at, completed_at
FROM idempotency_keys
WHERE account_id = $1 AND route = $2 AND key = $3;

CREATE INDEX idempotency_keys_completed_idx
  ON idempotency_keys (completed_at) WHERE state = 'completed';
CREATE INDEX idempotency_keys_claimed_idx
  ON idempotency_keys (claimed_at) WHERE state = 'in_progress';

-- Lease takeover: only if the old claim is still in_progress and its
-- lease has expired. Zero rows updated = someone else owns it now.
-- $5 is a fresh token from a sequence (nextval), never a client value.
UPDATE idempotency_keys
SET fingerprint = $4, token = $5, claimed_at = now()
WHERE account_id = $1 AND route = $2 AND key = $3
  AND state = 'in_progress'
  AND claimed_at < now() - interval '60 seconds'
RETURNING token;

-- Complete: fencing in SQL. A stale worker updates zero rows.
UPDATE idempotency_keys
SET state = 'completed', status = $4, response = $5, completed_at = now()
WHERE account_id = $1 AND route = $2 AND key = $3
  AND state = 'in_progress' AND token = $6;
```

Performance is not the excuse to skip this: the in-memory claim measures ~5 µs locally (100k claims, Node 24), and the production claim is one indexed insert on the primary key — measure it against your p99 budget, but it is rarely the bottleneck next to a payment call. Redis works too, with `SET NX PX` as the claim and a Lua script for token-checked completion, but the database you already trust for payments is usually the right home: the idempotency record and the payment row can then commit in one transaction, which removes the crash window between charging and recording altogether.

## Conclusion

Idempotency is not a header you add; it is a contract you keep: claim before executing, replay identical retries, reject mismatched reuse, release the key on server failure, and expire it on a documented schedule. Implement those five behaviors and your clients can retry aggressively without ever double-charging a customer — which is the entire point of a well-written API.

## Runnable reference implementation

The full implementation and test suite accompany this sample (`idempotency.js`, `test.js`, zero dependencies, Node 20+): run `npm test` and every row of the Step 4 evidence table executes on your machine, including the negative controls.
