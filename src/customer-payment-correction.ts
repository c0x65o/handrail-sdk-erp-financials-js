import { assertFinancialApproval, runFinancialAction, type FinancialApprovalPolicy, copyFinancialOperation } from "./financial-approval-policy.js";
import { createHash } from "node:crypto";
import { assertNoCredentialKeys } from "./canonical-model.js";
import { appendFinancialLifecycleEvent } from "./financial-lifecycle.js";
import { assertPostingDateAllowed } from "./fiscal-periods.js";
import { appendFinancialOutboxEvent, FINANCIAL_OUTBOX_MAX_PAYLOAD_BYTES } from "./financial-outbox.js";
import { ErpFinancialsError } from "./sdk-errors.js";
import type { DimensionRef } from "./canonical-model.js";
import type { FinancialOperationContext } from "./financial-lifecycle.js";
import type { PostgresQueryClient } from "./postgres-storage.js";
import type { ErpFinancialsTransactionRunner, PostJournalEntryInput, PostJournalEntryResult } from "./erp-financials-service.js";
/** Supplied only from complete normalized import evidence, never from a browser. */
export type ImportedCustomerPaymentEvidence = {
  readonly paymentId: string;
  readonly sourceVersion: string;
  readonly sourceTransactionId: string;
  readonly bookId: string | null;
  /** Includes the document header and ALL separate accrual/cash basis transactions. */
  readonly transactionIds: readonly string[];
  readonly provenanceRef: string;
};
export type CustomerPaymentCorrectionRequest = {
  readonly paymentId: string;
  /** Explicit opt-in: unused has no history; released verifies fully reversed native invoice applications. */
  readonly origin?: "native_unused" | "native_released";
  readonly date: string;
  readonly idempotencyKey: string;
  readonly operation: FinancialOperationContext;
};
export type CustomerPaymentCorrectionGuard = (input: {
  readonly client: PostgresQueryClient;
  readonly phase: "preview" | "confirm";
  readonly confirmation?: string;
  readonly approvalRef?: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceId: string;
  readonly bookId: string | null;
  readonly request: CustomerPaymentCorrectionRequest;
}) => Promise<{
  readonly authorized: boolean;
  /** Version of app-owned deposit/reconciliation/refund/permission evidence locked through commit. */
  readonly version: string;
  readonly complete: boolean;
  readonly deposited: boolean;
  readonly reconciled: boolean;
  readonly refunded: boolean;
}>;
export type CustomerPaymentCorrectionPreview = {
  readonly replayPolicy: "preserve_corrected_payment";
  readonly confirmation: string;
  readonly paymentId: string;
  readonly paymentVersion: number;
  readonly sourceVersion: string;
  readonly applications: readonly {
    readonly applicationId: string;
    readonly version: number;
    readonly invoiceId: string;
    readonly invoiceVersion: number;
    readonly amount: string;
    readonly status: string;
  }[];
  readonly postingIds: readonly string[];
  readonly reversals: readonly {
    readonly basis: string;
    readonly accountId: string;
    readonly debit: string;
    readonly credit: string;
  }[];
};
export type VoidAndUnapplyCustomerPaymentInput = CustomerPaymentCorrectionRequest & {
  readonly confirmation: string;
  /** Server-issued record bound by the app guard to request + confirmation.
   * Under administrator_direct this is the real admin confirmation, not a second approval. */
  readonly approvalRef: string;
};
export type VoidAndUnapplyCustomerPaymentResult = {
  readonly replayPolicy: "preserve_corrected_payment";
  readonly status: "voided" | "already_voided";
  readonly correctionId: string;
  readonly paymentId: string;
  readonly sourceVersion: string;
  readonly endedApplicationIds: readonly string[];
  readonly reopenedInvoiceIds: readonly string[];
  readonly reversalTransactionIds: readonly string[];
  readonly basisReversals: readonly {
    readonly basis: "accrual" | "cash";
    readonly originalTransactionIds: readonly string[];
    readonly reversalTransactionId: string;
  }[];
  readonly lifecycleEventId: string;
};
type Scope = {
  readonly tenantId: string;
  readonly companyId: string;
  readonly sourceId: string;
  readonly bookId?: string;
  readonly currencyCode: string;
};
type Context = Scope & {
  readonly financialApprovalPolicy?: FinancialApprovalPolicy;
  readonly database: ErpFinancialsTransactionRunner;
  readonly now: () => string;
  readonly customerPaymentCorrectionGuard?: CustomerPaymentCorrectionGuard;
};
type Row = Record<string, unknown>;
function fail(message: string): never { throw new ErpFinancialsError("invalid_input", message); }
const hash = (value: unknown): string => createHash("sha256").update(stable(value)).digest("hex");
function stable(value: unknown): string {
  if (value === undefined)
    return "null";
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  if (value instanceof Date)
    return JSON.stringify(value.toISOString());
  if (Array.isArray(value))
    return `[${value.map(stable).join(",")}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}
function nonempty(value: unknown): asserts value is string { if (typeof value !== "string" || !value.trim())
  fail("Missing correction evidence or command field"); }
function matchesCashPostingReceipt(receipt: Row, postings: readonly Row[]): boolean {
  const ids = receipt.cashBasisPostingIds;
  if (receipt.cashBasisPostingIdsOmitted === true)
    return ids === undefined && receipt.cashBasisPostingCount === postings.length;
  const canonicalIds = new Set(postings.map(p => p.posting_id));
  return isStringArray(ids) && receipt.cashBasisPostingIdsOmitted === undefined && receipt.cashBasisPostingCount === undefined
    && ids.length === postings.length && new Set(ids).size === ids.length && ids.every(id => canonicalIds.has(id));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}
function minor(value: unknown): bigint {
  const s = String(value);
  if (!/^-?\d+(\.\d{1,2})?$/.test(s))
    return fail("Correction requires exact currency minor units");
  const [whole, fraction = ""] = s.replace(/^-/, "").split(".");
  return BigInt((whole ?? "0") + fraction.padEnd(2, "0")) * (s.startsWith("-") ? -1n : 1n);
}
function money(value: unknown): string { const n = minor(value); return `${n < 0 ? "-" : ""}${((n < 0 ? -n : n) / 100n).toString()}.${((n < 0 ? -n : n) % 100n).toString().padStart(2, "0")}`; }
export async function lockCustomerPaymentCorrectionSource(client: PostgresQueryClient, tenantId: string, sourceId: string): Promise<void> {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`payment-correction:${tenantId}:${sourceId}`]);
}
/** Record-scoped guard for custom import paths. Prefer prepareCustomerPaymentCorrectionImport for batches. */
export async function assertCustomerPaymentCorrectionImportAllowed(client: PostgresQueryClient, tenantId: string, sourceId: string, paymentId?: string): Promise<void> {
  await lockCustomerPaymentCorrectionSource(client, tenantId, sourceId);
  if (paymentId === undefined) return;
  const result = await client.query("select correction_id from erp_financials.customer_payment_corrections where tenant_id=$1 and source_id=$2 and payment_id=$3", [tenantId, sourceId, paymentId]);
  if (result.rows.length)
    throw new ErpFinancialsError("provider_dependency", "Corrected Payment requires provider reconciliation", {details: {paymentId, sourceId}});
}
async function assertCorrectionTransaction(client: PostgresQueryClient): Promise<void> {
  const first = await client.query("select txid_current()::text as transaction_id");
  const second = await client.query("select txid_current()::text as transaction_id");
  if (!first.rows[0]?.transaction_id || first.rows[0].transaction_id !== second.rows[0]?.transaction_id)
    fail("Payment correction requires one explicit transaction client");
}
async function loadPaymentAccountingEvidence(client: PostgresQueryClient, tenantId: string, sourceId: string, transactionIds: readonly string[]) {
  const transactions = (await client.query(`select * from erp_financials.transactions where tenant_id=$1 and source_id=$2 and transaction_id=any($3::text[]) order by transaction_id for update`, [tenantId, sourceId, transactionIds])).rows;
  const postings = (await client.query(`select * from erp_financials.ledger_postings where tenant_id=$1 and source_id=$2 and transaction_id=any($3::text[]) order by posting_id for update`, [tenantId, sourceId, transactionIds])).rows;
  return { transactions, postings };
}
export async function persistImportedCustomerPaymentEvidence(client: PostgresQueryClient, scope: Omit<Scope, "currencyCode" | "bookId">, evidence: ImportedCustomerPaymentEvidence): Promise<void> {
  await assertCorrectionTransaction(client);
  await assertCustomerPaymentCorrectionImportAllowed(client, scope.tenantId, scope.sourceId, evidence.paymentId);
  for (const v of [evidence.paymentId, evidence.sourceVersion, evidence.sourceTransactionId, evidence.provenanceRef])
    nonempty(v);
  if (!Array.isArray(evidence.transactionIds) || !evidence.transactionIds.length || new Set(evidence.transactionIds).size !== evidence.transactionIds.length)
    fail("Complete unique transaction provenance is required");
  assertNoCredentialKeys(evidence);
  if (!Number.isFinite(Date.parse(evidence.sourceVersion)))
    fail("sourceVersion must be the normalized sourceUpdatedAt timestamp");
  const previous = (await client.query("select source_version from erp_financials.imported_customer_payment_evidence where tenant_id=$1 and company_id=$2 and source_id=$3 and payment_id=$4 for update", [scope.tenantId, scope.companyId, scope.sourceId, evidence.paymentId])).rows[0];
  if (previous && Date.parse(String(previous.source_version)) > Date.parse(evidence.sourceVersion))
    fail("Delayed payment evidence cannot replace a newer source version");
  const accounting = await loadPaymentAccountingEvidence(client, scope.tenantId, scope.sourceId, evidence.transactionIds);
  if (accounting.transactions.length !== evidence.transactionIds.length || accounting.postings.length < 4)
    fail("Incomplete imported payment accounting evidence");
  const storedEvidence = { ...evidence, accountingChecksum: hash(accounting) };
  await client.query(`insert into erp_financials.imported_customer_payment_evidence
  (evidence_id,tenant_id,company_id,source_id,payment_id,source_version,evidence) values($1,$2,$3,$4,$5,$6,$7::jsonb)
  on conflict(tenant_id,company_id,source_id,payment_id) do update set source_version=excluded.source_version,evidence=excluded.evidence`, [`payment_evidence_${hash([scope, evidence.paymentId]).slice(0, 24)}`, scope.tenantId, scope.companyId, scope.sourceId, evidence.paymentId, evidence.sourceVersion, JSON.stringify(storedEvidence)]);
}
export function createCustomerPaymentCorrectionService(context: Context, post: (client: PostgresQueryClient, input: PostJournalEntryInput) => Promise<PostJournalEntryResult>) {
  return {
    previewVoidAndUnapply: (input: CustomerPaymentCorrectionRequest) => runFinancialAction(context, "customerPayments.voidAndUnapply", input,
      (context, command) => correctionService(context, post).previewVoidAndUnapply(command), "preview"),
    voidAndUnapply: (input: VoidAndUnapplyCustomerPaymentInput) => runFinancialAction(context, "customerPayments.voidAndUnapply", input,
      (context, command) => correctionService(context, post).voidAndUnapply(command))
  };
}
function correctionService(context: Context, post: (client: PostgresQueryClient, input: PostJournalEntryInput) => Promise<PostJournalEntryResult>) {
  const scope = [context.tenantId, context.companyId, context.sourceId];
  async function guard(client: PostgresQueryClient, request: CustomerPaymentCorrectionRequest, phase: "preview" | "confirm", approval?: {
    confirmation: string;
    approvalRef: string;
  }) {
    if (!context.customerPaymentCorrectionGuard)
      throw new ErpFinancialsError("authorization_context_invalid", "App-owned transactional correction guard is required");
    const evidence: Record<string, unknown> = await context.customerPaymentCorrectionGuard({ client, phase, tenantId: context.tenantId, companyId: context.companyId, sourceId: context.sourceId, bookId: context.bookId ?? null, request: structuredClone(request), ...approval });
    if (evidence.authorized !== true)
      throw new ErpFinancialsError("authorization_context_invalid", "Customer payment correction permission denied");
    nonempty(evidence.version);
    if (evidence.complete !== true || evidence.deposited !== false || evidence.reconciled !== false || evidence.refunded !== false)
      fail("Incomplete evidence or deposit/reconciliation/refund blocks correction");
    return evidence;
  }
  async function prepare(client: PostgresQueryClient, request: CustomerPaymentCorrectionRequest, phase: "preview" | "confirm", approval?: {
    confirmation: string;
    approvalRef: string;
  }) {
    await assertCorrectionTransaction(client);
    await lockCustomerPaymentCorrectionSource(client, context.tenantId, context.sourceId);
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`fiscal-period:${context.tenantId}:${context.companyId}:${context.sourceId}`]);
    const bindings = await client.query(`select * from erp_financials.company_sources where tenant_id=$1 and source_id=$2 for share`, [context.tenantId, context.sourceId]);
    if (bindings.rows.length !== 1 || bindings.rows[0]?.company_id !== context.companyId)
      fail("Correction source must belong exclusively to this company");
    const sources = await client.query("select source_system from erp_financials.accounting_sources where tenant_id=$1 and source_id=$2 for share", [context.tenantId, context.sourceId]);

    const books = (await client.query("select book_id from erp_financials.reporting_book_sources where tenant_id=$1 and company_id=$2 and source_id=$3 for share", scope)).rows;
    if (context.bookId ? !books.some(b => b.book_id === context.bookId) : books.length > 0)
      fail("Missing or mismatched reporting book provenance");
    const appEvidence = await guard(client, request, phase, approval);
    const payment = (await client.query(`select * from erp_financials.subledger_documents where tenant_id=$1 and company_id=$2 and source_id=$3 and subledger_document_id=$4 for update`, [...scope, request.paymentId])).rows[0];
    if (!payment || payment.document_type !== "customer_payment" || payment.status === "voided" || payment.currency_code !== context.currencyCode)
      fail("Payment is missing, terminal or outside correction scope");
    if (request.origin === "native_unused" || request.origin === "native_released") {
      if (sources.rows[0]?.source_system !== "native_erp") fail("Native receipt void requires a native ERP source");
      return prepareNative(client, request, payment, appEvidence);
    }
    if (sources.rows[0]?.source_system !== "quickbooks") fail("Correction requires a QuickBooks import source");
    const metadata = payment.metadata as Row | undefined;
    if (metadata?.provider !== "quickbooks" || metadata.sourceTransactionType !== "Payment" || metadata.customerPaymentProvenance)
      fail("Imported payment provenance is missing or has external associations");
    const row = (await client.query(`select * from erp_financials.imported_customer_payment_evidence where tenant_id=$1 and company_id=$2 and source_id=$3 and payment_id=$4 for update`, [...scope, request.paymentId])).rows[0];
    if (!row)
      fail("Complete durable import/basis evidence is required");
    const evidence = row.evidence as ImportedCustomerPaymentEvidence & {
      accountingChecksum: string;
    };
    if (evidence.sourceVersion !== row.source_version || evidence.sourceVersion !== metadata.sourceUpdatedAt || evidence.sourceTransactionId !== metadata.sourceTransactionId || evidence.bookId !== (context.bookId ?? null) || !evidence.transactionIds.includes(String(payment.transaction_id)))
      fail("Stale source version, book or payment provenance");
    const transactions = (await client.query(`select * from erp_financials.transactions where tenant_id=$1 and source_id=$2 and transaction_id=any($3::text[]) order by transaction_id for update`, [context.tenantId, context.sourceId, evidence.transactionIds])).rows;
    if (transactions.length !== evidence.transactionIds.length)
      fail("Missing basis transaction");
    for (const t of transactions) {
      const ref = t.source_payload_ref as Row | undefined;
      if (t.status !== "posted" || t.currency_code !== context.currencyCode || (t.party_id !== null && t.party_id !== payment.party_id) ||
        !(t.source_transaction_type === "Payment" && t.source_transaction_id === evidence.sourceTransactionId || ref?.sourceObjectType === "Payment" && ref.sourceObjectId === evidence.sourceTransactionId))
        fail("Basis transaction lacks exact Payment provenance");
    }
    // Discover all transactions carrying this provider identity: omitted basis evidence is never accepted.
    const discovered = (await client.query(`select transaction_id from erp_financials.transactions where tenant_id=$1 and source_id=$2 and
   ((source_transaction_type='Payment' and source_transaction_id=$3) or (source_payload_ref->>'sourceObjectType'='Payment' and source_payload_ref->>'sourceObjectId'=$3)) order by transaction_id`, [context.tenantId, context.sourceId, evidence.sourceTransactionId])).rows.map(r => String(r.transaction_id));
    if (stable(discovered) !== stable([...evidence.transactionIds].sort()))
      fail("Omitted payment basis transaction");
    const postings = (await client.query(`select * from erp_financials.ledger_postings where tenant_id=$1 and source_id=$2 and transaction_id=any($3::text[]) order by posting_id for update`, [context.tenantId, context.sourceId, evidence.transactionIds])).rows;
    // Older basis imports did not populate transaction.party_id. Exact object
    // identity plus unanimous posting parties is sufficient; missing/conflicting
    // posting identity is not permission to infer a party.
    for (const transaction of transactions.filter(t => t.party_id === null)) {
      const entries = postings.filter(p => p.transaction_id === transaction.transaction_id);
      if (!entries.length || entries.some(p => p.party_id !== payment.party_id))
        fail("Basis transaction lacks complete Payment party provenance");
    }
    if (evidence.accountingChecksum !== hash({ transactions, postings }))
      fail("Imported payment accounting changed without complete refreshed evidence");
    for (const basis of ["accrual", "cash"]) {
      const entries = postings.filter(p => p.accounting_basis === basis);
      if (entries.length < 2 || entries.reduce((sum, p) => sum + minor(p.debit_amount) - minor(p.credit_amount), 0n) !== 0n)
        fail(`Incomplete or unbalanced ${basis} payment evidence`);
      if (entries.reduce((sum, p) => sum + minor(p.debit_amount), 0n) !== minor(payment.original_amount))
        fail(`Unsupported ${basis} payment amount; complete allocation evidence required`);
    }
    if (postings.some(p => !["accrual", "cash"].includes(String(p.accounting_basis)) || p.currency_code !== context.currencyCode || (minor(p.debit_amount) > 0n) === (minor(p.credit_amount) > 0n) || minor(p.debit_amount) < 0n || minor(p.credit_amount) < 0n))
      fail("Invalid payment posting evidence");
    const links = await client.query(`select 1 from erp_financials.journal_entry_links where tenant_id=$1 and source_id=$2 and original_transaction_id=any($3::text[]) and link_type in ('reversal','void')`, [context.tenantId, context.sourceId, evidence.transactionIds]);
    if (links.rows.length)
      fail("Payment accounting has already been reversed");
    const matches = await client.query(`select * from erp_financials.bank_reconciliation_matches where tenant_id=$1 and source_id=$2 and transaction_id=any($3::text[]) and status='matched' for update`, [context.tenantId, context.sourceId, evidence.transactionIds]);
    if (matches.rows.length)
      fail("Reconciled payment cannot be corrected");
    const applications = (await client.query(`select * from erp_financials.subledger_applications where tenant_id=$1 and company_id=$2 and source_id=$3 and (source_document_id=$4 or target_document_id=$4) order by subledger_application_id for update`, [...scope, request.paymentId])).rows;
    const invoices: Row[] = [];
    for (const a of applications) {
      if (a.application_type !== "customer_payment_to_invoice" || a.source_document_id !== request.paymentId)
        fail("Unsupported payment application");
      if (a.target_document_source_id != null && a.target_document_source_id !== context.sourceId)
        fail("Cross-source applications require independent settlement undo before payment correction");
      const invoice = (await client.query(`select * from erp_financials.subledger_documents where tenant_id=$1 and company_id=$2 and source_id=$3 and subledger_document_id=$4 for update`, [...scope, a.target_document_id])).rows[0];
      if (!invoice || invoice.document_type !== "invoice" || invoice.status === "voided" || invoice.currency_code !== payment.currency_code || invoice.party_id !== payment.party_id)
        fail("Invalid linked invoice");
      invoices.push(invoice);
    }
    const invoiceApplications = (await client.query(`select * from erp_financials.subledger_applications where tenant_id=$1 and company_id=$2 and source_id=$3 and target_document_id=any($4::text[]) order by subledger_application_id for update`, [...scope, invoices.map(i => i.subledger_document_id)])).rows;
    for (const invoice of invoices) {
      const applied = invoiceApplications.filter(a => a.target_document_id === invoice.subledger_document_id && a.status === "applied").reduce((sum, a) => sum + minor(a.applied_amount), 0n);
      if (minor(invoice.open_amount) + applied !== minor(invoice.original_amount))
        fail("Incomplete invoice application evidence");
    }
    if (minor(payment.open_amount) + applications.filter(a => a.status === "applied").reduce((sum, a) => sum + minor(a.applied_amount), 0n) !== minor(payment.original_amount))
      fail("Omitted application or inconsistent payment balance");
    // Imported applications are represented in the provider cash journal. Refuse
    // mixed native cash projections instead of reversing cash recognition twice.
    const nativeProjection = await client.query(`select 1 from erp_financials.ledger_postings where tenant_id=$1 and source_id=$2 and source_posting_id like 'cash-application:%' and transaction_id=any($3::text[])`, [context.tenantId, context.sourceId, invoices.map(i => i.transaction_id)]);
    if (nativeProjection.rows.length)
      fail("Mixed native/imported cash evidence requires reconciliation");
    // Keep raw evidence rows unchanged: their representation is part of existing
    // checksums. Read civil dates separately from the same locked records.
    const dateRows = await client.query(`
      select coalesce((to_jsonb(d)->>'recognition_date')::date,d.document_date)::text as civil_date from erp_financials.subledger_documents d
      where tenant_id=$1 and company_id=$2 and source_id=$3 and subledger_document_id=any($4::text[])
      union select posting_date::text from erp_financials.ledger_postings
      where tenant_id=$1 and source_id=$3 and transaction_id=any($5::text[])
      union select application_date::text from erp_financials.subledger_applications
      where tenant_id=$1 and company_id=$2 and source_id=$3 and subledger_application_id=any($6::text[]) and status='applied'`,
      [...scope, [request.paymentId, ...invoices.map(invoice => invoice.subledger_document_id)], evidence.transactionIds,
        applications.map(application => application.subledger_application_id)]);
    const dates = new Set([request.date, ...dateRows.rows.map(row => String(row.civil_date))]);
    for (const date of dates)
      await assertPostingDateAllowed(client, context, date);
    const snapshot = { scope, bookId: context.bookId ?? null, request, payment, evidence, transactions, postings, applications, invoices, invoiceApplications, appEvidence };
    const preview: CustomerPaymentCorrectionPreview = { replayPolicy: "preserve_corrected_payment", confirmation: hash(snapshot), paymentId: request.paymentId, paymentVersion: Number(payment.version), sourceVersion: evidence.sourceVersion,
      applications: applications.map((a, i) => ({ applicationId: String(a.subledger_application_id), version: Number(a.version), invoiceId: String(a.target_document_id), invoiceVersion: Number(invoices[i]?.version), amount: money(a.applied_amount), status: String(a.status) })),
      postingIds: postings.map(p => String(p.posting_id)), reversals: postings.map(p => ({ basis: String(p.accounting_basis), accountId: String(p.account_id), debit: money(p.credit_amount), credit: money(p.debit_amount) })) };
    return { preview, payment, evidence, postings, applications };
  }
  // A restored open balance alone is insufficient: retain the exact ended
  // allocation and its cash recognition/reversal pair in the confirmation.
  async function reviewReleasedNativeApplications(client: PostgresQueryClient, request: CustomerPaymentCorrectionRequest, payment: Row, applications: readonly Row[]) {
    const history: Row[] = [];
    for (const application of applications) {
      const id = String(application.subledger_application_id), status = String(application.status);
      if (application.source_id !== context.sourceId || application.source_document_id !== request.paymentId
        || application.application_type !== "customer_payment_to_invoice" || !["unapplied", "voided"].includes(status)
        || application.currency_code !== context.currencyCode || minor(application.applied_amount) <= 0n
        || [application.source_document_source_id, application.target_document_source_id].some(source => source != null && source !== context.sourceId))
        fail("Native released void requires fully ended, same-source invoice applications");
      const invoice = (await client.query(`select * from erp_financials.subledger_documents where tenant_id=$1 and company_id=$2
        and source_id=$3 and subledger_document_id=$4 for share`, [...scope, application.target_document_id])).rows[0];
      if (!invoice || invoice.document_type !== "invoice" || invoice.party_id !== payment.party_id
        || invoice.currency_code !== context.currencyCode || (invoice.metadata as Row | undefined)?.provider)
        fail("Released receipt invoice identity is incomplete");
      const events = (await client.query(`select * from erp_financials.financial_lifecycle_events where tenant_id=$1 and company_id=$2
        and source_id=$3 and event_id=any($4::text[]) order by event_id for share`, [...scope, [application.applied_event_id, application.ended_event_id]])).rows;
      const applied = events.find(e => e.event_id === application.applied_event_id), ended = events.find(e => e.event_id === application.ended_event_id);
      const original = applied?.payload as Row | undefined, reversal = ended?.payload as Row | undefined;
      if (events.length !== 2 || events.some(e => e.aggregate_type !== "subledger_application" || e.aggregate_id !== id)
        || applied?.event_type !== "subledger_application.applied" || ended?.event_type !== `subledger_application.${status}`
        || ended.prior_event_id !== applied.event_id || original?.sourceDocumentId !== request.paymentId
        || original.targetDocumentId !== application.target_document_id || original.applicationType !== application.application_type
        || original.appliedAmount !== money(application.applied_amount) || original.applicationDate !== application.application_date || original.crossSource || original.creditSettlement
        || reversal?.status !== status || reversal.priorVersion !== Number(application.version) - 1
        || reversal.releasedAmount !== money(application.applied_amount) || reversal.importedCorrection
        || typeof reversal.effectiveDate !== "string" || typeof original.applicationDate !== "string"
        || reversal.effectiveDate < original.applicationDate || request.date < reversal.effectiveDate)
        fail("Released receipt requires exact native application lifecycle evidence");
      const outbox = (await client.query(`select * from erp_financials.financial_outbox where tenant_id=$1 and company_id=$2
        and source_id=$3 and aggregate_type='subledger_application' and aggregate_id=$4 order by event_type for share`, [...scope, id])).rows;
      const recognized = outbox.find(e => e.event_type === "subledger_application.applied"), reversed = outbox.find(e => e.event_type === `subledger_application.${status}`);
      const recognition = recognized?.payload as Row | undefined, undo = reversed?.payload as Row | undefined;
      if (outbox.length !== 2 || outbox.some(e => e.book_id !== (context.bookId ?? null))
        || recognition?.applicationId !== id || recognition.sourceDocumentId !== request.paymentId
        || recognition.targetDocumentId !== application.target_document_id || recognition.applicationType !== application.application_type
        || recognition.amount !== money(application.applied_amount) || undo?.applicationId !== id
        || undo.effectiveDate !== reversal.effectiveDate || undo.priorVersion !== reversal.priorVersion || undo.status !== status)
        fail("Released receipt requires complete cash posting receipts in the original book");
      const recognizePrefix = `cash-application:${id}:recognize:`, reversePrefix = `cash-application:${id}:reverse:`;
      const postings = (await client.query(`select *, posting_date::text as posting_date from erp_financials.ledger_postings
        where tenant_id=$1 and source_id=$2 and (starts_with(source_posting_id,$3) or starts_with(source_posting_id,$4))
        order by posting_id for share`, [context.tenantId, context.sourceId, recognizePrefix, reversePrefix])).rows;
      const originals = postings.filter(p => String(p.source_posting_id).startsWith(recognizePrefix));
      const reversals = postings.filter(p => String(p.source_posting_id).startsWith(reversePrefix));
      if (originals.length < 2 || originals.length !== reversals.length
        || !matchesCashPostingReceipt(recognition, originals) || !matchesCashPostingReceipt(undo, reversals)
        || postings.some(p => p.transaction_id !== invoice.transaction_id || p.accounting_basis !== "cash" || p.currency_code !== context.currencyCode))
        fail("Released receipt cash postings do not match the exact invoice allocation");
      const unmatched = new Map(reversals.map(p => [p.source_posting_id, p]));
      for (const entry of originals) {
        const reverseId = reversePrefix + String(entry.source_posting_id).slice(recognizePrefix.length);
        const reverse = unmatched.get(reverseId);
        if (!reverse || !unmatched.delete(reverseId)
          || entry.posting_date !== original.applicationDate || reverse.posting_date !== reversal.effectiveDate
          || minor(entry.debit_amount) < 0n || minor(entry.credit_amount) < 0n
          || (minor(entry.debit_amount) > 0n) === (minor(entry.credit_amount) > 0n)
          || minor(reverse.debit_amount) !== minor(entry.credit_amount) || minor(reverse.credit_amount) !== minor(entry.debit_amount)
          || ["account_id", "party_id", "item_id", "transaction_line_id", "dimension_hash", "dimension_refs"].some(key => stable(entry[key]) !== stable(reverse[key])))
          fail("Released receipt cash reversal must exactly cancel each original allocation posting");
      }
      if (originals.reduce((sum,p) => sum + minor(p.debit_amount) - minor(p.credit_amount), 0n) !== 0n)
        fail("Released receipt cash recognition is unbalanced");
      history.push({application, invoice, events, outbox, postings});
    }
    return history;
  }
  async function prepareNative(client: PostgresQueryClient, request: CustomerPaymentCorrectionRequest, payment: Row, appEvidence: Row) {
    const metadata = payment.metadata as Row | undefined;
    if (metadata?.provider || metadata?.customerPaymentProvenance || metadata?.collectionRef || payment.status !== "open"
      || minor(payment.original_amount) <= 0n || minor(payment.open_amount) !== minor(payment.original_amount))
      fail("Native void requires an unassociated, wholly unused receipt");
    const applications = (await client.query(`select *, application_date::text as application_date from erp_financials.subledger_applications where tenant_id=$1 and company_id=$2
      and (source_document_id=$3 or target_document_id=$3) order by subledger_application_id for update`, [context.tenantId, context.companyId, request.paymentId])).rows;
    if (applications.length && request.origin !== "native_released") fail("Resolve native receipt application history through its owning lifecycle");
    const releasedHistory = await reviewReleasedNativeApplications(client, request, payment, applications);
    const outbox = (await client.query(`select * from erp_financials.financial_outbox where tenant_id=$1 and company_id=$2 and source_id=$3
      and aggregate_id=$4 and event_type='subledger_document.customer_payment.posted' for share`, [...scope, request.paymentId])).rows;
    if (outbox.length !== 1 || outbox[0]?.book_id !== (context.bookId ?? null)
      || (outbox[0].payload as Row).transactionId !== payment.transaction_id)
      fail("Native receipt requires exact posted document/book evidence");
    const keys = [String(payment.idempotency_key), `${String(payment.idempotency_key)}:accounting-basis:cash`];
    const transactions = (await client.query(`select * from erp_financials.transactions where tenant_id=$1 and source_id=$2
      and source_transaction_type='Subledger:customer_payment' and source_transaction_id=any($3::text[]) order by transaction_id for update`,
      [context.tenantId, context.sourceId, keys])).rows;
    if (transactions.length !== 2 || !transactions.some(t => t.transaction_id === payment.transaction_id)
      || transactions.some(t => t.status !== "posted" || t.currency_code !== context.currencyCode || t.party_id !== payment.party_id))
      fail("Native receipt requires both original posted basis transactions");
    const transactionIds = transactions.map(t => String(t.transaction_id));
    const postings = (await loadPaymentAccountingEvidence(client, context.tenantId, context.sourceId, transactionIds)).postings;
    for (const basis of ["accrual", "cash"]) {
      const entries = postings.filter(p => p.accounting_basis === basis);
      const transaction = transactions.find(t => t.source_transaction_id === (basis === "cash" ? keys[1] : keys[0]));
      if (!transaction || entries.length !== 2 || entries.some(p => p.transaction_id !== transaction.transaction_id
        || p.party_id !== payment.party_id || p.currency_code !== context.currencyCode || minor(p.debit_amount) < 0n || minor(p.credit_amount) < 0n
        || (minor(p.debit_amount) > 0n) === (minor(p.credit_amount) > 0n))
        || entries.reduce((sum,p) => sum + minor(p.debit_amount),0n) !== minor(payment.original_amount)
        || entries.reduce((sum,p) => sum + minor(p.credit_amount),0n) !== minor(payment.original_amount))
        fail("Native receipt basis postings are incomplete or inconsistent");
    }
    const blocked = (await client.query(`select 1 from erp_financials.journal_entry_links where tenant_id=$1 and company_id=$2 and source_id=$3
      and (original_transaction_id=any($4::text[]) or related_transaction_id=any($4::text[]))
      union all select 1 from erp_financials.bank_reconciliation_matches where tenant_id=$1 and company_id=$2 and source_id=$3
      and transaction_id=any($4::text[]) and status='matched'`, [...scope, transactionIds])).rows;
    if (blocked.length) fail("Native receipt has journal correction or bank reconciliation ownership");
    const dates = (await client.query(`select document_date::text as date from erp_financials.subledger_documents where tenant_id=$1
      and company_id=$2 and source_id=$3 and subledger_document_id=$4`, [...scope, request.paymentId])).rows;
    if (!dates[0] || request.date < String(dates[0].date)) fail("Native void cannot predate the receipt");
    for (const date of [request.date, String(dates[0].date)]) await assertPostingDateAllowed(client, context, date);
    const evidence = {sourceVersion: `native:${String(payment.lifecycle_event_id)}:${String(payment.version)}`, transactionIds};
    const preview: CustomerPaymentCorrectionPreview = {replayPolicy: "preserve_corrected_payment",
      confirmation: hash({scope, bookId:context.bookId ?? null, request, payment, transactions, postings, outbox, appEvidence, releasedHistory}),
      paymentId:request.paymentId, paymentVersion:Number(payment.version), sourceVersion:evidence.sourceVersion, applications:[],
      postingIds:postings.map(p => String(p.posting_id)), reversals:postings.map(p => ({basis:String(p.accounting_basis),
        accountId:String(p.account_id), debit:money(p.credit_amount), credit:money(p.debit_amount)}))};
    return {preview, payment, evidence, postings, applications};
  }
  function requestCopy(input: CustomerPaymentCorrectionRequest): CustomerPaymentCorrectionRequest {
    const request = structuredClone({ paymentId: input.paymentId, date: input.date, idempotencyKey: input.idempotencyKey, operation: input.operation, ...(input.origin === undefined ? {} : {origin: input.origin}) });
    if (!( [undefined, "native_unused", "native_released"] as readonly unknown[]).includes(request.origin)) fail("Unsupported payment origin");
    request.operation = copyFinancialOperation(input.operation);
    assertFinancialApproval(context, request.operation);
    [request.paymentId, request.idempotencyKey, request.operation.reasonDetail].forEach(nonempty);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(request.date) || !Number.isFinite(Date.parse(request.date)) || new Date(request.date).toISOString().slice(0, 10) !== request.date)
      fail("Invalid correction effective date");
    return request;
  }
  return {
    previewVoidAndUnapply(input: CustomerPaymentCorrectionRequest): Promise<CustomerPaymentCorrectionPreview> {
      const request = requestCopy(input);
      return context.database.transaction(async (client) => (await prepare(client, request, "preview")).preview);
    },
    voidAndUnapply(input: VoidAndUnapplyCustomerPaymentInput): Promise<VoidAndUnapplyCustomerPaymentResult> {
      const request = requestCopy(input);
      const confirmation = input.confirmation;
      const approvalRef = input.approvalRef;
      nonempty(confirmation);
      nonempty(approvalRef);
      const commandChecksum = hash({ scope, bookId: context.bookId ?? null, request, confirmation, approvalRef });
      return context.database.transaction(async (client) => {
        await assertCorrectionTransaction(client);
        await lockCustomerPaymentCorrectionSource(client, context.tenantId, context.sourceId);
        const replay = (await client.query(`select * from erp_financials.customer_payment_corrections where tenant_id=$1 and company_id=$2 and source_id=$3 and (payment_id=$4 or idempotency_key=$5)`, [...scope, request.paymentId, request.idempotencyKey])).rows;
        if (replay.length) {
          await guard(client, request, "confirm", { confirmation, approvalRef });
          if (replay.length !== 1 || replay[0]?.command_checksum !== commandChecksum)
            throw new ErpFinancialsError("idempotency_conflict", "Correction identity is already bound to another command");
          return { ...replay[0].result as VoidAndUnapplyCustomerPaymentResult, status: "already_voided", replayPolicy: "preserve_corrected_payment" };
        }
        const state = await prepare(client, request, "confirm", { confirmation, approvalRef });
        if (state.preview.confirmation !== confirmation)
          throw new ErpFinancialsError("optimistic_concurrency_conflict", "Correction preview is stale or confirmation does not match");
        const correctionId = `payment_correction_${hash({ scope, key: request.idempotencyKey }).slice(0, 24)}`;
        const event = await appendFinancialLifecycleEvent(client, { tenantId: context.tenantId, companyId: context.companyId, sourceId: context.sourceId, aggregateType: "customer_payment", aggregateId: request.paymentId, eventType: "customer_payment.voided", idempotencyKey: `${correctionId}:void`, operation: request.operation, recordedAt: context.now(), priorEventId: String(state.payment.lifecycle_event_id), payload: { confirmation, approvalRef, sourceVersion: state.evidence.sourceVersion, correctionId, effectiveDate: request.date } });
        const reversalTransactionIds: string[] = [];
        const basisReversals: {
          basis: "accrual" | "cash";
          originalTransactionIds: string[];
          reversalTransactionId: string;
        }[] = [];
        const linkedTransactions = new Set<string>();
        for (const basis of ["accrual", "cash"] as const) {
          const entries = state.postings.filter(p => p.accounting_basis === basis);
          const result = await post(client, { operation: request.operation, idempotencyKey: `${correctionId}:${basis}`, date: request.date, accountingBasis: basis, accountingPolicy: "configured_basis_only", currencyCode: context.currencyCode, adjustment: true, lines: entries.map(p => ({ accountId: String(p.account_id), ...(typeof p.party_id === "string" ? { partyId: p.party_id } : {}), ...(typeof p.item_id === "string" ? { itemId: p.item_id } : {}), dimensionRefs: p.dimension_refs as DimensionRef[], ...(minor(p.credit_amount) > 0n ? { debit: money(p.credit_amount) } : { credit: money(p.debit_amount) }) })) });
          reversalTransactionIds.push(result.transactionId);
          const originalTransactionIds = [...new Set(entries.map(p => String(p.transaction_id)))];
          basisReversals.push({ basis, originalTransactionIds, reversalTransactionId: result.transactionId });
          for (const original of originalTransactionIds) {
            if (linkedTransactions.has(original))
              continue;
            linkedTransactions.add(original);
            await client.query(`insert into erp_financials.journal_entry_links(journal_entry_link_id,tenant_id,company_id,source_id,original_transaction_id,related_transaction_id,link_type,lifecycle_event_id,created_at) values($1,$2,$3,$4,$5,$6,'void',$7,$8)`, [`${correctionId}_${hash([original, basis]).slice(0, 16)}`, ...scope, original, result.transactionId, event.eventId, context.now()]);
          }
        }
        const endedApplicationIds: string[] = [];
        const reopenedInvoiceIds = [...new Set(state.applications.filter(a => a.status === "applied").map(a => String(a.target_document_id)))];
        for (const a of state.applications.filter(a => a.status === "applied")) {
          const applicationId = String(a.subledger_application_id);
          const ended = await appendFinancialLifecycleEvent(client, {
            tenantId: context.tenantId, companyId: context.companyId, sourceId: context.sourceId,
            aggregateType: "subledger_application", aggregateId: applicationId,
            eventType: "subledger_application.voided", idempotencyKey: `${correctionId}:${applicationId}`,
            operation: request.operation, recordedAt: context.now(), priorEventId: String(a.applied_event_id),
            payload: {correctionId, effectiveDate: request.date, priorVersion: Number(a.version), status: "voided"}
          });
          await client.query(`update erp_financials.subledger_applications set status='voided',version=version+1,ended_event_id=$5,updated_at=$6 where tenant_id=$1 and company_id=$2 and source_id=$3 and subledger_application_id=$4`, [...scope, a.subledger_application_id, ended.eventId, context.now()]);
          endedApplicationIds.push(String(a.subledger_application_id));
        }
        await client.query("select set_config('erp_financials.application_balance_update','on',true)");
        await client.query(`update erp_financials.subledger_documents set status='voided',open_amount=0,version=version+1,updated_at=$5 where tenant_id=$1 and company_id=$2 and source_id=$3 and subledger_document_id=$4`, [...scope, request.paymentId, context.now()]);
        await client.query("select set_config('erp_financials.application_balance_update','off',true)");
        const result: VoidAndUnapplyCustomerPaymentResult = { replayPolicy: "preserve_corrected_payment", status: "voided", correctionId, paymentId: request.paymentId, sourceVersion: state.evidence.sourceVersion, endedApplicationIds, reopenedInvoiceIds, reversalTransactionIds, basisReversals, lifecycleEventId: event.eventId };
        await client.query(`insert into erp_financials.customer_payment_corrections(correction_id,tenant_id,company_id,source_id,payment_id,source_version,idempotency_key,command_checksum,result,lifecycle_event_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`, [correctionId, ...scope, request.paymentId, state.evidence.sourceVersion, request.idempotencyKey, commandChecksum, JSON.stringify(result), event.eventId]);
        const { endedApplicationIds: endedIds, reopenedInvoiceIds: reopenedIds, ...receiptFields } = result;
        const outboxPayload = Buffer.byteLength(JSON.stringify(result), "utf8") <= FINANCIAL_OUTBOX_MAX_PAYLOAD_BYTES
          ? result
          : { ...receiptFields,
              endedApplicationCount: endedIds.length, endedApplicationIdsOmitted: true,
              reopenedInvoiceCount: reopenedIds.length, reopenedInvoiceIdsOmitted: true,
              basisReversals: basisReversals.map(({basis, reversalTransactionId, originalTransactionIds}) => ({
                basis, reversalTransactionId, originalTransactionCount: originalTransactionIds.length, originalTransactionIdsOmitted: true
              })) };
        await appendFinancialOutboxEvent(client, { tenantId: context.tenantId, companyId: context.companyId, sourceId: context.sourceId, ...(context.bookId ? { bookId: context.bookId } : {}), eventType: "subledger_document.customer_payment.voided", aggregateType: "customer_payment", aggregateId: request.paymentId, idempotencyKey: correctionId, payload: outboxPayload, availableAt: context.now() });
        return result;
      });
    }
  };
}
