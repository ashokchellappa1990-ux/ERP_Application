import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope, resolveScoped } from "@/lib/settings/settingScope";
import { getWhatsAppConfig, resolveApiKey, mergeWhatsAppConfig, type WhatsAppConfigData } from "@/lib/settings/whatsappConfig";
import { getProvider } from "@/lib/whatsapp/provider";

// POST /api/settings/whatsapp-config/test-connection — a side-effect-free
// credential check (no message sent) — separate from Send Test Message by
// design (spec: don't claim a valid connection just because fields are
// populated). Returns the sanitized sender-number info the active
// provider's API gives back, and records the result on the config row so
// Settings can show "Last successful connection check".
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, "settings.notifications", { req, entity: "Setting" });
  if (denied) return denied;

  const cfg = await getWhatsAppConfig(user);
  const apiKey = resolveApiKey(cfg);
  if (!apiKey) return NextResponse.json({ ok: false, message: "Set the credentials for your active provider first." }, { status: 422 });
  if (cfg.provider === "meta" && !cfg.phoneNumberId) return NextResponse.json({ ok: false, message: "Set the Phone Number ID first." }, { status: 422 });
  if (cfg.provider === "twilio" && !cfg.twilioAccountSid) return NextResponse.json({ ok: false, message: "Set the Account SID first." }, { status: 422 });

  const provider = getProvider(cfg.provider);
  const result = await provider.checkConnection(cfg, apiKey);

  const sc = await settingScope(user);
  const row = await resolveScoped((where) => prisma.whatsAppConfiguration.findFirst({ where }), sc);
  if (row) {
    const detail = result.ok ? [result.senderNumber, result.verifiedName, result.qualityRating ? `quality: ${result.qualityRating}` : null].filter(Boolean).join(" · ") : (result.message || null);
    const next: WhatsAppConfigData = {
      ...mergeWhatsAppConfig(row, row.config as unknown as Partial<WhatsAppConfigData>),
      lastConnectionCheckAt: new Date().toISOString(), lastConnectionOk: result.ok,
      lastConnectionDetail: detail,
    };
    const { wabaId, phoneNumberId, ...configOnly } = next;
    void wabaId; void phoneNumberId; // real columns — unchanged by a connection test
    await prisma.whatsAppConfiguration.update({ where: { id: row.id }, data: { config: configOnly as unknown as Prisma.InputJsonValue } });
  }
  await writeAudit(prisma, user, {
    action: "settings.whatsapp-config.test-connection", entity: "Setting", entityId: "whatsapp-config",
    summary: `WhatsApp connection test — ${result.ok ? "OK" : "failed"}: ${result.message}`,
    businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip,
  });
  return NextResponse.json({
    ok: result.ok, message: result.message, senderNumber: result.senderNumber, phoneNumberId: result.phoneNumberId,
    verifiedName: result.verifiedName, qualityRating: result.qualityRating, errorCode: result.errorCode,
    testedAt: new Date().toISOString(),
  });
}
