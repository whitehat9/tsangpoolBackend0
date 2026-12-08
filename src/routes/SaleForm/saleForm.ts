import express from "express";
import { protect, authorize } from "../../middleware/authmiddleware";
import {
  createSaleForm,
  listSaleForms,
  getSaleForm,
  updateSaleForm,
  submitSaleForm,
  financeReviewSaleForm,
  requestSaleFormDelete,
  resolveSaleFormDelete,
  deleteSaleForm,
  verifyCustomerOtp,
  exportSalesRecords,
  listFormOptions,
  stockLookup,
  vasOptions,
  updateMembership,
  addFormOption,
  deleteFormOption,
} from "../../controllers/SaleForm/saleForm.controller";

const router = express.Router();

router.use(protect);

// Sales fills the form; Finance does the final check; Branch-Admin oversees the
// branch and approves deletions; Super-Admin is read-only.
router.post("/", authorize("Sales", "Branch-Admin"), createSaleForm);
router.get("/", authorize("Sales", "Finance", "Branch-Admin", "Super-Admin"), listSaleForms);

// Literal path — must stay above "/:id" or "export" is read as an id.
router.get("/export", authorize("Finance", "Branch-Admin", "Super-Admin"), exportSalesRecords);

// Saved pick-lists for the form fields (district, model, colour…). Literal
// paths, so they too sit above "/:id".
router.get("/stock-lookup", authorize("Sales", "Branch-Admin"), stockLookup);
router.get("/vas-options", authorize("Sales", "Branch-Admin"), vasOptions);
router.get("/options", authorize("Sales", "Branch-Admin"), listFormOptions);
router.post("/options", authorize("Sales", "Branch-Admin"), addFormOption);
router.delete("/options/:optionId", authorize("Branch-Admin"), deleteFormOption);

// Literal sub-paths before the generic "/:id" routes.
router.get("/:id", authorize("Sales", "Finance", "Branch-Admin", "Super-Admin"), getSaleForm);
router.patch("/:id", authorize("Sales", "Branch-Admin"), updateSaleForm);
router.delete("/:id", authorize("Branch-Admin"), deleteSaleForm);

router.patch("/:id/membership", authorize("Sales", "Finance", "Branch-Admin"), updateMembership);
router.post("/:id/submit", authorize("Sales", "Branch-Admin"), submitSaleForm);
router.post("/:id/finance-review", authorize("Finance"), financeReviewSaleForm);
router.post("/:id/customer-otp/verify", authorize("Finance"), verifyCustomerOtp);
router.post("/:id/delete-request", authorize("Sales", "Finance"), requestSaleFormDelete);
router.post("/:id/delete-request/resolve", authorize("Branch-Admin"), resolveSaleFormDelete);

export default router;
