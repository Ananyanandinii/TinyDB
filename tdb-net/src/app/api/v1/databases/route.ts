import { NextResponse } from "next/server";
import { listUserCloudAndLocalDbs } from "@/lib/cloud-storage";
import { isPatScopeAllowed, verifyPatFromRequest } from "@/lib/pat-auth";
import { unauthorizedPatResponse } from "@/lib/v1-session";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const pat = await verifyPatFromRequest(req);
  if (!pat) {
    return unauthorizedPatResponse();
  }
  try {
    const { files } = await listUserCloudAndLocalDbs(pat.uid);
    const visible = files
      .filter((f) => isPatScopeAllowed(pat, f.name))
      .map((f) => ({
        name: f.name,
        sizeBytes: f.sizeBytes,
        lastModifiedMs: f.lastModifiedMs,
      }));
    return NextResponse.json({ ok: true, databases: visible });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to list databases." },
      { status: 500 }
    );
  }
}
