import { env } from "cloudflare:workers";
import { NextResponse } from "next/server";
import { DB_SCHEMA_VERSION, ensureDb, getDbBinding } from "../../../db";
import { evaluateDeploymentSecurity } from "../../deployment-security";
import { requestIdFromRequest } from "../../audit-log";
import { APP_VERSION } from "../../app-version";

/**
 * Minimal readiness probe for a load balancer or container supervisor.
 * It intentionally exposes status and schema version only; deployment issue
 * details stay in the authenticated/configuration health endpoint.
 */
export async function GET(request: Request) {
  const requestId = requestIdFromRequest(request);
  const deployment = evaluateDeploymentSecurity(
    env as unknown as Record<string, unknown>,
    request.url,
  );
  let database: "ok" | "failed" = "failed";
  let schemaVersion: string | null = null;
  let databasePhase: "ensure" | "connect" | "schema" = "ensure";
  try {
    await ensureDb();
    databasePhase = "connect";
    const db = getDbBinding();
    await db.prepare("SELECT 1 AS ready").first<{ ready: number }>();
    databasePhase = "schema";
    const row = await db
      .prepare("SELECT value FROM app_meta WHERE key='schema_version'")
      .first<{ value: string }>();
    schemaVersion = row?.value ?? null;
    database = schemaVersion === DB_SCHEMA_VERSION ? "ok" : "failed";
    if (database === "failed") {
      console.error("health schema version mismatch", {
        requestId,
        expected: DB_SCHEMA_VERSION,
        actual: schemaVersion,
      });
    }
  } catch {
    database = "failed";
    // Keep the public probe minimal while making failures diagnosable in
    // server logs. Never log SQL, bindings, account identifiers, or data.
    console.error("health database check failed", { requestId, phase: databasePhase });
  }
  const ready = deployment.secure && database === "ok";
  return NextResponse.json(
    {
      status: ready ? "ok" : "unready",
      version: APP_VERSION,
      checks: {
        database,
        schema: schemaVersion === DB_SCHEMA_VERSION ? "ok" : "failed",
        configuration: deployment.secure ? "ok" : "failed",
      },
      requestId,
    },
    {
      status: ready ? 200 : 503,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Request-ID": requestId,
      },
    },
  );
}
