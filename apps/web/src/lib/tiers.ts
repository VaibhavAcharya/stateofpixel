import { PLAN_STORAGE_LIMIT_BYTES } from "@stateofpixel/backend/storage";
import type { PaidPlan } from "./useBilling";

export const gigabytesOf = (plan: keyof typeof PLAN_STORAGE_LIMIT_BYTES) =>
  PLAN_STORAGE_LIMIT_BYTES[plan] / 1024 ** 3;

export type Tier = {
  plan: "free" | PaidPlan;
  gigabytes: number;
  monthly: number;
};

export const TIERS: Tier[] = [
  { plan: "free", gigabytes: gigabytesOf("free"), monthly: 0 },
  { plan: "25gb", gigabytes: gigabytesOf("25gb"), monthly: 15 },
  { plan: "100gb", gigabytes: gigabytesOf("100gb"), monthly: 100 },
  { plan: "500gb", gigabytes: gigabytesOf("500gb"), monthly: 500 },
];
