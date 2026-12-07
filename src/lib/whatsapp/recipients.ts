import { prisma } from "@/lib/db/prisma";
import { resolveScoped, type SettingScope } from "@/lib/settings/settingScope";
import { getWhatsAppConfigForScope } from "@/lib/settings/whatsappConfig";
import { getSmsConfigForScope } from "@/lib/settings/smsConfig";
import { normalizePhone } from "@/lib/whatsapp/phone";
import type { NotificationRule } from "@prisma/client";

export type RecipientType = "Owner" | "Customer" | "Supplier" | "Internal";
export type NotificationChannel = "whatsapp" | "sms" | "push";
// `userId` is only populated for channel "push" (Web Push is inherently
// per-user — see src/lib/push/webpush.ts's sendPushToUser) — WhatsApp/SMS
// recipients are phone-only and never set it.
export interface ResolvedRecipient { recipientType: RecipientType; name: string | null; phone: string; userId?: number }

export interface RecipientResolutionInput {
  event: string;
  scope: SettingScope;
  customerId?: number | null;
  supplierId?: number | null;
  channel?: NotificationChannel; // default "whatsapp"
}
export interface RecipientResolutionResult { rule: NotificationRule | null; recipients: ResolvedRecipient[] }

/** Reusable recipient-resolution service (spec §8), shared by both
 * notification channels. Looks up the event's NotificationRule for this
 * scope+channel (branch → business → tenant default, same ladder as every
 * other scoped setting), resolves Owner/Customer/Supplier/Internal
 * recipients, validates + normalizes each phone number, de-dupes by
 * normalized number (Owner wins a collision, since it's pushed first).
 * Returns an empty recipient list — never throws — when the event isn't
 * configured, the channel isn't enabled, or no valid numbers exist; the
 * caller (enqueueNotificationEvent) just enqueues nothing in that case. */
export async function resolveRecipients(input: RecipientResolutionInput): Promise<RecipientResolutionResult> {
  const channel = input.channel ?? "whatsapp";
  const rule = await resolveScoped(
    (where) => prisma.notificationRule.findFirst({ where: { ...where, event: input.event, channel } }),
    input.scope,
  );
  if (!rule || !rule.enabled) return { rule, recipients: [] };

  // Push has no per-tenant "integration enabled" config (no credentials to
  // hold — VAPID is app-wide) and no Owner/Customer/Supplier concept (see
  // the NotificationRule doc comment) — just the explicit staff picker,
  // filtered to whoever actually has a device registered.
  if (channel === "push") {
    const extra = (rule.additionalRecipientsJson as { userId?: number }[] | null) ?? [];
    const extraIds = extra.map((e) => e.userId).filter((id): id is number => typeof id === "number");
    if (!extraIds.length) return { rule, recipients: [] };
    const users = await prisma.user.findMany({
      where: { id: { in: extraIds }, tenantId: input.scope.tenantId, pushSubscriptions: { some: { enabled: true } } },
      select: { id: true, fullName: true, countryCode: true, mobile: true },
    });
    return { rule, recipients: users.map((u) => ({ recipientType: "Internal" as const, name: u.fullName, phone: `${u.countryCode}${u.mobile}`, userId: u.id })) };
  }

  const cfg = channel === "sms" ? await getSmsConfigForScope(input.scope) : await getWhatsAppConfigForScope(input.scope);
  if (!cfg.enabled) return { rule, recipients: [] };

  const out: ResolvedRecipient[] = [];
  const seen = new Set<string>();
  const add = (recipientType: RecipientType, name: string | null, rawPhone: string | null | undefined) => {
    const phone = normalizePhone(rawPhone, cfg.defaultCountryCode);
    if (!phone || seen.has(phone)) return;
    seen.add(phone);
    out.push({ recipientType, name, phone });
  };

  if (rule.notifyOwner) add("Owner", null, cfg.ownerNotifyNumber);

  if (rule.notifyCustomer && input.customerId) {
    const c = await prisma.customer.findFirst({ where: { id: input.customerId, tenantId: input.scope.tenantId }, select: { name: true, whatsapp: true, phone: true } });
    // SMS always uses the plain `phone` column — the dedicated `whatsapp`
    // column (and its fallback) is WhatsApp-only.
    if (c) add("Customer", c.name, channel === "sms" ? c.phone : (c.whatsapp || c.phone));
  }

  if (rule.notifySupplier && input.supplierId) {
    const s = await prisma.supplier.findFirst({ where: { id: input.supplierId, tenantId: input.scope.tenantId }, select: { name: true, phone: true } });
    if (s) add("Supplier", s.name, s.phone);
  }

  const extra = (rule.additionalRecipientsJson as { userId?: number }[] | null) ?? [];
  const extraIds = extra.map((e) => e.userId).filter((id): id is number => typeof id === "number");
  if (extraIds.length) {
    const users = await prisma.user.findMany({ where: { id: { in: extraIds }, tenantId: input.scope.tenantId }, select: { fullName: true, countryCode: true, mobile: true } });
    for (const u of users) add("Internal", u.fullName, `${u.countryCode}${u.mobile}`);
  }

  return { rule, recipients: out };
}
