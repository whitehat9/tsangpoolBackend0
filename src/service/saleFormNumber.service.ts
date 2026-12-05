import mongoose from "mongoose";
import Branch from "../models/Branch";
import { nextSeq } from "../models/Counter";

/** The first TEST_COUNT forms get ilix001…ilix025 so the module can be tried
 *  out; after that real numbers start: THG01-26. */
const TEST_PREFIX = "ilix";
const TEST_COUNT = 25;

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** Two-digit year in the dealership's timezone, so the 31 Dec / 1 Jan switch
 *  doesn't depend on the server's clock zone. */
const currentYY = (): string =>
  new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", year: "2-digit" }).format(new Date());

/**
 * Next application number for a sale form.
 *
 * Real format `TH` + branch's first letter + count + `-` + year, e.g. THG01-26.
 * The count restarts every year (THG01-27 next year) and is shared by every
 * branch with the same first letter — the numbers are unique per letter, so two
 * branches starting with "G" can't both issue THG01-26.
 *
 * Counters are atomic ($inc), so concurrent saves never get the same number. A
 * number is spent when a form is created, so a deleted draft leaves a gap.
 */
export async function nextApplicationNo(branchId: mongoose.Types.ObjectId | string): Promise<string> {
  const test = await nextSeq("saleform:test");
  if (test <= TEST_COUNT) return `${TEST_PREFIX}${pad(test, 3)}`;

  const branch = await Branch.findById(branchId).select("branchName").lean();
  const letter = (branch?.branchName ?? "").replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase() || "X";
  const yy = currentYY();
  const count = await nextSeq(`saleform:TH${letter}:${yy}`);
  return `TH${letter}${pad(count, 2)}-${yy}`;
}
