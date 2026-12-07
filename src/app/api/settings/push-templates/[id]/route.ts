import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

const PERM = "settings.push-templates";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;
  const row = await prisma.pushTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!row) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });
  return NextResponse.json({ ok: true, row });
}

// PUT /api/settings/push-templates/[id] — edit content/metadata, or
// manually record Approval Status/Rejection Reason (self-attested — push
// templates have no external provider approval process). Editing
// title/bodyText/variablesJson bumps version and resets approvalStatus to
// "Draft" — a stale "Approved" status is never silently kept.
export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "PushTemplate", entityId: Number(params.id) });
  if (denied) return denied;

  const cur = await prisma.pushTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!cur) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }

  const contentChanged = (typeof body.title === "string" && body.title !== cur.title)
    || (typeof body.bodyText === "string" && body.bodyText !== cur.bodyText)
    || (body.variablesJson !== undefined && JSON.stringify(body.variablesJson) !== JSON.stringify(cur.variablesJson));

  const row = await prisma.pushTemplate.update({
    where: { id: cur.id },
    data: {
      name: typeof body.name === "string" ? body.name : undefined,
      language: typeof body.language === "string" ? body.language : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
      bodyText: typeof body.bodyText === "string" ? body.bodyText : undefined,
      variablesJson: body.variablesJson !== undefined ? (body.variablesJson as object) : undefined,
      active: typeof body.active === "boolean" ? body.active : undefined,
      approvalStatus: typeof body.approvalStatus === "string" ? body.approvalStatus : (contentChanged ? "Draft" : undefined),
      rejectionReason: typeof body.rejectionReason === "string" ? body.rejectionReason : undefined,
      version: contentChanged ? { increment: 1 } : undefined,
      updatedBy: user.id,
    },
  });
  const sc = await settingScope(user);
  await writeAudit(prisma, user, { action: "push_template.update", entity: "PushTemplate", entityId: row.id, summary: `Updated Push template "${row.name}"${contentChanged ? ` — version ${row.version}` : ""}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template saved.", row });
}
