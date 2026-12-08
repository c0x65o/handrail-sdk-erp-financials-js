import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { POSTGRES_CANONICAL_SCHEMA_MANIFEST } from "./schema-manifest.js";
import { validatePostgresSchema } from "./postgres-storage.js";

import type { PostgresQueryClient, PostgresSchemaValidationIssue } from "./postgres-storage.js";

export type PostgresMigrationDefinition = {
  readonly migrationId: string;
  readonly name: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly sql: string;
  readonly checksum: string;
};

export type AppliedPostgresMigration = {
  readonly migrationId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly name: string;
  readonly checksum: string;
  readonly manifestVersion: string;
  readonly executionMs: number;
  readonly appliedByRef: string;
  readonly appliedAt: string;
  readonly baseline: boolean;
};

export type PostgresMigrationTransactionRunner = {
  transaction<Result>(work: (client: PostgresQueryClient) => Promise<Result>): Promise<Result>;
};

export type PlanPostgresMigrationsOptions = {
  readonly targetVersion?: number;
};

export type PostgresMigrationPlan = {
  readonly currentVersion: number;
  readonly targetVersion: number;
  readonly pendingMigrations: readonly PostgresMigrationDefinition[];
  readonly appliedMigrations: readonly AppliedPostgresMigration[];
  readonly requiresBaselineAdoption: boolean;
};

export type MigratePostgresSchemaOptions = PlanPostgresMigrationsOptions & {
  readonly appliedByRef: string;
  readonly dryRun?: boolean;
};

export type MigratePostgresSchemaResult = PostgresMigrationPlan & {
  readonly executed: boolean;
  readonly adoptedBaselineVersion?: number;
  readonly applied: readonly AppliedPostgresMigration[];
};

export type PostgresMigrationHistoryIssueKind =
  | "unversioned_schema"
  | "unknown_migration"
  | "definition_mismatch"
  | "checksum_mismatch"
  | "non_contiguous_history"
  | "version_ahead_of_package";

export type PostgresMigrationHistoryIssue = {
  readonly kind: PostgresMigrationHistoryIssueKind;
  readonly migrationId: string;
  readonly message: string;
};

export type PostgresMigrationHistoryValidation = {
  readonly compatible: boolean;
  readonly currentVersion: number;
  readonly targetVersion: number;
  readonly appliedMigrations: readonly AppliedPostgresMigration[];
  readonly issues: readonly PostgresMigrationHistoryIssue[];
};

export class PostgresMigrationError extends Error {
  readonly code:
    | "invalid_registry"
    | "unsupported_legacy_schema"
    | "migration_history_drift"
    | "unreachable_target"
    | "schema_validation_failed";

  constructor(code: PostgresMigrationError["code"], message: string) {
    super(message);
    this.name = "PostgresMigrationError";
    this.code = code;
  }
}

const namespace = POSTGRES_CANONICAL_SCHEMA_MANIFEST.namespace;
const migrationLockKey = `${namespace}:schema-migrations`;
const migrationFiles = {
  historicalOverlapV66: new URL("../migrations/future-erp/20261208010000_allow_historical_overlap.sql", import.meta.url),
  subledgerDocumentSourceTransactionV65: new URL("../migrations/future-erp/20261120020000_subledger_document_source_transaction_index.sql", import.meta.url),
  payablePurchaseDepositSettlementV64: new URL("../migrations/future-erp/20261120010000_payable_purchase_deposit_settlement.sql", import.meta.url),
  purchaseSettlementV63: new URL("../migrations/future-erp/20261116040000_purchase_control_settlement.sql", import.meta.url),
  pooledSettlementV62: new URL("../migrations/future-erp/20261116030000_pooled_journal_settlement.sql", import.meta.url),
  journalSettlementV61: new URL("../migrations/future-erp/20261116020000_journal_subledger_settlement.sql", import.meta.url),
  lifecycleTypeV60: new URL("../migrations/future-erp/20261116010000_lifecycle_event_type_index.sql", import.meta.url),
  signedQuickBooksV59: new URL("../migrations/future-erp/20261115010000_signed_quickbooks_document_kinds.sql", import.meta.url),
  attestedSettlementV58: new URL("../migrations/future-erp/20261106020000_attested_settlement.sql", import.meta.url),
  nativeReceiptVoidV57: new URL("../migrations/future-erp/20261106010000_native_receipt_void.sql", import.meta.url),
  vendorComponentsV56: new URL("../migrations/future-erp/20261104010000_signed_vendor_components.sql", import.meta.url),
  importedPaymentV55: new URL("../migrations/future-erp/20261103030000_add_imported_payment_funding.sql", import.meta.url),
  sourceCreditV54: new URL("../migrations/future-erp/20261103020000_add_source_aware_credit_funding.sql", import.meta.url),
  creditRefundV53: new URL("../migrations/future-erp/20261103010000_add_atomic_credit_refunds.sql", import.meta.url),
  crossSourceVendorV52: new URL("../migrations/future-erp/20261031030000_add_cross_source_vendor_settlement.sql", import.meta.url),
  providerApplicationRefreshV51: new URL("../migrations/future-erp/20261031020000_preserve_provider_application_refresh.sql",import.meta.url),
  crossSourceSettlementV50: new URL("../migrations/future-erp/20261031010000_add_cross_source_customer_settlement.sql",import.meta.url),
  accountingAccessV49: new URL("../migrations/future-erp/20261023040000_add_accounting_access_control.sql",import.meta.url),
  paymentPagesV48: new URL("../migrations/future-erp/20261023030000_add_payment_page_indexes.sql",import.meta.url),
  receiptApplicationDatesV47: new URL("../migrations/future-erp/20261023020000_guard_receipt_application_dates.sql",import.meta.url),
  invoiceRecognitionV46: new URL("../migrations/future-erp/20261023010000_separate_invoice_recognition_dates.sql",import.meta.url),
  cashTransactionIndexV45: new URL("../migrations/future-erp/20261022070000_add_cash_transaction_lookup.sql",import.meta.url),
  cashFlowPurposeV44: new URL("../migrations/future-erp/20261022060000_add_cash_flow_purpose_corrections.sql",import.meta.url),
  invoiceComponentAccountsV43: new URL("../migrations/future-erp/20261022050000_add_invoice_component_accounts.sql",import.meta.url),
  invoiceReadRevisionsV42: new URL("../migrations/future-erp/20261022040000_track_invoice_read_revisions.sql", import.meta.url),
  overdueInvoicesV41: new URL("../migrations/future-erp/20261022030000_allow_overdue_invoice_recognition.sql", import.meta.url),
  invoiceCancellationV40: new URL("../migrations/future-erp/20261022020000_preserve_invoice_cancellation_applications.sql", import.meta.url),
  overdueVendorBillsV39: new URL("../migrations/future-erp/20261022010000_allow_overdue_vendor_bill_recognition.sql", import.meta.url),
  journalPostingReadV38: new URL("../migrations/future-erp/20261021070000_add_journal_posting_read_index.sql", import.meta.url),
  sourceRevisionsV37: new URL("../migrations/future-erp/20261021060000_add_accounting_source_revisions.sql", import.meta.url),
  bootstrapV6: new URL(
    "../migrations/future-erp/20260620000000_create_erp_financials_canonical_schema.sql",
    import.meta.url
  ),
  snapshotScopeV7: new URL("../migrations/future-erp/20260812000000_scope_report_snapshots.sql", import.meta.url),
  migrationLedgerV8: new URL(
    "../migrations/future-erp/20260812010000_add_schema_migration_ledger.sql",
    import.meta.url
  ),
  scopedIntegrityV9: new URL(
    "../migrations/future-erp/20260812020000_add_scoped_financial_integrity.sql",
    import.meta.url
  ),
  auditLifecycleV10: new URL(
    "../migrations/future-erp/20260812030000_add_financial_lifecycle_events.sql",
    import.meta.url
  ),
  fiscalControlsV11: new URL(
    "../migrations/future-erp/20260812040000_add_fiscal_period_controls.sql",
    import.meta.url
  ),
  journalLifecycleV12: new URL(
    "../migrations/future-erp/20260812050000_add_journal_lifecycle_links.sql",
    import.meta.url
  ),
  atomicSubledgersV13: new URL(
    "../migrations/future-erp/20260812060000_add_atomic_subledgers.sql",
    import.meta.url
  ),
  sdkV1FoundationV14: new URL(
    "../migrations/future-erp/20260812070000_add_sdk_v1_foundation.sql",
    import.meta.url
  ),
  receivablesProvenanceV15: new URL(
    "../migrations/future-erp/20260815010000_add_receivables_provenance_reads.sql",
    import.meta.url
  ),
  generalLedgerContractV16: new URL(
    "../migrations/future-erp/20260815020000_add_general_ledger_contract.sql",
    import.meta.url
  ),
  writeOffInvoiceApplicationsV17: new URL(
    "../migrations/future-erp/20260815030000_add_write_off_invoice_applications.sql",
    import.meta.url
  ),
  billPaymentDisbursementsV18: new URL(
    "../migrations/future-erp/20260816010000_add_bill_payment_disbursements.sql",
    import.meta.url
  ),
  importedOperationalDocumentsV19: new URL(
    "../migrations/future-erp/20260819010000_add_imported_operational_document_types.sql",
    import.meta.url
  ),
  subledgerLineCustomersV20: new URL(
    "../migrations/future-erp/20260821010000_add_subledger_line_customers.sql",
    import.meta.url
  ),
  sourceImportResetV21: new URL(
    "../migrations/future-erp/20260823010000_add_source_import_reset_guard.sql",
    import.meta.url
  ),
  bankStatementLineUnignoreV22: new URL(
    "../migrations/future-erp/20260825010000_add_bank_statement_line_unignore.sql",
    import.meta.url
  ),
  closeCertificatesV36: new URL("../migrations/future-erp/20261021050000_add_canonical_close_certificates.sql", import.meta.url),
  bankStatementsV35: new URL("../migrations/future-erp/20261021040000_add_bank_statement_lifecycle.sql", import.meta.url),
  fiscalDiagnosticsV34: new URL("../migrations/future-erp/20261021030000_add_fiscal_diagnostic_indexes.sql", import.meta.url),
  vendorBillAuditV33: new URL("../migrations/future-erp/20261021020000_add_vendor_bill_audit_index.sql", import.meta.url),
  vendorBillPaymentHoldsV32: new URL("../migrations/future-erp/20261021010000_add_vendor_bill_payment_holds.sql", import.meta.url),
  receiptCollectionLookupV31: new URL("../migrations/future-erp/20261020040000_add_receipt_collection_lookup.sql", import.meta.url),
  invoiceAuditReadsV30: new URL("../migrations/future-erp/20261020030000_add_invoice_audit_read_indexes.sql", import.meta.url),
  invoiceDateCorrectionsV29: new URL("../migrations/future-erp/20261020020000_add_invoice_date_corrections.sql", import.meta.url),
  nativeCustomerPaymentReturnsV28: new URL("../migrations/future-erp/20261020010000_add_native_customer_payment_returns.sql", import.meta.url),
  customerPaymentCorrectionReplayV27: new URL("../migrations/future-erp/20261003020000_scope_customer_payment_correction_replay.sql", import.meta.url),
  customerPaymentCorrectionsV26: new URL("../migrations/future-erp/20261003010000_add_customer_payment_corrections.sql", import.meta.url),
  inactiveMappedAccountsV25: new URL("../migrations/future-erp/20260915010000_allow_inactive_mapped_accounts.sql", import.meta.url),
  commercialDocumentDetailV24: new URL("../migrations/future-erp/20260911010000_commercial_document_detail.sql", import.meta.url),
  customerDepositInvoiceApplicationsV23: new URL(
    "../migrations/future-erp/20260826010000_add_customer_deposit_invoice_applications.sql",
    import.meta.url
  )
} as const;

function migration(
  migrationId: string,
  name: string,
  fromVersion: number,
  toVersion: number,
  fileUrl: URL
): PostgresMigrationDefinition {
  const sql = readFileSync(fileUrl, "utf8");
  return {
    migrationId,
    name,
    fromVersion,
    toVersion,
    sql,
    checksum: sha256(sql)
  };
}

export const POSTGRES_MIGRATIONS: readonly PostgresMigrationDefinition[] = [
  migration(
    "20260620000000_create_erp_financials_canonical_schema",
    "Create ERP Financials canonical schema v6",
    0,
    6,
    migrationFiles.bootstrapV6
  ),
  migration(
    "20260812000000_scope_report_snapshots",
    "Scope report snapshots by company and source",
    6,
    7,
    migrationFiles.snapshotScopeV7
  ),
  migration(
    "20260812010000_add_schema_migration_ledger",
    "Add ordered schema migration ledger",
    7,
    8,
    migrationFiles.migrationLedgerV8
  ),
  migration(
    "20260812020000_add_scoped_financial_integrity",
    "Add database-enforced scoped financial integrity",
    8,
    9,
    migrationFiles.scopedIntegrityV9
  ),
  migration(
    "20260812030000_add_financial_lifecycle_events",
    "Add immutable financial authorization and lifecycle events",
    9,
    10,
    migrationFiles.auditLifecycleV10
  ),
  migration(
    "20260812040000_add_fiscal_period_controls",
    "Add fiscal periods, posting locks, and close controls",
    10,
    11,
    migrationFiles.fiscalControlsV11
  ),
  migration(
    "20260812050000_add_journal_lifecycle_links",
    "Add immutable journal reversal and replacement links",
    11,
    12,
    migrationFiles.journalLifecycleV12
  ),
  migration(
    "20260812060000_add_atomic_subledgers",
    "Add atomic subledger documents and applications",
    12,
    13,
    migrationFiles.atomicSubledgersV13
  ),
  migration(
    "20260812070000_add_sdk_v1_foundation",
    "Add reporting books, unified matching evidence, invoice detail, outbox, and bank reconciliation foundation",
    13,
    14,
    migrationFiles.sdkV1FoundationV14
  ),
  migration(
    "20260815010000_add_receivables_provenance_reads",
    "Add immutable invoice unit-cost provenance",
    14,
    15,
    migrationFiles.receivablesProvenanceV15
  ),
  migration(
    "20260815020000_add_general_ledger_contract",
    "Add bounded general-ledger reads and versioned reporting-book accounts",
    15,
    16,
    migrationFiles.generalLedgerContractV16
  ),
  migration(
    "20260815030000_add_write_off_invoice_applications",
    "Add canonical write-off-to-invoice applications",
    16,
    17,
    migrationFiles.writeOffInvoiceApplicationsV17
  ),
  migration(
    "20260816010000_add_bill_payment_disbursements",
    "Add canonical scheduled and cleared bill payment disbursements",
    17,
    18,
    migrationFiles.billPaymentDisbursementsV18
  ),
  migration(
    "20260819010000_add_imported_operational_document_types",
    "Add imported operational document and vendor-credit application types",
    18,
    19,
    migrationFiles.importedOperationalDocumentsV19
  ),
  migration(
    "20260821010000_add_subledger_line_customers",
    "Preserve customer allocations on imported subledger lines",
    19,
    20,
    migrationFiles.subledgerLineCustomersV20
  ),
  migration(
    "20260823010000_add_source_import_reset_guard",
    "Add transaction-scoped external source import reset guard",
    20,
    21,
    migrationFiles.sourceImportResetV21
  ),
  migration(
    "20260825010000_add_bank_statement_line_unignore",
    "Add audited reversible ignored bank statement line lifecycle",
    21,
    22,
    migrationFiles.bankStatementLineUnignoreV22
  ),
  migration(
    "20260826010000_add_customer_deposit_invoice_applications",
    "Allow customer deposits to satisfy invoice credits",
    22,
    23,
    migrationFiles.customerDepositInvoiceApplicationsV23
  ),
  migration("20260911010000_commercial_document_detail", "Preserve signed commercial detail and provider precision", 23, 24, migrationFiles.commercialDocumentDetailV24),
  migration("20260915010000_allow_inactive_mapped_accounts", "Retain inactive reporting-book account mappings", 24, 25, migrationFiles.inactiveMappedAccountsV25),
  migration("20261003010000_add_customer_payment_corrections", "Atomic imported customer payment correction and replay tombstones", 25, 26, migrationFiles.customerPaymentCorrectionsV26),
  migration("20261003020000_scope_customer_payment_correction_replay", "Scope payment correction replay to immutable affected records", 26, 27, migrationFiles.customerPaymentCorrectionReplayV27),
  migration("20261020010000_add_native_customer_payment_returns", "Atomic native receipt return settlements", 27, 28, migrationFiles.nativeCustomerPaymentReturnsV28),
  migration("20261020020000_add_invoice_date_corrections", "Audited native invoice date restatement", 28, 29, migrationFiles.invoiceDateCorrectionsV29),
  migration("20261020030000_add_invoice_audit_read_indexes", "Scoped invoice lifecycle audit pagination indexes", 29, 30, migrationFiles.invoiceAuditReadsV30),
  migration("20261020040000_add_receipt_collection_lookup", "Scoped native receipt collection reference lookup", 30, 31, migrationFiles.receiptCollectionLookupV31),
  migration("20261021010000_add_vendor_bill_payment_holds", "Canonical vendor bill payment holds", 31, 32, migrationFiles.vendorBillPaymentHoldsV32),
  migration("20261021020000_add_vendor_bill_audit_index", "Indexed vendor bill payment audit lookup", 32, 33, migrationFiles.vendorBillAuditV33),
  migration("20261021030000_add_fiscal_diagnostic_indexes", "Indexed source fiscal diagnostics", 33, 34, migrationFiles.fiscalDiagnosticsV34),
  migration("20261021040000_add_bank_statement_lifecycle", "Canonical manual statement lifecycle and clearing evidence", 34, 35, migrationFiles.bankStatementsV35),
  migration("20261021050000_add_canonical_close_certificates", "Immutable canonical fiscal close certificates and control totals", 35, 36, migrationFiles.closeCertificatesV36),
  migration("20261021060000_add_accounting_source_revisions", "Database-managed accounting approval freshness", 36, 37, migrationFiles.sourceRevisionsV37),
  migration("20261021070000_add_journal_posting_read_index", "Indexed canonical journal posting detail", 37, 38, migrationFiles.journalPostingReadV38),
  migration("20261022010000_allow_overdue_vendor_bill_recognition", "Preserve contractual due dates for late vendor bill recognition", 38, 39, migrationFiles.overdueVendorBillsV39),
  migration("20261022020000_preserve_invoice_cancellation_applications", "Keep cancellation credit applications attached to their invoices", 39, 40, migrationFiles.invoiceCancellationV40),
  migration("20261022030000_allow_overdue_invoice_recognition", "Preserve contractual invoice due dates independently of posting dates", 40, 41, migrationFiles.overdueInvoicesV41),
  migration("20261022040000_track_invoice_read_revisions", "Invalidate invoice read cursors on draft lines and delivery changes", 41, 42, migrationFiles.invoiceReadRevisionsV42),
  migration("20261022050000_add_invoice_component_accounts","Retain explicit invoice tax and discount posting accounts",42,43,migrationFiles.invoiceComponentAccountsV43),
  migration("20261022060000_add_cash_flow_purpose_corrections","Audited native cash purpose restatement",43,44,migrationFiles.cashFlowPurposeV44),
  migration("20261022070000_add_cash_transaction_lookup","Scoped cash transaction document lookup",44,45,migrationFiles.cashTransactionIndexV45),
  migration("20261023010000_separate_invoice_recognition_dates","Separate contractual invoice dates and accrual recognition",45,46,migrationFiles.invoiceRecognitionV46),
  migration("20261023020000_guard_receipt_application_dates","Prevent allocations before cash receipt",46,47,migrationFiles.receiptApplicationDatesV47),
  migration("20261023030000_add_payment_page_indexes","Ordered payment page membership",47,48,migrationFiles.paymentPagesV48),
  migration("20261023040000_add_accounting_access_control","Durable database-wide accounting maintenance",48,49,migrationFiles.accountingAccessV49),
  migration("20261031010000_add_cross_source_customer_settlement","Reviewed native receipt settlement of historical invoices",49,50,migrationFiles.crossSourceSettlementV50),
  migration("20261031020000_preserve_provider_application_refresh","Preserve provider application refresh balance deltas",50,51,migrationFiles.providerApplicationRefreshV51),
  migration("20261031030000_add_cross_source_vendor_settlement", "Reviewed native payment settlement of historical vendor bills", 51, 52, migrationFiles.crossSourceVendorV52),
  migration("20261103010000_add_atomic_credit_refunds", "Atomic credit-funded refunds", 52, 53, migrationFiles.creditRefundV53),
  migration("20261103020000_add_source_aware_credit_funding", "Source-aware independently reviewed credit funding", 53, 54, migrationFiles.sourceCreditV54),
  migration("20261103030000_add_imported_payment_funding", "Independently reviewed imported payment funding", 54, 55, migrationFiles.importedPaymentV55),
  migration("20261104010000_signed_vendor_components", "Preserve signed explicit vendor tax components", 55, 56, migrationFiles.vendorComponentsV56),
  migration("20261106010000_native_receipt_void", "Protect native receipt void evidence", 56, 57, migrationFiles.nativeReceiptVoidV57),
  migration("20261106020000_attested_settlement", "Attested settlement-only replacement and retirement protection", 57, 58, migrationFiles.attestedSettlementV58),
  migration("20261115010000_signed_quickbooks_document_kinds", "Signed QuickBooks document kind provenance", 58, 59, migrationFiles.signedQuickBooksV59),
  migration("20261116010000_lifecycle_event_type_index", "Bound lifecycle guard lookups by event type", 59, 60, migrationFiles.lifecycleTypeV60),
  migration("20261116020000_journal_subledger_settlement", "Journal party and control-account subledger settlements", 60, 61, migrationFiles.journalSettlementV61),
  migration("20261116030000_pooled_journal_settlement", "Retain independent credit and cash settlement legs", 61, 62, migrationFiles.pooledSettlementV62),
  migration("20261116040000_purchase_control_settlement", "Settle customer control balances on purchase checks", 62, 63, migrationFiles.purchaseSettlementV63),
  migration("20261120010000_payable_purchase_deposit_settlement", "Settle vendor control balances on purchase checks and deposits", 63, 64, migrationFiles.payablePurchaseDepositSettlementV64),
  migration("20261120020000_subledger_document_source_transaction_index", "Bound full-sync cleanup lookups by source transaction", 64, 65, migrationFiles.subledgerDocumentSourceTransactionV65),
  migration("20261208010000_allow_historical_overlap", "Allow active reporting sources to opt into historical overlap", 65, 66, migrationFiles.historicalOverlapV66)
] as const;

export async function planPostgresMigrations(
  client: PostgresQueryClient,
  options: PlanPostgresMigrationsOptions = {}
): Promise<PostgresMigrationPlan> {
  assertMigrationRegistry(POSTGRES_MIGRATIONS);
  const appliedMigrations = await loadAppliedMigrationsIfPresent(client);
  const historyValidation = validateMigrationRows(appliedMigrations, POSTGRES_MIGRATIONS);
  if (!historyValidation.compatible) {
    throw migrationHistoryDriftError(historyValidation.issues);
  }
  const detectedVersion =
    appliedMigrations.length === 0 ? await detectLegacySchemaVersion(client) : latestAppliedVersion(appliedMigrations);
  const targetVersion = options.targetVersion ?? POSTGRES_CANONICAL_SCHEMA_MANIFEST.schemaVersion;
  const pendingMigrations = migrationPath(detectedVersion, targetVersion, POSTGRES_MIGRATIONS);

  return {
    currentVersion: detectedVersion,
    targetVersion,
    pendingMigrations,
    appliedMigrations,
    requiresBaselineAdoption: appliedMigrations.length === 0 && detectedVersion > 0
  };
}

export async function migratePostgresSchema(
  runner: PostgresMigrationTransactionRunner,
  options: MigratePostgresSchemaOptions
): Promise<MigratePostgresSchemaResult> {
  assertNonEmpty(options.appliedByRef, "appliedByRef");

  if (options.dryRun === true) {
    return runner.transaction(async (client) => {
      const plan = await planPostgresMigrations(client, options);
      return { ...plan, executed: false, applied: [] };
    });
  }

  return runner.transaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [migrationLockKey]);

    const initialVersion = await detectLegacySchemaVersion(client);
    await ensureMigrationLedger(client);
    let appliedMigrations = await loadAppliedMigrations(client);
    let adoptedBaselineVersion: number | undefined;

    if (appliedMigrations.length === 0 && initialVersion > 0) {
      if (
        initialVersion !== 6 &&
        initialVersion !== 7 &&
        initialVersion !== 8 &&
        initialVersion !== 9 &&
        initialVersion !== 10 &&
        initialVersion !== 11 &&
        initialVersion !== 12 &&
        initialVersion !== 13 &&
        initialVersion !== 14
      ) {
        throw new PostgresMigrationError(
          "unsupported_legacy_schema",
          `Cannot adopt unversioned ERP Financials schema version ${String(initialVersion)}`
        );
      }
      const baseline = await recordBaseline(client, initialVersion, options.appliedByRef);
      appliedMigrations = [baseline];
      adoptedBaselineVersion = initialVersion;
    }

    const historyValidation = validateMigrationRows(appliedMigrations, POSTGRES_MIGRATIONS);
    if (!historyValidation.compatible) {
      throw migrationHistoryDriftError(historyValidation.issues);
    }

    const currentVersion = appliedMigrations.length === 0 ? initialVersion : latestAppliedVersion(appliedMigrations);
    const targetVersion = options.targetVersion ?? POSTGRES_CANONICAL_SCHEMA_MANIFEST.schemaVersion;
    const pendingMigrations = migrationPath(currentVersion, targetVersion, POSTGRES_MIGRATIONS);
    const newlyApplied: AppliedPostgresMigration[] = [];

    for (const definition of pendingMigrations) {
      const startedAt = Date.now();
      await client.query(definition.sql);
      newlyApplied.push(
        await recordMigration(client, definition, Math.max(0, Date.now() - startedAt), options.appliedByRef)
      );
    }

    if (targetVersion === POSTGRES_CANONICAL_SCHEMA_MANIFEST.schemaVersion) {
      const schemaValidation = await validatePostgresSchema(client);
      if (!schemaValidation.compatible) {
        throw new PostgresMigrationError(
          "schema_validation_failed",
          schemaValidationMessage(schemaValidation.issues)
        );
      }
    }

    return {
      currentVersion,
      targetVersion,
      pendingMigrations,
      appliedMigrations,
      requiresBaselineAdoption: adoptedBaselineVersion !== undefined,
      ...(adoptedBaselineVersion === undefined ? {} : { adoptedBaselineVersion }),
      executed: true,
      applied: newlyApplied
    };
  });
}

export async function validatePostgresMigrationHistory(
  client: PostgresQueryClient
): Promise<PostgresMigrationHistoryValidation> {
  assertMigrationRegistry(POSTGRES_MIGRATIONS);
  const appliedMigrations = await loadAppliedMigrationsIfPresent(client);
  const validation = validateMigrationRows(appliedMigrations, POSTGRES_MIGRATIONS);
  if (appliedMigrations.length > 0) {
    return validation;
  }
  const detectedVersion = await detectLegacySchemaVersion(client);
  if (detectedVersion === 0) {
    return validation;
  }
  return {
    ...validation,
    compatible: false,
    currentVersion: detectedVersion,
    issues: [
      {
        kind: "unversioned_schema",
        migrationId: `unversioned:v${String(detectedVersion)}`,
        message: `ERP Financials schema v${String(detectedVersion)} exists without migration history; run migratePostgresSchema to adopt it`
      }
    ]
  };
}

function validateMigrationRows(
  appliedMigrations: readonly AppliedPostgresMigration[],
  registry: readonly PostgresMigrationDefinition[]
): PostgresMigrationHistoryValidation {
  const issues: PostgresMigrationHistoryIssue[] = [];
  const registryById = new Map(registry.map((entry) => [entry.migrationId, entry]));
  let expectedFromVersion = 0;

  for (const applied of [...appliedMigrations].sort((left, right) => left.toVersion - right.toVersion)) {
    if (applied.fromVersion !== expectedFromVersion) {
      issues.push({
        kind: "non_contiguous_history",
        migrationId: applied.migrationId,
        message: `Migration ${applied.migrationId} starts at v${String(applied.fromVersion)} after v${String(expectedFromVersion)}`
      });
    }
    expectedFromVersion = applied.toVersion;

    if (applied.baseline) {
      const expectedBaselineId = `baseline:v${String(applied.toVersion)}`;
      if (
        applied.migrationId !== expectedBaselineId ||
        applied.fromVersion !== 0 ||
        applied.checksum !== sha256(`${expectedBaselineId}:${namespace}`)
      ) {
        issues.push({
          kind: "definition_mismatch",
          migrationId: applied.migrationId,
          message: `Baseline migration ${applied.migrationId} does not match its immutable package identity`
        });
      }
      continue;
    }
    const definition = registryById.get(applied.migrationId);
    if (definition === undefined) {
      issues.push({
        kind: "unknown_migration",
        migrationId: applied.migrationId,
        message: `Applied migration ${applied.migrationId} is not present in the package registry`
      });
      continue;
    }
    if (definition.checksum !== applied.checksum) {
      issues.push({
        kind: "checksum_mismatch",
        migrationId: applied.migrationId,
        message: `Applied migration ${applied.migrationId} checksum does not match the immutable package migration`
      });
    }
    if (
      definition.fromVersion !== applied.fromVersion ||
      definition.toVersion !== applied.toVersion ||
      definition.name !== applied.name
    ) {
      issues.push({
        kind: "definition_mismatch",
        migrationId: applied.migrationId,
        message: `Applied migration ${applied.migrationId} version bounds or name do not match the package registry`
      });
    }
  }

  const currentVersion = appliedMigrations.length === 0 ? 0 : latestAppliedVersion(appliedMigrations);
  const targetVersion = POSTGRES_CANONICAL_SCHEMA_MANIFEST.schemaVersion;
  if (currentVersion > targetVersion) {
    issues.push({
      kind: "version_ahead_of_package",
      migrationId: appliedMigrations.at(-1)?.migrationId ?? "unknown",
      message: `Database schema v${String(currentVersion)} is ahead of package schema v${String(targetVersion)}`
    });
  }

  return {
    compatible: issues.length === 0,
    currentVersion,
    targetVersion,
    appliedMigrations,
    issues
  };
}

function migrationHistoryDriftError(
  issues: readonly PostgresMigrationHistoryIssue[]
): PostgresMigrationError {
  return new PostgresMigrationError(
    "migration_history_drift",
    issues.map((issue) => issue.message).join("; ")
  );
}

function assertMigrationRegistry(registry: readonly PostgresMigrationDefinition[]): void {
  const ids = new Set<string>();
  const fromVersions = new Set<number>();
  const toVersions = new Set<number>();
  let expectedFromVersion = 0;
  for (const entry of registry) {
    if (ids.has(entry.migrationId) || fromVersions.has(entry.fromVersion) || toVersions.has(entry.toVersion)) {
      throw new PostgresMigrationError("invalid_registry", `Duplicate migration path entry ${entry.migrationId}`);
    }
    if (
      entry.fromVersion !== expectedFromVersion ||
      entry.toVersion <= entry.fromVersion ||
      !/^[a-f0-9]{64}$/.test(entry.checksum)
    ) {
      throw new PostgresMigrationError("invalid_registry", `Invalid migration definition ${entry.migrationId}`);
    }
    ids.add(entry.migrationId);
    fromVersions.add(entry.fromVersion);
    toVersions.add(entry.toVersion);
    expectedFromVersion = entry.toVersion;
  }
  if (expectedFromVersion !== POSTGRES_CANONICAL_SCHEMA_MANIFEST.schemaVersion) {
    throw new PostgresMigrationError(
      "invalid_registry",
      `Migration registry ends at v${String(expectedFromVersion)} instead of canonical schema v${String(POSTGRES_CANONICAL_SCHEMA_MANIFEST.schemaVersion)}`
    );
  }
}

function migrationPath(
  currentVersion: number,
  targetVersion: number,
  registry: readonly PostgresMigrationDefinition[]
): readonly PostgresMigrationDefinition[] {
  if (!Number.isInteger(targetVersion) || targetVersion < currentVersion) {
    throw new PostgresMigrationError(
      "unreachable_target",
      `Cannot migrate ERP Financials schema from v${String(currentVersion)} to v${String(targetVersion)}`
    );
  }

  const byFromVersion = new Map(registry.map((entry) => [entry.fromVersion, entry]));
  const path: PostgresMigrationDefinition[] = [];
  let cursor = currentVersion;
  while (cursor < targetVersion) {
    const next = byFromVersion.get(cursor);
    if (next === undefined || next.toVersion > targetVersion) {
      throw new PostgresMigrationError(
        "unreachable_target",
        `No ordered ERP Financials migration path from v${String(cursor)} to v${String(targetVersion)}`
      );
    }
    path.push(next);
    cursor = next.toVersion;
  }
  return path;
}

async function detectLegacySchemaVersion(client: PostgresQueryClient): Promise<number> {
  const snapshotTable = await client.query<{ readonly relation_name: string | null }>(
    "select to_regclass($1) as relation_name",
    [`${namespace}.report_snapshots`]
  );
  if (snapshotTable.rows[0]?.relation_name == null) {
    return 0;
  }

  const columns = await client.query<{ readonly column_name: string }>(
    `select column_name
from information_schema.columns
where table_schema = $1 and table_name = 'report_snapshots' and column_name = any($2::text[])
order by column_name`,
    [namespace, ["company_id", "source_id"]]
  );
  const scopedColumns = new Set(columns.rows.map((row) => row.column_name));
  if (scopedColumns.size === 0) {
    return 6;
  }
  if (scopedColumns.has("company_id") && scopedColumns.has("source_id")) {
    const v9Columns = await client.query<{ readonly column_name: string }>(
      `select column_name
from information_schema.columns
where table_schema = $1
  and ((table_name = 'transaction_lines' and column_name = 'source_id')
    or (table_name = 'report_snapshot_lines' and column_name in ('company_id', 'source_id'))
    or (table_name = 'report_snapshot_totals' and column_name in ('company_id', 'source_id')))
order by table_name, column_name`,
      [namespace]
    );
    if (v9Columns.rows.length === 5 && (await relationExists(client, `${namespace}.company_sources`))) {
      if (!(await relationExists(client, `${namespace}.financial_lifecycle_events`))) {
        return 9;
      }
      const hasFiscalControls = (await relationExists(client, `${namespace}.fiscal_periods`)) &&
        (await relationExists(client, `${namespace}.accounting_book_controls`))
      if (!hasFiscalControls) {
        return 10;
      }
      if (!(await relationExists(client, `${namespace}.journal_entry_links`))) {
        return 11;
      }
      if (
        !(await relationExists(client, `${namespace}.subledger_documents`)) ||
        !(await relationExists(client, `${namespace}.subledger_applications`))
      ) {
        return 12;
      }
      return (await relationExists(client, `${namespace}.reporting_books`)) &&
        (await relationExists(client, `${namespace}.financial_outbox`))
        ? 14
        : 13;
    }
    // An empty ledger can exist after an interrupted/manual bootstrap. The
    // ledger itself is the v8 change, but without a durable migration row we
    // intentionally adopt the database as v7 and replay the idempotent v8
    // migration so version provenance is never inferred from table existence.
    return 7;
  }
  throw new PostgresMigrationError(
    "unsupported_legacy_schema",
    "Unversioned report_snapshots has only part of the required company/source scope"
  );
}

async function ensureMigrationLedger(client: PostgresQueryClient): Promise<void> {
  await client.query(`create schema if not exists "${namespace}"`);
  await client.query(readFileSync(migrationFiles.migrationLedgerV8, "utf8"));
}

async function loadAppliedMigrationsIfPresent(client: PostgresQueryClient): Promise<readonly AppliedPostgresMigration[]> {
  return (await relationExists(client, `${namespace}.schema_migrations`)) ? loadAppliedMigrations(client) : [];
}

async function relationExists(client: PostgresQueryClient, relation: string): Promise<boolean> {
  const result = await client.query<{ readonly relation_name: string | null }>(
    "select to_regclass($1) as relation_name",
    [relation]
  );
  return result.rows[0]?.relation_name != null;
}

async function loadAppliedMigrations(client: PostgresQueryClient): Promise<readonly AppliedPostgresMigration[]> {
  const result = await client.query(
    `select "migration_id", "from_version", "to_version", "name", "checksum", "manifest_version", "execution_ms", "applied_by_ref", "applied_at"
from "${namespace}"."schema_migrations"
order by "to_version", "migration_id"`
  );
  return result.rows.map(appliedMigrationFromRow);
}

async function recordBaseline(
  client: PostgresQueryClient,
  version: number,
  appliedByRef: string
): Promise<AppliedPostgresMigration> {
  const migrationId = `baseline:v${String(version)}`;
  const definition: PostgresMigrationDefinition = {
    migrationId,
    name: `Adopt existing unversioned ERP Financials schema v${String(version)}`,
    fromVersion: 0,
    toVersion: version,
    sql: "",
    checksum: sha256(`${migrationId}:${namespace}`)
  };
  return recordMigration(client, definition, 0, appliedByRef);
}

async function recordMigration(
  client: PostgresQueryClient,
  definition: PostgresMigrationDefinition,
  executionMs: number,
  appliedByRef: string
): Promise<AppliedPostgresMigration> {
  const result = await client.query(
    `insert into "${namespace}"."schema_migrations" (
  "migration_id", "from_version", "to_version", "name", "checksum", "manifest_version", "execution_ms", "applied_by_ref"
) values ($1, $2, $3, $4, $5, $6, $7, $8)
returning "migration_id", "from_version", "to_version", "name", "checksum", "manifest_version", "execution_ms", "applied_by_ref", "applied_at"`,
    [
      definition.migrationId,
      definition.fromVersion,
      definition.toVersion,
      definition.name,
      definition.checksum,
      POSTGRES_CANONICAL_SCHEMA_MANIFEST.manifestVersion,
      executionMs,
      appliedByRef
    ]
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`Migration ledger did not return ${definition.migrationId}`);
  }
  return appliedMigrationFromRow(row);
}

function appliedMigrationFromRow(row: Readonly<Record<string, unknown>>): AppliedPostgresMigration {
  const migrationId = requiredString(row.migration_id, "migration_id");
  return {
    migrationId,
    fromVersion: requiredInteger(row.from_version, "from_version"),
    toVersion: requiredInteger(row.to_version, "to_version"),
    name: requiredString(row.name, "name"),
    checksum: requiredString(row.checksum, "checksum"),
    manifestVersion: requiredString(row.manifest_version, "manifest_version"),
    executionMs: requiredInteger(row.execution_ms, "execution_ms"),
    appliedByRef: requiredString(row.applied_by_ref, "applied_by_ref"),
    appliedAt: requiredDateTime(row.applied_at, "applied_at"),
    baseline: migrationId.startsWith("baseline:v")
  };
}

function latestAppliedVersion(applied: readonly AppliedPostgresMigration[]): number {
  return applied.reduce((latest, entry) => Math.max(latest, entry.toVersion), 0);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Migration row ${field} must be a non-empty string`);
  }
  return value;
}

function requiredInteger(value: unknown, field: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed)) {
    throw new Error(`Migration row ${field} must be an integer`);
  }
  return parsed;
}

function requiredDateTime(value: unknown, field: string): string {
  const dateTime = value instanceof Date ? value.toISOString() : requiredString(value, field);
  if (Number.isNaN(Date.parse(dateTime))) {
    throw new Error(`Migration row ${field} must be an ISO date-time`);
  }
  return dateTime;
}

function assertNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${field} must not be empty`);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function schemaValidationMessage(issues: readonly PostgresSchemaValidationIssue[]): string {
  const firstIssues = issues.slice(0, 10).map((issue) => issue.message);
  return `Migrated schema failed compatibility validation: ${firstIssues.join("; ")}${issues.length > 10 ? "; additional issues omitted" : ""}`;
}
