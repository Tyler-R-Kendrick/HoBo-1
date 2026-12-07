import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TenantId } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";

import type { Invoice } from "./billing-aggregator.js";

export type BillingChargeStatus =
	| "recorded"
	| "pending"
	| "paid"
	| "failed"
	| "skipped";

export interface BillingChargeResult {
	readonly status: BillingChargeStatus;
	readonly externalId?: string;
	readonly message?: string;
	readonly raw?: JsonObject;
}

export interface BillingProvider {
	readonly providerId: string;
	charge(invoice: Invoice): Promise<BillingChargeResult>;
	ensureCustomer?(input: {
		readonly tenantId: TenantId;
		readonly email?: string;
		readonly name?: string;
	}): Promise<{ readonly customerId: string }>;
}

export interface InvoiceLedger {
	append(invoice: Invoice): void;
	list(tenantId?: TenantId): readonly Invoice[];
	get(invoiceId: string): Invoice | null;
	path: string;
}

export function createFileInvoiceLedger(dataDir: string): InvoiceLedger {
	mkdirSync(dataDir, { recursive: true });
	const path = join(dataDir, "invoices.jsonl");
	const cache: Invoice[] = [];
	if (existsSync(path)) {
		const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
		for (const line of lines) {
			let invoice: Invoice;
			try {
				invoice = JSON.parse(line);
			} catch {
				continue;
			}
			cache.push(invoice);
		}
	}
	return {
		path,
		append(invoice) {
			cache.push(invoice);
			writeFileSync(
				path,
				`${cache.map((i) => JSON.stringify(i)).join("\n")}\n`,
				"utf8",
			);
		},
		list(tenantId) {
			return tenantId
				? cache.filter((i) => i.tenantId === tenantId)
				: [...cache];
		},
		get(invoiceId) {
			return cache.find((i) => i.invoiceId === invoiceId) ?? null;
		},
	};
}

export function createLedgerBillingProvider(options?: {
	readonly ledger?: InvoiceLedger;
	readonly dataDir?: string;
}): BillingProvider & { readonly ledger: InvoiceLedger } {
	const ledger =
		options?.ledger ??
		createFileInvoiceLedger(options?.dataDir ?? join(".hobo", "billing"));
	return {
		providerId: "ledger",
		ledger,
		async charge(invoice) {
			ledger.append(invoice);
			return {
				status: "recorded",
				externalId: invoice.invoiceId,
				message: "invoice recorded on durable ledger",
			};
		},
		async ensureCustomer(input) {
			return { customerId: `cust_${input.tenantId}` };
		},
	};
}
