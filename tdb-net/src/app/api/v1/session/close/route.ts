import { NextResponse } from "next/server";
import { verifyPatFromRequest } from "@/lib/pat-auth";
import { checkpointSessionById, getSession } from "@/lib/session-pool";
import { closeV1Session, unauthorizedPatResponse } from "@/lib/v1-session";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const pat = await verifyPatFromRequest(req);
  if (!pat) {
    return unauthorizedPatResponse();
  }
  const body = (await req.json().catch(() => ({}))) as { sessionId?: string };
  const sessionId = (body.sessionId ?? "").trim();
  if (!sessionId) {
    return NextResponse.json({ ok: false, error: "Field 'sessionId' is required." }, { status: 400 });
  }

  const existing = getSession(sessionId);
  if (!existing) {
    return NextResponse.json({ ok: true, closed: false });
  }
  if (existing.uid && existing.uid !== pat.uid) {
    return NextResponse.json(
      { ok: false, error: "Session does not belong to this token owner." },
      { status: 403 }
    );
  }

  await checkpointSessionById(sessionId).catch(() => {});
  closeV1Session(sessionId);
  return NextResponse.json({ ok: true, closed: true });
}
