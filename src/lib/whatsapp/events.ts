import { prisma } from "@/lib/db/prisma";
import type { SettingScope } from "@/lib/settings/settingScope";
import { resolveRecipients, type NotificationChannel } from "@/lib/whatsapp/recipients";
import { writeAudit } from "@/lib/audit/log";
import { getWhatsAppConfigForScope } from "@/lib/settings/whatsappConfig";
import { getSmsConfigForScope } from "@/lib/settings/smsConfig";

export interface EnqueueEventInput {
  event: string; // e.g. "sales_invoice_posted" | "purchase_bill_posted"
  module: string; // "Sales" | "Purchase" | ...
  documentType: string; // "Sale" | "PurchaseInvoice"
  documentId: number;
  documentNo: string; // for the audit summary only
  scope: SettingScope;
  customerId?: number | null;
  supplierId?: number | null;
  createdBy?: number | null;
  // Values for a template's {{1}},{{2}}... placeholders, keyed by the
  // template variable's own `sourceField` name (e.g. { customerName: "...",
  // invoiceNo: "...", invoiceDate: "...", total: "...", outstanding: "...",
  // dueDate: "..." } — matches spec §6's example mapping).
  fields: Record<string, string>;
}

/** Builds the exact same field map src/app/api/sales/route.ts computes
 * inline at posting time (from its in-memory `prepared`/`result` values),
 * but FROM AN ALREADY-PERSISTED Sale row — used by "Send Test SMS"/"Send
 * Test Message"'s "test with a real invoice" option, so a test send proves
 * genuine field extraction + API integration rather than hand-typed sample
 * values. Keep these two field sets in sync if either changes. */
export function salePostedFields(sale: { customerName: string | null; invoiceNo: string; saleDate: string; total: { toString(): string }; amountPaid: { toString(): string }; dueDate: string | null }): Record<string, string> {
  const total = Number(sale.total.toString());
  const amountPaid = Number(sale.amountPaid.toString());
  const outstanding = Math.max(0, total - amountPaid);
  return {
    customerName: sale.customerName || "Customer", invoiceNo: sale.invoiceNo, documentDate: sale.saleDate,
    total: total.toFixed(2), outstanding: outstanding.toFixed(2), dueDate: sale.dueDate ?? "",
  };
}

/** Renders both a human-readable display string (Notification Logs) AND the
 * ordered {{1}}..{{n}} parameter array Meta's template API actually needs —
 * Meta sends templates by position, not by placeholder substitution in a
 * flat string. `variables` is expected to be numbered contiguously from 1,
 * which the Templates editor already enforces. */
export function renderTemplate(bodyText: string, variables: { index: number; sourceField: string }[], fields: Record<string, string>): { renderedBody: string; bodyParams: string[] } {
  const maxIndex = variables.reduce((m, v) => Math.max(m, v.index), 0);
  const bodyParams: string[] = [];
  for (let i = 1; i <= maxIndex; i++) {
    const v = variables.find((x) => x.index === i);
    bodyParams.push(v ? (fields[v.sourceField] ?? "") : "");
  }
  const renderedBody = bodyText.replace(/\{\{(\d+)\}\}/g, (_match, idx) => bodyParams[Number(idx) - 1] ?? "");
  return { renderedBody, bodyParams };
}

/** The single trigger point every posting call-site uses — mirrors
 * writeAudit's contract exactly (never throws, fire-and-forget after the
 * transaction that posted the document has already committed) so a
 * notification problem can never block or roll back a posting. Call this
 * right after the existing writeAudit(...) call at each hook point (see
 * src/app/api/sales/route.ts, src/lib/transport/loadDispatch.ts,
 * src/app/api/purchase/invoice/route.ts and its approve route).
 *
 * Fires ALL THREE channels independently (WhatsApp, SMS, Push) — each
 * resolves its own NotificationRule/config/template and is wrapped in its
 * own try/catch, so a problem on one channel never blocks the others. This
 * means every existing call-site automatically gains support for a newly-
 * wired channel with no changes of its own: the channel-agnostic `fields`
 * map it already passes drives whichever channel(s) have an enabled rule
 * for this event. */
export async function enqueueNotificationEvent(input: EnqueueEventInput): Promise<void> {
  await enqueueForChannel("whatsapp", input);
  await enqueueForChannel("sms", input);
  await enqueueForChannel("push", input);
}

/** Only enqueues when: the event has an ENABLED NotificationRule for this
 * scope+channel, that channel's integration is itself enabled, at least one
 * recipient resolves to a valid phone number, AND the rule's template is
 * both `active` and `approvalStatus: "Approved"` — an unapproved/missing
 * template is a configuration gap, not something to silently paper over by
 * sending un-templated text (spec §5/§17: only approved templates for
 * business-initiated messages — for SMS this is also the DLT self-
 * attestation checkpoint, see smsConfig.ts/SmsTemplate's doc comments).
 * That gap is still recorded via writeAudit so it's visible, not silent. */
async function enqueueForChannel(channel: NotificationChannel, input: EnqueueEventInput): Promise<void> {
  try {
    const { rule, recipients } = await resolveRecipients({ event: input.event, scope: input.scope, customerId: input.customerId, supplierId: input.supplierId, channel });
    if (!rule || !recipients.length) return;

    if (channel === "push") {
      const template = rule.pushTemplateId
        ? await prisma.pushTemplate.findFirst({ where: { id: rule.pushTemplateId, tenantId: input.scope.tenantId, active: true, approvalStatus: "Approved" } })
        : null;
      if (!template) {
        await writeAudit(prisma, { id: input.createdBy ?? 0, tenantId: input.scope.tenantId }, {
          action: "push.notification.skipped", entity: input.documentType, entityId: input.documentId,
          summary: `Push notification for "${input.event}" skipped — no active, approved Push template configured on the rule.`,
          businessId: input.scope.businessId, branchId: input.scope.branchId,
        });
        return;
      }
      const variables = (template.variablesJson as { index: number; label: string; sourceField: string }[] | null) ?? [];
      const { renderedBody: renderedTitle } = renderTemplate(template.title, variables, input.fields);
      const { renderedBody } = renderTemplate(template.bodyText, variables, input.fields);

      for (const r of recipients) {
        const idempotencyKey = `${input.scope.tenantId}:${input.event}:${input.documentId}:${r.phone}:${channel}:${r.userId}`;
        try {
          await prisma.notificationOutbox.create({
            data: {
              tenantId: input.scope.tenantId, businessId: input.scope.businessId ?? undefined, branchId: input.scope.branchId ?? undefined,
              module: input.module, event: input.event, documentType: input.documentType, documentId: input.documentId,
              recipientType: r.recipientType, recipientName: r.name ?? undefined, recipientPhone: r.phone, targetUserId: r.userId,
              channel, provider: "webpush", templateId: template.id, templateVersion: template.version,
              variablesJson: { ...input.fields, _title: renderedTitle, _renderedBody: renderedBody },
              idempotencyKey, status: "Pending", maxAttempts: rule.maxAttempts, nextAttemptAt: new Date(),
              createdBy: input.createdBy ?? undefined,
            },
          });
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code !== "P2002") console.error("[push] enqueue error", input.event, r.userId, err);
        }
      }

      await writeAudit(prisma, { id: input.createdBy ?? 0, tenantId: input.scope.tenantId }, {
        action: "push.notification.enqueued", entity: input.documentType, entityId: input.documentId,
        summary: `Push notification "${input.event}" queued for ${recipients.length} recipient(s) — ${input.documentNo}`,
        meta: { recipients: recipients.map((r) => ({ type: r.recipientType, userId: r.userId })) },
        businessId: input.scope.businessId, branchId: input.scope.branchId,
      });
      return;
    }

    if (channel === "sms") {
      const template = rule.smsTemplateId
        ? await prisma.smsTemplate.findFirst({ where: { id: rule.smsTemplateId, tenantId: input.scope.tenantId, active: true, approvalStatus: "Approved" } })
        : null;
      if (!template) {
        await writeAudit(prisma, { id: input.createdBy ?? 0, tenantId: input.scope.tenantId }, {
          action: "sms.notification.skipped", entity: input.documentType, entityId: input.documentId,
          summary: `SMS notification for "${input.event}" skipped — no active, approved SMS template configured on the rule.`,
          businessId: input.scope.businessId, branchId: input.scope.branchId,
        });
        return;
      }
      const variables = (template.variablesJson as { index: number; label: string; sourceField: string }[] | null) ?? [];
      const { renderedBody } = renderTemplate(template.bodyText, variables, input.fields);

      for (const r of recipients) {
        const idempotencyKey = `${input.scope.tenantId}:${input.event}:${input.documentId}:${r.phone}:${channel}`;
        try {
          await prisma.notificationOutbox.create({
            data: {
              tenantId: input.scope.tenantId, businessId: input.scope.businessId ?? undefined, branchId: input.scope.branchId ?? undefined,
              module: input.module, event: input.event, documentType: input.documentType, documentId: input.documentId,
              recipientType: r.recipientType, recipientName: r.name ?? undefined, recipientPhone: r.phone,
              channel, provider: "twilio", templateId: template.id, templateVersion: template.version,
              variablesJson: { ...input.fields, _renderedBody: renderedBody, _senderId: template.senderId, _dltTemplateId: template.dltTemplateId },
              idempotencyKey, status: "Pending", maxAttempts: rule.maxAttempts, nextAttemptAt: new Date(),
              createdBy: input.createdBy ?? undefined,
            },
          });
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code !== "P2002") console.error("[sms] enqueue error", input.event, r.phone, err);
        }
      }

      await writeAudit(prisma, { id: input.createdBy ?? 0, tenantId: input.scope.tenantId }, {
        action: "sms.notification.enqueued", entity: input.documentType, entityId: input.documentId,
        summary: `SMS notification "${input.event}" queued for ${recipients.length} recipient(s) — ${input.documentNo}`,
        meta: { recipients: recipients.map((r) => ({ type: r.recipientType, phone: r.phone })) },
        businessId: input.scope.businessId, branchId: input.scope.branchId,
      });
      return;
    }

    const template = rule.templateId
      ? await prisma.whatsAppTemplate.findFirst({ where: { id: rule.templateId, tenantId: input.scope.tenantId, active: true, approvalStatus: "Approved" } })
      : null;
    const cfg = await getWhatsAppConfigForScope(input.scope);
    // Every provider requires an APPROVED template with its OWN provider-
    // side identifier for a business-initiated send — Meta's template name
    // for Meta, Twilio's Content Template SID (reusing providerTemplateId)
    // for Twilio. A template that's locally "Approved" but never actually
    // carries that identifier is the same configuration gap as having no
    // template at all.
    const templateRef = template ? (cfg.provider === "twilio" ? template.providerTemplateId : template.metaTemplateName) : null;
    if (!template || !templateRef) {
      await writeAudit(prisma, { id: input.createdBy ?? 0, tenantId: input.scope.tenantId }, {
        action: "whatsapp.notification.skipped", entity: input.documentType, entityId: input.documentId,
        summary: `WhatsApp notification for "${input.event}" skipped — no active, provider-approved template configured on the rule.`,
        businessId: input.scope.businessId, branchId: input.scope.branchId,
      });
      return;
    }

    const variables = (template.variablesJson as { index: number; label: string; sourceField: string }[] | null) ?? [];
    const { renderedBody, bodyParams } = renderTemplate(template.bodyText, variables, input.fields);

    for (const r of recipients) {
      const idempotencyKey = `${input.scope.tenantId}:${input.event}:${input.documentId}:${r.phone}:${channel}`;
      try {
        await prisma.notificationOutbox.create({
          data: {
            tenantId: input.scope.tenantId, businessId: input.scope.businessId ?? undefined, branchId: input.scope.branchId ?? undefined,
            module: input.module, event: input.event, documentType: input.documentType, documentId: input.documentId,
            recipientType: r.recipientType, recipientName: r.name ?? undefined, recipientPhone: r.phone,
            channel, provider: cfg.provider, templateId: template.id, templateVersion: template.version,
            // _templateParams/_templateRef/_languageCode are snapshotted at
            // enqueue time (not re-read from the template at send time) so
            // editing the template later never changes what an already-
            // queued message sends. _renderedBody is display-only
            // (Notification Logs) — never sent to the provider.
            variablesJson: { ...input.fields, _renderedBody: renderedBody, _templateParams: bodyParams, _templateRef: templateRef, _languageCode: template.languageCode },
            idempotencyKey, status: "Pending", maxAttempts: rule.maxAttempts, nextAttemptAt: new Date(),
            createdBy: input.createdBy ?? undefined,
          },
        });
      } catch (err) {
        // P2002 (unique constraint on idempotencyKey) = already enqueued — fine, not an error.
        const code = (err as { code?: string } | null)?.code;
        if (code !== "P2002") console.error("[whatsapp] enqueue error", input.event, r.phone, err);
      }
    }

    await writeAudit(prisma, { id: input.createdBy ?? 0, tenantId: input.scope.tenantId }, {
      action: "whatsapp.notification.enqueued", entity: input.documentType, entityId: input.documentId,
      summary: `WhatsApp notification "${input.event}" queued for ${recipients.length} recipient(s) — ${input.documentNo}`,
      meta: { recipients: recipients.map((r) => ({ type: r.recipientType, phone: r.phone })) },
      businessId: input.scope.businessId, branchId: input.scope.branchId,
    });
  } catch (err) {
    console.error(`[${channel}] enqueueNotificationEvent error`, input.event, err);
  }
}
