import express from 'express';
import { protect, adminOnly } from '../middleware/auth.js';
import {
  getDashboardStats,
  getAllProductsAdmin,
  getProductAdminById,
  createProductAdmin,
  updateProductAdmin,
  duplicateProductAdmin,
  deleteProductAdmin,
  getAllUsersAdmin,
  getUserAdminById,
  deleteUserAdmin,
  getAllOrdersAdmin,
  getOrderAdminById,
  updateOrderStatusAdmin,
  updateOrderTrackingAdmin,
  refundOrderAdmin,
  uploadProductImageAdmin,
  uploadMultipleProductImagesAdmin,
  getCloudinaryStatusAdmin
} from '../controllers/adminController.js';
import { handleSingleImageUpload, handleMultipleImageUpload } from '../middleware/upload.js';
import {
  getAllOffersAdmin,
  getOfferAdminById,
  createOfferAdmin,
  updateOfferAdmin,
  deleteOfferAdmin
} from '../controllers/offerController.js';
import {
  getAllTicketsAdmin,
  getTicketByIdAdmin,
  updateTicketStatusAdmin,
  replyTicketAdmin,
  addTicketInternalNoteAdmin
} from '../controllers/supportController.js';

const router = express.Router();

// Enforce strict authentication and admin-only role check on ALL routes
router.use(protect);
router.use(adminOnly);

// ==================== DASHBOARD ====================
router.get('/dashboard', getDashboardStats);

// ==================== PRODUCTS ====================
router.get('/products', getAllProductsAdmin);
router.get('/products/:id', getProductAdminById);
router.post('/products', createProductAdmin);
router.put('/products/:id', updateProductAdmin);
router.post('/products/:id/duplicate', duplicateProductAdmin);
router.delete('/products/:id', deleteProductAdmin);

// ==================== IMAGE UPLOADS (CLOUDINARY) ====================
router.post('/upload-image', handleSingleImageUpload, uploadProductImageAdmin);
router.post('/upload-images', handleMultipleImageUpload, uploadMultipleProductImagesAdmin);
router.get('/cloudinary-status', getCloudinaryStatusAdmin);

// ==================== USERS ====================
router.get('/users', getAllUsersAdmin);
router.get('/users/:id', getUserAdminById);
router.delete('/users/:id', deleteUserAdmin);

// ==================== ORDERS ====================
router.get('/orders', getAllOrdersAdmin);
router.get('/orders/:id', getOrderAdminById);
router.put('/orders/:id/status', updateOrderStatusAdmin);
router.put('/orders/:id/tracking', updateOrderTrackingAdmin);
router.post('/orders/:id/refund', refundOrderAdmin);

// ==================== OFFERS / COUPONS ====================
router.get('/offers', getAllOffersAdmin);
router.get('/offers/:id', getOfferAdminById);
router.post('/offers', createOfferAdmin);
router.put('/offers/:id', updateOfferAdmin);
router.delete('/offers/:id', deleteOfferAdmin);

// ==================== SUPPORT & COMPLAINT TICKETS ====================
router.get('/support/tickets', getAllTicketsAdmin);
router.get('/support/tickets/:id', getTicketByIdAdmin);
router.put('/support/tickets/:id/status', updateTicketStatusAdmin);
router.patch('/support/tickets/:id/status', updateTicketStatusAdmin);
router.post('/support/tickets/:id/reply', replyTicketAdmin);
router.post('/support/tickets/:id/notes', addTicketInternalNoteAdmin);
router.post('/support/tickets/:id/internal-note', addTicketInternalNoteAdmin);

export default router;
