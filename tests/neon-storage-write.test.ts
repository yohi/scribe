import assert from "node:assert/strict";
import { test } from "node:test";
import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { NeonObjectStorage } from "../src/phase1/neon-storage.ts";

const key = "snapshots/s1/bundle.zip";
const original = new Uint8Array([1, 2, 3]);
const replacement = new Uint8Array([4, 5, 6]);

function mockClient(send: (command: PutObjectCommand) => Promise<object>): Pick<S3Client, "send"> {
  return { send } as unknown as Pick<S3Client, "send">;
}

function conditionalStore() {
  const objects = new Map<string, Uint8Array>();
  const commands: PutObjectCommand[] = [];
  const client = mockClient(async (command) => {
    assert.ok(command instanceof PutObjectCommand);
    commands.push(command);
    const { Key, Body, IfNoneMatch } = command.input;
    assert.ok(Key);
    assert.ok(Body instanceof Uint8Array);
    if (IfNoneMatch === "*" && objects.has(Key)) {
      throw Object.assign(new Error("PreconditionFailed"), { $metadata: { httpStatusCode: 412 } });
    }
    objects.set(Key, new Uint8Array(Body));
    return {};
  });
  return { client, objects, commands };
}

test("object creation is conditional and rejects both identical and different duplicate content", async () => {
  const { client, objects, commands } = conditionalStore();
  const storage = new NeonObjectStorage(client, "private-scribe");
  await storage.put(key, original, "application/zip");
  assert.equal(commands[0].input.IfNoneMatch, "*");
  await assert.rejects(storage.put(key, original, "application/zip"), /PreconditionFailed/);
  await assert.rejects(storage.put(key, replacement, "application/zip"), /PreconditionFailed/);
  assert.deepEqual(objects.get(key), original);
  assert.equal(commands.length, 3);
  assert.ok(commands.every((command) => command.input.IfNoneMatch === "*"));
});

test("independent storage adapters competing for one key cannot both create it", async () => {
  const { client, objects, commands } = conditionalStore();
  const a = new NeonObjectStorage(client, "private-scribe");
  const b = new NeonObjectStorage(client, "private-scribe");
  const results = await Promise.allSettled([
    a.put(key, original, "application/zip"),
    b.put(key, replacement, "application/zip"),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.deepEqual(objects.get(key), results[0].status === "fulfilled" ? original : replacement);
  assert.equal(commands.length, 2);
  assert.ok(commands.every((command) => command.input.IfNoneMatch === "*"));
});

test("conditional conflicts, unsupported conditions and uncertain writes propagate without fallback", async () => {
  for (const status of [409, 412, 400, 501, undefined]) {
    const error = Object.assign(new Error("conditional write failed"), {
      $metadata: { httpStatusCode: status },
    });
    const commands: PutObjectCommand[] = [];
    const storage = new NeonObjectStorage(mockClient(async (command) => {
      assert.ok(command instanceof PutObjectCommand);
      commands.push(command);
      throw error;
    }), "private-scribe");
    await assert.rejects(storage.put(key, original, "application/zip"), (actual) => actual === error);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].input.IfNoneMatch, "*");
  }
});
