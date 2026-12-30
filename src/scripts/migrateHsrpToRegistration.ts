// scripts/migrateHsrpToRegistration.ts
//
// One-off, idempotent migration for sale forms saved while HSRP was an accessory.
//
// HSRP (the number plate) moved from the accessory checklist to the Registration
// section of the Cover tab. Its tick and price lived at `accessories.hsrp` /
// `accessory_prices.hsrp`; they now live at `registration.hsrp` /
// `registration.hsrp_price`. Without this move those forms would quietly drop the
// HSRP amount from their total, since the accessory keys no longer include it.
//
//   accessories.hsrp        -> registration.hsrp
//   accessory_prices.hsrp   -> registration.hsrp_price
//   (both old keys removed)
//
// A form that already has `registration.hsrp` set keeps it; only the old keys
// are removed. Re-running finds nothing, because the old keys are gone.
//
//   npm run sale-form:migrate-hsrp            # report only
//   npm run sale-form:migrate-hsrp -- --apply

import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const apply = process.argv.includes("--apply");

async function main() {
  await mongoose.connect(process.env.MONGO_URI as string);
  const forms = mongoose.connection.db!.collection("saleforms");

  const docs = await forms
    .find(
      { $or: [{ "accessories.hsrp": { $exists: true } }, { "accessory_prices.hsrp": { $exists: true } }] },
      { projection: { "application.application_no": 1, accessories: 1, accessory_prices: 1, registration: 1 } },
    )
    .toArray();

  let moved = 0;
  for (const d of docs) {
    const ticked = d.accessories?.hsrp === true;
    const price = String(d.accessory_prices?.hsrp ?? "");
    const already = d.registration?.hsrp !== undefined;
    const set: Record<string, unknown> = {};
    if (!already && (ticked || price)) {
      set["registration.hsrp"] = ticked;
      set["registration.hsrp_price"] = price;
      moved++;
    }
    console.log(
      `${d.application?.application_no ?? d._id}: ` +
        (Object.keys(set).length ? `HSRP ${ticked ? "ticked" : "not ticked"}, ₹${price || "—"} → registration` : "old keys only, removed"),
    );
    if (apply) {
      await forms.updateOne(
        { _id: d._id },
        { ...(Object.keys(set).length && { $set: set }), $unset: { "accessories.hsrp": "", "accessory_prices.hsrp": "" } },
      );
    }
  }

  console.log(`\n${docs.length} form(s) with old HSRP keys, ${moved} with an HSRP to move.`);
  console.log(apply ? "Applied." : "Report only — re-run with --apply to write.");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
