// Single place for plan prices and credits. Amounts are in paise (₹1 = 100 paise).
// Change the prices here if you want different amounts.
export const PLANS = {
  basic: { label: "Basic", amountPaise: 79900, credits: 450 }, // ₹799
  pro: { label: "Pro", amountPaise: 199900, credits: 1000 }, // ₹1,999
} as const;

export type PlanKey = keyof typeof PLANS;

export function isPlanKey(value: unknown): value is PlanKey {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(PLANS, value)
  );
}

// How long a paid plan stays active after one payment.
export const PLAN_DAYS = 30;