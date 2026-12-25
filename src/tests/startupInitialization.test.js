import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, "../..");

test("cold startup connects to MongoDB before importing app/models and initializes CheckoutLock and Payment", () => {
  const script = `
    import assert from "node:assert/strict";
    import mongoose from "mongoose";
    import { startServer } from "./src/server.js";

    const events = [];
    const createdCollections = [];
    const indexedCollections = [];

    assert.equal(mongoose.get("bufferCommands"), false);
    assert.deepEqual(Object.keys(mongoose.models), []);

    function makeMockCollection(name) {
      return {
        collectionName: name,
        async createIndex() {
          indexedCollections.push(name);
          return "mock_index";
        },
        async createIndexes(specs) {
          indexedCollections.push(name);
          return specs.map((_, i) => \`mock_index_\${i}\`);
        },
        listIndexes() {
          return {
            async toArray() {
              return [];
            },
          };
        },
        async dropIndex() {
          return {};
        },
        async dropIndexes() {
          return {};
        },
      };
    }

    const collections = new Map();
    const mockDb = {
      async createCollection(name) {
        createdCollections.push(name);
        if (!collections.has(name)) {
          collections.set(name, makeMockCollection(name));
        }
        return collections.get(name);
      },
      collection(name) {
        if (!collections.has(name)) {
          collections.set(name, makeMockCollection(name));
        }
        return collections.get(name);
      },
      listCollections() {
        return {
          async toArray() {
            return Array.from(collections.keys()).map((name) => ({ name }));
          },
        };
      },
    };

    const result = await startServer({
      validateCallbackConfig: () => {
        events.push("validateCallbackConfig");
      },
      isPreviewMode: () => false,
      connect: async () => {
        events.push("connect:start");
        assert.deepEqual(Object.keys(mongoose.models), []);
        mongoose.connection.db = mockDb;
        mongoose.connection.readyState = 1;
        events.push("connect:done");
        return true;
      },
      startCleanupWorker: () => {
        events.push("cleanupWorker");
      },
      listen: async (app, port, host) => {
        events.push("listen");
        assert.equal(typeof app, "function");
        assert.ok(mongoose.models.CheckoutLock);
        assert.ok(mongoose.models.Payment);
        return { port, host };
      },
    });

    assert.equal(result.host, "0.0.0.0");
    assert.deepEqual(events, [
      "validateCallbackConfig",
      "connect:start",
      "connect:done",
      "cleanupWorker",
      "listen",
    ]);

    const { CheckoutLock } = mongoose.models;
    const { Payment } = mongoose.models;

    assert.ok(createdCollections.includes(CheckoutLock.collection.name));
    assert.ok(createdCollections.includes(Payment.collection.name));
    assert.ok(indexedCollections.includes(CheckoutLock.collection.name));
    assert.ok(indexedCollections.includes(Payment.collection.name));

    await CheckoutLock.init();
    await Payment.init();

    const { ensureCheckoutLockIndexes } = await import("./src/services/checkoutLockService.js");
    const { ensurePaymentIndexes } = await import("./src/controllers/paymentController.js");

    await ensureCheckoutLockIndexes();
    await ensurePaymentIndexes();

    console.log(JSON.stringify({ ok: true, createdCount: createdCollections.length }));
  `;

  const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
    cwd: backendRoot,
    input: script,
    encoding: "utf8",
    timeout: 20000,
    env: {
      ...process.env,
      NODE_ENV: "test",
    },
  });

  assert.equal(
    child.status,
    0,
    `Expected cold startup subprocess to succeed.\nSTDOUT:\n${child.stdout}\nSTDERR:\n${child.stderr}`
  );

  assert.doesNotMatch(
    child.stderr,
    /createCollection/i,
    `Unexpected createCollection error in stderr:\n${child.stderr}`
  );

  const lines = child.stdout.trim().split(/\r?\n/);
  const summary = JSON.parse(lines[lines.length - 1]);
  assert.equal(summary.ok, true);
  assert.ok(summary.createdCount >= 2);
});

test("server.js avoids static app/model imports and db.js keeps bufferCommands disabled", () => {
  const serverSource = fs.readFileSync(
    path.join(backendRoot, "src/server.js"),
    "utf8"
  );
  const dbSource = fs.readFileSync(
    path.join(backendRoot, "src/config/db.js"),
    "utf8"
  );
  const checkoutLockServiceSource = fs.readFileSync(
    path.join(backendRoot, "src/services/checkoutLockService.js"),
    "utf8"
  );
  const paymentControllerSource = fs.readFileSync(
    path.join(backendRoot, "src/controllers/paymentController.js"),
    "utf8"
  );

  assert.doesNotMatch(
    serverSource,
    /^import\s+.*from\s+["']\.\/app\.js["']/m
  );
  assert.doesNotMatch(
    serverSource,
    /^import\s+.*from\s+["']\.\/services\/vehicleImageCleanupService\.js["']/m
  );
  assert.doesNotMatch(
    serverSource,
    /^import\s+.*from\s+["']\.\/models\//m
  );

  assert.match(dbSource, /mongoose\.set\(\s*["']bufferCommands["']\s*,\s*false\s*\)/);

  // Confirm we did not rely on deleting Mongoose private $init state.
  assert.doesNotMatch(checkoutLockServiceSource, /delete\s+.*\$init/);
  assert.doesNotMatch(paymentControllerSource, /delete\s+.*\$init/);
  assert.doesNotMatch(serverSource, /delete\s+.*\$init/);
});
