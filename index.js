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
  "https://revunote-n8n.onrender.com/webhook-test/revunote-intake";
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

// -------- Helper: Escape HTML --------
function escapeHtml(text) {
  const map = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  };
  return String(text).replace(/[&<>"']/g, m => map[m]);
}

// -------- Helper: Format file size --------
function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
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
    const confidence = Math.round(result.data.confidence);

    // --- Send OCR output to n8n ---
    await axios.post(
      N8N_WEBHOOK,
      {
        text,
        confidence,
        filename: req.file.originalname,
        mimetype: req.file.mimetype,
        wordCount: text.split(/\s+/).filter(w => w.length > 0).length,
      },
      { timeout: 30000 }
    );

    // --- Prepare safe data for HTML ---
    const safeFilename = escapeHtml(req.file.originalname);
    const safeFilesize = formatFileSize(req.file.size);

    // --- Return success page ---
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>RevuNote – Upload Received</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: linear-gradient(180deg, #f5f1e8 0%, #e8dcc8 100%);
      min-height: 100vh;
      padding: 40px 20px;
      display: flex;
      justify-content: center;
      align-items: center;
    }

    .card {
      background: white;
      max-width: 760px;
      width: 100%;
      padding: 48px;
      border-radius: 2px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.05), 0 20px 60px rgba(0,0,0,0.08);
      border-top: 3px solid #2c2416;
    }

    .status {
      display: flex;
      align-items: center;
      gap: 10px;
      color: #2c5f2d;
      font-size: 13px;
      font-weight: 500;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      margin-bottom: 24px;
    }

    .status.warning { color: #8b6914; }

    h1 {
      color: #2c2416;
      font-size: 32px;
      font-weight: 300;
      margin-bottom: 12px;
      letter-spacing: -0.5px;
    }

    .subtitle {
      color: #6b5d4f;
      font-size: 15px;
      margin-bottom: 32px;
    }

    .meta {
      background: #fafaf8;
      border: 1px solid #e8e3da;
      padding: 24px;
      margin-bottom: 32px;
      font-size: 14px;
    }

    .meta-row {
      display: flex;
      justify-content: space-between;
      padding: 10px 0;
      border-bottom: 1px solid #f0ebe2;
    }

    .meta-row:last-child { border-bottom: none; }

    .meta-label {
      color: #6b5d4f;
      font-size: 13px;
      font-weight: 500;
      letter-spacing: 0.3px;
    }

    .meta-value {
      font-family: 'SF Mono', 'Monaco', 'Consolas', monospace;
      font-size: 13px;
      color: #2c2416;
    }

    .confidence-bar {
      height: 4px;
      background: #e8e3da;
      margin-top: 12px;
      overflow: hidden;
    }

    .confidence-fill {
      height: 100%;
      background: #2c5f2d;
      transition: width 0.8s ease;
    }

    .confidence-fill.low { background: #9f1239; }
    .confidence-fill.medium { background: #8b6914; }

    .warning-box {
      background: #fef8ed;
      border-left: 3px solid #8b6914;
      padding: 20px;
      margin-bottom: 32px;
      color: #5d4a1f;
      font-size: 14px;
      line-height: 1.6;
    }

    .warning-box strong {
      display: block;
      margin-bottom: 8px;
      font-size: 13px;
      letter-spacing: 0.3px;
      text-transform: uppercase;
    }

    .footer {
      border-top: 1px solid #e8e3da;
      padding-top: 28px;
      margin-top: 32px;
      text-align: center;
    }

    .footer-text {
      font-size: 14px;
      color: #6b5d4f;
      margin-bottom: 20px;
    }

    .btn {
      display: inline-block;
      padding: 14px 32px;
      background: #2c2416;
      color: white;
      text-decoration: none;
      font-size: 13px;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      border: 1px solid #2c2416;
      border-radius: 2px;
      transition: all 0.3s ease;
    }

    .btn:hover {
      background: #3d3222;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(44, 36, 22, 0.15);
    }

    @media (max-width: 640px) {
      body { padding: 20px 12px; }
      .card { padding: 32px 24px; }
      h1 { font-size: 26px; }
    }
  </style>
</head>

<body>
  <div class="card">
    <div class="status" id="status">✓ Upload Received</div>

    <h1>Your document is being processed</h1>
    <p class="subtitle">
      We're extracting and organizing your notes. You'll be notified when processing is complete.
    </p>

    <div class="meta">
      <div class="meta-row">
        <span class="meta-label">Document</span>
        <span class="meta-value">${safeFilename}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">File Size</span>
        <span class="meta-value">${safeFilesize}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">OCR Confidence</span>
        <span class="meta-value">${confidence}%</span>
      </div>

      <div class="confidence-bar">
        <div id="confidence-bar" class="confidence-fill ${confidence < 60 ? 'low' : confidence < 80 ? 'medium' : ''}"></div>
      </div>
    </div>

    ${confidence < 70 ? `<div class="warning-box">
      <strong>Low OCR Confidence Detected</strong>
      The text extraction confidence is ${confidence}%. This may indicate handwriting, poor image quality, or mixed languages. Please review the results carefully.
    </div>` : ''}

    <div class="footer">
      <div class="footer-text">
        You'll receive an email once processing is finished.
      </div>
      <a href="https://www.revunotetyh.space/uploadpage" class="btn">Upload Another Document</a>
    </div>
  </div>

  <script>
  const confidence = Number.isFinite(result.data.confidence)
    ? Math.round(result.data.confidence)
    : 0;
    const bar = document.getElementById("confidence-bar");

    // Animate confidence bar
    setTimeout(() => {
      bar.style.width = confidence + "%";
    }, 100);

    // Update status if low confidence
    if (confidence < 70) {
      document.getElementById("status").classList.add("warning");
      document.getElementById("status").innerHTML = "⚠ Upload Received — Low OCR Confidence";
    }
  </script>
</body>
</html>`);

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
