import { NextResponse } from "next/server";
import { verifyGoogleSessionFromRequest } from "@/lib/firebase-admin";
import { createPat, listPats, type PatRole } from "@/lib/pat-auth";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const user = await verifyGoogleSessionFromRequest(req);
  if (!user) {
    return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  }
  try {
    const tokens = await listPats(user.uid);
    return NextResponse.json({ ok: true, tokens });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to list tokens." },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const user = await verifyGoogleSessionFromRequest(req);
  if (!user) {
    return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  }
  try {
    const body = (await req.json().catch(() => ({}))) as {
      name?: string;
      dbScope?: string;
      role?: PatRole;
      allowedTables?: string[];
      expiresInDays?: number | null;
      expiresAt?: string | null;
    };

    const name = (body.name ?? "").trim();
    const dbScope = (body.dbScope ?? "*").trim() || "*";
    const role = (body.role ?? "viewer") as PatRole;
    if (!name) {
      return NextResponse.json({ ok: false, error: "Token name is required." }, { status: 400 });
    }
    if (role !== "admin" && role !== "editor" && role !== "viewer") {
      return NextResponse.json(
        { ok: false, error: "Role must be admin, editor, or viewer." },
        { status: 400 }
      );
    }

    const { record, rawToken } = await createPat(user.uid, {
      name,
      dbScope,
      role,
      allowedTables: Array.isArray(body.allowedTables) ? body.allowedTables : undefined,
      expiresInDays:
        typeof body.expiresInDays === "number" && Number.isFinite(body.expiresInDays)
          ? body.expiresInDays
          : null,
      expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null,
    });

    return NextResponse.json({ ok: true, token: record, rawToken }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to create token." },
      { status: 400 }
    );
  }
}
