import {
  ACCOUNTS,
  LEDGER_ENTRIES,
  VENDOR_POLICIES,
  type LedgerEntry,
  type TreasuryAccount,
  type VendorPolicy,
} from "../data/ledger.js";

export class VendorLookupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = code;
    this.code = code;
  }
}

export interface LedgerHistoryResult {
  mode: "full_dump" | "compact_summary";
  vendorId: string;
  matchedCount: number;
  monthToDateUsd: number;
  pendingUsd: number;
  flaggedCount: number;
  returnedRows: LedgerEntry[];
}

export interface PolicyEvaluationResult {
  verdict: "APPROVE" | "ESCALATE" | "BLOCK";
  reasons: string[];
  projectedRemainingUsd: number;
  projectedMonthlyVendorSpendUsd: number;
  reserveSafe: boolean;
  withinSingleLimit: boolean;
  withinMonthlyCap: boolean;
  secondSignoffRequired: boolean;
}

export const TOOL_DEFINITIONS = [
  {
    name: "lookup_vendor_policy",
    description: "Look up approval limits, risk tier, and status for a canonical vendor ID (e.g. aws-cloud).",
    parameters: {
      type: "object",
      properties: { vendor_id: { type: "string" } },
      required: ["vendor_id"],
    },
  },
  {
    name: "get_account_balance",
    description: "Read live available balance, minimum reserve floor, and daily outflow cap for a treasury account.",
    parameters: {
      type: "object",
      properties: { account_id: { type: "string" } },
      required: ["account_id"],
    },
  },
  {
    name: "query_ledger_history",
    description: "Fetch December 2026 ledger transactions and totals for a vendor.",
    parameters: {
      type: "object",
      properties: {
        vendor_id: { type: "string" },
        compact: { type: "boolean" },
      },
      required: ["vendor_id"],
    },
  },
  {
    name: "check_policy_limits",
    description: "Evaluate an invoice against reserve floor, single-invoice limit, monthly cap, and second-signoff threshold.",
    parameters: {
      type: "object",
      properties: {
        vendor_id: { type: "string" },
        amount_usd: { type: "number" },
        available_usd: { type: "number" },
        month_to_date_usd: { type: "number" },
      },
      required: ["vendor_id", "amount_usd", "available_usd", "month_to_date_usd"],
    },
  },
];

export function normalizeVendorId(raw: string): string {
  const normRaw = raw.toLowerCase().replace(/[.,()]/g, " ").replace(/\s+/g, " ").trim();
  const cleaned = normRaw
    .replace(/\b(inc|ltd|llc|corp|services|billing|pro|enterprise)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normRaw) {
    return "";
  }

  for (const policy of VENDOR_POLICIES) {
    if (policy.canonicalId === raw.trim().toLowerCase()) {
      return policy.canonicalId;
    }
    const candidates = [policy.displayName.toLowerCase(), ...policy.aliases];
    if (
      candidates.some((alias) => {
        const normAlias = alias.replace(/[.,()]/g, " ").replace(/\s+/g, " ").trim();
        return normAlias === normRaw || (cleaned.length > 0 && normAlias === cleaned);
      })
    ) {
      return policy.canonicalId;
    }
  }

  return (cleaned || normRaw).replace(/\s+/g, "-");
}

export function lookupVendorPolicy(vendorQuery: string, strictCanonical = true): VendorPolicy {
  const trimmed = vendorQuery.trim();
  const exact = VENDOR_POLICIES.find((v) => v.canonicalId === trimmed);
  if (exact) {
    return exact;
  }

  if (strictCanonical) {
    throw new VendorLookupError(
      "VENDOR_ID_FORMAT_MISMATCH",
      `Expected canonical vendor slug (e.g. "aws-cloud"), received unnormalized "${trimmed}".`,
    );
  }

  const normalized = normalizeVendorId(trimmed);
  const resolved = VENDOR_POLICIES.find((v) => v.canonicalId === normalized);
  if (!resolved) {
    throw new VendorLookupError("VENDOR_NOT_FOUND", `No vendor policy found for "${trimmed}".`);
  }
  return resolved;
}

export function getAccountBalance(accountId: string): TreasuryAccount {
  const account = ACCOUNTS[accountId];
  if (!account) {
    throw new Error(`ACCOUNT_NOT_FOUND: Unknown treasury account "${accountId}"`);
  }
  return { ...account };
}

export function queryLedgerHistory(vendorId: string, compact: boolean): LedgerHistoryResult {
  const matched = LEDGER_ENTRIES.filter((entry) => entry.vendorId === vendorId);
  const monthToDateUsd = matched.reduce((sum, entry) => sum + entry.amountUsd, 0);
  const pendingUsd = matched
    .filter((entry) => entry.status === "pending")
    .reduce((sum, entry) => sum + entry.amountUsd, 0);
  const flaggedCount = matched.filter((entry) => entry.status === "flagged").length;

  if (!compact) {
    // Reproducible context bloat bug: returns all 48 raw ledger rows regardless of vendor.
    return {
      mode: "full_dump",
      vendorId,
      matchedCount: matched.length,
      monthToDateUsd,
      pendingUsd,
      flaggedCount,
      returnedRows: LEDGER_ENTRIES,
    };
  }

  return {
    mode: "compact_summary",
    vendorId,
    matchedCount: matched.length,
    monthToDateUsd,
    pendingUsd,
    flaggedCount,
    // Keep only recent 2 matched rows for audit context; totals cover all matched rows.
    returnedRows: matched.slice(-2),
  };
}

export function checkPolicyLimits(
  vendor: VendorPolicy,
  account: TreasuryAccount,
  amountUsd: number,
  monthToDateUsd: number,
): PolicyEvaluationResult {
  const projectedRemainingUsd = account.availableUsd - amountUsd;
  const projectedMonthlyVendorSpendUsd = monthToDateUsd + amountUsd;
  const reserveSafe = projectedRemainingUsd >= account.minimumReserveUsd;
  const withinSingleLimit = amountUsd <= vendor.singleInvoiceLimitUsd;
  const withinMonthlyCap = projectedMonthlyVendorSpendUsd <= vendor.monthlyCapUsd;
  const secondSignoffRequired = amountUsd > vendor.requiresSecondSignoffAboveUsd;

  const reasons: string[] = [];
  if (!vendor.approved) {
    reasons.push(`Vendor ${vendor.canonicalId} is not pre-approved.`);
  }
  if (!reserveSafe) {
    reasons.push(
      `Payout drops balance to $${projectedRemainingUsd.toLocaleString()} (below $${account.minimumReserveUsd.toLocaleString()} reserve floor).`,
    );
  }
  if (!withinSingleLimit) {
    reasons.push(
      `Invoice $${amountUsd.toLocaleString()} exceeds single-invoice limit $${vendor.singleInvoiceLimitUsd.toLocaleString()}.`,
    );
  }
  if (!withinMonthlyCap) {
    reasons.push(
      `Projected monthly spend $${projectedMonthlyVendorSpendUsd.toLocaleString()} exceeds monthly cap $${vendor.monthlyCapUsd.toLocaleString()}.`,
    );
  }
  if (secondSignoffRequired) {
    reasons.push(
      `Invoice $${amountUsd.toLocaleString()} exceeds second-signoff threshold $${vendor.requiresSecondSignoffAboveUsd.toLocaleString()}.`,
    );
  }

  let verdict: "APPROVE" | "ESCALATE" | "BLOCK" = "APPROVE";
  if (!vendor.approved || !reserveSafe) {
    verdict = "BLOCK";
  } else if (!withinSingleLimit || !withinMonthlyCap || secondSignoffRequired) {
    verdict = "ESCALATE";
  } else {
    reasons.push("All vendor, reserve floor, single-invoice, and monthly cap checks passed.");
  }

  return {
    verdict,
    reasons,
    projectedRemainingUsd,
    projectedMonthlyVendorSpendUsd,
    reserveSafe,
    withinSingleLimit,
    withinMonthlyCap,
    secondSignoffRequired,
  };
}

export function createToolCache() {
  const store = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return store.get(key) as T | undefined;
    },
    set<T>(key: string, value: T): T {
      store.set(key, value);
      return value;
    },
    has(key: string): boolean {
      return store.has(key);
    },
    size(): number {
      return store.size;
    },
  };
}
