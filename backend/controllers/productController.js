const Product = require("../models/Product");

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

exports.createProduct = async (req, res) => {
  const product = await Product.create(req.body);

  res.status(201).json({
    success: true,
    message: "Product successfully created.",
    data: product,
  });
};

exports.updateProduct = async (req, res) => {
  const product = await Product.findByIdAndUpdate(req.params.id, req.body, {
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
