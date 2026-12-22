import { inject, Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { ApiService } from '../../../core/services/api.service';
import { API_ENDPOINTS } from '../../../core/constants/api-endpoints.const';
import { PagedResponse } from '../../../core/models/api-response.model';
import {
  withCache,
  withCacheBypass,
  withCacheInvalidate,
  withInlineHandling,
  withSkipLoader,
} from '../../../core/http/http-context.tokens';
import { toList, toPaged } from '../../../core/utils/api-list.util';
import {
  CompanyBalanceEntrySource,
  CompanyBalanceTransactionDto,
  CompanyBalanceTransactionPayload,
  ConsolidateHistoricalReport,
  CreateShareholderPayload,
  ReconcileHistoricalReport,
  Shareholder,
  ShareholdersQuery,
  ShareholdersSummary,
  UpdateShareholderPayload,
} from '../models/shareholder.model';
import {
  CreateProfitSettlementPayload,
  ProfitSettlement,
  ProfitSettlementPreview,
  ProfitSettlementPreviewQuery,
  ProfitSettlementRow,
  ProfitSettlementsQuery,
  ProfitRoundingFixResult,
} from '../models/profit-settlement.model';
import {
  CapitalizeAllProfitsPayload,
  CapitalizeAllProfitsResult,
  CapitalizeProfitPayload,
  CapitalTransaction,
  CapitalTransactionsQuery,
  CreateCapitalTransactionPayload,
  UpdateCapitalTransactionPayload,
} from '../models/capital-transaction.model';
import {
  ShareholderStatement,
  StatementQuery,
} from '../models/shareholder-statement.model';
import {
  CompanyProfitStatement,
  CompanyProfitStatementQuery,
} from '../models/company-profit-statement.model';
import { ShareholderTreasuryLookup } from '../models/shareholder-treasury-lookup.model';

/**
 * A shareholder's contribution moves capital-treasury money and recomputes
 * every partner's `ownedPercentage`, so writes invalidate both the
 * shareholders list and the treasury scope — balances refetch everywhere.
 */
const SHAREHOLDERS_CACHE_KEY = 'shareholder';
const TREASURY_CACHE_KEY = 'treasur';
/**
 * `dashboard/company-profit-statement` matches neither key above, yet every
 * capital/profit write moves the company balance — so it gets its own scope.
 */
const COMPANY_STATEMENT_CACHE_KEY = 'company-profit-statement';

/** Scopes dropped by any write that moves money or shifts ownership %. */
const MONEY_WRITE_SCOPES = [
  SHAREHOLDERS_CACHE_KEY,
  TREASURY_CACHE_KEY,
  COMPANY_STATEMENT_CACHE_KEY,
] as const;

/** Short TTL: ownership percentages shift whenever any partner is added/removed. */
const SHAREHOLDERS_TTL_MS = 60 * 1000;

@Injectable({ providedIn: 'root' })
export class ShareholdersService {
  private readonly api = inject(ApiService);

  list(query: ShareholdersQuery = {}): Observable<PagedResponse<Shareholder>> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.base, {
        params: this.toParams(query),
        context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
      })
      .pipe(toPaged<Shareholder>());
  }

  /** User-driven refresh — bypasses the in-memory cache. */
  refresh(query: ShareholdersQuery = {}): Observable<PagedResponse<Shareholder>> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.base, {
        params: this.toParams(query),
        context: withCacheBypass(withCache({ ttlMs: SHAREHOLDERS_TTL_MS })),
      })
      .pipe(toPaged<Shareholder>());
  }

  getById(id: number): Observable<Shareholder> {
    return this.api.get<Shareholder>(API_ENDPOINTS.shareholders.byId(id), {
      context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
    });
  }

  create(payload: CreateShareholderPayload): Observable<Shareholder> {
    return this.api.post<Shareholder>(
      API_ENDPOINTS.shareholders.base,
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  update(
    id: number,
    payload: UpdateShareholderPayload,
  ): Observable<Shareholder> {
    return this.api.put<Shareholder>(
      API_ENDPOINTS.shareholders.byId(id),
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  delete(id: number): Observable<{ message: string }> {
    return this.api.delete<{ message: string }>(
      API_ENDPOINTS.shareholders.byId(id),
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  // ─────────────── summary + company balance ───────────────

  /** Headline totals — `totalIncludingCompany` drives the list header. */
  summary(force = false): Observable<ShareholdersSummary> {
    const cache = withCache({ ttlMs: SHAREHOLDERS_TTL_MS });
    return this.api.get<ShareholdersSummary>(API_ENDPOINTS.shareholders.summary, {
      context: force ? withCacheBypass(cache) : cache,
    });
  }

  /**
   * Direct deposit/withdrawal on the company balance. Surfaces as an ordinary
   * treasury operation, so both scopes are invalidated.
   */
  createCompanyBalanceTransaction(
    payload: CompanyBalanceTransactionPayload,
  ): Observable<CompanyBalanceTransactionDto> {
    return this.api.post<CompanyBalanceTransactionDto>(
      API_ENDPOINTS.shareholders.companyBalanceTransactions,
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Edits an editable company-balance line in place — a deposit/withdrawal, any
   * payment voucher, or a legacy transfer out of the company balance (`source`
   * tells the server which ledger `id` belongs to). A null `treasuryId` keeps
   * the current treasury; a null `capitalClassificationId` clears the tag.
   * Reverses and re-applies the movement, so both scopes are invalidated.
   */
  updateCompanyBalanceTransaction(
    id: number,
    source: CompanyBalanceEntrySource,
    payload: CompanyBalanceTransactionPayload,
  ): Observable<CompanyBalanceTransactionDto> {
    return this.api.put<CompanyBalanceTransactionDto>(
      API_ENDPOINTS.shareholders.companyBalanceTransactionById(id),
      payload,
      {
        params: { source },
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Deletes an editable company-balance line — reverses its effect on the
   * company balance and on the treasury. Invalidates both scopes.
   */
  deleteCompanyBalanceTransaction(
    id: number,
    source: CompanyBalanceEntrySource,
  ): Observable<{ message: string }> {
    return this.api.delete<{ message: string }>(
      API_ENDPOINTS.shareholders.companyBalanceTransactionById(id),
      {
        params: { source },
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Admin maintenance: folds historical per-profit company rows into
   * consolidated vouchers. Idempotent — safe to re-run.
   */
  consolidateHistoricalCompanyBalance(): Observable<ConsolidateHistoricalReport> {
    return this.api.post<ConsolidateHistoricalReport>(
      API_ENDPOINTS.shareholders.companyBalanceConsolidate,
      {},
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /** One-time admin migration: returns legacy company cash to the operating treasuries. */
  reconcileHistoricalCompanyBalance(): Observable<ReconcileHistoricalReport> {
    return this.api.post<ReconcileHistoricalReport>(
      API_ENDPOINTS.shareholders.companyBalanceReconcile,
      {},
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  private toParams(query: ShareholdersQuery): Record<string, unknown> {
    return {
      PageIndex: query.pageIndex ?? 1,
      PageSize: query.pageSize ?? 10,
      search: query.search?.trim() || undefined,
    };
  }

  // ─────────────── profit settlements ───────────────

  /**
   * Dry-run of the next distribution. Never cached (it must reflect the live
   * profits balance) and runs without the global loader so the modal can show
   * its own spinner. `lines` is paginated/searchable server-side; the totals
   * stay whole-population regardless of `query`.
   */
  previewSettlement(
    query: ProfitSettlementPreviewQuery = {},
  ): Observable<ProfitSettlementPreview> {
    return this.api.get<ProfitSettlementPreview>(
      API_ENDPOINTS.shareholders.profitSettlementPreview,
      {
        params: this.toPreviewParams(query),
        context: withSkipLoader(),
      },
    );
  }

  private toPreviewParams(
    query: ProfitSettlementPreviewQuery,
  ): Record<string, unknown> {
    return {
      PageIndex: query.pageIndex ?? 1,
      PageSize: query.pageSize ?? 10,
      search: query.search?.trim() || undefined,
    };
  }

  /**
   * Executes the distribution as a ledger-only entry (no cash leaves any
   * treasury). Invalidates shareholders (profit totals) and treasury scopes.
   */
  settleProfits(
    payload: CreateProfitSettlementPayload,
  ): Observable<ProfitSettlement> {
    return this.api.post<ProfitSettlement>(
      API_ENDPOINTS.shareholders.profitSettlement,
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Admin maintenance: books sub-1.00 rounding residue left in the profits
   * treasury against the company balance. Idempotent; amounts ≥ 1.00 are
   * left untouched and returned as `NeedsReview`.
   */
  fixSettlementRounding(): Observable<ProfitRoundingFixResult> {
    return this.api.post<ProfitRoundingFixResult>(
      API_ENDPOINTS.shareholders.profitSettlementFixRounding,
      {},
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  listSettlements(
    query: ProfitSettlementsQuery = {},
  ): Observable<PagedResponse<ProfitSettlementRow>> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.profitSettlements, {
        params: this.toSettlementParams(query),
        context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
      })
      .pipe(toPaged<ProfitSettlementRow>());
  }

  refreshSettlements(
    query: ProfitSettlementsQuery = {},
  ): Observable<PagedResponse<ProfitSettlementRow>> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.profitSettlements, {
        params: this.toSettlementParams(query),
        context: withCacheBypass(withCache({ ttlMs: SHAREHOLDERS_TTL_MS })),
      })
      .pipe(toPaged<ProfitSettlementRow>());
  }

  getSettlement(id: number): Observable<ProfitSettlement> {
    return this.api.get<ProfitSettlement>(
      API_ENDPOINTS.shareholders.profitSettlementById(id),
      { context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }) },
    );
  }

  private toSettlementParams(
    query: ProfitSettlementsQuery,
  ): Record<string, unknown> {
    return {
      PageIndex: query.pageIndex ?? 1,
      PageSize: query.pageSize ?? 10,
    };
  }

  // ─────────────── capital movements ───────────────

  /**
   * Rolls part of a shareholder's accrued profit into their capital. A
   * ledger-only entry (no cash moves) that still shifts capital/profit figures
   * everywhere, so it invalidates both scopes.
   */
  capitalizeProfit(
    shareholderId: number,
    payload: CapitalizeProfitPayload,
  ): Observable<CapitalTransaction> {
    return this.api.post<CapitalTransaction>(
      API_ENDPOINTS.shareholders.capitalizeProfit(shareholderId),
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Rolls every shareholder's AccruedProfit into their capital in one shot.
   * Invalidates both shareholders and treasury scopes (balances + percentages shift).
   */
  capitalizeAllProfits(
    payload: CapitalizeAllProfitsPayload,
  ): Observable<CapitalizeAllProfitsResult> {
    return this.api.post<CapitalizeAllProfitsResult>(
      API_ENDPOINTS.shareholders.capitalizeAllProfits,
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Records a deposit (`Receipt`) or withdrawal (`Payment`) against a
   * shareholder's capital, moving money in/out of the chosen treasury.
   * Recomputes every partner's ownership %, so both scopes are invalidated.
   */
  createCapitalTransaction(
    shareholderId: number,
    payload: CreateCapitalTransactionPayload,
  ): Observable<CapitalTransaction> {
    return this.api.post<CapitalTransaction>(
      API_ENDPOINTS.shareholders.capitalTransactions(shareholderId),
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Edits a previously recorded deposit/withdrawal in place (not available for
   * profit-capitalisation rows). Recomputes ownership %, so both scopes are invalidated.
   */
  updateCapitalTransaction(
    shareholderId: number,
    transactionId: number,
    payload: UpdateCapitalTransactionPayload,
  ): Observable<CapitalTransaction> {
    return this.api.put<CapitalTransaction>(
      API_ENDPOINTS.shareholders.capitalTransactionById(shareholderId, transactionId),
      payload,
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  /**
   * Deletes a previously recorded deposit/withdrawal (not available for
   * profit-capitalisation rows). Recomputes ownership %, so both scopes are invalidated.
   */
  deleteCapitalTransaction(
    shareholderId: number,
    transactionId: number,
  ): Observable<{ message: string }> {
    return this.api.delete<{ message: string }>(
      API_ENDPOINTS.shareholders.capitalTransactionById(shareholderId, transactionId),
      {
        context: withInlineHandling(
          withCacheInvalidate(MONEY_WRITE_SCOPES),
        ),
      },
    );
  }

  listCapitalTransactions(
    shareholderId: number,
    query: CapitalTransactionsQuery = {},
  ): Observable<PagedResponse<CapitalTransaction>> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.capitalTransactions(shareholderId), {
        params: this.toCapitalTxParams(query),
        context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
      })
      .pipe(toPaged<CapitalTransaction>());
  }

  refreshCapitalTransactions(
    shareholderId: number,
    query: CapitalTransactionsQuery = {},
  ): Observable<PagedResponse<CapitalTransaction>> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.capitalTransactions(shareholderId), {
        params: this.toCapitalTxParams(query),
        context: withCacheBypass(withCache({ ttlMs: SHAREHOLDERS_TTL_MS })),
      })
      .pipe(toPaged<CapitalTransaction>());
  }

  private toCapitalTxParams(
    query: CapitalTransactionsQuery,
  ): Record<string, unknown> {
    return {
      PageIndex: query.pageIndex ?? 1,
      PageSize: query.pageSize ?? 10,
      classificationId: query.classificationId ?? undefined,
    };
  }

  // ─────────────── shareholder statement ───────────────

  getStatement(
    shareholderId: number,
    query: StatementQuery = {},
  ): Observable<ShareholderStatement> {
    return this.api.get<ShareholderStatement>(
      API_ENDPOINTS.shareholders.statement(shareholderId),
      {
        params: this.toStatementParams(query),
        context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
      },
    );
  }

  refreshStatement(
    shareholderId: number,
    query: StatementQuery = {},
  ): Observable<ShareholderStatement> {
    return this.api.get<ShareholderStatement>(
      API_ENDPOINTS.shareholders.statement(shareholderId),
      {
        params: this.toStatementParams(query),
        context: withCacheBypass(withCache({ ttlMs: SHAREHOLDERS_TTL_MS })),
      },
    );
  }

  private toStatementParams(query: StatementQuery): Record<string, unknown> {
    return {
      PageIndex: query.pageIndex ?? 1,
      PageSize: query.pageSize ?? 10,
      ...(query.fromDate ? { fromDate: query.fromDate } : {}),
      ...(query.toDate ? { toDate: query.toDate } : {}),
      ...(query.transactionType ? { transactionType: query.transactionType } : {}),
      ...(query.classificationId ? { classificationId: query.classificationId } : {}),
    };
  }

  // ─────────────── company profit statement ───────────────

  getCompanyProfitStatement(
    query: CompanyProfitStatementQuery = {},
  ): Observable<CompanyProfitStatement> {
    return this.api.get<CompanyProfitStatement>(
      API_ENDPOINTS.shareholders.companyProfitStatement,
      {
        params: this.toCompanyStatementParams(query),
        context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
      },
    );
  }

  refreshCompanyProfitStatement(
    query: CompanyProfitStatementQuery = {},
  ): Observable<CompanyProfitStatement> {
    return this.api.get<CompanyProfitStatement>(
      API_ENDPOINTS.shareholders.companyProfitStatement,
      {
        params: this.toCompanyStatementParams(query),
        context: withCacheBypass(withCache({ ttlMs: SHAREHOLDERS_TTL_MS })),
      },
    );
  }

  private toCompanyStatementParams(
    query: CompanyProfitStatementQuery,
  ): Record<string, unknown> {
    return {
      PageIndex: query.pageIndex ?? 1,
      PageSize: query.pageSize ?? 10,
      ...(query.fromDate ? { fromDate: query.fromDate } : {}),
      ...(query.toDate ? { toDate: query.toDate } : {}),
    };
  }

  // ─────────────── treasuries lookup (unfiltered — includes profit/rep treasuries) ───────────────

  /** Every treasury, for the shareholder-area treasury pickers (capitalize/distribute/capital). */
  treasuriesLookup(): Observable<ShareholderTreasuryLookup[]> {
    return this.api
      .get<unknown>(API_ENDPOINTS.shareholders.treasuriesLookup, {
        context: withCache({ ttlMs: SHAREHOLDERS_TTL_MS }),
      })
      .pipe(toList<ShareholderTreasuryLookup>());
  }
}
