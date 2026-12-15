
import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";

import { env } from "./config/env.js";

import authRoutes from "./modules/auth/auth.routes.js";
import restaurantRoutes from "./modules/restaurants/restaurant.routes.js";
import tableRoutes from "./modules/tables/table.routes.js";
import sessionRoutes from "./modules/sessions/session.routes.js";
import menuRoutes from "./modules/menu/menu.routes.js";
import publicMenuRoutes from "./modules/menu/public-menu.routes.js";
import publicOrderRoutes from "./modules/orders/public-order.routes.js";
import orderManagementRoutes from "./modules/orders/order-management.routes.js";
import kitchenRoutes from "./modules/kitchen/kitchen.routes.js";
import waiterRoutes from "./modules/waiters/waiter.routes.js";
import billingRoutes from "./modules/billing/billing.routes.js";
import barRoutes from "./modules/bar/bar.routes.js";
import mpesaRoutes from "./modules/payments/mpesa.routes.js";
import inventoryRoutes from "./modules/inventory/inventory.routes.js";
import recipeRoutes from "./modules/recipes/recipe.routes.js";
import discountRoutes from "./modules/discounts/discount.routes.js";
import refundRoutes from "./modules/refunds/refund.routes.js";
import loyaltyRoutes from "./modules/loyalty/loyalty.routes.js";
import analyticsRoutes from "./modules/analytics/analytics.routes.js";
import auditRoutes from "./modules/audits/audit.routes.js";
import customerRoutes from "./modules/customers/customer.routes.js";
import employeeRoutes from "./modules/employees/employee.routes.js";
import tabRoutes from "./modules/tabs/tab.routes.js";

import healthRoutes from "./routes/health.routes.js";

import {
  notFoundHandler,
  errorHandler,
} from "./middleware/error.middleware.js";

const app = express();

// Basic security
app.disable("x-powered-by");
app.use(helmet());

// Cross-origin configuration
app.use(
  cors({
    origin: env.FRONTEND_URL,
    credentials: true,
  })
);

// Request parsing
app.use(express.json({ limit: "1mb" }));

app.use(
  express.urlencoded({
    extended: false,
    limit: "1mb",
  })
);

app.use(cookieParser());

// Root endpoint
app.get("/", (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Restaurant Platform API",
  });
});

// Health checks
app.use("/api/health", healthRoutes);

// Authentication and business routes
app.use("/api/auth", authRoutes);
app.use("/api/restaurants", restaurantRoutes);
app.use("/api/tables", tableRoutes);
app.use("/api/sessions", sessionRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/orders", orderManagementRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/payments/mpesa", mpesaRoutes);

// Public ordering routes
app.use("/api/public", publicMenuRoutes);
app.use("/api/public", publicOrderRoutes);

// Operational routes
app.use("/api/kitchen", kitchenRoutes);
app.use("/api/bar", barRoutes);
app.use("/api/waiters", waiterRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/recipes", recipeRoutes);
app.use("/api/discounts", discountRoutes);
app.use("/api/refunds", refundRoutes);
app.use("/api/loyalty", loyaltyRoutes);
app.use("/api/tabs", tabRoutes);

// Management and reporting routes
app.use("/api/customers", customerRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/audits", auditRoutes);
app.use("/api/analytics", analyticsRoutes);

// Error handling — always last
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
