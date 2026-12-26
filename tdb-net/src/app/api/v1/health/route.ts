import { NextResponse } from "next/server";
import { verifyPatFromRequest } from "@/lib/pat-auth";
import { runOneShot } from "@/lib/session-pool";
import { buildPingFrame } from "@/lib/tinydb-wire";
import { resolveV1Target, unauthorizedPatResponse } from "@/lib/v1-session";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const pat = await verifyPatFromRequest(req);
  if (!pat) {
    return unauthorizedPatResponse();
  }
  try {
    const target = resolveV1Target(req);
    const { response } = await runOneShot(target, buildPingFrame());
    if (response.type !== "PONG") {
      return NextResponse.json(
        { ok: false, error: `Unexpected server ping response: ${response.type}` },
        { status: 502 }
      );
    }
    return NextResponse.json({
      ok: true,
      uid: pat.uid,
      dbScope: pat.dbScope,
      role: pat.role,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "TinyDB server unreachable." },
      { status: 503 }
    );
  }
}
