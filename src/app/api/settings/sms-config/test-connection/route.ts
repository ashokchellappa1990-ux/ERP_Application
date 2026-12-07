import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope, resolveScoped } from "@/lib/settings/settingScope";
import { getSmsConfig, resolveSmsApiKey, mergeSmsConfig, type SmsConfigData } from "@/lib/settings/smsConfig";
import { checkSmsConnection } from "@/lib/notifications/sms/sms.service";

// POST /api/settings/sms-config/test-connection — a side-effect-free
// credential check (no message sent), same contract as the WhatsApp
// version — separate from Send Test SMS by design.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, "settings.notifications", { req, entity: "Setting" });
  if (denied) return denied;

  const cfg = await getSmsConfig(user);
  const apiKey = resolveSmsApiKey(cfg);
  if (!apiKey) return NextResponse.json({ ok: false, message: "Set the Auth Token first." }, { status: 422 });
  if (!cfg.twilioAccountSid) return NextResponse.json({ ok: false, message: "Set the Account SID first." }, { status: 422 });

  const result = await checkSmsConnection(cfg, apiKey);

  const sc = await settingScope(user);
  const row = await resolveScoped((where) => prisma.smsConfiguration.findFirst({ where }), sc);
  if (row) {
    const detail = result.ok ? [result.senderNumber, result.verifiedName].filter(Boolean).join(" · ") : (result.message || null);
    const next: SmsConfigData = {
      ...mergeSmsConfig(row.config as unknown as Partial<SmsConfigData>),
      lastConnectionCheckAt: new Date().toISOString(), lastConnectionOk: result.ok, lastConnectionDetail: detail,
    };
    await prisma.smsConfiguration.update({ where: { id: row.id }, data: { config: next as unknown as Prisma.InputJsonValue } });
  }
  await writeAudit(prisma, user, {
    action: "settings.sms-config.test-connection", entity: "Setting", entityId: "sms-config",
    summary: `SMS connection test — ${result.ok ? "OK" : "failed"}: ${result.message}`,
    businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip,
  });
  return NextResponse.json({ ok: result.ok, message: result.message, senderNumber: result.senderNumber, verifiedName: result.verifiedName, errorCode: result.errorCode, testedAt: new Date().toISOString() });
}
