const multer = require("multer");
const path = require("path");
const fs = require("fs");
const ApiError = require("../utils/ApiError");

let sharp = null;
try {
  sharp = require("sharp");
} catch {
  // sharp unavailable in minimal environments
}

// Ensure uploads directory exists
const uploadDir = process.env.UPLOAD_DIR || path.join(__dirname, "../../uploads");
console.log("[Upload] Files will be saved to:", uploadDir);
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Sub-directories for different upload types
const subDirs = ["menus", "logos", "avatars", "branches", "doorsteps", "support", "reviews"];
subDirs.forEach((dir) => {
  const fullPath = path.join(uploadDir, dir);
  if (!fs.existsSync(fullPath)) {
    fs.mkdirSync(fullPath, { recursive: true });
  }
});

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    // Default to "menus" — override in route via req.uploadDir
    const subDir = _req.uploadDir || "menus";
    cb(null, path.join(uploadDir, subDir));
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e6);
    const ext = path.extname(file.originalname);
    cb(null, `${uniqueSuffix}${ext}`);
  },
});

const fileFilter = (_req, file, cb) => {
  const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new ApiError(400, "Only JPEG, PNG, WebP, and GIF images are allowed"), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
});

// Multer instance for doorstep photos, restricted to 3 MB
const doorstepUpload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 3 * 1024 * 1024 }, // 3 MB max
});

const supportFileFilter = (_req, file, cb) => {
  const allowed = [
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/gif",
    "application/pdf",
  ];
  const isPdfExt = (file.originalname || "").toLowerCase().endsWith(".pdf");
  if (allowed.includes(file.mimetype) || isPdfExt) {
    cb(null, true);
  } else {
    cb(new ApiError(400, "Only JPEG, PNG, WebP, GIF images and PDF files are allowed"), false);
  }
};

// Multer instance for support chat attachments, restricted to 10 MB
const supportUpload = multer({
  storage,
  fileFilter: supportFileFilter,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
});

// Multer instance for PDF document uploads, restricted to 15 MB
const pdfStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const fullPath = path.join(uploadDir, "documents");
    if (!fs.existsSync(fullPath)) {
      fs.mkdirSync(fullPath, { recursive: true });
    }
    cb(null, fullPath);
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e6);
    const ext = path.extname(file.originalname);
    cb(null, `privacy-policy-${uniqueSuffix}${ext}`);
  },
});

const pdfFileFilter = (_req, file, cb) => {
  if (file.mimetype === "application/pdf" || file.originalname.endsWith(".pdf")) {
    cb(null, true);
  } else {
    cb(new ApiError(400, "Only PDF (.pdf) files are allowed"), false);
  }
};

const pdfUpload = multer({
  storage: pdfStorage,
  fileFilter: pdfFileFilter,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB max
});

function hasValidMagicBytes(filePath, { allowPdf = false, pdfOnly = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    if (bytesRead < 4) return false;

    const isPdf = bytesRead >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-";
    if (pdfOnly) return isPdf;

    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const isGif = buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
    const isWebp =
      bytesRead >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP";

    return isJpeg || isPng || isGif || isWebp || (allowPdf && isPdf);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function collectUploadedFiles(req) {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) {
    files.push(...req.files);
  } else if (req.files && typeof req.files === "object") {
    for (const list of Object.values(req.files)) {
      if (Array.isArray(list)) files.push(...list);
    }
  }
  return files;
}

function isCompressibleImage(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    if (bytesRead < 4) return false;
    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const isWebp =
      bytesRead >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP";
    return isJpeg || isPng || isWebp;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

async function compressUploadedImage(file) {
  if (!sharp || !file?.path || !isCompressibleImage(file.path)) return;
  const parsed = path.parse(file.path);
  const outName = parsed.ext.toLowerCase() === ".webp" ? `${parsed.name}-opt.webp` : `${parsed.name}.webp`;
  const outPath = path.join(parsed.dir, outName);
  try {
    await sharp(file.path)
      .rotate()
      .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(outPath);
    try {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    } catch {}
    file.path = outPath;
    file.filename = path.basename(outPath);
    file.mimetype = "image/webp";
    try {
      file.size = fs.statSync(outPath).size;
    } catch {}
  } catch {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {}
  }
}

function wrapMulterWithMagicBytes(instance, { allowPdf = false, pdfOnly = false } = {}) {
  for (const method of ["single", "array", "fields", "any"]) {
    const orig = instance[method].bind(instance);
    instance[method] = (...args) => {
      const mw = orig(...args);
      return (req, res, next) => {
        mw(req, res, async (err) => {
          if (err) return next(err);
          const files = collectUploadedFiles(req);
          for (const f of files) {
            const valid = hasValidMagicBytes(f.path, { allowPdf, pdfOnly });
            if (!valid) {
              for (const cleanup of files) {
                try {
                  if (cleanup?.path && fs.existsSync(cleanup.path)) fs.unlinkSync(cleanup.path);
                } catch {}
              }
              return next(
                new ApiError(
                  400,
                  pdfOnly
                    ? "Invalid PDF file content."
                    : "Uploaded file content does not match an allowed image or PDF format."
                )
              );
            }
          }
          if (!pdfOnly) {
            for (const f of files) {
              await compressUploadedImage(f);
            }
          }
          return next();
        });
      };
    };
  }
  return instance;
}

wrapMulterWithMagicBytes(upload);
wrapMulterWithMagicBytes(doorstepUpload);
wrapMulterWithMagicBytes(supportUpload, { allowPdf: true });
wrapMulterWithMagicBytes(pdfUpload, { allowPdf: true, pdfOnly: true });

upload.doorstepUpload = doorstepUpload;
upload.supportUpload = supportUpload;
upload.pdfUpload = pdfUpload;

module.exports = upload;
