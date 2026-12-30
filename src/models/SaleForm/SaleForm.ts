import mongoose, { Document, Schema } from "mongoose";

/**
 * SaleForm — the digital version of the printed "TSANGPOOL HONDA" sale
 * application. Nested snake_case sections mirror the paper form's JSON shape.
 *
 * Every field is optional by design: the paper form is routinely handed in with
 * gaps. Only SUBMITTING requires a minimum (see SUBMIT_REQUIRED in the
 * controller), so drafts can be saved half-filled.
 *
 * Lifecycle: DRAFT → PENDING_FINANCE → FINANCE_APPROVED, with RETURNED as the
 * Finance → Sales loop back. Deletion is a soft delete that Sales can only
 * *request*; the Branch-Admin approves it.
 */

export const SALE_FORM_STATUS = {
  DRAFT: "DRAFT",
  PENDING_FINANCE: "PENDING_FINANCE",
  RETURNED: "RETURNED",
  FINANCE_APPROVED: "FINANCE_APPROVED",
} as const;
export type SaleFormStatus =
  (typeof SALE_FORM_STATUS)[keyof typeof SALE_FORM_STATUS];

export const DELETE_REQUEST_STATUS = {
  NONE: "NONE",
  REQUESTED: "REQUESTED",
  REJECTED: "REJECTED",
} as const;

/** A deleted form stays readable (to admins) this long, then is purged. */
export const DELETED_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/** Fitted-accessory checklist; each ticked one can also carry a price. */
export const ACCESSORY_KEYS = [
  "side_stand",
  "foot_rest",
  "floor_mat",
  "seat_cover",
  "helmet",
  "grip_cover",
  "body_guard",
  "engine_plate",
  "paint_protection",
  "leg_guard",
  "buzzer",
  "guard",
] as const;

export const ACCESSORY_LABELS: Record<(typeof ACCESSORY_KEYS)[number], string> = {
  side_stand: "Side stand",
  foot_rest: "Foot rest",
  floor_mat: "Floor mat",
  seat_cover: "Seat cover",
  helmet: "Helmet",
  grip_cover: "Grip cover",
  body_guard: "Body guard",
  engine_plate: "Engine plate",
  paint_protection: "Paint protection",
  leg_guard: "Leg guard",
  buzzer: "Buzzer",
  guard: "Guard",
};

/** Single source of truth for the form body: used by the schema AND by the
 *  controller's sanitiser, so an unknown key can never reach the database. */
export const SALE_FORM_FIELDS = {
  application: { string: ["application_no", "date"] },
  customer: {
    string: [
      "title",
      "name",
      "relation_type",
      "relation_name",
      "village_town",
      "post_office",
      "police_station",
      "district",
      "pin_code",
      "mobile_no",
      "date_of_birth",
    ],
  },
  vehicle: {
    string: [
      "model",
      "type",
      "colour",
      "key_no",
      "battery_no",
      "booklet_no",
      "ex_showroom_price",
      "cc",
      "frame_no",
      "engine_no",
    ],
  },
  insurance: {
    // Legacy ticks from before the year picker; still shown on older forms.
    boolean: ["insurance_1_plus_5_year", "insurance_5_year"],
    // insurance_years: term in years, "1"–"16". insurance_price: ₹, digits only.
    string: ["insurance_years", "insurance_price"],
  },
  registration: {
    // hsrp: number plate ordered; hsrp_price: ₹, digits. HSRP used to be an accessory.
    boolean: ["registration", "hsrp"],
    string: ["registration_no", "application_no", "registration_price", "hsrp_price"],
  },
  membership: { boolean: ["ew", "amc", "joy_club", "rsa"] },
  accessories: { boolean: ACCESSORY_KEYS },
  // Price (₹, digits) per ticked accessory, same keys as `accessories`.
  accessory_prices: { string: ACCESSORY_KEYS },
  finance: {
    // down_payment: ₹, digits only — what the customer is paying up front (a cash
    // sale: the cash amount, normally the whole total).
    // mode_of_payment: legacy free text, replaced by down_payment; still shown on older forms.
    string: ["financer_name", "total_price", "finance_or_cash", "down_payment", "mode_of_payment"],
  },
  nominee: { string: ["name", "relation"] },
  verification: {
    string: ["pdi", "executive_name", "customer_signature", "dse_signature"],
    boolean: ["rsa_consent"],
  },
} as const;

type FieldSpec = { string?: readonly string[]; boolean?: readonly string[] };

const sectionSchema = (spec: FieldSpec) => {
  const def: Record<string, unknown> = {};
  for (const k of spec.string ?? [])
    def[k] = { type: String, trim: true, default: "", maxlength: 200 };
  for (const k of spec.boolean ?? []) def[k] = { type: Boolean, default: false };
  return new Schema(def, { _id: false });
};

export interface ISaleForm extends Document {
  branch: mongoose.Types.ObjectId;
  createdBy: mongoose.Types.ObjectId;
  createdByName: string;
  /** Denormalised from application.application_no for the uniqueness index. */
  applicationNo: string;
  status: SaleFormStatus;
  submittedAt?: Date;
  application: Record<string, string>;
  customer: Record<string, string>;
  vehicle: Record<string, string>;
  insurance: Record<string, string | boolean>;
  registration: Record<string, string | boolean>;
  membership: Record<string, boolean>;
  accessories: Record<string, boolean>;
  accessory_prices: Record<string, string>;
  /** Accessories not on the checklist: a name and a price each. */
  extra_accessories: { name: string; price: string }[];
  /** The VAS plan picked for each ticked membership box (snapshot of name + price). */
  vas_plans: { key: string; vasId: mongoose.Types.ObjectId; name: string; years: number; price: number }[];
  finance: Record<string, string>;
  nominee: Record<string, string>;
  verification: Record<string, string | boolean>;
  financeReview: {
    downPaymentAmount?: number;
    remarks?: string;
    reviewedBy?: mongoose.Types.ObjectId;
    reviewedByName?: string;
    reviewedAt?: Date;
  };
  /** Customer's OTP "signature", checked by Finance at approval. */
  /** The customer's signature: Firebase phone verification done at the final
   *  check, usable for approval until `expiresAt` (12 h). */
  customerOtp: {
    verifiedAt?: Date;
    verifiedPhone?: string;
    expiresAt?: Date;
    firebaseUid?: string;
    /** The down payment (₹) the customer confirmed as paid with this OTP; a finance
     *  sale can only be approved for this exact amount. */
    downPaymentConfirmed?: number;
  };
  customer_id?: mongoose.Types.ObjectId;
  /** What approval did to Stock-Inventory (StockConcept). */
  stockSync?: {
    outcome: "SOLD" | "NOT_FOUND" | "ALREADY_SOLD" | "OTHER_BRANCH" | "NO_FRAME_NO";
    stockId?: mongoose.Types.ObjectId;
    at: Date;
  };
  deleteRequest: {
    status: "NONE" | "REQUESTED" | "REJECTED";
    reason?: string;
    requestedBy?: mongoose.Types.ObjectId;
    requestedByName?: string;
    requestedAt?: Date;
    reviewedBy?: mongoose.Types.ObjectId;
    reviewNote?: string;
    reviewedAt?: Date;
  };
  isActive: boolean;
  deletedAt?: Date;
  deletedBy?: mongoose.Types.ObjectId;
  deletedByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SaleFormSchema = new Schema<ISaleForm>(
  {
    branch: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
    // Sales accounts live in the legacy "Staff" collection. A Branch-Admin can
    // also create forms, hence no fixed ref.
    createdBy: { type: Schema.Types.ObjectId, required: true, index: true },
    createdByName: { type: String, default: "" },
    applicationNo: { type: String, default: "", trim: true },
    status: {
      type: String,
      enum: Object.values(SALE_FORM_STATUS),
      default: SALE_FORM_STATUS.DRAFT,
      index: true,
    },
    submittedAt: Date,

    application: sectionSchema(SALE_FORM_FIELDS.application),
    customer: sectionSchema(SALE_FORM_FIELDS.customer),
    vehicle: sectionSchema(SALE_FORM_FIELDS.vehicle),
    insurance: sectionSchema(SALE_FORM_FIELDS.insurance),
    registration: sectionSchema(SALE_FORM_FIELDS.registration),
    membership: sectionSchema(SALE_FORM_FIELDS.membership),
    accessories: sectionSchema(SALE_FORM_FIELDS.accessories),
    accessory_prices: sectionSchema(SALE_FORM_FIELDS.accessory_prices),
    extra_accessories: {
      type: [
        new Schema(
          {
            name: { type: String, trim: true, maxlength: 60, default: "" },
            price: { type: String, trim: true, maxlength: 5, default: "" },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    vas_plans: {
      type: [
        new Schema(
          {
            key: { type: String, enum: ["ew", "amc", "joy_club", "rsa"], required: true },
            vasId: { type: Schema.Types.ObjectId, ref: "ValueAddedService", required: true },
            name: { type: String, trim: true, maxlength: 100, default: "" },
            years: { type: Number, default: 0 },
            price: { type: Number, default: 0 },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    finance: sectionSchema(SALE_FORM_FIELDS.finance),
    nominee: sectionSchema(SALE_FORM_FIELDS.nominee),
    verification: sectionSchema(SALE_FORM_FIELDS.verification),

    financeReview: {
      downPaymentAmount: { type: Number, min: 0 },
      remarks: { type: String, trim: true, maxlength: 500 },
      reviewedBy: Schema.Types.ObjectId,
      reviewedByName: String,
      reviewedAt: Date,
    },
    customerOtp: {
      verifiedAt: Date,
      verifiedPhone: String,
      expiresAt: Date,
      firebaseUid: String,
      downPaymentConfirmed: Number,
    },
    customer_id: { type: Schema.Types.ObjectId, ref: "BaseCustomer" },
    stockSync: {
      outcome: {
        type: String,
        enum: ["SOLD", "NOT_FOUND", "ALREADY_SOLD", "OTHER_BRANCH", "NO_FRAME_NO"],
      },
      stockId: { type: Schema.Types.ObjectId, ref: "StockConcept" },
      at: Date,
    },
    deleteRequest: {
      status: {
        type: String,
        enum: Object.values(DELETE_REQUEST_STATUS),
        default: DELETE_REQUEST_STATUS.NONE,
      },
      reason: { type: String, trim: true, maxlength: 500 },
      requestedBy: Schema.Types.ObjectId,
      requestedByName: String,
      requestedAt: Date,
      reviewedBy: Schema.Types.ObjectId,
      reviewNote: { type: String, trim: true, maxlength: 500 },
      reviewedAt: Date,
    },

    isActive: { type: Boolean, default: true, index: true },
    // TTL: MongoDB removes the document 30 days after it is soft-deleted (the
    // field is only ever set by a delete, so live forms never expire). Until
    // then Branch-Admin and Super-Admin can still read it.
    deletedAt: { type: Date, expires: DELETED_RETENTION_SECONDS },
    deletedBy: Schema.Types.ObjectId,
    deletedByName: String,
  },
  { timestamps: true },
);

// Application numbers are pre-printed on the paper form, so they are unique per
// branch — but only once filled in (drafts may leave it blank) and only among
// live rows, so a deleted form frees its number.
SaleFormSchema.index(
  { branch: 1, applicationNo: 1 },
  {
    unique: true,
    partialFilterExpression: { isActive: true, applicationNo: { $gt: "" } },
  },
);

export default mongoose.model<ISaleForm>("SaleForm", SaleFormSchema);
