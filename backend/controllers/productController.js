const Product = require("../models/Product");
const { textFields } = require("../serialization");
const { toPaise } = require("../money");

const categories = Product.schema.path("category").enumValues;
const dietaryTags = Product.schema.path("dietaryTags").getEmbeddedSchemaType().enumValues;

const publicCache = "public, max-age=300, stale-while-revalidate=60";

function sendCatalog(res, payload) {
  // Never replay a request reference or client quota from a shared cache.
  res.removeHeader("X-Request-ID");
  res.removeHeader("RateLimit-Remaining");
  res.removeHeader("RateLimit-Reset");
  return res.set("Cache-Control", publicCache).status(200).json(payload);
}

// Treat punctuation in catalog filters as literal text.
function escapeFilter(value) {
  return value.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

exports.getProducts = async (req, res) => {
  const query = req.query;
  const { category, subcategory, badge, search } = query;
  for (const key of ["category", "subcategory", "badge", "search"]) {
    const value = query[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
      return res.status(400).json({ success: false, message: `Specify one nonempty ${key} value.` });
    }
  }
  const filter = { isAvailable: true };

  if (category) {
    filter.category = category.toLowerCase().trim();
    if (!categories.includes(filter.category)) {
      return res.status(400).json({ success: false, message: "Unknown product category." });
    }
  }
  if (subcategory) {
    // Keep the display case saved by the owner and match the complete label.
    filter.subcategory = { $regex: "^" + escapeFilter(subcategory) + "$", $options: "i" };
  }
  if (badge) {
    filter.badge = badge.trim();
  }
  if (search) {
    filter.title = { $regex: escapeFilter(search), $options: "i" };
  }

  const products = await Product.find(filter).select('title category subcategory badge description dietaryTags leadTimeHours isAvailable shelfLife variants').sort({ createdAt: -1 }).lean();

  sendCatalog(res, {
    success: true,
    count: products.length,
    data: products,
  });
};

exports.getProductById = async (req, res) => {
  const product = await Product.findById(req.params.id).lean();

  if (!product || !product.isAvailable) {
    return res.status(404).json({
      success: false,
      message: "Product not found or currently unavailable.",
    });
  }

  sendCatalog(res, {
    success: true,
    data: product,
  });
};

const requiredText = ["title", "category", "subcategory", "description", "shelfLife"];
const productText = [...requiredText, "badge", "packagingType", "storageInstructions"];
const productNumbers = ["leadTimeHours", "cocoaPercentage", "cakeLevels"];
const productLists = ["dietaryTags", "itemsIncluded"];
const requiredVariantText = ["variantId", "subtype", "label", "weight", "imageUrl"];
const variantText = [...requiredVariantText, "servings"];

function validImageUrl(value) {
  const text = value.trim();
  if (!/^https?:\/\/[^/]/i.test(text) || /[\s\\\x00-\x1f]/.test(text)) return false;
  const url = URL.parse(text);
  return url && !url.username && !url.password;
}

function validVariants(variants) {
  if (!Array.isArray(variants) || !variants.length) return false;
  const ids = new Set();
  for (const v of variants) {
    if (!textFields(v, variantText) || requiredVariantText.some(key => !v[key]?.trim())) return false;
    if (!validImageUrl(v.imageUrl) || toPaise(v.price) === null) return false;
    if (v.stock !== undefined && (!Number.isSafeInteger(v.stock) || v.stock < 0)) return false;

    // Mongoose trims the ID before saving. Each stock update must target one variant.
    const id = v.variantId.trim();
    if (ids.has(id)) return false;
    ids.add(id);
  }
  return true;
}

// Partial edits may omit required fields but cannot clear them.
function readProduct(body, creating = false) {
  const { variants, isAvailable, category, leadTimeHours, cocoaPercentage, cakeLevels } = body;
  if (!textFields(body, productText)) return null;
  if (requiredText.some(key => (creating || body[key] !== undefined) && !body[key]?.trim())) return null;
  if (category !== undefined && !categories.includes(category)) return null;
  if (isAvailable !== undefined && typeof isAvailable !== "boolean") return null;
  if (cakeLevels !== undefined && (!Number.isInteger(cakeLevels) || cakeLevels < 1 || cakeLevels > 5)) return null;
  if (cocoaPercentage !== undefined && (!Number.isFinite(cocoaPercentage) || cocoaPercentage < 0 || cocoaPercentage > 100)) return null;
  if (leadTimeHours !== undefined) {
    if (!Number.isFinite(leadTimeHours) || leadTimeHours < 0) return null;
    const earliest = new Date(Date.now() + leadTimeHours * 3600000);
    if (!Number.isFinite(earliest.getTime())) return null;
  }
  for (const key of productLists) {
    const list = body[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every(v => typeof v === "string" && v.trim()))) {
      return null;
    }
  }
  if (body.dietaryTags?.some(tag => !dietaryTags.includes(tag))) return null;
  if ((creating || variants !== undefined) && !validVariants(variants)) return null;

  const input = {};
  for (const key of [...productText, ...productNumbers, ...productLists, "isAvailable", "variants"]) {
    if (body[key] !== undefined) input[key] = body[key];
  }
  return Object.keys(input).length ? input : null;
}

function invalidProduct(res) {
  return res.status(400).json({
    success: false,
    message: "Check required product fields, unique variant IDs, rupee prices with up to two decimals, stock and image URLs.",
  });
}

exports.createProduct = async (req, res) => {
  const input = readProduct(req.body);
  if (!input) return invalidProduct(res);
  const product = await Product.create(input);

  res.status(201).json({
    success: true,
    message: "Product successfully created.",
    data: product,
  });
};

exports.updateProduct = async (req, res) => {
  const input = readProduct(req.body);
  if (!input) return invalidProduct(res);
  const product = await Product.findByIdAndUpdate(req.params.id, input, {
    new: true,
    runValidators: true,
  });

  if (!product) {
    return res.status(404).json({
      success: false,
      message: "Product not found.",
    });
  }

  res.status(200).json({
    success: true,
    message: "Product updated successfully.",
    data: product,
  });
};

exports.deleteProduct = async (req, res) => {
  const product = await Product.findByIdAndUpdate(
    req.params.id,
    { isAvailable: false },
    { new: true },
  );

  if (!product) {
    return res.status(404).json({
      success: false,
      message: "Product not found.",
    });
  }

  res.status(200).json({
    success: true,
    message: "Product marked as unavailable (soft-deleted).",
  });
};