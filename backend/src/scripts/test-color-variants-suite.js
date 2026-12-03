import mongoose from 'mongoose';
import dotenv from 'dotenv';
import dns from 'dns';
import path from 'path';
import { fileURLToPath } from 'url';

if (dns.getServers().includes('127.0.0.1')) {
  try {
    dns.setServers(['1.1.1.1', '8.8.8.8']);
  } catch (err) {}
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { Product } from '../models/Product.js';
import { Cart } from '../models/Cart.js';
import { User } from '../models/User.js';
import {
  createProductAdmin,
  updateProductAdmin,
  duplicateProductAdmin
} from '../controllers/adminController.js';
import { addToCart, buildAuthoritativeCart } from '../controllers/cartController.js';

function mockRes() {
  const res = {
    statusCode: 200,
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    }
  };
  return res;
}

let passed = 0;
let failed = 0;

function assert(condition, name) {
  if (condition) {
    console.log(`  PASS: ${name}`);
    passed++;
  } else {
    console.error(`  FAIL: ${name}`);
    failed++;
  }
}

async function runSuite() {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log('Connected to MongoDB for Color Variants end-to-end suite.\n');

  const suffix = Date.now().toString(36);
  const createdProductIds = [];
  let testUserId = null;

  try {
    // Create temporary customer for cart tests
    const tempUser = await User.create({
      firstName: 'Color',
      lastName: 'Tester',
      email: `color-test-${suffix}@example.com`,
      passwordHash: 'hashed_test_pw_123',
      role: 'customer'
    });
    testUserId = tempUser._id;

    // 1. Create product with 2 color variants + 2 size variants
    const createRes = mockRes();
    await createProductAdmin(
      {
        body: {
          name: `Color Variant Test Rug ${suffix}`,
          sku: `CVR-${suffix}`,
          description: 'Test rug with color-specific images and size variants.',
          category: 'Hand Knotted Rugs',
          price: 25000,
          stock: 20,
          hasVariants: true,
          variants: [
            { id: `sz_5x8_${suffix}`, size: '5 × 8 ft', sku: `CVR-${suffix}-58`, price: 25000, stock: 10, isDefault: true, active: true },
            { id: `sz_8x10_${suffix}`, size: '8 × 10 ft', sku: `CVR-${suffix}-810`, price: 42000, stock: 8, active: true }
          ],
          hasColorVariants: true,
          colorVariants: [
            {
              id: `clr_bt_${suffix}`,
              name: 'Blue Taupe',
              swatch: '#5C768D',
              images: ['https://example.com/blue-taupe-1.jpg', 'https://example.com/blue-taupe-2.jpg'],
              sku: 'BT',
              stock: 6,
              isDefault: true,
              active: true
            },
            {
              id: `clr_bg_${suffix}`,
              name: 'Blue Grey',
              swatch: '#7B8D93',
              images: ['https://example.com/blue-grey-1.jpg', 'https://example.com/blue-grey-2.jpg'],
              sku: 'BG',
              stock: 4,
              active: true
            },
            {
              id: `clr_oos_${suffix}`,
              name: 'Sold Out Ochre',
              swatch: '#C59B27',
              images: [],
              sku: 'OC',
              stock: 0,
              active: true
            }
          ],
          images: ['https://example.com/blue-taupe-1.jpg', 'https://example.com/blue-grey-1.jpg'],
          thumbnail: 'https://example.com/blue-taupe-1.jpg',
          isActive: true
        }
      },
      createRes,
      (e) => { throw e; }
    );

    assert(createRes.statusCode === 201 && createRes.data?.success, 'Create product with colorVariants succeeds');
    const prod = createRes.data.product;
    createdProductIds.push(prod._id);
    assert(prod.hasColorVariants && prod.colorVariants.length === 3, 'Product saves 3 colorVariants');
    assert(prod.color.includes('Blue Taupe') && prod.color.includes('Blue Grey'), 'Legacy color field auto-synced from active colorVariants');

    // 2. Add Blue Taupe (5x8) to cart
    const add1 = mockRes();
    await addToCart(
      {
        user: { _id: testUserId },
        body: {
          productId: prod._id.toString(),
          quantity: 1,
          variantId: `sz_5x8_${suffix}`,
          size: '5 × 8 ft',
          colorVariantId: `clr_bt_${suffix}`,
          color: 'Blue Taupe'
        }
      },
      add1,
      (e) => { throw e; }
    );
    assert(add1.statusCode === 200 && add1.data.cart.items.length === 1, 'Add first color (Blue Taupe) to cart succeeds');
    assert(add1.data.cart.items[0].color === 'Blue Taupe', 'Cart item stores Blue Taupe color');
    assert(add1.data.cart.items[0].image === 'https://example.com/blue-taupe-1.jpg', 'Cart item uses Blue Taupe image');
    assert(add1.data.cart.items[0].sku === `CVR-${suffix}-58-BT`, 'Cart item combines size & color SKU');

    // 3. Add Blue Grey (same size 5x8) to cart -> must be distinct item!
    const add2 = mockRes();
    await addToCart(
      {
        user: { _id: testUserId },
        body: {
          productId: prod._id.toString(),
          quantity: 1,
          variantId: `sz_5x8_${suffix}`,
          size: '5 × 8 ft',
          colorVariantId: `clr_bg_${suffix}`,
          color: 'Blue Grey'
        }
      },
      add2,
      (e) => { throw e; }
    );
    assert(add2.statusCode === 200 && add2.data.cart.items.length === 2, 'Same product + same size in second color creates distinct cart item');
    assert(add2.data.cart.items[1].color === 'Blue Grey', 'Second cart item stores Blue Grey color');
    assert(add2.data.cart.items[1].image === 'https://example.com/blue-grey-1.jpg', 'Second cart item uses Blue Grey image');

    // 4. Out-of-stock color variant is rejected
    const addOos = mockRes();
    await addToCart(
      {
        user: { _id: testUserId },
        body: {
          productId: prod._id.toString(),
          quantity: 1,
          variantId: `sz_5x8_${suffix}`,
          colorVariantId: `clr_oos_${suffix}`,
          color: 'Sold Out Ochre'
        }
      },
      addOos,
      (e) => { throw e; }
    );
    assert(addOos.statusCode === 400, 'Out-of-stock color variant cannot be added to cart');

    // 5. Duplicate Listing copies colorVariants with new unique IDs and SKUs
    const dupRes = mockRes();
    await duplicateProductAdmin({ params: { id: prod._id.toString() } }, dupRes, (e) => { throw e; });
    assert(dupRes.statusCode === 201 && dupRes.data?.success, 'Duplicate listing succeeds with colorVariants');
    const dup = dupRes.data.product;
    createdProductIds.push(dup._id);
    assert(dup.hasColorVariants && dup.colorVariants.length === 3, 'Duplicate preserves all 3 colorVariants');
    assert(dup.colorVariants[0].id !== prod.colorVariants[0].id, 'Duplicate assigns new unique colorVariant IDs');
    assert(dup.colorVariants[0].sku !== prod.colorVariants[0].sku && dup.colorVariants[0].sku.includes('-COPY-'), 'Duplicate assigns new unique color SKUs');
    assert(dup.colorVariants[0].swatch === '#5C768D', 'Duplicate preserves swatch HEX');
    assert(dup.colorVariants[1].images[0] === 'https://example.com/blue-grey-1.jpg', 'Duplicate preserves color-specific images');
    assert(dup.isActive === false, 'Duplicate remains unpublished Draft');

    // 6. Edit duplicate colorVariants without modifying original
    const editDupRes = mockRes();
    await updateProductAdmin(
      {
        params: { id: dup._id.toString() },
        body: {
          hasColorVariants: true,
          colorVariants: [
            { id: dup.colorVariants[0].id, name: 'Midnight Indigo', swatch: '#1E3A5F', images: ['https://example.com/indigo.jpg'], isDefault: true, active: true }
          ]
        }
      },
      editDupRes,
      (e) => { throw e; }
    );
    const reloadedOrig = await Product.findById(prod._id);
    assert(editDupRes.statusCode === 200 && reloadedOrig.colorVariants.length === 3 && reloadedOrig.colorVariants[0].name === 'Blue Taupe', 'Editing duplicate colorVariants leaves original untouched');
  } finally {
    if (testUserId) {
      await Cart.deleteMany({ userId: testUserId });
      await User.deleteOne({ _id: testUserId });
    }
    if (createdProductIds.length > 0) {
      await Product.deleteMany({ _id: { $in: createdProductIds } });
    }
    await mongoose.disconnect();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
