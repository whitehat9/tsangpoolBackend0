import mongoose from "mongoose";
import ValueAddedServiceModel from "../models/BikeSystemModel2/VASmodel";

export const MEMBERSHIP_KEYS = ["ew", "amc", "joy_club", "rsa"] as const;
export type MembershipKey = (typeof MEMBERSHIP_KEYS)[number];

const CATEGORY_TO_KEY: Record<string, MembershipKey> = {
  EW: "ew",
  AMC: "amc",
  JOY_CLUB: "joy_club",
  RSA: "rsa",
};

/** A plan's slot on the form: its `category`, else a guess from the name so VAS
 *  rows created before `category` existed still show up. */
function keyOf(v: { category?: string; serviceName: string }): MembershipKey | null {
  if (v.category && CATEGORY_TO_KEY[v.category]) return CATEGORY_TO_KEY[v.category]!;
  const n = v.serviceName.toLowerCase();
  if (/joy\s*club/.test(n)) return "joy_club";
  if (/road\s*side|\brsa\b/.test(n)) return "rsa";
  if (/\bamc\b|annual maintenance/.test(n)) return "amc";
  if (/warranty|\bew\b/.test(n)) return "ew";
  return null;
}

export interface VasPlanOption {
  _id: string;
  name: string;
  years: number;
  price: number;
  benefits: string[];
  best: boolean;
}

/**
 * Plans a branch can sell for a bike of `cc` engine capacity, grouped by form
 * slot. Within a slot the best option is the admin-flagged `recommended` plan,
 * else the cheapest per year of cover. Without a cc nothing is returned: EW and
 * AMC are priced by cc slab, so listing every slab would invite the wrong one.
 */
export async function vasOptionsFor(
  branch: unknown,
  cc: number,
): Promise<Record<MembershipKey, VasPlanOption[]>> {
  const out: Record<MembershipKey, VasPlanOption[]> = { ew: [], amc: [], joy_club: [], rsa: [] };
  if (!Number.isFinite(cc) || cc <= 0) return out;

  const now = new Date();
  const rows = await ValueAddedServiceModel.find({
    isActive: true,
    validFrom: { $lte: now },
    $and: [
      { $or: [{ validUntil: null }, { validUntil: { $exists: false } }, { validUntil: { $gte: now } }] },
      { $or: [{ applicableBranches: { $size: 0 } }, { applicableBranches: branch }] },
      { $or: [{ ccMin: { $in: [0, null] } }, { ccMin: { $exists: false } }, { ccMin: { $lte: cc } }] },
      { $or: [{ ccMax: { $in: [0, null] } }, { ccMax: { $exists: false } }, { ccMax: { $gte: cc } }] },
    ],
  }).lean();

  for (const r of rows) {
    const key = keyOf(r);
    if (!key) continue;
    out[key].push({
      _id: String(r._id),
      name: r.serviceName,
      years: r.coverageYears,
      price: r.priceStructure.basePrice,
      benefits: r.benefits ?? [],
      best: false,
    });
  }

  for (const key of MEMBERSHIP_KEYS) {
    const list = out[key];
    list.sort((a, b) => a.years - b.years || a.price - b.price);
    const flagged = rows.find((r) => r.recommended && list.some((o) => o._id === String(r._id)));
    const pick = flagged
      ? list.find((o) => o._id === String(flagged._id))
      : [...list].sort((a, b) => a.price / a.years - b.price / b.years)[0];
    if (pick) pick.best = true;
  }
  return out;
}

export interface SavedVasPlan {
  key: MembershipKey;
  vasId: mongoose.Types.ObjectId;
  name: string;
  years: number;
  price: number;
}

/** Re-reads each chosen plan from the database, so name and price on the form
 *  are the real ones and never what the browser claims. null = a bad entry. */
export async function resolveVasPlans(raw: unknown): Promise<SavedVasPlan[] | null> {
  if (!Array.isArray(raw)) return null;
  const out: SavedVasPlan[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    const key = row?.key as MembershipKey;
    if (!MEMBERSHIP_KEYS.includes(key) || seen.has(key)) return null;
    if (!mongoose.isValidObjectId(row?.vasId)) return null;
    const vas = await ValueAddedServiceModel.findById(row.vasId).lean();
    if (!vas || keyOf(vas) !== key) return null;
    seen.add(key);
    out.push({
      key,
      vasId: vas._id as unknown as mongoose.Types.ObjectId,
      name: vas.serviceName,
      years: vas.coverageYears,
      price: vas.priceStructure.basePrice,
    });
  }
  return out;
}
