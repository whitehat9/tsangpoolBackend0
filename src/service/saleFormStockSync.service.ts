import mongoose from "mongoose";
import { BaseCustomerModel } from "../models/CustomerSystem/BaseCustomer";
import { StockConceptModel as StockConcept } from "../models/BikeSystemModel2/StockConcept";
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

/**
 * Marks the bike on an approved sale form as Sold in Stock-Inventory
 * (StockConcept), matched on frame no. → chassisNumber (engine no. as fallback
 * when the frame no. is blank).
 *
 * The write is a single conditional update (only Available/Reserved rows), so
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

  const byNumber = frame ? { chassisNumber: frame } : { engineNumber: engine };
  const row = await StockConcept.findOne({ ...byNumber, isActive: true });
  if (!row) return { outcome: "NOT_FOUND" };

  if (String(row.stockStatus.branchId) !== String(form.branch))
    return { outcome: "OTHER_BRANCH", stockId: row._id as mongoose.Types.ObjectId };

  const now = new Date();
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
        "salesInfo.salePrice": toNumber(form.vehicle?.ex_showroom_price),
        "salesInfo.salesPerson": form.createdBy,
        "salesInfo.invoiceNumber": form.applicationNo || undefined,
      },
    },
    { new: true },
  );
  if (claimed) return { outcome: "SOLD", stockId: claimed._id as mongoose.Types.ObjectId };

  // Not claimable: either already sold to this very customer (a retried
  // approval) or genuinely sold to someone else.
  const sameBuyer = String(row.salesInfo?.soldTo ?? "") === String(customerId);
  return {
    outcome: sameBuyer ? "SOLD" : "ALREADY_SOLD",
    stockId: row._id as mongoose.Types.ObjectId,
  };
}
