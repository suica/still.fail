import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  Accounts,
  MONTHLY_LIMIT_SPENT_BASE_MS,
  SPENT_BACKOFF_MAX_MS,
  SPENT_FOR_MS,
  SPENT_STRIKE_DECAY_MS,
  isMonthlyLimitMessage,
  spentCooldownMs,
} from "../src/sessions/accounts.ts";
import type { Profile } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";
import { testClock } from "./hub-fakes.ts";

const ultraProfile = (id: string, name: string): Profile => ({
  id,
  name,
  runtime: "pi",
  runtimes: ["pi"],
  home: `homes/${id}`,
  access: { kind: "subscription", plan: "google-ai-ultra" },
  models: ["gemini-4-hydrogen"],
  named: ["gemini-4-hydrogen"],
  model: "gemini-4-hydrogen",
  disabledModels: [],
  backgroundOnMessage: true,
});

const MONTHLY_429 =
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key or wait for it to reset.";

test("isMonthlyLimitMessage and spentCooldownMs back off unsupported-quota limits while keeping ok-quota cooldown fixed", () => {
  assert.equal(isMonthlyLimitMessage(MONTHLY_429), true);
  assert.equal(isMonthlyLimitMessage("Monthly quota exceeded"), true);
  assert.equal(isMonthlyLimitMessage("Rate limit reached, try again later"), false);

  // Accounts with a working quota API keep the fixed SPENT_FOR_MS (cleared early by quota polls).
  assert.equal(spentCooldownMs(true, MONTHLY_429, 1), SPENT_FOR_MS);
  assert.equal(spentCooldownMs(true, MONTHLY_429, 4), SPENT_FOR_MS);

  // Unsupported-quota accounts back off exponentially from 1h (generic) or 6h (monthly), capped at 24h.
  assert.equal(spentCooldownMs(false, "rate limit reached", 1), SPENT_FOR_MS);
  assert.equal(spentCooldownMs(false, "rate limit reached", 2), 2 * SPENT_FOR_MS);
  assert.equal(spentCooldownMs(false, "rate limit reached", 3), 4 * SPENT_FOR_MS);
  assert.equal(spentCooldownMs(false, "rate limit reached", 6), SPENT_BACKOFF_MAX_MS);

  assert.equal(spentCooldownMs(false, MONTHLY_429, 1), MONTHLY_LIMIT_SPENT_BASE_MS);
  assert.equal(spentCooldownMs(false, MONTHLY_429, 2), 2 * MONTHLY_LIMIT_SPENT_BASE_MS);
  assert.equal(spentCooldownMs(false, MONTHLY_429, 3), SPENT_BACKOFF_MAX_MS);
  assert.equal(spentCooldownMs(false, MONTHLY_429, 5), SPENT_BACKOFF_MAX_MS);
});

test("profile_spent persists across station restarts and backs off monthly unsupported-quota limits until cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-profile-spent-"));
  const dbPath = join(dir, "stillfail.db");
  const time = testClock();
  const now = () => time.clock.currentTimeMillisUnsafe();
  const profiles: Profile[] = [
    ultraProfile("pi-1", "acct-1"),
    ultraProfile("pi-2", "acct-2"),
    ultraProfile("pi-3", "acct-3"),
  ];
  const config = () => ({ dataDir: dir, profiles, disabledRuntimes: [] as string[] } as any);
  const makePool = (store: Store, quotaFor?: (id: string) => any) => {
    const pool = new Accounts({ config, store, running: () => [], clock: time.clock });
    pool.setHealth((id) => ({
      check: { state: "ok", detail: "ok", models: ["gemini-4-hydrogen"], checkedAt: now() },
      quota: quotaFor ? quotaFor(id) : { state: "unsupported", windows: [], checkedAt: now() },
    }));
    return pool;
  };
  try {
    const store1 = Store.open(dbPath, null, time.clock);
    try {
      const pool1 = makePool(store1);
      store1.insertSession({
        key: "chat:s1",
        connect: "chat",
        scope: "thread",
        title: null,
        createdBy: "local",
        runtime: "pi",
        profile: "pi-1",
        profilePinned: false,
        profiles: null,
        model: "gemini-4-hydrogen",
        effort: null,
        fast: null,
        speed: null,
        tui: false,
        context: null,
        runtimeSessionId: null,
        workspace: dir,
        token: "tok-s1",
        createdAt: now(),
        lastActiveAt: now(),
        ws: null,
      });

      // pi-1 hits monthly allowance limit; session moves pi-1 -> pi-2.
      assert.deepEqual(pool1.spend("chat:s1", "pi-1", null, MONTHLY_429), ["acct-1", "acct-2"]);

      // Concurrent hit on pi-1 during its active cooldown does not inflate strikes.
      await time.adjust(2_000);
      pool1.spend("chat:s1", "pi-1", null, MONTHLY_429);
      const rows = store1.listProfileSpent();
      const row1 = rows.find((r) => r.account === "pi-1" && r.scope === "");
      assert.ok(row1, "pi-1 persisted in profile_spent");
      assert.equal(row1.strikes, 1, "concurrent hit during active cooldown stays at 1 strike");
      assert.equal(row1.untilAt - row1.spentAt, MONTHLY_LIMIT_SPENT_BASE_MS);

      // 1 hour later, pi-2 also hits its monthly limit -> moves to pi-3.
      await time.adjust(60 * 60_000);
      assert.deepEqual(pool1.spend("chat:s1", "pi-2", null, MONTHLY_429), ["acct-2", "acct-3"]);
    } finally {
      store1.close();
    }

    // Simulate station auto-update restart 30 minutes later: fresh Store + fresh Accounts must skip pi-1 and pi-2.
    await time.adjust(30 * 60_000);
    const store2 = Store.open(dbPath, null, time.clock);
    try {
      const pool2 = makePool(store2);
      assert.equal(pool2.pick(profiles, "gemini-4-hydrogen", true).id, "pi-3", "restarted station picks pi-3 directly");

      // Still skipped 5.5 hours after pi-1's hit (inside the 6h monthly cooldown).
      await time.adjust(4 * 60 * 60_000);
      assert.equal(pool2.pick(profiles, "gemini-4-hydrogen", true).id, "pi-3", "still skipped inside 6h monthly window");

      // After pi-1's 6h cooldown expires (while pi-2 is still within its 6h window), pi-1 is probeable;
      // hitting monthly 429 again backs off to 12h (strike 2) and switches directly to pi-3.
      await time.adjust(35 * 60_000);
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), true, "pi-1 eligible to probe after 6h");
      assert.equal(pool2.canRun("pi-2", "gemini-4-hydrogen"), false, "pi-2 still cooling down");
      store2.setSessionProfile("chat:s1", "pi-1", false, null);
      assert.deepEqual(pool2.spend("chat:s1", "pi-1", null, MONTHLY_429), ["acct-1", "acct-3"]);
      const after2 = store2.listProfileSpent().find((r) => r.account === "pi-1" && r.scope === "");
      assert.ok(after2);
      assert.equal(after2.strikes, 2, "second hit after cooldown bumps strikes to 2");
      assert.equal(after2.untilAt - after2.spentAt, 2 * MONTHLY_LIMIT_SPENT_BASE_MS, "strike 2 cools down for 12h");

      // Turn started before spentAt finishing during active cooldown must NOT clear pi-1's spent mark.
      store2.setSessionProfile("chat:s1", "pi-1", false, null);
      store2.startTurn("t-old", "chat:s1", "input");
      store2.db.prepare("UPDATE turns SET started_at = ? WHERE id = ?").run(after2.spentAt - 5_000, "t-old");
      store2.endTurn("t-old", "completed", null, "all_done", null);
      pool2.noteTurnSucceeded("chat:s1");
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), false, "in-flight pre-limit turn does not clear active cooldown");

      // After 12h + 1ms, a probe that succeeds clears persisted strikes so a later hit starts back at 6h.
      await time.adjust(after2.untilAt - now() + 1_000);
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), true);
      store2.startTurn("t-probe", "chat:s1", "input");
      store2.endTurn("t-probe", "completed", null, "all_done", null);
      pool2.noteTurnSucceeded("chat:s1");
      assert.equal(store2.listProfileSpent().find((r) => r.account === "pi-1"), undefined, "succeeding probe clears profile_spent row");

      // Re-hitting after reset starts back at strike 1 (6h).
      assert.deepEqual(pool2.spend("chat:s1", "pi-1", null, MONTHLY_429), ["acct-1", "acct-2"]);
      assert.equal(store2.listProfileSpent().find((r) => r.account === "pi-1")?.strikes, 1);

      // resetAllowance clears both memory and SQLite.
      pool2.resetAllowance("pi-1");
      assert.equal(pool2.canRun("pi-1", "gemini-4-hydrogen"), true);
      assert.equal(store2.listProfileSpent().find((r) => r.account === "pi-1"), undefined);

      // Past strike decay window, stale expired strikes reset cleanly to 1.
      pool2.spend("chat:s1", "pi-2", null, MONTHLY_429);
      const row2 = store2.listProfileSpent().find((r) => r.account === "pi-2")!;
      await time.adjust(row2.untilAt - now() + SPENT_STRIKE_DECAY_MS + 1_000);
      assert.equal(pool2.canRun("pi-2", "gemini-4-hydrogen"), true);
      assert.equal(store2.listProfileSpent().find((r) => r.account === "pi-2"), undefined, "expired row past decay is pruned");
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
