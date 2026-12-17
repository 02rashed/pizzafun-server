import { Router } from "express";
import multer from "multer";
import { ok, fail } from "../lib/http.js";
import { authenticateJWT, requireVendor } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rateLimit.js";

// ImgBB keys stay inside Express only — never NEXT_PUBLIC_, never logged.
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter(req, file, cb) {
    if (!ALLOWED_TYPES.has(file.mimetype)) {
      const err = new Error("Only JPEG, PNG, WebP or GIF images are allowed");
      err.status = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

function hasValidMagic(buffer, mimetype) {
  if (!buffer || buffer.length < 12) return false;
  if (mimetype === "image/jpeg") return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mimetype === "image/png") {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mimetype === "image/gif") return buffer.toString("ascii", 0, 4) === "GIF8";
  if (mimetype === "image/webp") {
    return buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  }
  return false;
}

async function handleUpload(req, res, next) {
  try {
    const key = process.env.IMGBB_API_KEY;
    if (!key) return fail(res, 500, "Image upload is not configured on the server");

    const file = req.file;
    if (!file) return fail(res, 400, "No image file was provided");
    if (!hasValidMagic(file.buffer, file.mimetype)) {
      return fail(res, 400, "Uploaded file is not a valid image");
    }

    const form = new FormData();
    form.append("image", new Blob([file.buffer], { type: file.mimetype }), file.originalname || "image.jpg");

    const response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(key)}`, {
      method: "POST",
      body: form,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.success || !body?.data?.url) {
      return fail(res, 502, "Image hosting service rejected the upload");
    }
    return ok(res, {
      url: body.data.url,
      displayUrl: body.data.display_url || body.data.url,
      thumbUrl: body.data.thumb?.url || null,
      deleteUrl: body.data.delete_url || null,
    }, "Image uploaded");
  } catch (err) {
    return next(err);
  }
}

function uploadMiddleware(req, res, next) {
  const handler = upload.single("image");
  return handler(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return fail(res, 400, "Image must be 5MB or smaller");
      }
      return fail(res, err.status || 400, err.message || "Image upload failed");
    }
    return next();
  });
}

const router = Router();
const uploadLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, message: "Too many uploads, please try again later" });

// Profile image: used by the (not yet authenticated) signup form, so this is
// intentionally anonymous but validated + rate limited. The returned URL is
// only persisted as the user's image through Better Auth signup / profile API.
router.post("/api/uploads/profile-image", uploadLimiter, uploadMiddleware, handleUpload);

// Product images: authenticated vendors only.
router.post("/api/uploads/product-image", authenticateJWT, requireVendor, uploadLimiter, uploadMiddleware, handleUpload);
router.post("/api/uploads/image", authenticateJWT, requireVendor, uploadLimiter, uploadMiddleware, handleUpload);

export default router;
