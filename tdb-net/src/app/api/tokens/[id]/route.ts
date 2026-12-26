import { NextResponse } from "next/server";
import { verifyGoogleSessionFromRequest } from "@/lib/firebase-admin";
import { revokePat } from "@/lib/pat-auth";

export const runtime = "nodejs";

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await verifyGoogleSessionFromRequest(req);
  if (!user) {
    return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  }
  const { id } = await context.params;
  if (!id || !id.startsWith("pat_")) {
    return NextResponse.json({ ok: false, error: "Invalid token ID." }, { status: 400 });
  }
  try {
    const revoked = await revokePat(user.uid, id);
    if (!revoked) {
      return NextResponse.json({ ok: false, error: "Token not found." }, { status: 404 });
    }
    return NextResponse.json({ ok: true, revokedId: id });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to revoke token." },
      { status: 500 }
    );
  }
}
