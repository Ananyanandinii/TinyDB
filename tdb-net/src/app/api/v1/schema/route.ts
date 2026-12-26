import { NextResponse } from "next/server";
import { isPatScopeAllowed, verifyPatFromRequest } from "@/lib/pat-auth";
import { buildSchemaInfoFrame } from "@/lib/tinydb-wire";
import {
  getOrOpenV1Session,
  sendOnV1Session,
  unauthorizedPatResponse,
} from "@/lib/v1-session";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const pat = await verifyPatFromRequest(req);
  if (!pat) {
    return unauthorizedPatResponse();
  }
  const url = new URL(req.url);
  const db = (url.searchParams.get("db") ?? "").trim();
  const sessionId = url.searchParams.get("sessionId")?.trim() || null;

  if (!db) {
    return NextResponse.json({ ok: false, error: "Query parameter 'db' is required." }, { status: 400 });
  }
  if (!isPatScopeAllowed(pat, db)) {
    return NextResponse.json(
      { ok: false, error: `Token scope '${pat.dbScope}' does not permit access to '${db}'.` },
      { status: 403 }
    );
  }

  try {
    const { session } = await getOrOpenV1Session(req, pat, db, sessionId);
    const { response } = await sendOnV1Session(session, buildSchemaInfoFrame());
    if (response.type === "ERROR") {
      return NextResponse.json(
        { ok: false, error: response.message, errorCode: response.errorCode },
        { status: 400 }
      );
    }
    if (response.type !== "SCHEMA_INFO") {
      return NextResponse.json(
        { ok: false, error: `Unexpected schema response: ${response.type}` },
        { status: 502 }
      );
    }
    return NextResponse.json({ ok: true, sessionId: session.id, schema: response.schema });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to inspect schema." },
      { status: 503 }
    );
  }
}
