import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeRestoreSnapshots,
  restoreSnapshotUrl,
} from "../app/data-center-restore-state.ts";

test("restore snapshot endpoint stays scoped to the data restore API", () => {
  assert.equal(restoreSnapshotUrl, "/api/data/restore");
});

test("restore snapshots discard malformed server rows", () => {
  assert.deepEqual(
    normalizeRestoreSnapshots([
      { id: "ok", createdAt: "2026-01-01", checksum: "abc", totalBytes: 12, chunkCount: 1 },
      { id: "bad", createdAt: "2026-01-01", checksum: "abc", totalBytes: -1, chunkCount: 1 },
      null,
    ]),
    [{ id: "ok", createdAt: "2026-01-01", checksum: "abc", totalBytes: 12, chunkCount: 1 }],
  );
});
