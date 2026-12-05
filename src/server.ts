import express, { Application, Request, Response } from "express";
import cors from "cors";
import dotenv from "dotenv";
import connectDB from "./config/dbConnection";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import corsOptions from "./config/corOptions";
import { errorHandler, routeNotFound } from "./middleware/errorMiddleware";
//Routes
import auth from "./routes/AdminFeature/auth";
import userManagementRoutes from "./routes/AdminFeature/userManagement";

import bikes from "./routes/BikeSystemRoutes/bikes.routes";
import bikeImages from "./routes/BikeSystemRoutes/bikeImages.routes";
import bikePrices from "./routes/BikeSystemRoutes/bikePrices.routes";
import enquiryRoutes from "./routes/CustomerRequest/enquiryForm";
import branchRoutes from "./routes/AdminFeature/branches";
import cloudinaryRoutes from "./routes/cloudinary";
import getApprovedRoutes from "./routes/CustomerRequest/getapproved";
import visitorRoutes from "./routes/visitorR";
import contactRoutes from "./routes/CustomerRequest/contact";
import customerRoutes from "./routes/customerRoutes/customer";
import customerProfile from "./routes/customerRoutes/customerProfile";
import serviceBookingRoutes from "./routes/customerRoutes/serviceBooking";
import valueAddedServicesRoutes from "./routes/BikeSystemRoutes2/VAS";
import vehicleInfoRoutes from "./routes/BikeSystemRoutes2/CustomerVehicleRoutes";
import stockConceptRoutes from "./routes/BikeSystemRoutes2/stockConcept";
import csvStockImportRoutes from "./routes/BikeSystemRoutes3/csvStock";
import b2bSalesRoutes from "./routes/b2bSales.routes";
import accidentReports from "./routes/AdminFeature/accidentReport";
//
import leaveRoutes from "./routes/NewFeatures/leave_routes";
import quotationRoutes from "./routes/NewFeatures/quotation_routes";
import saleFormRoutes from "./routes/SaleForm/saleForm";
import jobCardRoutes from "./routes/ServiceM/jobCard";
import jobCardCatalogRoutes from "./routes/ServiceM/jobCardCatalog";
import invoiceRoutes from "./routes/ServiceM/invoice_routes";

//
import scanfleetRoutes from "./routes/Scanfleet/routes.scanfleet";
import googlePlacesRoutes from "./routes/googlePlaces";
import partsRoutes from "./routes/Parts/parts";
import maintenanceServiceRoutes from "./routes/Maintenance/maintenanceService";
import counterSaleRoutes from "./routes/CounterSale/counterSale";
import serviceInvoiceRoutes from "./routes/ServiceInvoice/serviceInvoice";
import salesReportRoutes from "./routes/SalesReport/salesReport";
import dataImportRoutes from "./routes/DataImport/dataImport";
import ragRoutes from "./routes/Rag/rag.routes";
import notificationRoutes from "./routes/Notifications/notifications";
import { validateRequiredEnv } from "./config/validateEnv";

dotenv.config();
validateRequiredEnv();

// Create Express application
const app: Application = express();
const PORT = process.env.PORT || 8080;

//CORS
app.use(cors(corsOptions));

// Body Parsers
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Cloud Run puts one proxy hop in front of the container. Without this, req.ip
// is that proxy's address, so every user shares a single rate-limit bucket and
// one busy morning locks the whole dealership out of login.
app.set("trust proxy", 1);

// Rate limiting (only applied to auth routes). Only *failed* attempts count,
// and each account gets its own bucket per IP: staff at a branch share one
// office IP, so counting every request per IP let a busy morning — or one
// person mistyping a password — lock the whole branch out. A brute-force run
// against a single account is still cut off after 100 failures.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // failed attempts per account per IP per windowMs
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const account = String(req.body?.email ?? req.body?.phoneNumber ?? "")
      .trim()
      .toLowerCase();
    return `${ipKeyGenerator(req.ip ?? "")}:${account}`;
  },
  // JSON so the client can show it — a plain string has no `.message`, and the
  // login forms fall back to "check your connection".
  message: {
    success: false,
    message: "Too many login attempts. Please try again after 15 minutes.",
  },
});

// Health check endpoints (no rate limiting)
app.get("/", (req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    message: "Honda-Dealer Golaghat API is running",
    version: "1.0.0",
  });
});
app.get("/_ah/health", (req: Request, res: Response) => {
  res.status(200).send("OK");
});

app.get("/_ah/start", (req: Request, res: Response) => {
  res.status(200).send("OK");
});

// Admin & Auth (rate limiting only on auth)
app.use("/api/auth", apiLimiter, auth);
app.use("/api/users", userManagementRoutes);

//create Branch
app.use("/api/branch", branchRoutes);
// Bike System
app.use("/api/bikes", bikes);
app.use("/api/bike-images", bikeImages);
app.use("/api/bike-prices", bikePrices);
app.use("/api/stock-concept", stockConceptRoutes);
app.use("/api/value-added-services", valueAddedServicesRoutes);
app.use("/api/csv-stock", csvStockImportRoutes);
app.use("/api/b2b-sales", b2bSalesRoutes);

// Customer System
app.use("/api/customer", customerRoutes);
app.use("/api/customer-profile", customerProfile);
app.use("/api/customer-vehicles", vehicleInfoRoutes);
app.use("/api/service-bookings", serviceBookingRoutes);

// Other Services
app.use("/api/cloudinary", cloudinaryRoutes);

app.use("/api/accident-reports", accidentReports);
app.use("/api/visitor", visitorRoutes);

// Cstomer Request
app.use("/api/enquiry-form", enquiryRoutes);
app.use("/api/getapproved", getApprovedRoutes);
app.use("/api/messages", contactRoutes);

//
app.use("/api/leaves", leaveRoutes);
app.use("/api/quotations", quotationRoutes);
app.use("/api/sale-forms", saleFormRoutes);
app.use("/api/job-cards", jobCardRoutes);
app.use("/api/job-card-catalog", jobCardCatalogRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/parts", partsRoutes);
app.use("/api/maintenance", maintenanceServiceRoutes);
app.use("/api/counter-sale", counterSaleRoutes);
app.use("/api/service-invoice", serviceInvoiceRoutes);
app.use("/api/sales-report", salesReportRoutes);
//
app.use("/api/data-import", dataImportRoutes);
app.use("/api/rag", ragRoutes);
app.use("/api/notifications", notificationRoutes);

//Third Party
app.use("/api/scanfleet", scanfleetRoutes);
app.use("/api/google-places", googlePlacesRoutes);

// 404 handler
app.use(routeNotFound);

// Custom error handler
app.use(errorHandler);

connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || "development"}`);
  });
});

export default app;
