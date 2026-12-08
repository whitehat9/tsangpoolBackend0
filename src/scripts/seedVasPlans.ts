import mongoose from "mongoose";
import dotenv from "dotenv";
import ValueAddedServiceModel from "../models/BikeSystemModel2/VASmodel";

dotenv.config();

/**
 * Seeds the Honda RedWing warranty / membership plans the sale form offers.
 * Only prices that were actually published are included — EW and AMC are
 * priced per engine-cc slab and model, so add the remaining slabs from the
 * Honda price list in the VAS admin screen (category + ccMin/ccMax decide
 * which bikes see a plan; `recommended` pins the "Best" badge).
 *
 * Idempotent: a plan is matched on (serviceName, coverageYears) and only
 * created when missing — an existing row (and any price edited since) is
 * never overwritten.
 *
 *   npm run vas:seed -- --dry-run
 *   npm run vas:seed
 */
const PLANS = [
  {
    serviceName: "Honda Joy Club",
    category: "JOY_CLUB",
    coverageYears: 3,
    basePrice: 412, // ₹349 + GST, as charged via the app
    benefits: [
      "Welcome Honda Currency",
      "5% off spare parts, 10% off accessories, 15% off labour",
      "3 free washes and 1 free pick-up/drop",
      "₹1 lakh personal accident cover",
    ],
  },
  {
    serviceName: "Road Side Assistance (RSA)",
    category: "RSA",
    coverageYears: 1,
    basePrice: 799,
    benefits: [
      "24x7 pan-India breakdown support",
      "Towing up to 50 km, up to 12 times a year",
      "Flat tyre repair, minor on-road repairs, key assistance",
    ],
  },
  {
    serviceName: "Basic AMC",
    category: "AMC",
    coverageYears: 1,
    basePrice: 999,
    benefits: ["Scheduled periodic maintenance labour", "5% off parts and engine oil", "Extra free washes"],
  },
  {
    serviceName: "Basic AMC",
    category: "AMC",
    coverageYears: 2,
    basePrice: 2336,
    benefits: ["Scheduled periodic maintenance labour", "5% off parts and engine oil", "Extra free washes"],
  },
  {
    serviceName: "Extended Warranty Plus (up to 150cc)",
    category: "EW",
    coverageYears: 1,
    basePrice: 1317,
    ccMin: 0,
    ccMax: 150,
    benefits: ["Extra year of warranty cover", "Buy from day 91 up to the 9th year"],
  },
  {
    serviceName: "Extended Warranty Plus (150cc+)",
    category: "EW",
    coverageYears: 1,
    basePrice: 1667,
    ccMin: 151,
    ccMax: 0,
    benefits: ["Extra year of warranty cover", "Buy from day 91 up to the 9th year"],
  },
] as const;

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not configured");

  await mongoose.connect(uri);
  console.log(`${dryRun ? "[DRY RUN] " : ""}Database: ${mongoose.connection.db?.databaseName}\n`);

  for (const p of PLANS) {
    const exists = await ValueAddedServiceModel.exists({
      serviceName: p.serviceName,
      coverageYears: p.coverageYears,
    });
    const label = `${p.serviceName} · ${p.coverageYears}y · ₹${p.basePrice}`;
    if (exists) {
      console.log(`  skip   ${label} (already there)`);
      continue;
    }
    console.log(`  ${dryRun ? "would add" : "add"}  ${label}`);
    if (dryRun) continue;
    await ValueAddedServiceModel.create({
      serviceName: p.serviceName,
      category: p.category,
      coverageYears: p.coverageYears,
      priceStructure: { basePrice: p.basePrice },
      ccMin: "ccMin" in p ? p.ccMin : 0,
      ccMax: "ccMax" in p ? p.ccMax : 0,
      benefits: [...p.benefits],
      isActive: true,
      applicableBranches: [], // empty = every branch
    });
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
