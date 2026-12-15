
import { Router } from "express";
import { z } from "zod";

import {
  createCategoryController,
  getCategoriesController,
  updateCategoryController,
  createMenuItemController,
  getMenuItemsController,
  getMenuItemController,
  updateMenuItemController,
} from "./menu.controller.js";

import {
  createCategorySchema,
  updateCategorySchema,
  createMenuItemSchema,
  updateMenuItemSchema,
} from "./menu.validation.js";

import {
  authenticate,
  authorize,
} from "../auth/auth.middleware.js";

import { validate } from "../../middleware/validate.middleware.js";

import menuImageUpload from "./menu-image.upload.js";

import {
  uploadMenuImage,
} from "./menu-image.controller.js";

const router = Router();

const managersOnly = authorize(
  "OWNER",
  "ADMIN",
  "MANAGER"
);

const categoryIdParamsSchema = z.object({
  categoryId: z.string().uuid(),
});

const itemIdParamsSchema = z.object({
  itemId: z.string().uuid(),
});

const menuItemsQuerySchema = z.object({
  categoryId: z.string().uuid().optional(),
  availableOnly: z.enum(["true", "false"]).optional(),
});

router.use(authenticate);
// MENU IMAGE UPLOAD

router.post(
  "/images",
  managersOnly,
  menuImageUpload.single("image"),
  uploadMenuImage
);

// CATEGORIES

router.post(
  "/categories",
  managersOnly,
  validate(createCategorySchema),
  createCategoryController
);

router.get(
  "/categories",
  getCategoriesController
);

router.patch(
  "/categories/:categoryId",
  managersOnly,
  validate(categoryIdParamsSchema, "params"),
  validate(updateCategorySchema),
  updateCategoryController
);

// MENU ITEMS

router.post(
  "/items",
  managersOnly,
  validate(createMenuItemSchema),
  createMenuItemController
);

router.get(
  "/items",
  validate(menuItemsQuerySchema, "query"),
  getMenuItemsController
);

router.get(
  "/items/:itemId",
  validate(itemIdParamsSchema, "params"),
  getMenuItemController
);

router.patch(
  "/items/:itemId",
  managersOnly,
  validate(itemIdParamsSchema, "params"),
  validate(updateMenuItemSchema),
  updateMenuItemController
);

export default router;
