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

/**
 * Verified color mappings derived strictly from existing product titles,
 * shortDescriptions, and full descriptions in MongoDB.
 * Products without reliable color information are intentionally omitted.
 */
const VERIFIED_COLOR_BY_ID = {
  '6aa578a20bcef235bf223ba5': 'Terracotta, Saffron, Sand',
  '6aa578a20bcef235bf223ba8': 'Antique Brass',
  '6ae1a5a24fee8c6004a5830e': 'Cream',
  '6ae1c89121c03456ccdeb058': 'Light Gold',
  '6ae57dcfe47f3d2b015d0abf': 'Burgundy Red, Ivory',
  '6afd6f311d4729984b16ecd7': 'Ivory, Multicolor',
  '6afd85a2edfc0ef1e057627c': 'Burgundy Red, Ivory',
  '6afe9f4b9dd7922656bb80bb': 'Burgundy Red, Ivory',
  '6b0026a4f02f0e3fa53d03dd': 'Black, Cream, Ivory',
  '6b0039b26308451e64a17e4e': 'Red, Cream, Ivory',
  '6b0152d5be428a22e89ae170': 'Beige, Rust Brown',
  '6b018de37b60133fc57d93de': 'Cream, Beige',
  '6b02ad6d8d889409a6b9679f': 'Brown, Ivory',
  '6b02b9a77a8e750b8ea9b3e4': 'Red, Ivory',
  '6b03de4b85e83e3b1a8ab340': 'Burgundy, Brown, Ivory',
  '6b03ed635d79da45a508060f': 'Burgundy Red, Ivory',
  '6b068a1e31be1b23c5239951': 'Cream, Brown',
  '6b07bfac67afff58609e7ded': 'Cream, Brown',
  '6b0bc0fa66ee05a085330ee2': 'Black, Teal Green, Rust Red, Ivory',
  '6b0d24f76957d21c6cdae9c6': 'Cream, Beige',
  '6b0fa7fc46845101eaa599c5': 'Black, Cream',
  '6b0fc94f66ec27f89f13d2d6': 'Red, Ivory',
  '6b0fdba9bc41fc96075e6806': 'Denim Blue, Slate Blue, Ivory',
  '6b0fe59817dcabac4ebc37f5': 'Teal Blue',
  '6b0ffb399e142580ec4294f6': 'Blue, Ivory',
  '6b10feff1689b2ef45d93f78': 'Teal Blue, Denim Blue',
  '6b110efbdca56e6f69b8793d': 'Navy Blue',
  '6b112923f3272d1736a01502': 'Blue Taupe, Blue Grey',
  '6b1143c25342b27142e66ea9': 'Blue Taupe, Blue Grey'
};

async function backfillColors() {
  const mongoURI = process.env.MONGODB_URI;
  if (!mongoURI) {
    console.error('MONGODB_URI is required.');
    process.exit(1);
  }

  await mongoose.connect(mongoURI);
  console.log('Connected to MongoDB for safe product color backfill.\n');

  const products = await Product.find({}).select('_id name slug color');
  let updatedCount = 0;
  let skippedExistingCount = 0;
  const unresolved = [];

  for (const product of products) {
    const idStr = product._id.toString();
    const existingColor = typeof product.color === 'string' ? product.color.trim() : '';

    if (existingColor) {
      skippedExistingCount++;
      continue;
    }

    const verifiedColor = VERIFIED_COLOR_BY_ID[idStr];
    if (verifiedColor) {
      await Product.updateOne(
        { _id: product._id, $or: [{ color: { $exists: false } }, { color: '' }, { color: null }] },
        { $set: { color: verifiedColor } }
      );
      updatedCount++;
      console.log(`  UPDATED: "${product.name}" -> "${verifiedColor}"`);
    } else {
      unresolved.push({ _id: idStr, name: product.name, slug: product.slug });
    }
  }

  console.log('\n--- Backfill Summary ---');
  console.log(`Total products scanned: ${products.length}`);
  console.log(`Updated with verified colors: ${updatedCount}`);
  console.log(`Already had color (preserved): ${skippedExistingCount}`);
  console.log(`Unresolved (left blank for manual review): ${unresolved.length}`);
  if (unresolved.length > 0) {
    for (const u of unresolved) {
      console.log(`  MANUAL REVIEW: [${u._id}] ${u.name} (/${u.slug})`);
    }
  }

  await mongoose.disconnect();
}

backfillColors().catch((err) => {
  console.error(err);
  process.exit(1);
});
