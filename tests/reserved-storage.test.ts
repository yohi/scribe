import assert from "node:assert/strict";
import { test } from "node:test";
import { ReservedObjectStorage, RESERVED_OBJECT_PREFIX } from "../src/phase1/reserved-storage.ts";
import type { SqlExecutor } from "../src/phase1/postgres-adapters.ts";

const key = `${RESERVED_OBJECT_PREFIX}test.zip`;
const a = new Uint8Array([1, 2, 3]);
const b = new Uint8Array([4, 5, 6]);

function harness() {
  const receipts = new Map<string, { reservation_id: string; sha256: string; committed_at: Date | null }>();
  const objects = new Map<string, Uint8Array>();
  let puts = 0;
  let failPut = false;
  let failClaim = false;
  let failCommit = false;
  let failBudget = false;
  const db: SqlExecutor = {
    query: async (sql, values = []) => {
      const [, objectKey, reservation, digest] = values as string[];
      const old = receipts.get(objectKey);
      if (sql.startsWith("INSERT")) {
        if (old) return { rows: [] };
        receipts.set(objectKey, { reservation_id: reservation, sha256: digest, committed_at: null });
        if (failClaim) throw new Error("ambiguous claim");
        return { rows: [{ reservation_id: reservation }] };
      }
      if (sql.startsWith("UPDATE")) {
        if (failCommit) throw new Error("commit unavailable");
        if (!old || old.reservation_id !== reservation || old.sha256 !== digest || old.committed_at) return { rows: [] };
        old.committed_at = new Date();
        return { rows: [{ reservation_id: reservation }] };
      }
      assert.match(sql, /^SELECT/);
      return { rows: old ? [old] : [] };
    },
  };
  const make = () => new ReservedObjectStorage(db, {
    put: async (k, bytes) => {
      puts++;
      // Deliberately unsafe storage: unconditional overwrite, as in the observed race.
      objects.set(k, new Uint8Array(bytes));
      if (failPut) throw new Error("ambiguous put");
    },
    get: async (k) => objects.get(k) ?? null,
  }, "scribe-phase1", async () => { if (failBudget) throw new Error("budget exhausted"); });
  return { make, objects, receipts, puts: () => puts,
    failPut: () => { failPut = true; }, failClaim: () => { failClaim = true; },
    failCommit: () => { failCommit = true; }, failBudget: () => { failBudget = true; } };
}

test("persistent reservation prevents same-key concurrent and sequential writes even on unsafe storage", async () => {
  const h = harness();
  const results = await Promise.allSettled([h.make().put(key, a, "application/zip"), h.make().put(key, b, "application/zip")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(h.puts(), 1);
  const winner = results[0].status === "fulfilled" ? a : b;
  assert.deepEqual(await h.make().get(key), winner);
  await assert.rejects(h.make().put(key, winner, "application/zip"), /reservation denied/);
  assert.equal(h.puts(), 1);
});

test("ambiguous reservation or PUT and failed publication never reissue or expose an uncommitted object", async () => {
  for (const kind of ["failClaim", "failPut", "failCommit"] as const) {
    const h = harness();
    h[kind]();
    await assert.rejects(h.make().put(key, a, "application/zip"));
    const puts = h.puts();
    await assert.rejects(h.make().put(key, b, "application/zip"), /reservation denied/);
    await assert.rejects(h.make().get(key), /not confirmed/);
    assert.equal(h.puts(), puts);
  }
});

test("preexisting unregistered object is not overwritten or published", async () => {
  const h = harness();
  h.objects.set(key, a);
  assert.equal(await h.make().get(key), null);
  await assert.rejects(h.make().put(key, b, "application/zip"), /already exists/);
  assert.equal(h.puts(), 0);
  assert.deepEqual(h.objects.get(key), a);
  await assert.rejects(h.make().get(key), /not confirmed/);
});

test("committed object integrity is checked against DB receipt on each read", async () => {
  const h = harness();
  await h.make().put(key, a, "application/zip");
  h.objects.set(key, b);
  await assert.rejects(h.make().get(key), /verification failed/);
});

test("budget failure and old namespace fail closed before storage", async () => {
  const h = harness();
  await assert.rejects(h.make().put("probes/phase1/fixture-bundle.zip", a, "application/zip"), /namespace/);
  h.failBudget();
  await assert.rejects(h.make().put(key, a, "application/zip"), /budget/);
  assert.equal(h.receipts.size, 0);
  assert.equal(h.puts(), 0);
});
