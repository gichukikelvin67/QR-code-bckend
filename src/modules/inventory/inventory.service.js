
import prisma from "../../config/database.js";
import { createAuditLog } from "../audits/audit.service.js";
import {
  findInventoryItemImage,
} from "./inventory-image.service.js";

const createError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const pagination = (page, limit) => ({
  skip: (page - 1) * limit,
  take: limit,
});

const numberValue = (value) => Number(value ?? 0);

// --------------------------------------------------
// INVENTORY CATEGORIES
// --------------------------------------------------

export const createInventoryCategory = async (
  restaurantId,
  userId,
  data
) => {
  const existing = await prisma.inventoryCategory.findFirst({
    where: {
      restaurantId,
      name: {
        equals: data.name,
        mode: "insensitive",
      },
    },
  });

  if (existing) {
    throw createError(
      "An inventory category with this name already exists.",
      409
    );
  }

  return prisma.$transaction(async (tx) => {
    const category = await tx.inventoryCategory.create({
      data: {
        restaurantId,
        name: data.name,
        description: data.description ?? null,
      },
    });

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "INVENTORY_CATEGORY_CREATED",
      resource: "INVENTORY_CATEGORY",
      resourceId: category.id,
      description: `Created inventory category: ${category.name}`,
      metadata: {
        name: category.name,
      },
    });

    return category;
  });
};

export const listInventoryCategories = async (restaurantId) => {
  return prisma.inventoryCategory.findMany({
    where: {
      restaurantId,
    },
    include: {
      _count: {
        select: {
          items: true,
        },
      },
    },
    orderBy: {
      name: "asc",
    },
  });
};

export const updateInventoryCategory = async (
  restaurantId,
  userId,
  categoryId,
  data
) => {
  const category = await prisma.inventoryCategory.findFirst({
    where: {
      id: categoryId,
      restaurantId,
    },
  });

  if (!category) {
    throw createError("Inventory category not found.", 404);
  }

  if (
    data.name &&
    data.name.toLowerCase() !== category.name.toLowerCase()
  ) {
    const duplicate = await prisma.inventoryCategory.findFirst({
      where: {
        restaurantId,
        name: {
          equals: data.name,
          mode: "insensitive",
        },
        NOT: {
          id: categoryId,
        },
      },
    });

    if (duplicate) {
      throw createError(
        "An inventory category with this name already exists.",
        409
      );
    }
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.inventoryCategory.update({
      where: {
        id: categoryId,
      },
      data,
    });

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "INVENTORY_CATEGORY_UPDATED",
      resource: "INVENTORY_CATEGORY",
      resourceId: categoryId,
      description: `Updated inventory category: ${updated.name}`,
      metadata: {
        previousName: category.name,
        newName: updated.name,
      },
    });

    return updated;
  });
};

// --------------------------------------------------
// INVENTORY ITEMS
// --------------------------------------------------


export const createInventoryItem = async (
  restaurantId,
  userId,
  data
) => {
  if (data.categoryId) {
    const category = await prisma.inventoryCategory.findFirst({
      where: {
        id: data.categoryId,
        restaurantId,
        isActive: true,
      },
    });

    if (!category) {
      throw createError(
        "Inventory category not found or inactive.",
        404
      );
    }
  }

  if (data.sku) {
    const duplicate = await prisma.inventoryItem.findFirst({
      where: {
        restaurantId,
        sku: data.sku,
      },
    });

    if (duplicate) {
      throw createError(
        "An inventory item with this SKU already exists.",
        409
      );
    }
  }

  // Search for an appropriately licensed image before creating
  // the item. A failed image search must not block creation.
  const image = await findInventoryItemImage(data.name);

  const initialStock = Number(data.currentStock ?? 0);

  return prisma.$transaction(async (tx) => {
    const item = await tx.inventoryItem.create({
      data: {
        restaurantId,
        categoryId: data.categoryId ?? null,
        name: data.name,
        sku: data.sku ?? null,
        description: data.description ?? null,
        imageUrl: image?.imageUrl ?? null,
        imageSourceUrl: image?.imageSourceUrl ?? null,
        imageAttribution: image?.imageAttribution ?? null,
        unit: data.unit,
        currentStock: initialStock,
        reorderLevel: data.reorderLevel ?? 0,
        costPerUnit: data.costPerUnit ?? 0,
      },
      include: {
        category: true,
      },
    });

    if (initialStock > 0) {
      await tx.stockMovement.create({
        data: {
          restaurantId,
          inventoryItemId: item.id,
          type: "ADJUSTMENT_IN",
          quantity: initialStock,
          stockBefore: 0,
          stockAfter: initialStock,
          referenceId: "INITIAL_STOCK",
          notes: "Opening inventory balance",
          performedBy: userId,
        },
      });
    }

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "INVENTORY_ITEM_CREATED",
      resource: "INVENTORY_ITEM",
      resourceId: item.id,
      description: `Created inventory item: ${item.name}`,
      metadata: {
        name: item.name,
        sku: item.sku,
        unit: item.unit,
        initialStock,
        categoryId: item.categoryId,
        hasImage: Boolean(item.imageUrl),
        imageSourceUrl: item.imageSourceUrl,
      },
    });

    return item;
  });
};


export const listInventoryItems = async (
  restaurantId,
  filters
) => {
  const {
    search,
    categoryId,
    lowStock,
    isActive,
    page,
    limit,
  } = filters;

  const where = {
    restaurantId,

    ...(categoryId ? { categoryId } : {}),

    ...(isActive !== undefined
      ? {
          isActive: isActive === "true",
        }
      : {}),

    ...(search
      ? {
          OR: [
            {
              name: {
                contains: search,
                mode: "insensitive",
              },
            },
            {
              sku: {
                contains: search,
                mode: "insensitive",
              },
            },
          ],
        }
      : {}),
  };

  // Prisma does not support comparing two model fields
  // directly in this query, so low stock is filtered in JS.
  if (lowStock === "true") {
    const allItems = await prisma.inventoryItem.findMany({
      where,
      include: {
        category: true,
      },
      orderBy: {
        name: "asc",
      },
    });

    const filteredItems = allItems.filter(
      (item) =>
        numberValue(item.currentStock) <=
        numberValue(item.reorderLevel)
    );

    const total = filteredItems.length;
    const start = (page - 1) * limit;

    return {
      items: filteredItems.slice(start, start + limit),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  const [items, total] = await prisma.$transaction([
    prisma.inventoryItem.findMany({
      where,
      include: {
        category: true,
      },
      orderBy: {
        name: "asc",
      },
      ...pagination(page, limit),
    }),

    prisma.inventoryItem.count({
      where,
    }),
  ]);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit),
    },
  };
};

export const getInventoryItem = async (
  restaurantId,
  itemId
) => {
  const item = await prisma.inventoryItem.findFirst({
    where: {
      id: itemId,
      restaurantId,
    },
    include: {
      category: true,
      recipeIngredients: {
        include: {
          menuItem: true,
        },
      },
      movements: {
        where: {
          restaurantId,
        },
        orderBy: {
          createdAt: "desc",
        },
        take: 20,
      },
    },
  });

  if (!item) {
    throw createError("Inventory item not found.", 404);
  }

  return item;
};

export const updateInventoryItem = async (
  restaurantId,
  userId,
  itemId,
  data
) => {
  const item = await prisma.inventoryItem.findFirst({
    where: {
      id: itemId,
      restaurantId,
    },
  });

  if (!item) {
    throw createError("Inventory item not found.", 404);
  }

  if (data.categoryId) {
    const category = await prisma.inventoryCategory.findFirst({
      where: {
        id: data.categoryId,
        restaurantId,
        isActive: true,
      },
    });

    if (!category) {
      throw createError(
        "Inventory category not found or inactive.",
        404
      );
    }
  }

  if (data.sku && data.sku !== item.sku) {
    const duplicate = await prisma.inventoryItem.findFirst({
      where: {
        restaurantId,
        sku: data.sku,
        NOT: {
          id: itemId,
        },
      },
    });

    if (duplicate) {
      throw createError(
        "An inventory item with this SKU already exists.",
        409
      );
    }
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.inventoryItem.update({
      where: {
        id: itemId,
      },
      data,
      include: {
        category: true,
      },
    });

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "INVENTORY_ITEM_UPDATED",
      resource: "INVENTORY_ITEM",
      resourceId: itemId,
      description: `Updated inventory item: ${updated.name}`,
      metadata: {
        previousName: item.name,
        newName: updated.name,
        previousSku: item.sku,
        newSku: updated.sku,
        previousReorderLevel: numberValue(item.reorderLevel),
        newReorderLevel: numberValue(updated.reorderLevel),
        previousCategoryId: item.categoryId,
        newCategoryId: updated.categoryId,
      },
    });

    return updated;
  });
};

// --------------------------------------------------
// SUPPLIERS
// --------------------------------------------------

export const createSupplier = async (
  restaurantId,
  userId,
  data
) => {
  const existing = await prisma.supplier.findFirst({
    where: {
      restaurantId,
      name: {
        equals: data.name,
        mode: "insensitive",
      },
    },
  });

  if (existing) {
    throw createError(
      "A supplier with this name already exists.",
      409
    );
  }

  return prisma.$transaction(async (tx) => {
    const supplier = await tx.supplier.create({
      data: {
        restaurantId,
        name: data.name,
        phone: data.phone ?? null,
        email: data.email ?? null,
        address: data.address ?? null,
      },
    });

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "SUPPLIER_CREATED",
      resource: "SUPPLIER",
      resourceId: supplier.id,
      description: `Created supplier: ${supplier.name}`,
      metadata: {
        name: supplier.name,
        phone: supplier.phone,
        email: supplier.email,
      },
    });

    return supplier;
  });
};

export const listSuppliers = async (restaurantId) => {
  return prisma.supplier.findMany({
    where: {
      restaurantId,
    },
    orderBy: {
      name: "asc",
    },
  });
};

export const updateSupplier = async (
  restaurantId,
  userId,
  supplierId,
  data
) => {
  const supplier = await prisma.supplier.findFirst({
    where: {
      id: supplierId,
      restaurantId,
    },
  });

  if (!supplier) {
    throw createError("Supplier not found.", 404);
  }

  if (
    data.name &&
    data.name.toLowerCase() !== supplier.name.toLowerCase()
  ) {
    const duplicate = await prisma.supplier.findFirst({
      where: {
        restaurantId,
        name: {
          equals: data.name,
          mode: "insensitive",
        },
        NOT: {
          id: supplierId,
        },
      },
    });

    if (duplicate) {
      throw createError(
        "A supplier with this name already exists.",
        409
      );
    }
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.supplier.update({
      where: {
        id: supplierId,
      },
      data: {
        ...(data.name !== undefined && {
          name: data.name,
        }),
        ...(data.phone !== undefined && {
          phone: data.phone,
        }),
        ...(data.email !== undefined && {
          email: data.email,
        }),
        ...(data.address !== undefined && {
          address: data.address,
        }),
        ...(data.isActive !== undefined && {
          isActive: data.isActive,
        }),
      },
    });

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "SUPPLIER_UPDATED",
      resource: "SUPPLIER",
      resourceId: supplierId,
      description: `Updated supplier: ${updated.name}`,
      metadata: {
        previousName: supplier.name,
        newName: updated.name,
        previousActiveStatus: supplier.isActive,
        newActiveStatus: updated.isActive,
      },
    });

    return updated;
  });
};

// --------------------------------------------------
// RECEIVE STOCK
// --------------------------------------------------

export const receiveStock = async (
  restaurantId,
  userId,
  data
) => {
  return prisma.$transaction(async (tx) => {
    if (data.supplierId) {
      const supplier = await tx.supplier.findFirst({
        where: {
          id: data.supplierId,
          restaurantId,
          isActive: true,
        },
      });

      if (!supplier) {
        throw createError(
          "Supplier not found or inactive.",
          404
        );
      }
    }

    const receipt = await tx.stockReceipt.create({
      data: {
        restaurantId,
        supplierId: data.supplierId ?? null,
        reference: data.reference ?? null,
        notes: data.notes ?? null,
        status: "POSTED",
        receivedAt: new Date(),
      },
    });

    let totalCost = 0;

    for (const line of data.items) {
      const item = await tx.inventoryItem.findFirst({
        where: {
          id: line.inventoryItemId,
          restaurantId,
          isActive: true,
        },
      });

      if (!item) {
        throw createError(
          "One or more inventory items were not found or are inactive.",
          404
        );
      }

      const quantity = numberValue(line.quantity);
      const unitCost = numberValue(line.unitCost);

      const stockBefore = numberValue(item.currentStock);
      const stockAfter = stockBefore + quantity;
      const lineCost = quantity * unitCost;

      totalCost += lineCost;

      await tx.stockReceiptItem.create({
        data: {
          receiptId: receipt.id,
          inventoryItemId: item.id,
          quantity,
          unitCost,
          lineCost,
        },
      });

      await tx.inventoryItem.update({
        where: {
          id: item.id,
        },
        data: {
          currentStock: {
            increment: quantity,
          },
          costPerUnit: unitCost,
        },
      });

      await tx.stockMovement.create({
        data: {
          restaurantId,
          inventoryItemId: item.id,
          receiptId: receipt.id,
          type: "RECEIPT",
          quantity,
          stockBefore,
          stockAfter,
          referenceId: receipt.reference ?? receipt.id,
          notes: `Stock receipt ${receipt.id}`,
          performedBy: userId,
        },
      });
    }

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "INVENTORY_STOCK_RECEIVED",
      resource: "STOCK_RECEIPT",
      resourceId: receipt.id,
      description: `Received stock under receipt ${receipt.id}`,
      metadata: {
        supplierId: data.supplierId ?? null,
        reference: data.reference ?? null,
        itemCount: data.items.length,
        totalCost,
      },
    });

    return tx.stockReceipt.update({
      where: {
        id: receipt.id,
      },
      data: {
        totalCost,
      },
      include: {
        supplier: true,
        items: {
          include: {
            inventoryItem: true,
          },
        },
      },
    });
  });
};

// --------------------------------------------------
// STOCK ADJUSTMENTS
// --------------------------------------------------

export const adjustStock = async (
  restaurantId,
  userId,
  data
) => {
  return prisma.$transaction(async (tx) => {
    const item = await tx.inventoryItem.findFirst({
      where: {
        id: data.inventoryItemId,
        restaurantId,
        isActive: true,
      },
    });

    if (!item) {
      throw createError(
        "Inventory item not found or inactive.",
        404
      );
    }

    const quantity = numberValue(data.quantity);

    const decreasesStock = [
      "ADJUSTMENT_OUT",
      "WASTE",
    ].includes(data.type);

    // Prevent stock from becoming negative.
    const updateResult = await tx.inventoryItem.updateMany({
      where: {
        id: item.id,
        restaurantId,
        isActive: true,
        ...(decreasesStock
          ? {
              currentStock: {
                gte: quantity,
              },
            }
          : {}),
      },
      data: {
        currentStock: decreasesStock
          ? {
              decrement: quantity,
            }
          : {
              increment: quantity,
            },
        ...(data.unitCost !== undefined
          ? {
              costPerUnit: data.unitCost,
            }
          : {}),
      },
    });

    if (updateResult.count !== 1) {
      throw createError(
        "Insufficient stock or inventory item unavailable. Refresh and try again.",
        409
      );
    }

    const updatedItem = await tx.inventoryItem.findFirst({
      where: {
        id: item.id,
        restaurantId,
      },
    });

    const stockAfter = numberValue(updatedItem.currentStock);

    const stockBefore = decreasesStock
      ? stockAfter + quantity
      : stockAfter - quantity;

    const movement = await tx.stockMovement.create({
      data: {
        restaurantId,
        inventoryItemId: item.id,
        type: data.type,
        quantity,
        stockBefore,
        stockAfter,
        referenceId: data.reference ?? null,
        notes: data.notes ?? null,
        performedBy: userId,
      },
    });

    await createAuditLog({
      tx,
      restaurantId,
      userId,
      action: "INVENTORY_STOCK_ADJUSTED",
      resource: "INVENTORY_ITEM",
      resourceId: item.id,
      description: `Stock adjusted for ${updatedItem.name}`,
      metadata: {
        movementId: movement.id,
        movementType: data.type,
        quantity,
        stockBefore,
        stockAfter,
        reference: data.reference ?? null,
        notes: data.notes ?? null,
      },
    });

    return {
      item: updatedItem,
      movement,
    };
  });
};

// --------------------------------------------------
// STOCK MOVEMENT HISTORY
// --------------------------------------------------

export const listStockMovements = async (
  restaurantId,
  filters
) => {
  const where = {
    restaurantId,

    ...(filters.inventoryItemId
      ? {
          inventoryItemId: filters.inventoryItemId,
        }
      : {}),

    ...(filters.type
      ? {
          type: filters.type,
        }
      : {}),
  };

  const [movements, total] = await prisma.$transaction([
    prisma.stockMovement.findMany({
      where,
      include: {
        inventoryItem: true,
      },
      orderBy: {
        createdAt: "desc",
      },
      ...pagination(filters.page, filters.limit),
    }),

    prisma.stockMovement.count({
      where,
    }),
  ]);

  return {
    movements,
    pagination: {
      page: filters.page,
      limit: filters.limit,
      total,
      pages: Math.ceil(total / filters.limit),
    },
  };
};

// --------------------------------------------------
// LOW STOCK ITEMS
// --------------------------------------------------

export const getLowStockItems = async (restaurantId) => {
  const items = await prisma.inventoryItem.findMany({
    where: {
      restaurantId,
      isActive: true,
    },
    include: {
      category: true,
    },
    orderBy: {
      name: "asc",
    },
  });

  return items.filter(
    (item) =>
      numberValue(item.currentStock) <=
      numberValue(item.reorderLevel)
  );
};
