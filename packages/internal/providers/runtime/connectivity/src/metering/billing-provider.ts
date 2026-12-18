import type {
	BillingProvider,
	Invoice,
	InvoiceLedger,
} from "@hobo/fleet-network";
import type { JsonObject, StringBag } from "@hobo/fleet-network/json";

export {
	type BillingChargeResult,
	type BillingChargeStatus,
	type BillingProvider,
	createFileInvoiceLedger,
	createLedgerBillingProvider,
	type InvoiceLedger,
} from "@hobo/fleet-network";
/**
 * Stripe-shaped billing provider using the PaymentIntents / Invoice Items API
 * via REST (no SDK). Requires secret key; test mode keys work.
 */
export function createStripeBillingProvider(options: {
	readonly secretKey: string;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
	readonly ledger?: InvoiceLedger;
	readonly currency?: string;
}): BillingProvider {
	const base = (options.apiBase ?? "https://api.stripe.com/v1").replace(
		/\/$/,
		"",
	);
	const fetchImpl = options.fetchImpl ?? fetch;
	const ledger = options.ledger;

	async function stripeForm(
		path: string,
		fields: Record<string, string>,
	): Promise<{ ok: boolean; status: number; body: JsonObject }> {
		const body = new URLSearchParams(fields).toString();
		const res = await fetchImpl(`${base}${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${options.secretKey}`,
				"content-type": "application/x-www-form-urlencoded",
				// Idempotency for charge path is set by caller via fields; also allow header.
				...(fields["metadata[invoice_id]"]
					? { "Idempotency-Key": fields["metadata[invoice_id]"] }
					: undefined),
			},
			body,
		});
		// SAFETY: assertion required at this I/O or test boundary.
		const json = (await res.json().catch(() => ({}))) as JsonObject;
		return { ok: res.ok, status: res.status, body: json };
	}

	return {
		providerId: "stripe",
		async ensureCustomer(input) {
			const res = await stripeForm("/customers", {
				"metadata[tenant_id]": input.tenantId,
				...(input.email ? { email: input.email } : undefined),
				...(input.name ? { name: input.name } : undefined),
			});
			if (!res.ok) {
				throw new Error(
					`stripe ensureCustomer failed (${res.status}): ${JSON.stringify(res.body).slice(0, 200)}`,
				);
			}
			return { customerId: String(res.body.id) };
		},
		async charge(invoice) {
			ledger?.append(invoice);
			// Create a PaymentIntent for the invoice total (amount in minor units).
			const customer = await this.ensureCustomer?.({
				tenantId: invoice.tenantId,
			});
			const fields: StringBag = {
				amount: String(Math.max(0, Math.floor(invoice.total))),
				currency: (invoice.currency || options.currency || "usd").toLowerCase(),
				"metadata[invoice_id]": invoice.invoiceId,
				"metadata[tenant_id]": invoice.tenantId,
				"metadata[period_start]": invoice.periodStart,
				"metadata[period_end]": invoice.periodEnd,
				description: `HoBo invoice ${invoice.invoiceId}`,
			};
			if (customer?.customerId) {
				fields.customer = customer.customerId;
			}
			// Amount is always minor currency units (cents). Idempotency-Key = invoiceId.
			const res = await stripeForm("/payment_intents", {
				...fields,
				confirm: "false",
			});
			if (!res.ok) {
				return {
					status: "failed",
					message: `stripe charge failed (${res.status})`,
					raw: res.body,
				};
			}
			return {
				status: "pending",
				externalId: String(res.body.id),
				message: "payment_intent created",
				raw: res.body,
			};
		},
	};
}

/** Export invoice as Stripe-like line items JSON for external systems. */
export function exportInvoiceStripeLines(invoice: Invoice) {
	return {
		currency: invoice.currency.toLowerCase(),
		customer_metadata: { tenant_id: invoice.tenantId },
		lines: invoice.lines.map((line) => ({
			amount: line.amount,
			currency: line.currency.toLowerCase(),
			description: `${line.eventType} x ${line.quantity}`,
			metadata: {
				event_type: line.eventType,
				quantity: String(line.quantity),
				unit_price: String(line.unitPrice),
				period_start: line.periodStart,
				period_end: line.periodEnd,
			},
		})),
	};
}
