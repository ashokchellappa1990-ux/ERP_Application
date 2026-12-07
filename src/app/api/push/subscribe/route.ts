import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";

// POST /api/push/subscribe — { endpoint, keys: { p256dh, auth } }, the raw
// shape of the browser's PushSubscription.toJSON(). Self-service — no
// requirePermission check, because registering YOUR OWN browser for push
// isn't a feature-visibility gate the way the rest of Settings is; it only
// needs to know whose tenant/user to attach the row to, from the session
// (same reasoning as logout-style routes). Upserts by `endpoint` (globally
// unique) so re-subscribing the same browser/device is a no-op update, not
// a duplicate row.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });

  let body: { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  const endpoint = body.endpoint?.trim();
  const p256dh = body.keys?.p256dh?.trim();
  const authKey = body.keys?.auth?.trim();
  if (!endpoint || !p256dh || !authKey) return NextResponse.json({ ok: false, message: "Invalid push subscription." }, { status: 422 });

  const userAgent = req.headers.get("user-agent")?.slice(0, 300) ?? undefined;
  await prisma.pushSubscription.upsert({
    where: { endpoint },
    create: { tenantId: user.tenantId, userId: user.id, endpoint, p256dh, authKey, userAgent, enabled: true },
    update: { userId: user.id, tenantId: user.tenantId, p256dh, authKey, userAgent, enabled: true },
  });
  return NextResponse.json({ ok: true, message: "Push notifications enabled on this device." });
}
