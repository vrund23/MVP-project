const Product = require("../models/Product");
const { textFields } = require("../serialization");

const publicCache = "public, max-age=300, stale-while-revalidate=60";

exports.getProducts = async (req, res) => {
  const { category, subcategory, badge, search } = req.query;
  if (Array.isArray(category)) {
    return res.status(400).json({ success: false, message: "Specify one category at a time." });
  }
  const filter = { isAvailable: true };

  if (category) {
    filter.category = category.toLowerCase().trim();
  }
  if (subcategory) {
    filter.subcategory = subcategory.toLowerCase().trim();
  }
  if (badge) {
    filter.badge = badge.trim();
  }
  if (search) {
    filter.title = { $regex: search.trim(), $options: "i" };
  }

  const products = await Product.find(filter).select('title category subcategory badge description dietaryTags leadTimeHours isAvailable shelfLife variants').sort({ createdAt: -1 }).lean();

  res.set("Cache-Control", publicCache).status(200).json({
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

  res.set("Cache-Control", publicCache).status(200).json({
    success: true,
    data: product,
  });
};

const productText = ["title", "category", "subcategory", "badge", "description",
  "packagingType", "storageInstructions", "shelfLife"];
const productNumbers = ["leadTimeHours", "cocoaPercentage", "cakeLevels"];
const productLists = ["dietaryTags", "itemsIncluded"];
const variantText = ["variantId", "subtype", "label", "weight", "servings", "imageUrl"];

// Accept partial edits without letting Mongoose coerce strings into flags, lists or numbers.
function readProduct(body) {
  const { variants, isAvailable } = body;
  if (!textFields(body, productText)) return null;
  if (isAvailable !== undefined && typeof isAvailable !== "boolean") return null;
  for (const key of productNumbers) {
    if (body[key] !== undefined && !Number.isFinite(body[key])) return null;
  }
  for (const key of productLists) {
    const list = body[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every(v => typeof v === "string"))) {
      return null;
    }
  }
  if (variants !== undefined) {
    if (!Array.isArray(variants) || !variants.length) return null;
    for (const v of variants) {
      if (!textFields(v, variantText) || !Number.isFinite(v.price)) return null;
      if (v.stock !== undefined && !Number.isSafeInteger(v.stock)) return null;
      if (/^data:/i.test(v.imageUrl?.trim())) return null;
    }
  }

  const input = {};
  for (const key of [...productText, ...productNumbers, ...productLists, "isAvailable", "variants"]) {
    if (body[key] !== undefined) input[key] = body[key];
  }
  return Object.keys(input).length ? input : null;
}

function invalidProduct(res) {
  return res.status(400).json({
    success: false,
    message: "Check the product fields. Use numbers for prices and stock, and a URL for images.",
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