const Product = require("../models/Product");
const productService = require("../services/productService");
const { textFields } = require("../serialization");
const { toPaise } = require("../money");

const { pagination, pageResult, literal } = require("../pagination");
const { timed } = require("../services/performance");

const categories = Product.schema.path("category").enumValues;
const dietaryTags = Product.schema.path("dietaryTags").getEmbeddedSchemaType().enumValues;

// Revalidate the ETag on every read so price, stock and visibility changes take effect.
const publicCache = "public, no-cache, must-revalidate";

function sendCatalog(res, payload) {
  // Never replay a request reference or client quota from a shared cache.
  res.removeHeader("X-Request-ID");
  res.removeHeader("RateLimit-Remaining");
  res.removeHeader("RateLimit-Reset");
  return res.set("Cache-Control", publicCache).status(200).json(payload);
}

async function listProducts(req, res, owner) {
  const page = pagination(req.query);
  const query = req.query;
  const { category, subcategory, badge, search } = query;
  for (const key of ["category", "subcategory", "badge", "search"]) {
    const value = query[key];
    if (value === undefined) continue;
    if (value.length > 120) return res.status(400).json({ success: false, message: "Filter values must be at most 120 characters." });
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
      return res.status(400).json({ success: false, message: `Specify one nonempty ${key} value.` });
    }
  }
  const filter = owner ? {} : { isAvailable: true };

  if (category) {
    filter.category = category.toLowerCase().trim();
    if (!categories.includes(filter.category)) {
      return res.status(400).json({ success: false, message: "Unknown product category." });
    }
  }
  if (subcategory) {
    // Keep the display case saved by the owner and match the complete label.
    filter.subcategory = { $regex: "^" + literal(subcategory) + "$", $options: "i" };
  }
  if (badge) {
    filter.badge = badge.trim();
  }
  if (search) {
    filter.title = { $regex: literal(search), $options: "i" };
  }

  const payload = await timed(owner ? "ownerCatalogDb" : "catalogDb", async () => {
    const fields = owner ? null : "title category subcategory badge description dietaryTags leadTimeHours isAvailable shelfLife variants";
    const products = await Product.find(filter, fields, {
      sort: { createdAt: -1, _id: -1 }, skip: page.skip, limit: page.limit,
    }).lean();
    // A short first or nonempty final page gives the exact count without another query.
    const total = products.length < page.limit && (products.length || !page.skip)
      ? page.skip + products.length : await Product.countDocuments(filter);
    return pageResult(page, products, total);
  });
  return owner ? res.set("Cache-Control", "no-store").json(payload) : sendCatalog(res, payload);
}

// Visibility is selected by the authenticated route, never by a query field.
exports.getProducts = (req, res) => listProducts(req, res, false);
exports.getOwnerProducts = (req, res) => listProducts(req, res, true);

exports.getOwnerProductById = async (req, res) => {
  const product = await Product.findById(req.params.id).lean();
  if (!product) return res.status(404).json({ success: false, message: "Product not found." });
  res.set("Cache-Control", "no-store").json({ success: true, data: product });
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
const variantFields = [...variantText, "price", "stock"];
const productFields = [...productText, ...productNumbers, ...productLists, "isAvailable"];
const patchFields = new Set([...productFields, "variants", "expectedUpdatedAt"]);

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
  if (cakeLevels !== undefined && (creating || cakeLevels !== null) &&
      (!Number.isInteger(cakeLevels) || cakeLevels < 1 || cakeLevels > 5)) return null;
  if (cocoaPercentage !== undefined && (creating || cocoaPercentage !== null) &&
      (!Number.isFinite(cocoaPercentage) || cocoaPercentage < 0 || cocoaPercentage > 100)) return null;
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
  for (const key of productFields) {
    if (body[key] !== undefined) input[key] = body[key];
  }
  // On edits, null clears only the two optional numeric attributes.
  for (const field of ["cakeLevels", "cocoaPercentage"]) {
    if (input[field] === null) {
      delete input[field];
      input.$unset ??= {};
      input.$unset[field] = 1;
    }
  }
  if (variants) {
    // Database subdocument IDs belong to the server, including on replacement.
    input.variants = variants.map(v => Object.fromEntries(
      variantFields.filter(key => v[key] !== undefined).map(key => [key, v[key]]),
    ));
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
  const input = readProduct(req.body, true);
  if (!input) return invalidProduct(res);
  const product = await Product.create(input);

  const collection = product.isAvailable ? "/api/products" : "/api/products/owner/catalog";
  res.location(`${collection}/${product._id}`).status(201).json({
    success: true,
    message: "Product successfully created.",
    data: product,
  });
};

exports.updateProduct = async (req, res) => {
  const input = readProduct(req.body);
  if (!input) return invalidProduct(res);
  // Reject an unsupported patch as a whole, including misspelled variant fields.
  if (req.method === "PATCH" && (
    Object.keys(req.body).some(key => !patchFields.has(key)) ||
    req.body.variants?.some(v => Object.keys(v).some(key => !variantFields.includes(key)))
  )) {
    return res.status(400).json({ success: false, message: "Unsupported product update field." });
  }
  const product = await productService.updateProduct(req.params.id, input, req.body.expectedUpdatedAt);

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
    { returnDocument: "after", runValidators: true },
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
    data: product,
  });
};
