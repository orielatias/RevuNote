const express = require("express");
const multer = require("multer");
const fs = require("fs").promises;
const axios = require("axios");
const sharp = require("sharp");
const Tesseract = require("tesseract.js");
const path = require("path");

const app = express();

// -------- Configuration --------
const PORT = process.env.PORT || 3000;
const N8N_WEBHOOK =
  process.env.N8N_WEBHOOK_URL ||
  "https://revunote-n8n.onrender.com/webhook/revunote-intake";
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

// -------- Multer setup with validation --------
const upload = multer({
  dest: "uploads/",
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|gif|pdf|bmp|tiff/;
    const extname = allowedTypes.test(
      path.extname(file.originalname).toLowerCase()
    );
    const mimetype = allowedTypes.test(file.mimetype);

    if (mimetype && extname) return cb(null, true);
    cb(new Error("Invalid file type"));
  },
});

// -------- Cleanup helper --------
async function cleanupFiles(...pathsToDelete) {
  for (const p of pathsToDelete) {
    if (!p) continue;
    try {
      await fs.unlink(p);
    } catch (err) {
      console.error(`Failed to delete ${p}:`, err.message);
    }
  }
}

// -------- Upload → OCR → n8n --------
app.post("/upload", upload.single("file"), async (req, res) => {
  let filePath;
  let processedPath;

  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    filePath = req.file.path;
    processedPath = `${filePath}-processed.png`;

    // --- Preprocess image for OCR ---
    await sharp(filePath)
      .grayscale()
      .threshold(160)
      .normalize()
      .toFile(processedPath);

    // --- OCR ---
    const result = await Tesseract.recognize(
      processedPath,
      "eng+heb",
      {
        textord_heavy_nr: 1,
        preserve_interword_spaces: 1,
      }
    );

    const text = result.data.text;
    const confidence = result.data.confidence;

    // --- Send OCR output to n8n ---
    await axios.post(
      N8N_WEBHOOK,
      {
        text,
        confidence,
        filename: req.file.originalname,
        mimetype: req.file.mimetype,
        wordCount: text.split(/\s+/).length,
      },
      { timeout: 30000 }
    );

    res.json({
      status: "success",
      confidence,
      preview: text.slice(0, 200),
    });
  } catch (err) {
    console.error("Upload pipeline error:", err.message);
    res.status(500).json({
      error: "Upload → OCR pipeline failed",
      message: err.message,
    });
  } finally {
    await cleanupFiles(filePath, processedPath);
  }
});

// -------- Health check --------
app.get("/", (req, res) => {
  res.json({
    status: "healthy",
    service: "RevuNote backend",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// -------- Error handling middleware --------
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res
        .status(400)
        .json({ error: `Max file size ${MAX_FILE_SIZE / 1024 / 1024}MB` });
    }
    return res.status(400).json({ error: err.message });
  }

  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
});

// -------- 404 handler --------
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// -------- Start server --------
const server = app.listen(PORT, () => {
  console.log(`RevuNote backend running on port ${PORT}`);
});

// -------- Graceful shutdown --------
process.on("SIGTERM", () => {
  console.log("SIGTERM received, shutting down...");
  server.close(() => process.exit(0));
});

// -------- Ensure uploads directory --------
fs.mkdir(path.join(__dirname, "uploads"), { recursive: true }).catch(() => {});
