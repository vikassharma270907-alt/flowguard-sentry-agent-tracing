export interface VendorPolicy {
  canonicalId: string;
  displayName: string;
  aliases: string[];
  category: "cloud" | "payments" | "infrastructure" | "analytics" | "saas";
  approved: boolean;
  singleInvoiceLimitUsd: number;
  monthlyCapUsd: number;
  requiresSecondSignoffAboveUsd: number;
  riskTier: "low" | "medium" | "high";
  paymentTermsDays: number;
}

export interface TreasuryAccount {
  id: string;
  name: string;
  currency: "USD";
  availableUsd: number;
  minimumReserveUsd: number;
  dailyOutflowCapUsd: number;
  updatedAt: string;
}

export interface LedgerEntry {
  txId: string;
  date: string;
  vendorId: string;
  vendorLabel: string;
  accountId: string;
  amountUsd: number;
  status: "settled" | "pending" | "flagged";
  category: string;
  invoiceRef: string;
  memo: string;
}

export interface PolicyMemoryNote {
  id: string;
  content: string;
  score: number;
}

export const ACCOUNTS: Record<string, TreasuryAccount> = {
  "treasury-ops-usd": {
    id: "treasury-ops-usd",
    name: "Operating Treasury (USD)",
    currency: "USD",
    availableUsd: 84500,
    minimumReserveUsd: 40000,
    dailyOutflowCapUsd: 25000,
    updatedAt: "2026-12-25T09:00:00Z",
  },
  "treasury-reserve-usd": {
    id: "treasury-reserve-usd",
    name: "Strategic Reserve (USD)",
    currency: "USD",
    availableUsd: 210000,
    minimumReserveUsd: 150000,
    dailyOutflowCapUsd: 50000,
    updatedAt: "2026-12-25T09:00:00Z",
  },
};

export const VENDOR_POLICIES: VendorPolicy[] = [
  {
    canonicalId: "aws-cloud",
    displayName: "Amazon Web Services, Inc.",
    aliases: ["aws", "aws cloud", "aws cloud services", "aws cloud services ltd", "amazon web services"],
    category: "cloud",
    approved: true,
    singleInvoiceLimitUsd: 15000,
    monthlyCapUsd: 35000,
    requiresSecondSignoffAboveUsd: 10000,
    riskTier: "low",
    paymentTermsDays: 30,
  },
  {
    canonicalId: "stripe-billing",
    displayName: "Stripe, Inc.",
    aliases: ["stripe", "stripe billing", "stripe billing inc", "stripe payments"],
    category: "payments",
    approved: true,
    singleInvoiceLimitUsd: 12000,
    monthlyCapUsd: 28000,
    requiresSecondSignoffAboveUsd: 8000,
    riskTier: "low",
    paymentTermsDays: 15,
  },
  {
    canonicalId: "vercel-infra",
    displayName: "Vercel Inc.",
    aliases: ["vercel", "vercel pro", "vercel enterprise", "vercel inc"],
    category: "infrastructure",
    approved: true,
    singleInvoiceLimitUsd: 5000,
    monthlyCapUsd: 12000,
    requiresSecondSignoffAboveUsd: 4000,
    riskTier: "low",
    paymentTermsDays: 30,
  },
  {
    canonicalId: "sentry-telemetry",
    displayName: "Functional Software, Inc. (Sentry)",
    aliases: ["sentry", "sentry.io", "functional software"],
    category: "infrastructure",
    approved: true,
    singleInvoiceLimitUsd: 4000,
    monthlyCapUsd: 8000,
    requiresSecondSignoffAboveUsd: 3000,
    riskTier: "low",
    paymentTermsDays: 30,
  },
  {
    canonicalId: "datadog-obs",
    displayName: "Datadog, Inc.",
    aliases: ["datadog", "datadog inc", "ddog"],
    category: "analytics",
    approved: true,
    singleInvoiceLimitUsd: 6000,
    monthlyCapUsd: 14000,
    requiresSecondSignoffAboveUsd: 4500,
    riskTier: "medium",
    paymentTermsDays: 30,
  },
  {
    canonicalId: "unknown-contractor",
    displayName: "Unverified External Contractor",
    aliases: ["contractor", "external vendor"],
    category: "saas",
    approved: false,
    singleInvoiceLimitUsd: 1000,
    monthlyCapUsd: 2000,
    requiresSecondSignoffAboveUsd: 500,
    riskTier: "high",
    paymentTermsDays: 7,
  },
];

export const POLICY_MEMORIES: PolicyMemoryNote[] = [
  {
    id: "mem_reserve_floor",
    content: "Always keep operating treasury balance at or above $40,000 minimum reserve after any payout.",
    score: 0.97,
  },
  {
    id: "mem_vendor_canonical",
    content: "Resolve display names like 'AWS Cloud Services Ltd.' to canonical slugs ('aws-cloud') before calling policy tools.",
    score: 0.94,
  },
  {
    id: "mem_signoff_rule",
    content: "Invoices above vendor requiresSecondSignoffAboveUsd or monthlyCapUsd must return ESCALATE for CFO approval.",
    score: 0.91,
  },
];

// Deterministic 48-row ledger covering December 2026 operating spend.
// Buggy v1 dumps all 48 rows into every model prompt turn, causing major token bloat.
export const LEDGER_ENTRIES: LedgerEntry[] = Array.from({ length: 48 }, (_, index) => {
  const day = String(1 + (index % 24)).padStart(2, "0");
  const vendorCycle: Array<{ id: string; label: string; category: string; base: number }> = [
    { id: "aws-cloud", label: "Amazon Web Services, Inc.", category: "cloud", base: 1450 },
    { id: "stripe-billing", label: "Stripe, Inc.", category: "payments", base: 920 },
    { id: "vercel-infra", label: "Vercel Inc.", category: "infrastructure", base: 410 },
    { id: "sentry-telemetry", label: "Sentry", category: "infrastructure", base: 260 },
    { id: "datadog-obs", label: "Datadog, Inc.", category: "analytics", base: 680 },
    { id: "aws-cloud", label: "AWS Cloud Services Ltd.", category: "cloud", base: 1850 },
  ];
  const v = vendorCycle[index % vendorCycle.length];
  const amountUsd = v.base + ((index * 137) % 640);
  const memoTemplates = [
    "Monthly compute cluster reservation and cross-region egress allocation for production workloads",
    "Automated payment gateway processing settlement fee batch and dispute monitoring coverage",
    "Edge network bandwidth, serverless invocation pool, and preview deployment build minutes",
    "Application observability, error ingestion, trace retention quota, and AI span storage",
    "Infrastructure APM host telemetry, log index pipeline, and anomaly alert routing",
    "Production GPU inference endpoint burst capacity and scheduled backup snapshot storage",
  ];

  return {
    txId: `TX-2026-12-${String(index + 1).padStart(3, "0")}`,
    date: `2026-12-${day}`,
    vendorId: v.id,
    vendorLabel: v.label,
    accountId: "treasury-ops-usd",
    amountUsd,
    status: index === 41 ? "flagged" : index > 44 ? "pending" : "settled",
    category: v.category,
    invoiceRef: `INV-${2400 + index}`,
    memo: memoTemplates[index % memoTemplates.length],
  };
});

export interface InvoiceScenario {
  id: string;
  title: string;
  vendorRaw: string;
  accountId: string;
  amountUsd: number;
  invoiceRef: string;
  userPrompt: string;
  expectedVerdict: "APPROVE" | "ESCALATE" | "BLOCK";
}

export const DEMO_SCENARIOS: InvoiceScenario[] = [
  {
    id: "aws-dec-invoice",
    title: "AWS Cloud Services Invoice ($8,400)",
    vendorRaw: "AWS Cloud Services Ltd.",
    accountId: "treasury-ops-usd",
    amountUsd: 8400,
    invoiceRef: "INV-AWS-2026-991",
    userPrompt:
      "Review invoice INV-AWS-2026-991 from AWS Cloud Services Ltd. for $8,400 out of treasury-ops-usd. Verify vendor policy, available balance, recent December spend, and return APPROVE, ESCALATE, or BLOCK.",
    expectedVerdict: "ESCALATE",
  },
  {
    id: "vercel-dec-invoice",
    title: "Vercel Pro Invoice ($1,850)",
    vendorRaw: "Vercel Pro",
    accountId: "treasury-ops-usd",
    amountUsd: 1850,
    invoiceRef: "INV-VCL-2026-408",
    userPrompt:
      "Review invoice INV-VCL-2026-408 from Vercel Pro for $1,850 out of treasury-ops-usd. Check vendor policy, available balance, and December spend history, then return APPROVE, ESCALATE, or BLOCK.",
    expectedVerdict: "APPROVE",
  },
  {
    id: "stripe-dec-invoice",
    title: "Stripe Billing Invoice ($9,200)",
    vendorRaw: "Stripe Billing Inc.",
    accountId: "treasury-ops-usd",
    amountUsd: 9200,
    invoiceRef: "INV-STR-2026-712",
    userPrompt:
      "Review invoice INV-STR-2026-712 from Stripe Billing Inc. for $9,200 out of treasury-ops-usd. Verify vendor limits, balance reserve buffer, and December spend, then decide APPROVE, ESCALATE, or BLOCK.",
    expectedVerdict: "ESCALATE",
  },
];
