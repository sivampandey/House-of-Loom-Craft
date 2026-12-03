import mongoose from 'mongoose';
import { Product } from '../models/Product.js';
import { Order } from '../models/Order.js';
import { User } from '../models/User.js';
import { Offer } from '../models/Offer.js';
import { restoreOrderStockSafely } from './orderController.js';
import { processOrderRefund } from '../services/refundService.js';
import { uploadBufferToCloudinary, isCloudinaryConfigured, deleteFromCloudinary } from '../config/cloudinary.js';
import { cleanupProductAssets } from '../services/imageCleanupService.js';

const sanitizeColorVariants = (rawList) => {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { error: 'At least one color variant is required when color variants are enabled.' };
  }

  const sanitized = [];
  const seenNames = new Set();
  let defaultCount = 0;

  for (let i = 0; i < rawList.length; i++) {
    const c = rawList[i] || {};
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!name) {
      return { error: 'Every color variant must have a non-empty color name.' };
    }

    const normName = name.toLowerCase();
    if (seenNames.has(normName)) {
      return { error: `Duplicate color "${name}" detected. Each color option must be unique.` };
    }
    seenNames.add(normName);

    const swatch = typeof c.swatch === 'string' ? c.swatch.trim() : '';
    const sku = typeof c.sku === 'string' ? c.sku.trim() : '';

    let price = null;
    if (c.price !== undefined && c.price !== null && c.price !== '') {
      price = Number(c.price);
      if (!Number.isFinite(price) || price < 0) {
        return { error: `Invalid price for color "${name}". Price must be a finite non-negative number.` };
      }
    }

    let stock = null;
    if (c.stock !== undefined && c.stock !== null && c.stock !== '') {
      stock = Number(c.stock);
      if (!Number.isFinite(stock) || stock < 0) {
        return { error: `Invalid stock for color "${name}". Stock must be a non-negative number.` };
      }
    }

    const images = Array.isArray(c.images)
      ? [...new Set(c.images.map((img) => (typeof img === 'string' ? img.trim() : '')).filter(Boolean))]
      : [];

    const isDefault = Boolean(c.isDefault);
    if (isDefault) defaultCount++;

    sanitized.push({
      id: c.id && String(c.id).trim() ? String(c.id).trim() : `clr_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`,
      name,
      swatch,
      images,
      sku,
      price,
      stock,
      active: c.active !== false,
      isDefault
    });
  }

  if (defaultCount > 1) {
    return { error: 'At most one default color variant can be selected.' };
  }

  return { colorVariants: sanitized };
};

// ==================== DASHBOARD OVERVIEW ====================
export const getDashboardStats = async (req, res, next) => {
  try {
    const now = new Date();

    // 1. Order counts
    const [
      totalOrders,
      pendingOrders,
      completedOrders,
      cancelledOrders,
      totalCustomers,
      totalProducts,
      lowStockCount,
      activeOffersCount
    ] = await Promise.all([
      Order.countDocuments(),
      Order.countDocuments({ orderStatus: { $in: ['pending', 'confirmed', 'processing'] } }),
      Order.countDocuments({ orderStatus: 'delivered' }),
      Order.countDocuments({ orderStatus: 'cancelled' }),
      User.countDocuments({ role: 'customer' }),
      Product.countDocuments(),
      Product.countDocuments({ stock: { $lte: 5 } }),
      Offer.countDocuments({ isActive: true, endDate: { $gte: now } })
    ]);

    // 2. Revenue aggregation (only counting completed orders or valid non-cancelled orders)
    const revenueAgg = await Order.aggregate([
      {
        $match: {
          orderStatus: { $ne: 'cancelled' },
          paymentStatus: { $in: ['completed', 'pending'] } // Includes confirmed COD & paid online
        }
      },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: '$total' }
        }
      }
    ]);
    const totalRevenue = revenueAgg.length > 0 ? revenueAgg[0].totalRevenue : 0;

    // 3. Recent Orders
    const recentOrders = await Order.find()
      .sort({ createdAt: -1 })
      .limit(8)
      .populate('userId', 'firstName lastName email');

    // 4. Low Stock Products list
    const lowStockProducts = await Product.find({ stock: { $lte: 5 } })
      .select('name slug stock price thumbnail images category collectionName isActive')
      .limit(6);

    res.status(200).json({
      success: true,
      stats: {
        totalRevenue,
        totalOrders,
        pendingOrders,
        completedOrders,
        cancelledOrders,
        totalCustomers,
        totalProducts,
        lowStockCount,
        activeOffersCount
      },
      recentOrders,
      lowStockProducts
    });
  } catch (error) {
    next(error);
  }
};

// ==================== PRODUCTS MANAGEMENT ====================
export const getAllProductsAdmin = async (req, res, next) => {
  try {
    const {
      search,
      category,
      collection,
      stockStatus,
      status, // 'active', 'inactive', 'archived', 'all'
      hideArchived,
      sort = 'newest',
      page = 1,
      limit = 20
    } = req.query;

    const query = {};

    // Visibility status filter
    if (status === 'active') {
      query.isActive = true;
      query.isArchived = { $ne: true };
    } else if (status === 'inactive') {
      query.isActive = false;
      query.isArchived = { $ne: true };
    } else if (status === 'archived') {
      query.isArchived = true;
    } else {
      // 'all' items: hide archived if hideArchived flag is enabled
      if (hideArchived === 'true' || hideArchived === true) {
        query.isArchived = { $ne: true };
      }
    }

    // Category & Collection
    if (category && category !== 'all') {
      query.category = { $regex: new RegExp(`^${category}$`, 'i') };
    }
    if (collection && collection !== 'all') {
      query.collection = collection;
    }

    // Stock Status
    if (stockStatus === 'out_of_stock') {
      query.stock = { $lte: 0 };
    } else if (stockStatus === 'low_stock') {
      query.stock = { $gt: 0, $lte: 5 };
    } else if (stockStatus === 'in_stock') {
      query.stock = { $gt: 5 };
    }

    // Search query
    if (search && search.trim()) {
      const q = search.trim();
      query.$or = [
        { name: { $regex: q, $options: 'i' } },
        { slug: { $regex: q, $options: 'i' } },
        { category: { $regex: q, $options: 'i' } },
        { material: { $regex: q, $options: 'i' } },
        { color: { $regex: q, $options: 'i' } },
        { 'colorVariants.name': { $regex: q, $options: 'i' } }
      ];
    }

    // Sorting
    let sortOptions = { createdAt: -1 };
    if (sort === 'oldest') sortOptions = { createdAt: 1 };
    else if (sort === 'price_asc') sortOptions = { price: 1 };
    else if (sort === 'price_desc') sortOptions = { price: -1 };
    else if (sort === 'stock_asc') sortOptions = { stock: 1 };
    else if (sort === 'stock_desc') sortOptions = { stock: -1 };
    else if (sort === 'name_asc') sortOptions = { name: 1 };

    const skip = (Number(page) - 1) * Number(limit);
    const total = await Product.countDocuments(query);
    const products = await Product.find(query)
      .sort(sortOptions)
      .skip(skip)
      .limit(Number(limit));

    res.status(200).json({
      success: true,
      total,
      currentPage: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
      products
    });
  } catch (error) {
    next(error);
  }
};

export const getProductAdminById = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    res.status(200).json({ success: true, product });
  } catch (error) {
    next(error);
  }
};

export const createProductAdmin = async (req, res, next) => {
  try {
    const data = { ...req.body };

    // Format and sanitize variants if present
    if (data.hasVariants) {
      if (!Array.isArray(data.variants) || data.variants.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'At least one size variant is required when size-wise pricing is enabled.'
        });
      }
      const sanitizedVariants = [];
      const seenSizes = new Set();
      let defaultCount = 0;

      for (let i = 0; i < data.variants.length; i++) {
        const v = data.variants[i];
        const size = (v.size || '').trim();
        if (!size) {
          return res.status(400).json({
            success: false,
            message: 'All size variants must have a non-empty size label (e.g. "5 × 8 ft").'
          });
        }

        const normSize = size.toLowerCase();
        if (seenSizes.has(normSize)) {
          return res.status(400).json({
            success: false,
            message: `Duplicate size "${size}" detected. Each variant must represent a unique size.`
          });
        }
        seenSizes.add(normSize);

        const price = Number(v.price);
        if (!Number.isFinite(price) || price < 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid price for size "${size}". Price must be a finite non-negative number.`
          });
        }

        const stock = v.stock !== undefined && v.stock !== null ? Number(v.stock) : 10;
        if (!Number.isFinite(stock) || stock < 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid stock for size "${size}". Stock must be a non-negative number.`
          });
        }

        const compareAtPrice = v.compareAtPrice !== undefined && v.compareAtPrice !== null && v.compareAtPrice !== ''
          ? Number(v.compareAtPrice)
          : null;

        const sku = typeof v.sku === 'string' ? v.sku.trim() : '';

        const length = v.length !== undefined && v.length !== null && v.length !== ''
          ? Number(v.length)
          : null;
        if (length !== null && (!Number.isFinite(length) || length < 0)) {
          return res.status(400).json({
            success: false,
            message: `Invalid length for size "${size}". Length must be a non-negative number.`
          });
        }

        const width = v.width !== undefined && v.width !== null && v.width !== ''
          ? Number(v.width)
          : null;
        if (width !== null && (!Number.isFinite(width) || width < 0)) {
          return res.status(400).json({
            success: false,
            message: `Invalid width for size "${size}". Width must be a non-negative number.`
          });
        }

        const unit = (v.unit || 'cm').trim();
        let dimensions = typeof v.dimensions === 'string' ? v.dimensions.trim() : '';
        if (!dimensions && length !== null && width !== null) {
          dimensions = `${length} × ${width} ${unit}`;
        }

        const dispatchTime = typeof v.dispatchTime === 'string' ? v.dispatchTime.trim() : '';
        const leadTime = typeof v.leadTime === 'string' ? v.leadTime.trim() : '';
        const weaveTime = typeof v.weaveTime === 'string' ? v.weaveTime.trim() : '';

        const isDefault = Boolean(v.isDefault);
        if (isDefault) defaultCount++;

        sanitizedVariants.push({
          id: v.id && String(v.id).trim() ? String(v.id).trim() : `var_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`,
          size,
          sku,
          price,
          compareAtPrice,
          stock,
          length,
          width,
          unit,
          dimensions,
          dispatchTime,
          leadTime,
          weaveTime,
          active: v.active !== false,
          isDefault
        });
      }

      if (defaultCount > 1) {
        return res.status(400).json({
          success: false,
          message: 'At most one default variant can be selected.'
        });
      }

      data.variants = sanitizedVariants;

      // Base price automatically reflects lowest active variant price for catalog sorting
      const activeVars = sanitizedVariants.filter(v => v.active !== false);
      if (activeVars.length > 0) {
        data.price = Math.min(...activeVars.map(v => v.price));
      }
    }

    if (typeof data.color === 'string') {
      data.color = data.color.trim();
    }

    if (data.hasColorVariants) {
      const { error: colorErr, colorVariants } = sanitizeColorVariants(data.colorVariants);
      if (colorErr) {
        return res.status(400).json({ success: false, message: colorErr });
      }
      data.colorVariants = colorVariants;
      if (!data.color) {
        data.color = colorVariants.filter((c) => c.active !== false).map((c) => c.name).join(', ');
      }
    } else if (data.hasColorVariants === false) {
      data.colorVariants = [];
    }

    if (!data.name || data.price === undefined || data.price === null || !data.category) {
      return res.status(400).json({
        success: false,
        message: 'Product name, price, and category are required.'
      });
    }

    // Slug generation or validation
    if (!data.slug || !data.slug.trim()) {
      data.slug = data.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
    } else {
      data.slug = data.slug.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
    }

    // Ensure slug is unique
    let existingSlug = await Product.findOne({ slug: data.slug });
    if (existingSlug) {
      data.slug = `${data.slug}-${Date.now().toString().slice(-4)}`;
    }

    // Ensure images array has thumbnail
    if (Array.isArray(data.images) && data.images.length > 0 && !data.thumbnail) {
      data.thumbnail = data.images[0];
    }

    if (!data.collection) {
      data.collection = data.category.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    }

    const product = await Product.create(data);
    res.status(201).json({
      success: true,
      message: 'Product created successfully',
      product
    });
  } catch (error) {
    next(error);
  }
};

export const updateProductAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;
    const data = { ...req.body };

    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    // If slug is provided, check collision
    if (data.slug) {
      data.slug = data.slug.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
      const conflict = await Product.findOne({ slug: data.slug, _id: { $ne: id } });
      if (conflict) {
        return res.status(400).json({
          success: false,
          message: 'A product with this URL slug already exists. Please choose a distinct slug.'
        });
      }
    }

    // Format and sanitize variants if present
    if (data.hasVariants !== undefined) {
      if (data.hasVariants) {
        if (!Array.isArray(data.variants) || data.variants.length === 0) {
          return res.status(400).json({
            success: false,
            message: 'At least one size variant is required when size-wise pricing is enabled.'
          });
        }
        product.hasVariants = true;
      } else {
        product.hasVariants = false;
        product.variants = [];
      }
    }

    if (data.hasVariants && Array.isArray(data.variants) && data.variants.length > 0) {
      const sanitizedVariants = [];
      const seenSizes = new Set();
      let defaultCount = 0;

      for (let i = 0; i < data.variants.length; i++) {
        const v = data.variants[i];
        const size = (v.size || '').trim();
        if (!size) {
          return res.status(400).json({
            success: false,
            message: 'All size variants must have a non-empty size label (e.g. "5 × 8 ft").'
          });
        }

        const normSize = size.toLowerCase();
        if (seenSizes.has(normSize)) {
          return res.status(400).json({
            success: false,
            message: `Duplicate size "${size}" detected. Each variant must represent a unique size.`
          });
        }
        seenSizes.add(normSize);

        const price = Number(v.price);
        if (!Number.isFinite(price) || price < 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid price for size "${size}". Price must be a finite non-negative number.`
          });
        }

        const stock = v.stock !== undefined && v.stock !== null ? Number(v.stock) : 10;
        if (!Number.isFinite(stock) || stock < 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid stock for size "${size}". Stock must be a non-negative number.`
          });
        }

        const compareAtPrice = v.compareAtPrice !== undefined && v.compareAtPrice !== null && v.compareAtPrice !== ''
          ? Number(v.compareAtPrice)
          : null;

        const sku = typeof v.sku === 'string' ? v.sku.trim() : '';

        const length = v.length !== undefined && v.length !== null && v.length !== ''
          ? Number(v.length)
          : null;
        if (length !== null && (!Number.isFinite(length) || length < 0)) {
          return res.status(400).json({
            success: false,
            message: `Invalid length for size "${size}". Length must be a non-negative number.`
          });
        }

        const width = v.width !== undefined && v.width !== null && v.width !== ''
          ? Number(v.width)
          : null;
        if (width !== null && (!Number.isFinite(width) || width < 0)) {
          return res.status(400).json({
            success: false,
            message: `Invalid width for size "${size}". Width must be a non-negative number.`
          });
        }

        const unit = (v.unit || 'cm').trim();
        let dimensions = typeof v.dimensions === 'string' ? v.dimensions.trim() : '';
        if (!dimensions && length !== null && width !== null) {
          dimensions = `${length} × ${width} ${unit}`;
        }

        const dispatchTime = typeof v.dispatchTime === 'string' ? v.dispatchTime.trim() : '';
        const leadTime = typeof v.leadTime === 'string' ? v.leadTime.trim() : '';
        const weaveTime = typeof v.weaveTime === 'string' ? v.weaveTime.trim() : '';

        const isDefault = Boolean(v.isDefault);
        if (isDefault) defaultCount++;

        sanitizedVariants.push({
          id: v.id && String(v.id).trim() ? String(v.id).trim() : `var_${Date.now()}_${i}_${Math.floor(Math.random() * 1000)}`,
          size,
          sku,
          price,
          compareAtPrice,
          stock,
          length,
          width,
          unit,
          dimensions,
          dispatchTime,
          leadTime,
          weaveTime,
          active: v.active !== false,
          isDefault
        });
      }

      if (defaultCount > 1) {
        return res.status(400).json({
          success: false,
          message: 'At most one default variant can be selected.'
        });
      }

      data.variants = sanitizedVariants;
      product.variants = sanitizedVariants;

      // Base price automatically reflects lowest active variant price for catalog sorting
      const activeVars = sanitizedVariants.filter(v => v.active !== false);
      if (activeVars.length > 0) {
        data.price = Math.min(...activeVars.map(v => v.price));
      }
    } else if (data.hasVariants === false) {
      product.hasVariants = false;
      if (Array.isArray(data.variants)) {
        product.variants = data.variants;
      }
    }

    // Set thumbnail to first image if images exists
    if (Array.isArray(data.images) && data.images.length > 0 && !data.thumbnail) {
      data.thumbnail = data.images[0];
    }

    if (typeof data.color === 'string') {
      data.color = data.color.trim();
    }

    if (data.hasColorVariants !== undefined) {
      if (data.hasColorVariants) {
        const { error: colorErr, colorVariants } = sanitizeColorVariants(data.colorVariants);
        if (colorErr) {
          return res.status(400).json({ success: false, message: colorErr });
        }
        data.colorVariants = colorVariants;
        product.hasColorVariants = true;
        product.colorVariants = colorVariants;
        if (!data.color && !product.color) {
          data.color = colorVariants.filter((c) => c.active !== false).map((c) => c.name).join(', ');
        }
      } else {
        data.colorVariants = [];
        product.hasColorVariants = false;
        product.colorVariants = [];
      }
    }

    Object.assign(product, data);
    await product.save();

    res.status(200).json({
      success: true,
      message: 'Product updated successfully',
      product
    });
  } catch (error) {
    next(error);
  }
};

export const duplicateProductAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID.' });
    }

    const source = await Product.findById(id).lean();
    if (!source) {
      return res.status(404).json({ success: false, message: 'Source product not found.' });
    }

    if (!source.name || source.price === undefined || source.price === null || !source.category || !source.description) {
      return res.status(400).json({
        success: false,
        message: 'Source listing is missing required fields (name, price, category, or description) and cannot be duplicated.'
      });
    }

    const uniqueSuffix = Date.now().toString(36).slice(-4);
    const baseSlug = (source.slug || source.name)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    let candidateSlug = `${baseSlug}-copy`;
    let counter = 2;
    while (await Product.exists({ slug: candidateSlug })) {
      candidateSlug = `${baseSlug}-copy-${counter}`;
      counter++;
      if (counter > 50) {
        candidateSlug = `${baseSlug}-copy-${Date.now().toString(36)}`;
        break;
      }
    }

    const duplicatedSku = typeof source.sku === 'string' && source.sku.trim()
      ? `${source.sku.trim()}-COPY-${uniqueSuffix.toUpperCase()}`
      : '';

    const duplicatedVariants = Array.isArray(source.variants) && source.variants.length > 0
      ? source.variants.map((v, idx) => ({
          id: `var_${Date.now()}_${idx}_${Math.floor(Math.random() * 10000)}`,
          size: v.size,
          price: v.price,
          compareAtPrice: v.compareAtPrice ?? null,
          stock: v.stock ?? 10,
          sku: typeof v.sku === 'string' && v.sku.trim()
            ? `${v.sku.trim()}-COPY-${uniqueSuffix.toUpperCase()}`
            : '',
          length: v.length ?? null,
          width: v.width ?? null,
          unit: v.unit || 'cm',
          dimensions: v.dimensions || '',
          dispatchTime: v.dispatchTime || '',
          leadTime: v.leadTime || '',
          weaveTime: v.weaveTime || '',
          active: v.active !== false,
          isDefault: Boolean(v.isDefault)
        }))
      : [];

    const duplicatedColorVariants = Array.isArray(source.colorVariants) && source.colorVariants.length > 0
      ? source.colorVariants.map((c, idx) => ({
          id: `clr_${Date.now()}_${idx}_${Math.floor(Math.random() * 10000)}`,
          name: c.name,
          swatch: c.swatch || '',
          images: Array.isArray(c.images) ? [...c.images] : [],
          sku: typeof c.sku === 'string' && c.sku.trim()
            ? `${c.sku.trim()}-COPY-${uniqueSuffix.toUpperCase()}`
            : '',
          price: c.price ?? null,
          stock: c.stock ?? null,
          active: c.active !== false,
          isDefault: Boolean(c.isDefault)
        }))
      : [];

    const duplicatedImageAssets = Array.isArray(source.imageAssets)
      ? source.imageAssets.map((asset) => ({
          url: asset.url,
          publicId: asset.publicId || '',
          width: asset.width,
          height: asset.height,
          format: asset.format
        }))
      : [];

    const duplicatePayload = {
      name: `${source.name.trim()} (Copy)`,
      slug: candidateSlug,
      sku: duplicatedSku,
      description: source.description,
      shortDescription: source.shortDescription || '',
      price: source.price,
      compareAtPrice: source.compareAtPrice ?? null,
      hasVariants: Boolean(source.hasVariants && duplicatedVariants.length > 0),
      variants: duplicatedVariants,
      category: source.category,
      collection: source.collection || source.category.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      collectionName: source.collectionName || '',
      color: typeof source.color === 'string' ? source.color.trim() : '',
      hasColorVariants: Boolean(source.hasColorVariants && duplicatedColorVariants.length > 0),
      colorVariants: duplicatedColorVariants,
      material: source.material || '',
      dimensions: source.dimensions || '',
      knotDensity: source.knotDensity || '',
      origin: source.origin || 'Bhadohi, U.P. (India)',
      manufacturer: source.manufacturer || 'House of Loom & Craft (Manufacturer & Exporter)',
      weaveTime: source.weaveTime || '',
      dispatchTime: source.dispatchTime || '',
      images: Array.isArray(source.images) ? [...source.images] : [],
      thumbnail: source.thumbnail || '',
      texture: source.texture || '',
      imageAssets: duplicatedImageAssets,
      badge: source.badge || '',
      stock: source.stock ?? 10,
      isFeatured: false,
      isActive: false,
      isArchived: false,
      archiveReason: '',
      details: Array.isArray(source.details) ? [...source.details] : [],
      leadTime: source.leadTime || '',
      seoTitle: source.seoTitle || '',
      seoDescription: source.seoDescription || '',
      seoKeywords: Array.isArray(source.seoKeywords) ? [...source.seoKeywords] : []
    };

    const duplicatedProduct = await Product.create(duplicatePayload);

    res.status(201).json({
      success: true,
      message: 'Listing duplicated as draft successfully.',
      product: duplicatedProduct
    });
  } catch (error) {
    next(error);
  }
};

export const deleteProductAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID.' });
    }

    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    // Safe soft-delete check: Does this product exist in historical orders?
    const orderWithProduct = await Order.findOne({ 'items.productId': id });
    if (orderWithProduct) {
      // Soft-delete to preserve historical order records and customer receipts
      product.isActive = false;
      product.isArchived = true;
      product.archiveReason = `Referenced in customer order #${orderWithProduct.orderNumber}`;
      await product.save();
      return res.status(200).json({
        success: true,
        message: `Product is referenced in historical customer order #${orderWithProduct.orderNumber} and has been safely archived (unpublished) to preserve order history.`,
        softDeleted: true,
        productId: product._id.toString(),
        orderNumber: orderWithProduct.orderNumber,
        product: {
          _id: product._id,
          name: product.name,
          slug: product.slug,
          isActive: false,
          isArchived: true,
          archiveReason: product.archiveReason
        },
        cleanup: {
          skipped: true,
          reason: `Product was soft-deleted/archived to preserve customer order #${orderWithProduct.orderNumber} history; Cloudinary photographs retained.`
        }
      });
    }

    // Permanently delete product from database
    await Product.findByIdAndDelete(id);

    // Safely cleanup exclusively owned Cloudinary assets
    const cleanupReport = await cleanupProductAssets(product);

    if (cleanupReport.failedCount > 0) {
      console.warn(
        `[Product Delete Cleanup Warning]: Product ${id} was deleted from database, but ${cleanupReport.failedCount} Cloudinary asset(s) failed cleanup:`,
        cleanupReport.failedAssets
      );
    }

    res.status(200).json({
      success: true,
      message: 'Product permanently removed from database.',
      softDeleted: false,
      productId: id,
      cleanup: {
        totalAssets: cleanupReport.totalAssetsFound,
        deleted: cleanupReport.deletedCount,
        retainedShared: cleanupReport.retainedSharedCount,
        failed: cleanupReport.failedCount,
        details: cleanupReport
      }
    });
  } catch (error) {
    next(error);
  }
};

// ==================== USER MANAGEMENT ====================
export const getAllUsersAdmin = async (req, res, next) => {
  try {
    const { search, role, page = 1, limit = 20 } = req.query;

    const query = {};
    if (role && role !== 'all') {
      query.role = role;
    }

    if (search && search.trim()) {
      const q = search.trim();
      query.$or = [
        { firstName: { $regex: q, $options: 'i' } },
        { lastName: { $regex: q, $options: 'i' } },
        { email: { $regex: q, $options: 'i' } },
        { phone: { $regex: q, $options: 'i' } }
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const total = await User.countDocuments(query);
    const users = await User.find(query)
      .select('-passwordHash -resetPasswordToken -resetPasswordExpires')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    // Aggregate orders summary for these users
    const userIds = users.map(u => u._id);
    const orderStats = await Order.aggregate([
      { $match: { userId: { $in: userIds } } },
      {
        $group: {
          _id: '$userId',
          totalOrders: { $sum: 1 },
          totalSpent: { $sum: '$total' }
        }
      }
    ]);

    const statsMap = {};
    orderStats.forEach(stat => {
      statsMap[stat._id.toString()] = {
        totalOrders: stat.totalOrders,
        totalSpent: stat.totalSpent
      };
    });

    const enrichedUsers = users.map(u => {
      const userObj = u.toObject();
      const st = statsMap[u._id.toString()] || { totalOrders: 0, totalSpent: 0 };
      return {
        ...userObj,
        totalOrders: st.totalOrders,
        totalSpent: st.totalSpent
      };
    });

    res.status(200).json({
      success: true,
      total,
      currentPage: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
      users: enrichedUsers
    });
  } catch (error) {
    next(error);
  }
};

export const getUserAdminById = async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id).select('-passwordHash');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const orders = await Order.find({ userId: user._id }).sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      user,
      orders
    });
  } catch (error) {
    next(error);
  }
};

export const deleteUserAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;

    // 1. Security check: cannot delete self
    if (req.user._id.toString() === id) {
      return res.status(400).json({
        success: false,
        message: 'Security Violation: You cannot delete your own active administrator account.'
      });
    }

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // 2. Security check: cannot delete the last remaining admin
    if (targetUser.role === 'admin') {
      const adminCount = await User.countDocuments({ role: 'admin' });
      if (adminCount <= 1) {
        return res.status(400).json({
          success: false,
          message: 'Security Violation: Cannot delete the sole administrator account.'
        });
      }
    }

    // 3. Check for existing order history
    const userOrdersCount = await Order.countDocuments({ userId: id });
    if (userOrdersCount > 0) {
      // Anonymize user instead of deleting so historical order references remain valid
      targetUser.firstName = 'Deactivated';
      targetUser.lastName = 'Customer';
      targetUser.email = `deactivated_${id}@houseofloom.local`;
      targetUser.phone = '';
      targetUser.addresses = [];
      await targetUser.save();

      return res.status(200).json({
        success: true,
        message: 'Customer has historical orders. Account has been safely deactivated and anonymized to preserve order integrity.'
      });
    }

    await User.findByIdAndDelete(id);
    res.status(200).json({
      success: true,
      message: 'Customer account successfully removed.'
    });
  } catch (error) {
    next(error);
  }
};

// ==================== ORDER MANAGEMENT ====================
export const getAllOrdersAdmin = async (req, res, next) => {
  try {
    const {
      search,
      orderStatus,
      paymentStatus,
      paymentMethod,
      startDate,
      endDate,
      page = 1,
      limit = 20
    } = req.query;

    const query = {};

    if (orderStatus && orderStatus !== 'all') {
      query.orderStatus = orderStatus;
    }
    if (paymentStatus && paymentStatus !== 'all') {
      query.paymentStatus = paymentStatus;
    }
    if (paymentMethod && paymentMethod !== 'all') {
      query.paymentMethod = paymentMethod;
    }

    // Date range
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    // Search by orderNumber or customer details
    if (search && search.trim()) {
      const q = search.trim();
      const matchingUsers = await User.find({
        $or: [
          { firstName: { $regex: q, $options: 'i' } },
          { lastName: { $regex: q, $options: 'i' } },
          { email: { $regex: q, $options: 'i' } }
        ]
      }).select('_id');

      const userIds = matchingUsers.map(u => u._id);

      query.$or = [
        { orderNumber: { $regex: q, $options: 'i' } },
        { 'shippingAddress.fullName': { $regex: q, $options: 'i' } },
        { 'shippingAddress.phone': { $regex: q, $options: 'i' } },
        { userId: { $in: userIds } }
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const total = await Order.countDocuments(query);
    const orders = await Order.find(query)
      .populate('userId', 'firstName lastName email phone')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    res.status(200).json({
      success: true,
      total,
      currentPage: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
      orders
    });
  } catch (error) {
    next(error);
  }
};

export const getOrderAdminById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const query = {
      $or: [
        { orderNumber: id },
        { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }
      ]
    };

    const order = await Order.findOne(query).populate('userId', 'firstName lastName email phone addresses');
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    res.status(200).json({ success: true, order });
  } catch (error) {
    next(error);
  }
};

export const updateOrderStatusAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { orderStatus, note } = req.body;

    const allowed = ['pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'];
    if (!allowed.includes(orderStatus)) {
      return res.status(400).json({
        success: false,
        message: `Invalid order status. Allowed: ${allowed.join(', ')}`
      });
    }

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const previousStatus = order.orderStatus;

    // Stock & Refund management: if cancelling now
    if (orderStatus === 'cancelled' && previousStatus !== 'cancelled') {
      if (order.paymentMethod === 'online' && (order.paymentStatus === 'completed' || order.razorpayPaymentId)) {
        await processOrderRefund({
          order,
          reason: note || 'Cancelled by atelier administrator',
          initiatedBy: `Admin (${req.user.email})`
        });
      } else {
        await restoreOrderStockSafely(order);
      }
    }

    order.orderStatus = orderStatus;
    order.statusHistory.push({
      status: orderStatus,
      timestamp: new Date(),
      note: note || `Status transitioned from ${previousStatus} to ${orderStatus} by atelier administrator.`
    });

    await order.save();

    res.status(200).json({
      success: true,
      message: `Order status updated to ${orderStatus}`,
      order
    });
  } catch (error) {
    next(error);
  }
};

export const refundOrderAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, reason } = req.body;

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (order.paymentMethod !== 'online' || !order.razorpayPaymentId) {
      return res.status(400).json({
        success: false,
        message: 'Only orders paid online via Razorpay can receive a digital refund.'
      });
    }

    if (order.paymentStatus === 'refunded' && order.refundStatus === 'processed') {
      return res.status(200).json({
        success: true,
        message: 'This order has already been fully refunded.',
        alreadyRefunded: true,
        order
      });
    }

    const refundResult = await processOrderRefund({
      order,
      refundAmount: amount ? Number(amount) : undefined,
      reason: reason || 'Atelier curator initiated refund',
      initiatedBy: `Admin (${req.user.email})`
    });

    if (!refundResult.success) {
      return res.status(400).json({
        success: false,
        message: refundResult.error || 'Gateway refund could not be completed.',
        order
      });
    }

    res.status(200).json({
      success: true,
      message: 'Razorpay refund processed successfully.',
      refund: refundResult,
      order: refundResult.order
    });
  } catch (error) {
    next(error);
  }
};

export const updateOrderTrackingAdmin = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { trackingNumber, carrier, shippingNote } = req.body;

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (trackingNumber !== undefined) order.trackingNumber = trackingNumber.trim();
    if (carrier !== undefined) order.carrier = carrier.trim();
    if (shippingNote !== undefined) order.shippingNote = shippingNote.trim();

    order.statusHistory.push({
      status: order.orderStatus,
      timestamp: new Date(),
      note: `Shipment tracking updated: Carrier=${order.carrier || 'N/A'}, Tracking=${order.trackingNumber || 'N/A'}`
    });

    await order.save();

    res.status(200).json({
      success: true,
      message: 'Shipment tracking information updated successfully.',
      order
    });
  } catch (error) {
    next(error);
  }
};

// ==================== IMAGE ASSET MANAGEMENT (CLOUDINARY) ====================

/**
 * Check if Cloudinary credentials are configured on Render/environment
 */
export const getCloudinaryStatusAdmin = async (req, res) => {
  const configured = isCloudinaryConfigured();
  res.status(200).json({
    success: true,
    configured,
    cloudName: configured ? (process.env.CLOUDINARY_CLOUD_NAME || 'configured') : null
  });
};

/**
 * Upload a single product photograph directly to Cloudinary
 */
export const uploadProductImageAdmin = async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No image file was received. Please select a JPG, JPEG, PNG, or WEBP file.'
      });
    }

    const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
      folder: 'house-of-loom/products'
    });

    res.status(200).json({
      success: true,
      message: 'Product photograph successfully uploaded to Cloudinary.',
      url: uploadResult.url,
      publicId: uploadResult.publicId,
      width: uploadResult.width,
      height: uploadResult.height,
      format: uploadResult.format,
      bytes: uploadResult.bytes
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Upload multiple product photographs directly to Cloudinary in batch
 */
export const uploadMultipleProductImagesAdmin = async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No image files were received. Please select one or more image files.'
      });
    }

    const uploadPromises = req.files.map((file) =>
      uploadBufferToCloudinary(file.buffer, {
        folder: 'house-of-loom/products'
      })
    );

    const results = await Promise.all(uploadPromises);

    res.status(200).json({
      success: true,
      message: `${results.length} photograph(s) successfully uploaded to Cloudinary.`,
      images: results.map((r) => ({
        url: r.url,
        publicId: r.publicId,
        width: r.width,
        height: r.height,
        format: r.format,
        bytes: r.bytes
      }))
    });
  } catch (error) {
    next(error);
  }
};

