/**
 * /api/workers/[id] — worker detail (id or slug), update, delete.
 *
 * GET: requireRole("workers:manage") (admin-only until workers are owned). PATCH/DELETE: requireRole("workers:manage").
 */

import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth";
import {
  dbUnavailable,
  jsonError,
  readJson,
  serverError,
} from "@/lib/workers/http";
import { placementError } from "@/lib/workers/placement";
import { getWorkerSummary } from "@/lib/workers/service";
import {
  deleteWorkerIfIdle,
  getWorker,
  latestBrief,
  listGoals,
  updateWorker,
} from "@/lib/workers/store";
import { checkRunPolicy, parseWorkerPatch } from "@/lib/workers/validation";

type Ctx = { params: Promise<{ id: string }> };
const ROUTE = "/api/workers/[id]";

export async function GET(_request: Request, { params }: Ctx) {
  // Admin-only reads until workers carry an owner (instructions, run
  // events and other users' asks are not tenant-scoped yet).
  const auth = await requireRole("workers:manage", { route: ROUTE });
  if (!auth.authorized) return auth.response;
  const unavailable = dbUnavailable();
  if (unavailable) return unavailable;
  const { id } = await params;
  try {
    const worker = await getWorkerSummary(id);
    if (!worker) return jsonError(404, "Worker not found");
    const [goals, brief] = await Promise.all([
      listGoals(worker.id),
      latestBrief(worker.id),
    ]);
    return NextResponse.json({ worker, goals, brief });
  } catch (err) {
    return serverError("load worker", err);
  }
}

export async function PATCH(request: Request, { params }: Ctx) {
  const auth = await requireRole("workers:manage", { route: ROUTE });
  if (!auth.authorized) return auth.response;
  const unavailable = dbUnavailable();
  if (unavailable) return unavailable;
  const { id } = await params;

  const parsed = parseWorkerPatch(await readJson(request));
  if (!parsed.ok) return jsonError(400, parsed.error);
  try {
    const current = await getWorker(id);
    if (!current) return jsonError(404, "Worker not found");
    const merged = { ...current, ...parsed.value };
    const policyError = checkRunPolicy(merged);
    if (policyError) return jsonError(400, policyError);
    // The saved choice is checked only when it is changed or the worker is
    // enabled, so a worker saved earlier can still be edited or disabled.
    const refused = placementError(
      parsed.value.enabled === true ? merged : parsed.value,
    );
    if (refused) return jsonError(400, refused);
    // Re-enabling clears the auto-pause reason.
    const patch =
      parsed.value.enabled === true
        ? { ...parsed.value, pausedReason: null }
        : parsed.value;
    const worker = await updateWorker(current.id, patch);
    return NextResponse.json({ worker });
  } catch (err) {
    return serverError("update worker", err);
  }
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const auth = await requireRole("workers:manage", { route: ROUTE });
  if (!auth.authorized) return auth.response;
  const unavailable = dbUnavailable();
  if (unavailable) return unavailable;
  const { id } = await params;
  try {
    const worker = await getWorker(id);
    if (!worker) return jsonError(404, "Worker not found");
    // Deleting would cascade away the run and its cancel handle while the
    // agent keeps executing: cancel first, then delete. Atomic with enqueue.
    const outcome = await deleteWorkerIfIdle(worker.id);
    if (outcome === "active") {
      return jsonError(409, "Worker has a run in progress; cancel it first");
    }
    if (outcome === "missing") return jsonError(404, "Worker not found");
    return NextResponse.json({ deleted: true });
  } catch (err) {
    return serverError("delete worker", err);
  }
}
