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
import {
  getAllProductsAdmin,
  createProductAdmin,
  updateProductAdmin,
  duplicateProductAdmin
} from '../controllers/adminController.js';
import { protect, adminOnly } from '../middleware/auth.js';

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

function assert(condition, testName) {
  if (condition) {
    console.log(`  PASS: ${testName}`);
    passed++;
  } else {
    console.error(`  FAIL: ${testName}`);
    failed++;
  }
}

async function runSuite() {
  const mongoURI = process.env.MONGODB_URI;
  if (!mongoURI) {
    console.error('MONGODB_URI not found. Cannot run DB tests.');
    process.exit(1);
  }

  await mongoose.connect(mongoURI);
  console.log('Connected to MongoDB for Color & Duplicate Listing verification.\n');

  const suffix = Date.now().toString(36);
  const createdIds = [];

  try {
    // 1. Create product with color + variants + images
    const createReq = {
      body: {
        name: `Test Loom Rug ${suffix}`,
        sku: `HLC-TEST-${suffix}`,
        description: 'Hand-knotted test rug for color and duplication verification.',
        category: 'Hand Knotted Rugs',
        collection: 'hand-knotted',
        collectionName: 'Hand Knotted Rugs',
        color: '  Ivory, Sage Green  ',
        material: '80% New Zealand Wool, 20% Mulberry Silk',
        dimensions: '6 x 9 ft',
        price: 45000,
        stock: 5,
        hasVariants: true,
        variants: [
          {
            id: `var_orig_${suffix}`,
            size: '6 × 9 ft',
            sku: `HLC-TEST-${suffix}-6X9`,
            price: 45000,
            stock: 5,
            isDefault: true,
            active: true
          }
        ],
        images: ['https://example.com/rug1.jpg', 'https://example.com/rug2.jpg'],
        thumbnail: 'https://example.com/rug1.jpg',
        imageAssets: [{ url: 'https://example.com/rug1.jpg', publicId: 'hlc/test1' }],
        isFeatured: true,
        isActive: true
      }
    };
    const createRes = mockRes();
    await createProductAdmin(createReq, createRes, (e) => { throw e; });

    assert(createRes.statusCode === 201 && createRes.data?.success, 'Create product with color succeeds');
    const orig = createRes.data.product;
    createdIds.push(orig._id);
    assert(orig.color === 'Ivory, Sage Green', 'Color is trimmed and saved on creation');

    // 2. Edit color
    const updateRes = mockRes();
    await updateProductAdmin(
      { params: { id: orig._id.toString() }, body: { color: 'Warm Terracotta, Sand' } },
      updateRes,
      (e) => { throw e; }
    );
    assert(updateRes.statusCode === 200 && updateRes.data?.product?.color === 'Warm Terracotta, Sand', 'Edit product color updates cleanly');

    // 3. Search by color
    const searchRes = mockRes();
    await getAllProductsAdmin({ query: { search: 'Terracotta', limit: 20 } }, searchRes, (e) => { throw e; });
    assert(
      searchRes.statusCode === 200 && searchRes.data.products.some((p) => p._id.toString() === orig._id.toString()),
      'Admin search matches products by color'
    );

    // 4. Backward compatibility: legacy product without color
    const legacyRes = mockRes();
    await createProductAdmin(
      {
        body: {
          name: `Legacy Rug ${suffix}`,
          description: 'Legacy rug without color.',
          category: 'Hand Woven Rugs',
          price: 12000,
          stock: 3
        }
      },
      legacyRes,
      (e) => { throw e; }
    );
    assert(legacyRes.statusCode === 201 && legacyRes.data.product.color === '', 'Product without color defaults to empty string');
    createdIds.push(legacyRes.data.product._id);

    // 5. Duplicate listing
    const dupRes1 = mockRes();
    await duplicateProductAdmin({ params: { id: orig._id.toString() } }, dupRes1, (e) => { throw e; });
    assert(dupRes1.statusCode === 201 && dupRes1.data?.success, 'Duplicate listing returns 201');
    const dup1 = dupRes1.data.product;
    createdIds.push(dup1._id);

    assert(dup1._id.toString() !== orig._id.toString(), 'Duplicate has a new unique database _id');
    assert(dup1.slug !== orig.slug && dup1.slug.endsWith('-copy'), 'Duplicate has a new unique slug');
    assert(dup1.sku !== orig.sku && dup1.sku.includes('-COPY-'), 'Duplicate has a new unique SKU');
    assert(dup1.name === `${orig.name} (Copy)`, 'Duplicate name has (Copy) suffix');
    assert(dup1.color === 'Warm Terracotta, Sand', 'Duplicate copies color');
    assert(dup1.material === orig.material, 'Duplicate copies material');
    assert(dup1.images.length === 2 && dup1.thumbnail === orig.thumbnail, 'Duplicate copies/reuses images and thumbnail');
    assert(dup1.imageAssets.length === 1 && dup1.imageAssets[0].publicId === 'hlc/test1', 'Duplicate copies imageAssets');
    assert(dup1.isActive === false, 'Duplicate is saved as Draft (isActive: false)');
    assert(dup1.isFeatured === false, 'Duplicate resets isFeatured to false');
    assert(dup1.variants.length === 1 && dup1.variants[0].id !== orig.variants[0].id, 'Duplicate assigns new unique variant IDs');
    assert(dup1.variants[0].sku !== orig.variants[0].sku, 'Duplicate assigns new unique variant SKUs');

    // 6. Duplicate again -> unique slug (-copy-2)
    const dupRes2 = mockRes();
    await duplicateProductAdmin({ params: { id: orig._id.toString() } }, dupRes2, (e) => { throw e; });
    assert(dupRes2.statusCode === 201 && dupRes2.data.product.slug !== dup1.slug, 'Second duplicate receives distinct unique slug');
    createdIds.push(dupRes2.data.product._id);

    // 7. Edit duplicate independently without affecting original
    const editDupRes = mockRes();
    await updateProductAdmin(
      { params: { id: dup1._id.toString() }, body: { name: `Edited Copy ${suffix}`, color: 'Indigo Blue', price: 49000 } },
      editDupRes,
      (e) => { throw e; }
    );
    const reloadedOrig = await Product.findById(orig._id);
    assert(
      editDupRes.statusCode === 200 && reloadedOrig.name === orig.name && reloadedOrig.color === 'Warm Terracotta, Sand',
      'Editing duplicate leaves original listing untouched'
    );

    // 8. Missing & invalid ID handling
    const invalidRes = mockRes();
    await duplicateProductAdmin({ params: { id: 'not-an-id' } }, invalidRes, (e) => { throw e; });
    assert(invalidRes.statusCode === 400, 'Invalid ID returns 400');

    const missingRes = mockRes();
    await duplicateProductAdmin({ params: { id: new mongoose.Types.ObjectId().toString() } }, missingRes, (e) => { throw e; });
    assert(missingRes.statusCode === 404, 'Missing source product returns 404');

    // 9. Auth middleware check (unauthorized user cannot access admin duplicate)
    const unauthRes = mockRes();
    let nextCalled = false;
    await protect({ headers: {}, cookies: {} }, unauthRes, () => { nextCalled = true; });
    assert(unauthRes.statusCode === 401 && !nextCalled, 'Unauthenticated request blocked by protect middleware');

    const nonAdminRes = mockRes();
    let adminNextCalled = false;
    adminOnly({ user: { role: 'customer' } }, nonAdminRes, () => { adminNextCalled = true; });
    assert(nonAdminRes.statusCode === 403 && !adminNextCalled, 'Non-admin user blocked by adminOnly middleware');
  } finally {
    if (createdIds.length > 0) {
      await Product.deleteMany({ _id: { $in: createdIds } });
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
