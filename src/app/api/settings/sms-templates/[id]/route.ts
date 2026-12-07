import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

const PERM = "settings.notification-templates";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;
  const row = await prisma.smsTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!row) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });
  return NextResponse.json({ ok: true, row });
}

// PUT /api/settings/sms-templates/[id] — edit content/metadata, or manually
// record Approval Status/Rejection Reason (self-attested — there's no live
// provider API to sync from for SMS/DLT, see smsConfig.ts's doc comment).
// Editing bodyText/variablesJson bumps version and resets approvalStatus to
// "Draft" — content changes always need re-approval (and, for SMS, almost
// certainly re-registration with the DLT platform), so a stale "Approved"
// status is never silently kept.
export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "SmsTemplate", entityId: Number(params.id) });
  if (denied) return denied;

  const cur = await prisma.smsTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!cur) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }

  const contentChanged = (typeof body.bodyText === "string" && body.bodyText !== cur.bodyText) || (body.variablesJson !== undefined && JSON.stringify(body.variablesJson) !== JSON.stringify(cur.variablesJson));

  const row = await prisma.smsTemplate.update({
    where: { id: cur.id },
    data: {
      name: typeof body.name === "string" ? body.name : undefined,
      language: typeof body.language === "string" ? body.language : undefined,
      bodyText: typeof body.bodyText === "string" ? body.bodyText : undefined,
      variablesJson: body.variablesJson !== undefined ? (body.variablesJson as object) : undefined,
      active: typeof body.active === "boolean" ? body.active : undefined,
      dltTemplateId: typeof body.dltTemplateId === "string" ? body.dltTemplateId.trim() : undefined,
      senderId: typeof body.senderId === "string" ? body.senderId.trim() : undefined,
      approvalStatus: typeof body.approvalStatus === "string" ? body.approvalStatus : (contentChanged ? "Draft" : undefined),
      rejectionReason: typeof body.rejectionReason === "string" ? body.rejectionReason : undefined,
      version: contentChanged ? { increment: 1 } : undefined,
      updatedBy: user.id,
    },
  });
  const sc = await settingScope(user);
  await writeAudit(prisma, user, { action: "sms_template.update", entity: "SmsTemplate", entityId: row.id, summary: `Updated SMS template "${row.name}"${contentChanged ? ` — version ${row.version}` : ""}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template saved.", row });
}
