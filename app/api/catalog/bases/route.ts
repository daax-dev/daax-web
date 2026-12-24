/**
 * API Route: /api/catalog/bases
 *
 * List all base images in the catalog.
 * Fetches from the provenance server, falls back to local data when it cannot
 * supply the list. `source` says which was used.
 */

import { NextResponse } from "next/server";
import { loadBases } from "@/lib/catalog-bases";
import type { ListBasesResponse } from "@/types/catalog";

export async function GET() {
  try {
    const { bases, source } = await loadBases();
    const lastSynced =
      bases.length > 0 ? bases[0].lastSyncedAt : new Date().toISOString();

    const response: ListBasesResponse = {
      bases,
      total: bases.length,
      source,
      lastSynced,
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error("[API] Error fetching bases:", error);
    return NextResponse.json(
      { error: "Failed to fetch base images" },
      { status: 500 },
    );
  }
}
