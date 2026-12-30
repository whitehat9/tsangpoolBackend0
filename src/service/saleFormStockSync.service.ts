import mongoose from "mongoose";
import { BaseCustomerModel } from "../models/CustomerSystem/BaseCustomer";
import { StockConceptModel as StockConcept } from "../models/BikeSystemModel2/StockConcept";
import { StockConceptCSVModel as StockCSV } from "../models/BikeSystemModel3/StockConceptCSV";
import BikeModel from "../models/BikeSystemModel/Bikes";
import type { ISaleForm } from "../models/SaleForm/SaleForm";

type Outcome = NonNullable<ISaleForm["stockSync"]>["outcome"];

/** Registers the OTP-verified customer (idempotent, keyed by phone) and links
 *  the Firebase uid from the verification so they can log in with the same
 *  number later. */
export async function registerSaleCustomer(phoneNumber: string, firebaseUid?: string) {
  const customer = await BaseCustomerModel.findOneAndUpdate(
    { phoneNumber },
    {
      $set: { isVerified: true },
      $setOnInsert: { phoneNumber, creationSource: "sale_form_otp" },
    },
    { upsert: true, new: true },
  );
  if (firebaseUid && !customer.firebaseUid) {
    // Unique index: another record may already own this uid — not worth failing for.
    await BaseCustomerModel.updateOne({ _id: customer._id, firebaseUid: null }, { $set: { firebaseUid } }).catch(
      () => undefined,
    );
  }
  return customer;
}

const norm = (v: unknown) => String(v ?? "").trim().toUpperCase();
const toNumber = (v: string) => {
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

export type StockLookup =
  | { found: false }
  | {
      found: true;
      model: string;
      type: string;
      colour: string;
      /** Ex-showroom price as digits ("" when no stock record knows it). */
      price: string;
      /** Engine capacity ("" when unknown). */
      cc: string;
      frameNo: string;
      engineNo: string;
      status: string;
      otherBranch: boolean;
    };

const escapeRx = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const digits = (n: unknown) => (Number(n) > 0 ? String(Math.round(Number(n))) : "");

/** First csvData column whose header matches `rx` and holds a value. */
function csvColumn(csvData: Record<string, unknown> | undefined, rx: RegExp): string {
  for (const [k, v] of Object.entries(csvData ?? {})) {
    if (rx.test(k) && v != null && String(v).trim()) return String(v).trim();
  }
  return "";
}

/** Ex-showroom price from the bike catalog for a stock model name, "" when none matches. */
async function catalogPrice(model: string): Promise<string> {
  const wanted = norm(model);
  if (!wanted) return "";
  const bikes = await BikeModel.find({ isActive: true, "priceBreakdown.exShowroomPrice": { $gt: 0 } })
    .select("modelName priceBreakdown.exShowroomPrice")
    .lean();
  let best: { len: number; price: number } | undefined;
  for (const b of bikes) {
    const name = norm(b.modelName);
    if (!name || (wanted !== name && !wanted.startsWith(`${name} `))) continue;
    if (!best || name.length > best.len) best = { len: name.length, price: b.priceBreakdown.exShowroomPrice };
  }
  return best ? digits(best.price) : "";
}

/**
 * Finds the bike in the dealer stock (StockConceptCSV, then StockConcept) by
 * frame no. and/or engine no. — used to autofill the form while Sales types the
 * numbers. The CSV stock carries model, colour and cost price only, so type,
 * ex-showroom price and cc come from the next-best source: the same bike's
 * StockConcept record, then any StockConcept of the same model.
 */
export async function lookupStock(
  frameRaw: unknown,
  engineRaw: unknown,
  branch: unknown,
): Promise<StockLookup> {
  const frame = norm(frameRaw);
  const engine = norm(engineRaw);
  if (!frame && !engine) return { found: false };

  const csv = await StockCSV.findOne({
    $or: [...(frame ? [{ frameNumber: frame }] : []), ...(engine ? [{ engineNumber: engine }] : [])],
    isActive: true,
  }).lean();
  const concept = await StockConcept.findOne({
    $or: [...(frame ? [{ chassisNumber: frame }] : []), ...(engine ? [{ engineNumber: engine }] : [])],
    isActive: true,
  }).lean();
  if (!csv && !concept) return { found: false };

  const model = csv?.modelVariant ?? concept!.modelName;
  let type = csvColumn(csv?.csvData, /^(bike\s*)?type$|^category$/i) || concept?.variant || concept?.category || "";
  let price =
    digits(csvColumn(csv?.csvData, /ex[\s_-]*showroom/i).replace(/[,₹\s]/g, "")) ||
    digits(concept?.priceInfo?.exShowroomPrice);
  let cc = digits(concept?.engineCC);

  if (!price || !type || !cc) {
    const sameModel = await StockConcept.findOne({
      modelName: new RegExp(`^${escapeRx(model.trim())}$`, "i"),
      isActive: true,
      "priceInfo.exShowroomPrice": { $gt: 0 },
    })
      .sort({ updatedAt: -1 })
      .lean();
    price = price || digits(sameModel?.priceInfo?.exShowroomPrice);
    type = type || sameModel?.variant || sameModel?.category || "";
    cc = cc || digits(sameModel?.engineCC);
  }

  // Last resort: the bike catalog. Stock names carry the variant ("ACTIVA 125
  // SMART OBD2B") while the catalog holds the base model ("Activa 125"), so take
  // the longest catalog name the stock model starts with.
  if (!price) price = await catalogPrice(model);

  const status = csv?.stockStatus.status ?? concept!.stockStatus.status;
  const branchId = csv?.stockStatus.branchId ?? concept!.stockStatus.branchId;
  return {
    found: true,
    model,
    type,
    colour: csv?.color ?? concept!.color,
    price,
    cc,
    frameNo: csv?.frameNumber ?? concept!.chassisNumber,
    engineNo: csv?.engineNumber ?? concept!.engineNumber,
    status,
    otherBranch: String(branchId) !== String(branch),
  };
}

type Claim = { outcome: Outcome; stockId?: mongoose.Types.ObjectId } | null;

/**
 * Marks the bike on an approved sale form as Sold in BOTH stock collections —
 * the dealer stock (StockConceptCSV: frameNumber / engineNumber) and
 * Stock-Inventory (StockConcept: chassisNumber / engineNumber) — matched on
 * frame no. and/or engine no. A collection that doesn't hold the bike is
 * skipped (null).
 *
 * Each write is a single conditional update (only Available/Reserved rows), so
 * two approvals racing for the same bike can't both sell it. A bike that can't
 * be matched never blocks the approval — the outcome is recorded on the form
 * for someone to reconcile.
 */
export async function markStockSold(
  form: ISaleForm,
  customerId: mongoose.Types.ObjectId,
  approvedBy: mongoose.Types.ObjectId,
): Promise<{ outcome: Outcome; stockId?: mongoose.Types.ObjectId }> {
  const frame = norm(form.vehicle?.frame_no);
  const engine = norm(form.vehicle?.engine_no);
  if (!frame && !engine) return { outcome: "NO_FRAME_NO" };

  const now = new Date();
  const price = toNumber(form.vehicle?.ex_showroom_price);
  const sameBuyer = (soldTo: unknown) => String(soldTo ?? "") === String(customerId);
  const otherBranch = (branchId: unknown) => String(branchId) !== String(form.branch);

  const claimCsv = async (): Promise<Claim> => {
    const or = [
      ...(frame ? [{ frameNumber: frame }] : []),
      ...(engine ? [{ engineNumber: engine }] : []),
    ];
    const row = await StockCSV.findOne({ $or: or, isActive: true });
    if (!row) return null;
    const stockId = row._id as mongoose.Types.ObjectId;
    if (otherBranch(row.stockStatus.branchId)) return { outcome: "OTHER_BRANCH", stockId };

    const claimed = await StockCSV.findOneAndUpdate(
      { _id: row._id, "stockStatus.status": { $in: ["Available", "Reserved"] } },
      {
        $set: {
          "stockStatus.status": "Sold",
          "stockStatus.location": "CUSTOMER",
          "stockStatus.updatedBy": approvedBy,
          "salesInfo.soldTo": customerId,
          "salesInfo.soldDate": now,
          "salesInfo.salePrice": price,
          "salesInfo.invoiceNumber": form.applicationNo || undefined,
        },
      },
      { new: true },
    );
    if (claimed) return { outcome: "SOLD", stockId };
    return { outcome: sameBuyer(row.salesInfo?.soldTo) ? "SOLD" : "ALREADY_SOLD", stockId };
  };

  const claimConcept = async (): Promise<Claim> => {
    const or = [
      ...(frame ? [{ chassisNumber: frame }] : []),
      ...(engine ? [{ engineNumber: engine }] : []),
    ];
    const row = await StockConcept.findOne({ $or: or, isActive: true });
    if (!row) return null;
    const stockId = row._id as mongoose.Types.ObjectId;
    if (otherBranch(row.stockStatus.branchId)) return { outcome: "OTHER_BRANCH", stockId };

    const claimed = await StockConcept.findOneAndUpdate(
      { _id: row._id, "stockStatus.status": { $in: ["Available", "Reserved"] } },
      {
        $set: {
          "stockStatus.status": "Sold",
          "stockStatus.location": "Customer",
          "stockStatus.lastUpdated": now,
          "stockStatus.updatedBy": approvedBy,
          "salesInfo.soldTo": customerId,
          "salesInfo.soldDate": now,
          "salesInfo.salePrice": price,
          "salesInfo.salesPerson": form.createdBy,
          "salesInfo.invoiceNumber": form.applicationNo || undefined,
        },
      },
      { new: true },
    );
    if (claimed) return { outcome: "SOLD", stockId };
    return { outcome: sameBuyer(row.salesInfo?.soldTo) ? "SOLD" : "ALREADY_SOLD", stockId };
  };

  const results = (await Promise.all([claimCsv(), claimConcept()])).filter(
    (r): r is NonNullable<Claim> => r !== null,
  );
  if (!results.length) return { outcome: "NOT_FOUND" };

  // One outcome for the form: a sale in either collection wins, then the most
  // informative reason it didn't happen.
  for (const o of ["SOLD", "ALREADY_SOLD", "OTHER_BRANCH"] as const) {
    const hit = results.find((r) => r.outcome === o);
    if (hit) return hit;
  }
  return results[0]!;
}
