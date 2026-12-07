import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";

// POST /api/push/unsubscribe — { endpoint } — self-service, same reasoning
// as subscribe: only deletes a row that belongs to the signed-in user, so
// there's nothing to gate beyond "are you signed in."
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });

  let body: { endpoint?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  if (!body.endpoint) return NextResponse.json({ ok: false, message: "Missing endpoint." }, { status: 422 });

  await prisma.pushSubscription.deleteMany({ where: { endpoint: body.endpoint, userId: user.id } });
  return NextResponse.json({ ok: true, message: "Push notifications disabled on this device." });
}
