import asyncHandler from "express-async-handler";
import { Request, Response } from "express";
import mongoose from "mongoose";
import SaleForm, {
  SALE_FORM_FIELDS,
  ACCESSORY_KEYS,
  ACCESSORY_LABELS,
  SALE_FORM_STATUS,
  DELETE_REQUEST_STATUS,
} from "../../models/SaleForm/SaleForm";
import {
  AuthenticatedUser,
  getUserBranch,
  isAdmin,
  isBranchManager,
  isFinance,
  isSales,
} from "../../types/user.types";
import { notify } from "../../service/pushNotification.service";
import { NotificationEvents } from "../../service/notificationTargeting";
import logger from "../../utils/logger";
import SaleFormOption, { OPTION_FIELDS, type OptionField } from "../../models/SaleForm/SaleFormOption";
import admin from "../../config/firebaseAdmin";
import { nextApplicationNo } from "../../service/saleFormNumber.service";
import { resolveVasPlans, vasOptionsFor } from "../../service/saleFormVas.service";
import { lookupStock, markStockSold, registerSaleCustomer } from "../../service/saleFormStockSync.service";

const { DRAFT, PENDING_FINANCE, RETURNED, FINANCE_APPROVED } = SALE_FORM_STATUS;

/** What a form needs before Sales may hand it to Finance. Everything else on
 *  the paper form is allowed to stay blank. */
const SUBMIT_REQUIRED: { path: string; label: string }[] = [
  { path: "customer.name", label: "Customer name" },
  { path: "customer.mobile_no", label: "Mobile number" },
  { path: "vehicle.model", label: "Vehicle model" },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fail(res: Response, status: number, message: string): never {
  res.status(status);
  throw new Error(message);
}

function requireId(res: Response, id: string) {
  if (!mongoose.Types.ObjectId.isValid(id)) fail(res, 400, "Invalid sale form ID");
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Flattens a request body into `{ "customer.name": "X", ... }`, keeping only
 * keys declared in SALE_FORM_FIELDS and coercing to the declared type. Because
 * only keys the client actually sent are returned, a PATCH never blanks the
 * fields it didn't mention.
 */
function sanitizeBody(body: any): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  if (!body || typeof body !== "object") return out;
  for (const [section, spec] of Object.entries(SALE_FORM_FIELDS)) {
    const src = body[section];
    if (!src || typeof src !== "object") continue;
    for (const k of (spec as any).string ?? []) {
      // Server-assigned (service/saleFormNumber.service.ts); never client-set.
      if (section === "application" && k === "application_no") continue;
      if (src[k] === undefined || src[k] === null) continue;
      out[`${section}.${k}`] = String(src[k]).trim().slice(0, 200);
    }
    for (const k of (spec as any).boolean ?? []) {
      if (src[k] === undefined) continue;
      out[`${section}.${k}`] = src[k] === true || src[k] === "true";
    }
  }
  return normaliseFormats(out);
}

/** Digits-only / upper-case-alphanumeric clean-up, so a pasted "ME4JK44 0LTW 115 627"
 *  or "9876 543 210" is stored without separators. */
function normaliseFormats(out: Record<string, string | boolean>) {
  for (const k of ["customer.mobile_no", "customer.pin_code", "vehicle.ex_showroom_price", "vehicle.cc", "finance.total_price", "finance.down_payment", "insurance.insurance_years", "insurance.insurance_price", "registration.registration_price", "registration.hsrp_price"])
    if (typeof out[k] === "string") out[k] = (out[k] as string).replace(/\D/g, "");
  for (const k of Object.keys(out))
    if (k.startsWith("accessory_prices.") && typeof out[k] === "string") out[k] = (out[k] as string).replace(/\D/g, "");
  for (const k of ["vehicle.frame_no", "vehicle.engine_no"])
    if (typeof out[k] === "string") out[k] = (out[k] as string).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return out;
}

const FORMAT_RULES: [path: string, rx: RegExp, message: string][] = [
  ["customer.mobile_no", /^[6-9]\d{9}$/, "Mobile number must be 10 digits"],
  ["customer.pin_code", /^\d{6}$/, "PIN code must be 6 digits"],
  ["vehicle.ex_showroom_price", /^\d{1,7}$/, "Ex-showroom price can be at most 7 digits"],
  // 17 characters, never I, O or Q (the VIN standard).
  ...ACCESSORY_KEYS.map((k): [string, RegExp, string] => [
    `accessory_prices.${k}`,
    /^\d{1,5}$/,
    `${ACCESSORY_LABELS[k]} price can be at most 5 digits`,
  ]),
  ["insurance.insurance_years", /^([1-9]|1[0-6])$/, "Insurance term must be 1 to 16 years"],
  ["insurance.insurance_price", /^\d{1,7}$/, "Insurance price can be at most 7 digits"],
  ["registration.registration_price", /^\d{1,7}$/, "Registration price can be at most 7 digits"],
  ["registration.hsrp_price", /^\d{1,5}$/, "HSRP price can be at most 5 digits"],
  ["finance.total_price", /^\d{1,8}$/, "Total price can be at most 8 digits"],
  ["finance.down_payment", /^\d{1,8}$/, "Total down payment can be at most 8 digits"],
  ["vehicle.cc", /^\d{2,4}$/, "Engine CC must be 2 to 4 digits"],
  ["vehicle.frame_no", /^[A-HJ-NPR-Z0-9]{17}$/, "Frame number must be 17 letters/digits (no I, O or Q)"],
  ["vehicle.engine_no", /^([A-Z0-9]{13}|[A-Z0-9]{15})$/, "Engine number must be 13 or 15 letters/digits"],
];

const MAX_EXTRA_ACCESSORIES = 10;

/** Free-form accessories ({ name, price }); undefined when the body has none, so a
 *  PATCH that doesn't mention them leaves them alone. A sent list replaces the old one. */
function sanitizeExtraAccessories(res: Response, body: any): { name: string; price: string }[] | undefined {
  const raw = body?.extra_accessories;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) fail(res, 400, "Extra accessories must be a list");
  if (raw.length > MAX_EXTRA_ACCESSORIES) fail(res, 400, `At most ${MAX_EXTRA_ACCESSORIES} extra accessories`);
  const out: { name: string; price: string }[] = [];
  for (const row of raw) {
    const name = String(row?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 60).toUpperCase();
    const price = String(row?.price ?? "").replace(/\D/g, "");
    if (!name && !price) continue;
    if (!name) fail(res, 400, "Name the accessory that has a price");
    if (price && !/^\d{1,5}$/.test(price)) fail(res, 400, "An accessory price can be at most 5 digits");
    out.push({ name, price });
  }
  return out;
}

/** The chosen VAS plans, re-read from the database; undefined when the body has none. */
async function sanitizeVasPlans(res: Response, body: any) {
  if (body?.vas_plans === undefined) return undefined;
  const plans = await resolveVasPlans(body.vas_plans);
  if (!plans) fail(res, 400, "One of the selected warranty / membership plans is not valid");
  return plans;
}

/** Rejects a malformed value. Blank is fine (every field is optional), and on an
 *  update a value that is unchanged is left alone, so older rows can still be saved. */
function checkFormats(res: Response, flat: Record<string, string | boolean>, saved?: { get: (p: string) => unknown }) {
  for (const [path, rx, message] of FORMAT_RULES) {
    const v = flat[path];
    if (typeof v !== "string" || !v) continue;
    if (saved && saved.get(path) === v) continue;
    if (!rx.test(v)) fail(res, 400, message);
  }
}

const BACKDATE_DAYS = 10;
const istDay = (offsetDays = 0): string =>
  new Date(Date.now() - offsetDays * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** The application date may be today or up to 10 days back, never later. A date
 *  that is already saved on the form is left alone (it may predate the window). */
function checkApplicationDate(res: Response, incoming: unknown, saved?: unknown) {
  const date = typeof incoming === "string" ? incoming : "";
  if (!date || date === saved) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(res, 400, "Enter a valid application date");
  if (date > istDay()) fail(res, 400, "The application date cannot be in the future");
  if (date < istDay(BACKDATE_DAYS))
    fail(res, 400, `The application date can be at most ${BACKDATE_DAYS} days back`);
}

/** Born before this is too old to ride — mirrors MIN_DOB in SaleFormWizard.tsx. */
const MIN_DOB = "1960-01-01";

/** Date of birth: 1 Jan 1960 up to today. */
function checkDateOfBirth(res: Response, incoming: unknown) {
  const dob = typeof incoming === "string" ? incoming : "";
  if (!dob) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) fail(res, 400, "Enter a valid date of birth");
  if (dob > istDay()) fail(res, 400, "Date of birth cannot be in the future");
  if (dob < MIN_DOB) fail(res, 400, "Date of birth cannot be before 1960");
}

/**
 * Rows this user may see. Always branch-scoped except for Super-Admin.
 * Sales only ever see forms they created themselves; other Sales users'
 * forms are exposed only as a count (`branchSubmittedCount` on the list).
 */
function scopeFilter(
  user: AuthenticatedUser,
  branchQuery?: unknown,
  deleted = false,
  readOnly = false,
) {
  // Deleted forms are visible only to the Branch-Admin (own branch) and Super-Admin.
  const showDeleted = deleted && (isAdmin(user) || isBranchManager(user));
  const filter: Record<string, unknown> = { isActive: !showDeleted };
  if (isAdmin(user)) {
    if (typeof branchQuery === "string" && mongoose.Types.ObjectId.isValid(branchQuery))
      filter.branch = branchQuery;
    return filter;
  }
  filter.branch = getUserBranch(user);
  if (isSales(user)) filter.createdBy = user._id;
  // Finance only ever sees forms Sales has actually handed over.
  if (isFinance(user)) filter.status = { $in: [PENDING_FINANCE, RETURNED, FINANCE_APPROVED] };
  return filter;
}

async function loadScoped(
  req: Request,
  res: Response,
  allowDeleted = false,
  readOnly = false,
) {
  requireId(res, req.params.id);
  const filter = scopeFilter(req.user!, req.query.branchId, false, readOnly);
  // A deleted form stays readable to Branch-Admin / Super-Admin until it is purged.
  if (allowDeleted && (isAdmin(req.user!) || isBranchManager(req.user!))) delete filter.isActive;
  const form = await SaleForm.findOne({ ...filter, _id: req.params.id });
  if (!form) fail(res, 404, "Sale form not found");
  return form;
}

function applicationNoOf(form: { get: (p: string) => unknown }) {
  return String(form.get("application.application_no") ?? "").trim();
}

async function saveForm(res: Response, form: InstanceType<typeof SaleForm>) {
  form.applicationNo = applicationNoOf(form);
  try {
    await form.save();
  } catch (err: any) {
    if (err?.code === 11000)
      fail(res, 409, "A sale form with this application number already exists in this branch");
    throw err;
  }
}

// ─── Sales / Branch-Admin: create, read, update ──────────────────────────────

/**
 * @route   POST /api/sale-forms
 * @access  Sales, Branch-Admin — saved as a DRAFT; blank fields are fine.
 */
export const createSaleForm = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const branch = getUserBranch(user);
  if (!branch) fail(res, 400, "Your account is not assigned to a branch");

  const form = new SaleForm({
    branch,
    createdBy: user._id,
    createdByName: (user as any).name ?? "",
    status: DRAFT,
  });
  checkApplicationDate(res, req.body?.application?.date);
  checkDateOfBirth(res, req.body?.customer?.date_of_birth);
  const body = sanitizeBody(req.body);
  checkFormats(res, body);
  for (const [path, value] of Object.entries(body)) form.set(path, value);
  const extras = sanitizeExtraAccessories(res, req.body);
  if (extras) form.set("extra_accessories", extras);
  const vasPlans = await sanitizeVasPlans(res, req.body);
  if (vasPlans) form.set("vas_plans", vasPlans);
  form.set("application.application_no", await nextApplicationNo(branch));

  await saveForm(res, form);
  res.status(201).json({ success: true, message: "Sale form saved as draft", data: form });
});

/**
 * @route   GET /api/sale-forms?status=&search=&deleteRequest=&branchId=&page=&limit=
 * @access  Sales (own), Finance (submitted, own branch), Branch-Admin (branch), Super-Admin
 */
export const listSaleForms = asyncHandler(async (req: Request, res: Response) => {
  const { status, search, deleteRequest, deleted } = req.query;
  if (deleted === "true" && !(isAdmin(req.user!) || isBranchManager(req.user!)))
    fail(res, 403, "Only the Branch-Admin and Super-Admin can see deleted forms");
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));

  const filter = scopeFilter(req.user!, req.query.branchId, deleted === "true", true);
  // Finance's scope already restricts status to submitted forms — a `status`
  // query may only narrow within that, never widen it to drafts.
  if (
    typeof status === "string" &&
    status in SALE_FORM_STATUS &&
    !(isFinance(req.user!) && status === DRAFT)
  ) {
    filter.status = status;
  }
  if (deleteRequest === DELETE_REQUEST_STATUS.REQUESTED)
    filter["deleteRequest.status"] = DELETE_REQUEST_STATUS.REQUESTED;
  // Sale (application) date range. Stored as YYYY-MM-DD, so string comparison is date order.
  const dateRange: Record<string, string> = {};
  for (const [q, op] of [["from", "$gte"], ["to", "$lte"]] as const) {
    const v = req.query[q];
    if (typeof v === "string" && v) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) fail(res, 400, "Enter a valid date");
      dateRange[op] = v;
    }
  }
  if (Object.keys(dateRange).length) filter["application.date"] = dateRange;
  if (typeof search === "string" && search.trim()) {
    const rx = new RegExp(escapeRegex(search.trim().slice(0, 60)), "i");
    filter.$or = [
      { "customer.name": rx },
      { "customer.mobile_no": rx },
      { applicationNo: rx },
      { "vehicle.frame_no": rx },
    ];
  }

  const [data, total, branchSubmitted] = await Promise.all([
    SaleForm.find(filter)
      .populate("branch", "branchName")
      .sort(deleted === "true" ? { deletedAt: -1 } : { updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    SaleForm.countDocuments(filter),
    // Sales can't open other people's forms, only see how many the branch has
    // sent to Finance and who sent them.
    isSales(req.user!)
      ? SaleForm.aggregate<{ _id: string; count: number }>([
          {
            $match: {
              isActive: true,
              branch: getUserBranch(req.user!),
              status: { $in: [PENDING_FINANCE, RETURNED, FINANCE_APPROVED] },
            },
          },
          { $group: { _id: "$createdByName", count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ])
      : Promise.resolve(undefined),
  ]);

  res.status(200).json({
    success: true,
    data,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    ...(branchSubmitted && {
      branchSubmittedCount: branchSubmitted.reduce((n, r) => n + r.count, 0),
      branchSubmittedBy: branchSubmitted.map((r) => ({ name: r._id || "—", count: r.count })),
    }),
  });
});

/** @route GET /api/sale-forms/:id */
export const getSaleForm = asyncHandler(async (req: Request, res: Response) => {
  const form = await loadScoped(req, res, true, true);
  await form.populate("branch", "branchName");
  res.status(200).json({ success: true, data: form });
});

/**
 * @route   PATCH /api/sale-forms/:id
 * @access  Sales (own form, only while DRAFT or RETURNED), Branch-Admin (any status)
 */
export const updateSaleForm = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const form = await loadScoped(req, res);

  if (isSales(user) && ![DRAFT, RETURNED].includes(form.status as any))
    fail(res, 409, "This form is with Finance and can no longer be edited");

  const phoneBefore = String(form.get("customer.mobile_no") ?? "");
  checkApplicationDate(res, req.body?.application?.date, form.get("application.date"));
  checkDateOfBirth(res, req.body?.customer?.date_of_birth);
  const body = sanitizeBody(req.body);
  checkFormats(res, body, form);
  for (const [path, value] of Object.entries(body)) form.set(path, value);
  const extras = sanitizeExtraAccessories(res, req.body);
  if (extras) form.set("extra_accessories", extras);
  const vasPlans = await sanitizeVasPlans(res, req.body);
  if (vasPlans) form.set("vas_plans", vasPlans);

  // An OTP only vouches for the number it was sent to: a different number
  // means the customer has to be verified again.
  if (String(form.get("customer.mobile_no") ?? "") !== phoneBefore) {
    form.customerOtp = {} as typeof form.customerOtp;
  }
  await saveForm(res, form);
  res.status(200).json({ success: true, message: "Sale form updated", data: form });
});

/**
 * @route   POST /api/sale-forms/:id/submit
 * @access  Sales (own form) — hands the form to Finance for the final check.
 */
export const submitSaleForm = asyncHandler(async (req: Request, res: Response) => {
  const form = await loadScoped(req, res);

  if (![DRAFT, RETURNED].includes(form.status as any))
    fail(res, 409, "This form has already been submitted");

  const missing = SUBMIT_REQUIRED.filter(({ path }) => !String(form.get(path) ?? "").trim()).map(
    (f) => f.label,
  );
  if (missing.length) fail(res, 400, `Fill in before submitting: ${missing.join(", ")}`);

  form.status = PENDING_FINANCE;
  form.submittedAt = new Date();
  await saveForm(res, form);

  notify(
    NotificationEvents.saleFormSubmitted({
      branch: form.branch,
      formId: String(form._id),
      customerName: form.get("customer.name"),
    }),
  ).catch((err) => logger.error(`saleForm submit notify failed: ${err}`));

  res.status(200).json({ success: true, message: "Submitted to Finance", data: form });
});

// ─── Finance: final check + down payment ─────────────────────────────────────

/**
 * @route   POST /api/sale-forms/:id/finance-review
 * @body    { action: "approve" | "return", downPaymentAmount?: number, remarks?: string }
 * @access  Finance (own branch) — approve needs the down payment amount; return needs remarks.
 */
export const financeReviewSaleForm = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const form = await loadScoped(req, res);
  const { action, downPaymentAmount, remarks } = req.body ?? {};
  const note = typeof remarks === "string" ? remarks.trim().slice(0, 500) : "";

  if (![PENDING_FINANCE, FINANCE_APPROVED].includes(form.status as any))
    fail(res, 409, "This form is not awaiting a finance check");

  let stockOutcome: string | undefined;
  if (action === "approve") {
    // Finance sale: the down payment is required. Cash sale: the cash paid is
    // optional, but once given it is checked the same way.
    const isCash = form.get("finance.finance_or_cash") === "Cash";
    const blank = downPaymentAmount === "" || downPaymentAmount == null;
    const amount = isCash && blank ? undefined : Number(downPaymentAmount);
    if (amount !== undefined) {
      if (blank || !Number.isFinite(amount) || amount < 0)
        fail(res, 400, "Enter the down payment amount (0 or more)");
      if (amount > 999999) fail(res, 400, "Down payment can be at most 6 digits (₹9,99,999)");
    }

    // First approval only: an amendment of the down payment must not re-register
    // the customer or touch stock again.
    if (form.status === PENDING_FINANCE) {
      const phone = String(form.get("customer.mobile_no") ?? "");
      const sig = form.customerOtp;
      if (!sig?.verifiedAt || sig.verifiedPhone !== phone)
        fail(res, 409, "Verify the customer's OTP before approving");
      if (!sig.expiresAt || sig.expiresAt.getTime() < Date.now())
        fail(res, 410, "The customer's OTP signature has expired (12 hours) — verify again");
      // The OTP is the customer agreeing this amount (down payment or cash) was paid.
      if (amount !== undefined && sig.downPaymentConfirmed !== amount)
        fail(
          res,
          409,
          sig.downPaymentConfirmed == null
            ? "The customer hasn't confirmed the payment — verify the OTP again"
            : `The customer confirmed a payment of ₹${sig.downPaymentConfirmed.toLocaleString("en-IN")} — verify the OTP again for the new amount`,
        );

      const customer = await registerSaleCustomer(phone, sig.firebaseUid);
      form.customer_id = new mongoose.Types.ObjectId(String(customer!._id));
      const sync = await markStockSold(form, form.customer_id, user._id as mongoose.Types.ObjectId);
      form.stockSync = { ...sync, at: new Date() };
      stockOutcome = sync.outcome;
    }
    form.status = FINANCE_APPROVED;
    form.financeReview = {
      downPaymentAmount: amount,
      remarks: note,
      reviewedBy: user._id as mongoose.Types.ObjectId,
      reviewedByName: (user as any).name,
      reviewedAt: new Date(),
    };
  } else if (action === "return") {
    if (form.status !== PENDING_FINANCE) fail(res, 409, "An approved form cannot be returned");
    if (!note) fail(res, 400, "Say what Sales needs to fix");
    form.status = RETURNED;
    form.financeReview = {
      remarks: note,
      reviewedBy: user._id as mongoose.Types.ObjectId,
      reviewedByName: (user as any).name,
      reviewedAt: new Date(),
    };
  } else {
    fail(res, 400, 'action must be "approve" or "return"');
  }

  await saveForm(res, form);

  notify(
    NotificationEvents.saleFormReviewed({
      branch: form.branch,
      formId: String(form._id),
      customerName: form.get("customer.name"),
      outcome: action === "approve" ? "approved" : "returned",
      remarks: note,
    }),
  ).catch((err) => logger.error(`saleForm review notify failed: ${err}`));

  res.status(200).json({
    success: true,
    message:
      stockOutcome && stockOutcome !== "SOLD"
        ? `Approved, but the bike could not be marked sold (${stockOutcome.replace(/_/g, " ").toLowerCase()})`
        : "Review saved",
    data: form,
  });
});

// ─── Delete (Sales/Finance request → Branch-Admin approves) ──────────────────

const reasonOf = (body: any): string =>
  typeof body?.reason === "string" ? body.reason.trim().slice(0, 500) : "";

/** Soft delete. MongoDB purges the document 30 days later (TTL on `deletedAt`). */
function softDelete(form: InstanceType<typeof SaleForm>, user: AuthenticatedUser) {
  form.isActive = false;
  form.deletedAt = new Date();
  form.deletedBy = user._id as mongoose.Types.ObjectId;
  form.deletedByName = (user as any).name ?? "";
}

/**
 * @route   POST /api/sale-forms/:id/delete-request
 * @body    { reason } — required
 * @access  Sales (own form), Finance (a submitted form in the branch)
 */
export const requestSaleFormDelete = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const form = await loadScoped(req, res);

  if (form.deleteRequest?.status === DELETE_REQUEST_STATUS.REQUESTED)
    fail(res, 409, "A deletion request is already waiting for approval");

  const reason = reasonOf(req.body);
  if (!reason) fail(res, 400, "Give a reason for deleting this form");
  form.deleteRequest = {
    status: DELETE_REQUEST_STATUS.REQUESTED,
    reason,
    requestedBy: user._id as mongoose.Types.ObjectId,
    requestedByName: (user as any).name,
    requestedAt: new Date(),
  };
  await form.save();

  notify(
    NotificationEvents.saleFormDeleteRequested({
      branch: form.branch,
      formId: String(form._id),
      customerName: form.get("customer.name"),
    }),
  ).catch((err) => logger.error(`saleForm delete notify failed: ${err}`));

  res.status(200).json({ success: true, message: "Deletion sent to Branch-Admin for approval", data: form });
});

/**
 * @route   POST /api/sale-forms/:id/delete-request/resolve
 * @body    { approve: boolean, note?: string }
 * @access  Branch-Admin (own branch)
 */
export const resolveSaleFormDelete = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const form = await loadScoped(req, res);

  if (form.deleteRequest?.status !== DELETE_REQUEST_STATUS.REQUESTED)
    fail(res, 409, "There is no pending deletion request on this form");

  const approve = req.body?.approve === true;
  form.deleteRequest.reviewedBy = user._id as mongoose.Types.ObjectId;
  form.deleteRequest.reviewNote =
    typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
  form.deleteRequest.reviewedAt = new Date();

  if (approve) softDelete(form, user);
  else form.deleteRequest.status = DELETE_REQUEST_STATUS.REJECTED;
  await form.save();

  res.status(200).json({
    success: true,
    message: approve ? "Sale form deleted" : "Deletion request rejected",
  });
});

/**
 * @route   DELETE /api/sale-forms/:id
 * @body    { reason } — required
 * @access  Branch-Admin (own branch) — direct soft delete, no approval step.
 */
export const deleteSaleForm = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  if (!isBranchManager(user)) fail(res, 403, "Only the Branch-Admin can delete a sale form directly");
  const reason = reasonOf(req.body);
  if (!reason) fail(res, 400, "Give a reason for deleting this form");
  const form = await loadScoped(req, res);

  // Same fields a request records, so a deleted form always shows who and why.
  form.set("deleteRequest.reason", reason);
  form.set("deleteRequest.requestedBy", user._id);
  form.set("deleteRequest.requestedByName", (user as any).name);
  form.set("deleteRequest.requestedAt", new Date());
  softDelete(form, user);
  await form.save();

  res.status(200).json({ success: true, message: "Sale form deleted" });
});

// ─── Customer OTP "signature" (Finance, at the final check) ──────────────────

/** The signature stays usable for approval this long after the customer proves
 *  their number. Firebase's own SMS code is short-lived, so the 12 hours
 *  applies to the verified result, not to the code. */
const SIGNATURE_TTL_MS = 12 * 60 * 60 * 1000;
/** The Firebase sign-in must be this fresh, so an old token can't be replayed. */
const MAX_AUTH_AGE_S = 10 * 60;

/**
 * @route   POST /api/sale-forms/:id/customer-otp/verify
 * @body    { idToken, downPaymentAmount? } — Firebase ID token from the phone sign-in
 *          Finance ran in the browser (the SMS code went to the customer's phone), and on
 *          a finance sale the down payment the customer is confirming as paid.
 * @access  Finance (own branch)
 */
export const verifyCustomerOtp = asyncHandler(async (req: Request, res: Response) => {
  const form = await loadScoped(req, res);
  if (form.status !== PENDING_FINANCE) fail(res, 409, "This form is not awaiting a finance check");

  const phone = String(form.get("customer.mobile_no") ?? "");
  if (!/^[6-9]\d{9}$/.test(phone)) fail(res, 400, "The form has no valid customer mobile number");

  // Same rule as approval: required on a finance sale, optional cash paid on a cash sale.
  let downPaymentConfirmed: number | undefined;
  const raw = req.body?.downPaymentAmount;
  const blank = raw === "" || raw == null;
  if (!(blank && form.get("finance.finance_or_cash") === "Cash")) {
    downPaymentConfirmed = Number(raw);
    if (blank || !Number.isFinite(downPaymentConfirmed) || downPaymentConfirmed < 0)
      fail(res, 400, "Enter the down payment before verifying the customer");
    if (downPaymentConfirmed > 999999) fail(res, 400, "Down payment can be at most 6 digits (₹9,99,999)");
  }

  // Development shortcut: skips the SMS. Only when the server itself runs with
  // NODE_ENV=development (set explicitly in its .env) — an unset or production
  // value refuses, so a deployed revision can't be talked into it by the client.
  if (req.body?.devBypass === true) {
    if (process.env.NODE_ENV !== "development") fail(res, 403, "OTP bypass is only available in development");
    const now = new Date();
    form.customerOtp = {
      verifiedAt: now,
      verifiedPhone: phone,
      expiresAt: new Date(now.getTime() + SIGNATURE_TTL_MS),
      downPaymentConfirmed,
    };
    await form.save();
    res.status(200).json({
      success: true,
      message: "Customer verified (development bypass)",
      data: { verifiedAt: now, expiresAt: form.customerOtp.expiresAt },
    });
    return;
  }

  const idToken = String(req.body?.idToken ?? "");
  if (!idToken) fail(res, 400, "Missing verification token");

  let decoded: Awaited<ReturnType<ReturnType<typeof admin.auth>["verifyIdToken"]>>;
  try {
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch {
    fail(res, 401, "Could not verify the code — please try again");
  }
  if (decoded.firebase?.sign_in_provider !== "phone" || decoded.phone_number !== `+91${phone}`)
    fail(res, 400, "The verified number does not match the customer's mobile number");
  if (Date.now() / 1000 - decoded.auth_time > MAX_AUTH_AGE_S)
    fail(res, 410, "That verification is too old — send a new code");

  const now = new Date();
  form.customerOtp = {
    verifiedAt: now,
    verifiedPhone: phone,
    expiresAt: new Date(now.getTime() + SIGNATURE_TTL_MS),
    firebaseUid: decoded.uid,
    downPaymentConfirmed,
  };
  await form.save();
  res.status(200).json({
    success: true,
    message: "Customer verified",
    data: { verifiedAt: now, expiresAt: form.customerOtp.expiresAt },
  });
});

// ─── Pick-list options (Sales + Branch-Admin add, Branch-Admin removes) ──────

const MAX_OPTIONS_PER_FIELD = 500;

/** @route GET /api/sale-forms/stock-lookup?frame=&engine=  @access Sales, Branch-Admin */
export const stockLookup = asyncHandler(async (req: Request, res: Response) => {
  const branch = getUserBranch(req.user!);
  if (!branch) fail(res, 400, "Your account is not assigned to a branch");
  const data = await lookupStock(req.query.frame, req.query.engine, branch);
  res.status(200).json({ success: true, data });
});

/**
 * @route   PATCH /api/sale-forms/:id/membership  @body { membership, vas_plans }
 * @access  Sales (own form), Finance, Branch-Admin (own branch)
 * Warranty and membership stay editable after submission and approval — only
 * these two fields are touched, so nothing else on a form Finance is checking
 * can be changed through here.
 */
export const updateMembership = asyncHandler(async (req: Request, res: Response) => {
  const form = await loadScoped(req, res);

  const incoming = req.body?.membership;
  if (!incoming || typeof incoming !== "object") fail(res, 400, "Send the membership choices");
  const flags = SALE_FORM_FIELDS.membership.boolean;
  const plans = await resolveVasPlans(req.body?.vas_plans ?? []);
  if (!plans) fail(res, 400, "One of the selected warranty / membership plans is not valid");

  for (const k of flags) form.set(`membership.${k}`, incoming[k] === true);
  // A plan only counts while its box is ticked.
  form.set("vas_plans", plans!.filter((p) => incoming[p.key] === true));
  await saveForm(res, form);

  res.status(200).json({ success: true, message: "Warranty and membership updated", data: form });
});

/** @route GET /api/sale-forms/vas-options?cc=  @access Sales, Branch-Admin */
export const vasOptions = asyncHandler(async (req: Request, res: Response) => {
  const branch = getUserBranch(req.user!);
  if (!branch) fail(res, 400, "Your account is not assigned to a branch");
  const data = await vasOptionsFor(branch, Number(req.query.cc));
  res.status(200).json({ success: true, data });
});

/** @route GET /api/sale-forms/options  @access Sales, Branch-Admin (own branch) */
export const listFormOptions = asyncHandler(async (req: Request, res: Response) => {
  const branch = getUserBranch(req.user!);
  if (!branch) fail(res, 400, "Your account is not assigned to a branch");

  const rows = await SaleFormOption.find({ branch }).sort({ valueKey: 1 }).lean();
  const data: Record<string, { _id: string; value: string }[]> = {};
  for (const f of OPTION_FIELDS) data[f] = [];
  for (const r of rows) data[r.field].push({ _id: String(r._id), value: r.value });
  res.status(200).json({ success: true, data });
});

/** @route POST /api/sale-forms/options  @body { field, value } @access Sales, Branch-Admin */
export const addFormOption = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const branch = getUserBranch(user);
  if (!branch) fail(res, 400, "Your account is not assigned to a branch");

  const field = req.body?.field as OptionField;
  if (!OPTION_FIELDS.includes(field)) fail(res, 400, "This field has no saved list");

  let value = String(req.body?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (field === "pin_code") value = value.replace(/\D/g, "");
  if (!value) fail(res, 400, "Enter a value to save");
  if (field === "pin_code" && !/^\d{6}$/.test(value)) fail(res, 400, "PIN code must be 6 digits");

  const valueKey = value.toUpperCase();
  const existing = await SaleFormOption.findOne({ branch, field, valueKey }).lean();
  if (existing) {
    res.status(200).json({ success: true, message: "Already in the list", data: { _id: String(existing._id), value: existing.value } });
    return;
  }
  if ((await SaleFormOption.countDocuments({ branch, field })) >= MAX_OPTIONS_PER_FIELD)
    fail(res, 409, "This list is full — ask the Branch-Admin to remove unused entries");

  try {
    const row = await SaleFormOption.create({
      branch,
      field,
      value: field === "pin_code" ? value : valueKey,
      valueKey,
      createdBy: user._id,
      createdByName: (user as any).name ?? "",
    });
    res.status(201).json({ success: true, message: "Saved to the list", data: { _id: String(row._id), value: row.value } });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(200).json({ success: true, message: "Already in the list" });
      return;
    }
    throw err;
  }
});

/** @route DELETE /api/sale-forms/options/:optionId  @access Branch-Admin (own branch) */
export const deleteFormOption = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  if (!isBranchManager(user)) fail(res, 403, "Only the Branch-Admin can remove saved options");
  if (!mongoose.Types.ObjectId.isValid(req.params.optionId)) fail(res, 400, "Invalid option ID");

  const removed = await SaleFormOption.findOneAndDelete({
    _id: req.params.optionId,
    branch: getUserBranch(user),
  });
  if (!removed) fail(res, 404, "Option not found");
  res.status(200).json({ success: true, message: "Option removed" });
});

/** Ticked checklist items plus the free-form extras, each with its price. */
function accessoryLines(f: any): { name: string; price: string }[] {
  const ticked = ACCESSORY_KEYS.filter((k) => f.accessories?.[k]).map((k) => ({
    name: ACCESSORY_LABELS[k],
    price: String(f.accessory_prices?.[k] ?? ""),
  }));
  return [...ticked, ...(f.extra_accessories ?? [])];
}

// ─── Sales-record CSV export ─────────────────────────────────────────────────

/** Spreadsheet formula injection: a cell starting with = + - @ would execute. */
const csvCell = (v: unknown): string => {
  let t = v === undefined || v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

/**
 * @route   GET /api/sale-forms/export?from=YYYY-MM-DD&to=YYYY-MM-DD&branchId=
 * @access  Finance, Branch-Admin (own branch), Super-Admin
 * Sales records = finance-approved forms, filtered by approval date.
 */
export const exportSalesRecords = asyncHandler(async (req: Request, res: Response) => {
  const filter = scopeFilter(req.user!, req.query.branchId);
  filter.status = FINANCE_APPROVED;

  const range: Record<string, Date> = {};
  const from = req.query.from ? new Date(String(req.query.from)) : null;
  const to = req.query.to ? new Date(String(req.query.to)) : null;
  if (from && !isNaN(+from)) range.$gte = from;
  if (to && !isNaN(+to)) range.$lte = new Date(+to + 24 * 3600 * 1000 - 1); // inclusive day
  if (Object.keys(range).length) filter["financeReview.reviewedAt"] = range;

  const forms = await SaleForm.find(filter)
    .populate("branch", "branchName")
    .sort({ "financeReview.reviewedAt": -1 })
    .limit(10000)
    .lean();

  const cols: [string, (f: any) => unknown][] = [
    ["Approved on", (f) => f.financeReview?.reviewedAt?.toISOString().slice(0, 10)],
    ["Application no", (f) => f.application?.application_no],
    ["Sale date", (f) => f.application?.date],
    ["Branch", (f) => f.branch?.branchName],
    ["Salesperson", (f) => f.createdByName],
    ["Customer", (f) => [f.customer?.title, f.customer?.name].filter(Boolean).join(" ")],
    ["Mobile", (f) => f.customer?.mobile_no],
    ["District", (f) => f.customer?.district],
    ["Model", (f) => f.vehicle?.model],
    ["Type", (f) => f.vehicle?.type],
    ["Colour", (f) => f.vehicle?.colour],
    ["Frame no", (f) => f.vehicle?.frame_no],
    ["Engine no", (f) => f.vehicle?.engine_no],
    ["Ex-showroom price", (f) => f.vehicle?.ex_showroom_price],
    ["Insurance years", (f) => f.insurance?.insurance_years],
    ["Insurance price", (f) => f.insurance?.insurance_price],
    ["Registration price", (f) => f.registration?.registration_price],
    ["HSRP price", (f) => (f.registration?.hsrp ? f.registration?.hsrp_price : "")],
    [
      "Accessories",
      (f) => accessoryLines(f).map((a) => (a.price ? `${a.name} ₹${a.price}` : a.name)).join("; "),
    ],
    ["Accessories total", (f) => accessoryLines(f).reduce((sum, a) => sum + (Number(a.price) || 0), 0)],
    ["Finance / Cash", (f) => f.finance?.finance_or_cash],
    ["Financer", (f) => f.finance?.financer_name],
    // Finance sale: the down payment. Cash sale: the cash the customer is paying.
    ["Down payment / cash paid", (f) => f.finance?.down_payment],
    ["Down payment", (f) => f.financeReview?.downPaymentAmount],
    ["Approved by", (f) => f.financeReview?.reviewedByName],
    ["Customer OTP verified", (f) => f.customerOtp?.verifiedAt?.toISOString()],
    ["Stock status", (f) => f.stockSync?.outcome],
  ];

  const csv = [cols.map(([h]) => csvCell(h)).join(",")]
    .concat(forms.map((f) => cols.map(([, get]) => csvCell(get(f))).join(",")))
    .join("\r\n");

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sales-records-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.status(200).send("\uFEFF" + csv); // BOM so Excel reads UTF-8
});
