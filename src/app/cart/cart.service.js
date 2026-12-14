const mainPrisma = require("../../config/prisma");
const ApiError = require("../../utils/ApiError");
const notificationEngine = require("../../services/notificationEngine.service");

/**
 * Get all cart items for a user
 * @param {string} appUserId 
 * @returns {Promise<Array>}
 */
const getCart = async (appUserId) => {
  return await mainPrisma.cartItem.findMany({
    where: { appUserId },
    orderBy: { createdAt: "asc" }
  });
};

/**
 * Add an item to the cart or increment quantity if it already exists
 * @param {string} appUserId 
 * @param {object} itemData 
 * @returns {Promise<object>}
 */
const addToCart = async (appUserId, itemData) => {
  const { cartLineId, brandId, itemId, name, nameAr, price, qty, image, size, flavor } = itemData;

  if (!cartLineId || !brandId || !itemId || !name || price === undefined) {
    throw new ApiError(400, "Missing required cart item fields");
  }

  // Find if this specific cart line configuration already exists for the user
  const existing = await mainPrisma.cartItem.findUnique({
    where: {
      appUserId_cartLineId: {
        appUserId,
        cartLineId
      }
    }
  });

  if (existing) {
    const updated = await mainPrisma.cartItem.update({
      where: { id: existing.id },
      data: {
        qty: existing.qty + (qty || 1),
        ...(nameAr ? { nameAr } : {})
      }
    });
    notificationEngine.scheduleCartReminder(appUserId, brandId, name).catch(() => {});
    return updated;
  }

  const created = await mainPrisma.cartItem.create({
    data: {
      appUserId,
      cartLineId,
      brandId,
      itemId,
      name,
      nameAr: nameAr || null,
      price: parseFloat(price),
      qty: qty || 1,
      image,
      size,
      flavor
    }
  });
  notificationEngine.scheduleCartReminder(appUserId, brandId, name).catch(() => {});
  return created;
};

/**
 * Update the quantity of a cart item. Deletes it if qty <= 0.
 * @param {string} appUserId 
 * @param {string} cartLineId 
 * @param {number} qty 
 * @returns {Promise<object|null>}
 */
const updateQuantity = async (appUserId, cartLineId, qty) => {
  if (qty <= 0) {
    await removeFromCart(appUserId, cartLineId);
    return null;
  }

  try {
    return await mainPrisma.cartItem.update({
      where: {
        appUserId_cartLineId: {
          appUserId,
          cartLineId
        }
      },
      data: { qty }
    });
  } catch (error) {
    // If Prisma throws record not found error (P2025)
    if (error.code === 'P2025') {
      throw new ApiError(404, "Cart item not found");
    }
    throw error;
  }
};

/**
 * Remove an item from the cart
 * @param {string} appUserId 
 * @param {string} cartLineId 
 * @returns {Promise<object>}
 */
const removeFromCart = async (appUserId, cartLineId) => {
  try {
    const deleted = await mainPrisma.cartItem.delete({
      where: {
        appUserId_cartLineId: {
          appUserId,
          cartLineId
        }
      }
    });
    const remaining = await mainPrisma.cartItem.count({ where: { appUserId } });
    if (remaining === 0) {
      notificationEngine.cancelCartReminders(appUserId).catch(() => {});
    }
    return deleted;
  } catch (error) {
    if (error.code === 'P2025') {
      throw new ApiError(404, "Cart item not found");
    }
    throw error;
  }
};

/**
 * Clear all cart items for a user
 * @param {string} appUserId 
 * @returns {Promise<object>}
 */
const clearCart = async (appUserId) => {
  const res = await mainPrisma.cartItem.deleteMany({
    where: { appUserId }
  });
  notificationEngine.cancelCartReminders(appUserId).catch(() => {});
  return res;
};

module.exports = {
  getCart,
  addToCart,
  updateQuantity,
  removeFromCart,
  clearCart
};
