import { parseMergeMemoryRequest } from "@opspilot/contracts";
import { db } from "./db";
import { apiError, j, jsonBody } from "./http";
import { MEMORY_LIST_LIMIT, MemoryMergeError, mergeMemories } from "./memory-dedup";
import { searchIncidentMemories } from "./memory-retrieval";

/** Canonical memory list and manual merge. Called only behind the admin auth guard. */
export async function memoryRoutes(req: Request, path: string, method: string): Promise<Response | null> {
  if (path === "/api/memory" && method === "GET") {
    const q = new URL(req.url).searchParams.get("q")?.slice(0, 100) || "";
    const search = await searchIncidentMemories(db, q, { limit: MEMORY_LIST_LIMIT });
    return j(search.results);
  }

  if (path === "/api/memory/merge" && method === "POST") {
    const data = await jsonBody(req);
    const parsed = parseMergeMemoryRequest(data);
    if (!parsed) {
      return apiError("sourceMemoryId and targetMemoryId must be distinct UUIDs", "invalid_request");
    }
    try {
      const memory = await mergeMemories(db, parsed.sourceMemoryId, parsed.targetMemoryId);
      return j({ ok: true, memory });
    } catch (error) {
      if (error instanceof MemoryMergeError) {
        return apiError(error.message, error.code, error.status);
      }
      throw error;
    }
  }

  return null;
}
