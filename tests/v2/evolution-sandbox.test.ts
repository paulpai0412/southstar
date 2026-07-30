import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { initializeSouthstarSchema } from "../../src/v2/db/init.ts";
import { openSouthstarDb, type SouthstarDb } from "../../src/v2/db/postgres.ts";
import { createLearningNode } from "../../src/v2/evolution/learning-graph.ts";
import { createSandboxExperiment, recordSandboxTrial, evaluateSandboxExperiment } from "../../src/v2/evolution/sandbox.ts";

test("sandbox experiment passes when candidate is no worse than baseline and fixes targeted replay", async () => {
  await withDb(async (db) => {
    await seedDelta(db, "delta-sandbox-pass");
    const experiment = await createSandboxExperiment(db, {
      deltaProposalId: "delta-sandbox-pass",
      baselineAssetRefs: ["prompt@v1"],
      candidateAssetRefs: ["prompt@v2-candidate"],
      regressionSuiteRefs: ["software-core-regression"],
      replayRunRefs: ["run-failed-1"],
      maxCostRegressionPercent: 10,
      maxDurationRegressionPercent: 15,
    });

    await recordSandboxTrial(db, {
      experimentId: experiment.experimentId,
      variant: "baseline",
      caseRef: "run-failed-1",
      status: "failed",
      targetedReplayFixed: false,
      metrics: { durationMs: 1000, costMicrosUsd: 1000, repairCount: 1, tokens: 1000, toolCalls: 4 },
    });
    await recordSandboxTrial(db, {
      experimentId: experiment.experimentId,
      variant: "candidate",
      caseRef: "run-failed-1",
      status: "passed",
      targetedReplayFixed: true,
      metrics: { durationMs: 1050, costMicrosUsd: 1050, repairCount: 0, tokens: 1000, toolCalls: 4 },
    });

    const decision = await evaluateSandboxExperiment(db, experiment.experimentId);
    assert.equal(decision.decision, "passed");
    assert.equal(decision.reasons.includes("candidate pass rate is at least baseline"), true);

    const resource = await db.one<{ status: string; payload_json: { decision: string } }>(
      "select status, payload_json from southstar.runtime_resources where resource_key = $1",
      [experiment.experimentId],
    );
    assert.equal(resource.status, "passed");
    assert.equal(resource.payload_json.decision, "passed");

    const edge = await db.one<{ edge_type: string }>(
      "select edge_type from southstar.learning_edges where from_node_id = $1 and to_node_id = $2",
      ["delta-sandbox-pass", experiment.experimentId],
    );
    assert.equal(edge.edge_type, "TESTED");
  });
});

test("sandbox experiment fails when candidate introduces cost regression or fails targeted replay", async () => {
  await withDb(async (db) => {
    await seedDelta(db, "delta-sandbox-fail");
    const experiment = await createSandboxExperiment(db, {
      deltaProposalId: "delta-sandbox-fail",
      baselineAssetRefs: ["skill@v1"],
      candidateAssetRefs: ["skill@v2-candidate"],
      regressionSuiteRefs: ["software-core-regression"],
      replayRunRefs: ["run-failed-2"],
      maxCostRegressionPercent: 10,
      maxDurationRegressionPercent: 15,
    });
    await recordSandboxTrial(db, {
      experimentId: experiment.experimentId,
      variant: "baseline",
      caseRef: "run-failed-2",
      status: "passed",
      targetedReplayFixed: true,
      metrics: { durationMs: 1000, costMicrosUsd: 1000, repairCount: 0, tokens: 1000, toolCalls: 4 },
    });
    await recordSandboxTrial(db, {
      experimentId: experiment.experimentId,
      variant: "candidate",
      caseRef: "run-failed-2",
      status: "passed",
      targetedReplayFixed: false,
      metrics: { durationMs: 1100, costMicrosUsd: 1400, repairCount: 0, tokens: 1200, toolCalls: 5 },
    });

    const decision = await evaluateSandboxExperiment(db, experiment.experimentId);
    assert.equal(decision.decision, "failed");
    assert.equal(decision.reasons.some((reason) => /targeted replay failure was not fixed/.test(reason)), true);
    assert.equal(decision.reasons.some((reason) => /cost regression/.test(reason)), true);
  });
});

test("sandbox records no dedicated sandbox_experiments table", async () => {
  await withDb(async (db) => {
    await seedDelta(db, "delta-sandbox-table-check");
    await createSandboxExperiment(db, {
      deltaProposalId: "delta-sandbox-table-check",
      baselineAssetRefs: [],
      candidateAssetRefs: [],
      regressionSuiteRefs: ["software-core-regression"],
      replayRunRefs: [],
      maxCostRegressionPercent: 10,
      maxDurationRegressionPercent: 15,
    });
    const tables = await db.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'southstar' and table_name = 'sandbox_experiments'",
    );
    assert.deepEqual(tables.rows, []);
  });
});

async function seedDelta(db: SouthstarDb, deltaId: string): Promise<void> {
  await db.query(
    `insert into southstar.runtime_resources (
      id, resource_type, resource_key, scope, status, title, payload_json, summary_json, metrics_json, created_at, updated_at
    ) values ($1, 'delta_proposal', $1, 'evolution', 'validated', $1, $2::jsonb, '{}'::jsonb, '{}'::jsonb, now(), now())`,
    [deltaId, JSON.stringify({ id: deltaId, deltaKind: "prompt_delta", status: "validated" })],
  );
  await createLearningNode(db, {
    id: deltaId,
    nodeType: "delta_proposal",
    scope: "evolution",
    status: "validated",
    payload: { id: deltaId, deltaKind: "prompt_delta", status: "validated" },
    summaryText: deltaId,
  });
}

async function withDb(run: (db: SouthstarDb) => Promise<void>): Promise<void> {
  const fixture = await createTestDatabase();
  try {
    await initializeSouthstarSchema(fixture.databaseUrl);
    const db = await openSouthstarDb(fixture.databaseUrl);
    try {
      await run(db);
    } finally {
      await db.close();
    }
  } finally {
    await fixture.drop();
  }
}

async function createTestDatabase(): Promise<{ databaseUrl: string; drop(): Promise<void> }> {
  const adminUrl = process.env.SOUTHSTAR_TEST_ADMIN_DATABASE_URL;
  if (!adminUrl) throw new Error("SOUTHSTAR_TEST_ADMIN_DATABASE_URL is required for Postgres-backed tests");
  const databaseName = `southstar_test_${randomUUID().replace(/-/g, "_")}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${quoteIdent(databaseName)}`);
  await admin.end();
  return {
    databaseUrl: replaceDatabase(adminUrl, databaseName),
    async drop() {
      const cleanup = new Client({ connectionString: adminUrl });
      await cleanup.connect();
      await cleanup.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [databaseName]);
      await cleanup.query(`drop database if exists ${quoteIdent(databaseName)}`);
      await cleanup.end();
    },
  };
}

function replaceDatabase(adminUrl: string, db: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${db}`;
  return url.toString();
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}
