'use strict';
const crypto = require('node:crypto');

// Minimal idempotency-key store for a POST endpoint.
// Scope: one key per (accountId, route, key). Same key + same body replays
// the first response; same key + different body is a client bug (422);
// same key while the first request holds a live lease is a conflict (409).

// Canonical JSON: object key order must not change the fingerprint,
// or a harmless retry that serializes fields in another order looks
// like a different body. Array order is significant and is preserved.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function fingerprint(body) {
  return crypto.createHash('sha256').update(canonical(body)).digest('hex');
}

class IdempotencyStore {
  // ttlMs: how long a *completed* response stays replayable.
  // leaseMs: how long an *in-progress* claim blocks duplicates before a
  // crashed worker's claim can be taken over. Keep leaseMs comfortably
  // above your p99 execution time; takeover is a recovery path, not a
  // normal one, because the original worker may still be running.
  constructor({ ttlMs = 24 * 60 * 60 * 1000, leaseMs = 60 * 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.leaseMs = leaseMs;
    this.now = now;
    this.records = new Map();
    this.generation = 0;
  }
  #id(accountId, route, key) { return `${accountId}\n${route}\n${key}`; }

  // Synchronous on purpose: in one process, check-and-claim cannot be
  // interleaved, so parallel duplicates cannot both win. Across
  // processes the same guarantee must come from the database — a unique
  // constraint on (account_id, route, key) plus INSERT ... ON CONFLICT,
  // never SELECT-then-INSERT.
  // Returns {action:'run',token} | {action:'replay',status,body}
  //       | {action:'conflict',status,error}
  begin(accountId, route, key, body) {
    if (!key) return { action: 'run', token: null }; // header optional in this demo
    const id = this.#id(accountId, route, key);
    const now = this.now();
    const existing = this.records.get(id);
    if (existing) {
      const completedExpired =
        existing.state === 'completed' && now - existing.completedAt >= this.ttlMs;
      const leaseExpired =
        existing.state === 'in_progress' && now - existing.claimedAt >= this.leaseMs;
      if (!completedExpired && !leaseExpired) {
        if (existing.fingerprint !== fingerprint(body)) {
          return { action: 'conflict', status: 422, error: 'idempotency_key_reused_with_different_body' };
        }
        if (existing.state === 'in_progress') {
          return { action: 'conflict', status: 409, error: 'request_in_progress',
                   retryAfterMs: Math.max(0, this.leaseMs - (now - existing.claimedAt)) };
        }
        return { action: 'replay', status: existing.status, body: existing.responseBody };
      }
      // Expired record: fall through and claim it fresh. A lease takeover
      // gets a new fencing token, so the stale worker can no longer
      // complete or release a claim it no longer owns.
      this.records.delete(id);
    }
    const token = ++this.generation;
    this.records.set(id, {
      fingerprint: fingerprint(body), state: 'in_progress', claimedAt: now, token,
    });
    return { action: 'run', token };
  }

  // Only the current token holder may finish the claim. Returns false
  // when a stale worker (lease taken over) tries to write its result.
  complete(accountId, route, key, status, responseBody, token) {
    if (!key) return true;
    const rec = this.records.get(this.#id(accountId, route, key));
    if (!rec || rec.state !== 'in_progress' || rec.token !== token) return false;
    rec.state = 'completed';
    rec.status = status;
    rec.responseBody = responseBody;
    rec.completedAt = this.now(); // replay TTL runs from completion, not claim
    return true;
  }

  // On a server error the client may retry for real, so do not pin the
  // key — but only the token holder may release it.
  fail(accountId, route, key, token) {
    if (!key) return;
    const id = this.#id(accountId, route, key);
    const rec = this.records.get(id);
    if (rec && rec.state === 'in_progress' && rec.token === token) this.records.delete(id);
  }
}

// Keys are operation identifiers, not free text: require printable
// ASCII, 1-255 chars. Anything else is a client bug (400), rejected
// before any claim is recorded.
function validKey(key) {
  return typeof key === 'string' && key.length >= 1 && key.length <= 255
    && /^[\x21-\x7e]+$/.test(key);
}

// Demo handler: create a payment exactly once per idempotency key.
function makeCreatePayment(store, charge) {
  return async function createPayment({ accountId, idempotencyKey, body }) {
    if (!validKey(idempotencyKey)) {
      return { status: 400, body: { error: 'invalid_idempotency_key' } };
    }
    const gate = store.begin(accountId, 'POST /payments', idempotencyKey, body);
    if (gate.action === 'replay') return { status: gate.status, body: gate.body, replayed: true };
    if (gate.action === 'conflict') {
      const headers = gate.status === 409
        ? { 'Retry-After': String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))) } : {};
      return { status: gate.status, body: { error: gate.error }, headers };
    }
    try {
      const payment = await charge(body);
      const responseBody = { id: payment.id, amount: body.amount, currency: body.currency };
      const stored = store.complete(
        accountId, 'POST /payments', idempotencyKey, 201, responseBody, gate.token);
      // stored=false means our lease was taken over while charging.
      // The charge may have happened twice; that is exactly why leaseMs
      // must exceed real execution time and why the downstream charge
      // itself should accept an idempotency key. Surface it, don't hide it.
      return { status: 201, body: responseBody, replayed: false, leaseLost: !stored };
    } catch (err) {
      // A client error (e.g. declined card, 402) is a final answer:
      // store and replay it, or a retry could charge a card that was
      // already declined for this operation. A server error is not an
      // answer, so release the claim and let the client retry for real.
      if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
        const errorBody = { error: err.code || 'client_error' };
        const stored = store.complete(
          accountId, 'POST /payments', idempotencyKey, err.status, errorBody, gate.token);
        return { status: err.status, body: errorBody, replayed: false, leaseLost: !stored };
      }
      store.fail(accountId, 'POST /payments', idempotencyKey, gate.token);
      throw err;
    }
  };
}

module.exports = { IdempotencyStore, makeCreatePayment, fingerprint, canonical, validKey };
