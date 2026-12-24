/**
 * The catalog's base images: from the provenance server when it can supply
 * them, otherwise from the local catalog. The result says which (#546).
 */
import { getAllBases } from "@/lib/catalog";
import { provenanceClient, ProvenanceError } from "@/lib/provenance-client";
import type { BaseImage, CatalogSource } from "@/types/catalog";

export async function loadBases(): Promise<{
  bases: BaseImage[];
  source: CatalogSource;
}> {
  let reason = "the health check failed";
  try {
    // A passing health check is not enough: any service can answer /health.
    if (await provenanceClient.isAvailable())
      return {
        bases: await provenanceClient.getBasesForUI(),
        source: "provenance",
      };
  } catch (error) {
    // Only our own messages: others can quote the server's address or answer.
    reason =
      error instanceof ProvenanceError ? error.message : "unexpected error";
  }
  console.warn(`[Catalog] Using the local catalog, not provenance: ${reason}`);
  return { bases: await getAllBases(), source: "local" };
}
