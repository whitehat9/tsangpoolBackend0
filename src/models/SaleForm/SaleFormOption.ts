import mongoose, { Document, Schema } from "mongoose";

/** Form fields that offer a saved pick-list. Keys match the form's field names. */
export const OPTION_FIELDS = [
  "district",
  "police_station",
  "pin_code",
  "model",
  "type",
  "colour",
  "financer_name",
  "executive_name",
] as const;
export type OptionField = (typeof OPTION_FIELDS)[number];

export interface ISaleFormOption extends Document {
  branch: mongoose.Types.ObjectId;
  field: OptionField;
  value: string;
  /** Upper-cased copy, so "Tinsukia" and "TINSUKIA" are one option. */
  valueKey: string;
  createdBy: mongoose.Types.ObjectId;
  createdByName: string;
  createdAt: Date;
}

const SaleFormOptionSchema = new Schema<ISaleFormOption>(
  {
    branch: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
    field: { type: String, enum: OPTION_FIELDS, required: true },
    value: { type: String, required: true, trim: true, maxlength: 60 },
    valueKey: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true },
);

SaleFormOptionSchema.index({ branch: 1, field: 1, valueKey: 1 }, { unique: true });

export default mongoose.model<ISaleFormOption>("SaleFormOption", SaleFormOptionSchema);
