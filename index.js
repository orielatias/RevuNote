const express = require("express");
const multer = require("multer");
const fs = require("fs").promises;
const axios = require("axios");
const sharp = require("sharp");
const Tesseract = require("tesseract.js");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();

/* ================= CONFIG ================= */

const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/* ================= SUPABASE ================= */

/**
 * supabaseAuth: uses ANON KEY, only for verifying JWTs from the browser.
 * supabaseAdmin: uses SERVICE ROLE KEY, for DB/admin things (not used yet, but ready).
 */
const supabaseAuth = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

/* ================= AUTH MIDDLEWARE ================= */

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  const token = authHeader.replace("Bearer ", "");

  const { data, error } = await supabaseAuth.auth.getUser(token);

  if (error || !data?.user) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  req.user = data.user;
  next();
}

/* ================= MULTER ================= */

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
    cb(new Error("Invalid file type. Only images and PDFs allowed."));
  },
});

/* ================= HELPERS ================= */

async function cleanupFiles(...pathsToDelete) {
  for (const p of pathsToDelete) {
    if (!p) continue;
    try {
      await fs.unlink(p);
    } catch {
      // ignore cleanup errors
    }
  }
}

function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function escapeHtml(text) {
  const map = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  };
  return String(text).replace(/[&<>"']/g, (m) => map[m]);
}


/* ================= UPLOAD PIPELINE ================= */

app.post(
  "/upload",
  requireAuth,
  upload.single("file"),
  async (req, res) => {
    let originalPath, processedPath;

    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      originalPath = req.file.path;
      processedPath = `${originalPath}-processed.png`;

      // Preprocess for OCR
      await sharp(originalPath)
        .grayscale()
        .threshold(160)
        .normalize()
        .toFile(processedPath);

      // OCR
      const result = await Tesseract.recognize(processedPath, "eng+heb", {
        textord_heavy_nr: 1,
        preserve_interword_spaces: 1,
      });

      const text = result.data.text;
      const confidence = Math.round(result.data.confidence || 0);

      // Send to n8n webhook
      await axios.post(
        process.env.N8N_WEBHOOK_URL,
        {
          text,
          confidence,
          filename: req.file.originalname,
          userId: req.user.id,
          userEmail: req.user.email,
          mimeType: req.file.mimetype,
          wordCount: text.split(/\s+/).filter(Boolean).length,
        },
        { timeout: 30000 }
      );

      // Safe data for HTML
      const safeFilename = escapeHtml(req.file.originalname);
      const safeFilesize = formatFileSize(req.file.size);

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>RevuNote – Upload Received</title>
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
      font-size: 13px;
      font-weight: 500;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      margin-bottom: 24px;
    }
    .status.ok {
      color: #2c5f2d;
    }
    .status.warning {
      color: #8b6914;
    }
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
    <div class="status ${confidence < 70 ? "warning" : "ok"}">
      ${confidence < 70 ? "Upload Received — Low OCR Confidence" : "Upload Received"}
    </div>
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
        <div class="confidence-fill ${confidence < 60 ? "low" : confidence < 80 ? "medium" : ""}" style="width: 0%"></div>
      </div>
    </div>
    ${
      confidence < 70
        ? `
    <div class="warning-box">
      <strong>Low OCR Confidence Detected</strong><br>
      The text extraction confidence is ${confidence}%. This may indicate handwriting, poor image quality, or mixed languages. Please review the results carefully.
    </div>
    `
        : ""
    }
    <div class="footer">
      <div class="footer-text">
        You'll receive an email once processing is finished.
      </div>
      <a href="/uploadpage" class="btn">Upload Another Document</a>
    </div>
  </div>
  <script>
    setTimeout(() => {
      document.querySelector('.confidence-fill').style.width = '${confidence}%';
    }, 100);
  </script>
</body>
</html>`);
    } catch (err) {
      console.error("Upload error:", err);
      res.status(500).json({
        error: "Upload failed",
        message: err.message,
      });
    } finally {
      await cleanupFiles(originalPath, processedPath);
    }
  }
);

/* ================= AUTH PAGE ================= */

app.get("/auth", (req, res) => {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  const baseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;

  if (!supabaseUrl || !supabaseAnonKey) {
    return res.status(500).send("Server configuration error");
  }

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Sign in to RevuNote</title>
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
    .container {
      background: white;
      max-width: 480px;
      width: 100%;
      padding: 48px;
      border-radius: 2px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.05), 0 20px 60px rgba(0,0,0,0.08);
      border-top: 3px solid #2c2416;
      text-align: center;
    }
    .logo {
      font-size: 24px;
      font-weight: 300;
      color: #2c2416;
      margin-bottom: 8px;
      letter-spacing: -0.5px;
    }
    .tagline {
      font-size: 13px;
      color: #6b5d4f;
      text-transform: uppercase;
      letter-spacing: 1px;
      margin-bottom: 40px;
      font-weight: 500;
    }
    h1 {
      color: #2c2416;
      font-size: 28px;
      font-weight: 300;
      margin-bottom: 12px;
      letter-spacing: -0.5px;
    }
    p {
      color: #6b5d4f;
      font-size: 15px;
      line-height: 1.6;
      margin-bottom: 32px;
    }
    .google-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 14px;
      padding: 16px 40px;
      font-size: 14px;
      font-weight: 500;
      background: white;
      color: #2c2416;
      border: 1px solid #d1c7b8;
      border-radius: 2px;
      cursor: pointer;
      transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
      letter-spacing: 0.3px;
      width: 100%;
      max-width: 360px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
    }
    .google-btn:hover:not(:disabled) {
      background: #fafaf8;
      border-color: #2c2416;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(44, 36, 22, 0.1);
    }
    .google-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .google-icon {
      width: 18px;
      height: 18px;
      flex-shrink: 0;
    }
    .error {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      padding: 12px;
      border-radius: 2px;
      margin-bottom: 20px;
      font-size: 14px;
      display: none;
    }
    @media (max-width: 640px) {
      .container { padding: 32px 24px; }
      h1 { font-size: 24px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">RevuNote</div>
    <div class="tagline">Document Intelligence</div>
    <h1>Welcome back</h1>
    <p>Sign in with Google to access your notes and documents</p>
    <div id="error-message" class="error"></div>
    <button id="google-login" class="google-btn">
      <svg class="google-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
      </svg>
      <span id="btn-text">Continue with Google</span>
    </button>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script>
    const { createClient } = supabase;
    const supabaseClient = createClient(
      "${supabaseUrl}",
      "${supabaseAnonKey}",
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          storage: window.localStorage
        }
      }
    );
    const errorDiv = document.getElementById("error-message");
    const loginBtn = document.getElementById("google-login");
    const btnText = document.getElementById("btn-text");

    function showError(message) {
      errorDiv.textContent = message;
      errorDiv.style.display = "block";
    }

    function hideError() {
      errorDiv.style.display = "none";
    }

    loginBtn.onclick = async () => {
      hideError();
      loginBtn.disabled = true;
      btnText.textContent = "Signing in...";

      try {
        const { error } = await supabaseClient.auth.signInWithOAuth({
          provider: "google",
          options: {
            redirectTo: "${baseUrl}/uploadpage",
            queryParams: {
              access_type: "offline",
              prompt: "consent"
            }
          }
        });

        if (error) throw error;
      } catch (error) {
        console.error("Login error:", error);
        showError(error.message || "Failed to sign in. Please try again.");
        loginBtn.disabled = false;
        btnText.textContent = "Continue with Google";
      }
    };

    supabaseClient.auth.getSession().then(({ data: { session } }) => {
      if (session) {
        window.location.href = "${baseUrl}/uploadpage";
      }
    });

    supabaseClient.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_IN" && session) {
        window.location.href = "${baseUrl}/uploadpage";
      }
    });
  </script>
</body>
</html>`);
});

/* ================= UPLOAD PAGE (PLACEHOLDER) ================= */

app.get("/uploadpage", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Upload - RevuNote</title>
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
    .container {
      background: white;
      max-width: 600px;
      width: 100%;
      padding: 48px;
      border-radius: 2px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.05), 0 20px 60px rgba(0,0,0,0.08);
      border-top: 3px solid #2c2416;
      text-align: center;
    }
    h1 {
      color: #2c2416;
      font-size: 28px;
      font-weight: 300;
      margin-bottom: 32px;
      letter-spacing: -0.5px;
    }
    .upload-area {
      border: 2px dashed #d1c7b8;
      border-radius: 2px;
      padding: 60px 20px;
      margin-bottom: 20px;
      cursor: pointer;
      transition: all 0.3s ease;
    }
    .upload-area:hover {
      border-color: #2c2416;
      background: #fafaf8;
    }
    .upload-area.dragover {
      border-color: #2c2416;
      background: #fafaf8;
    }
    input[type="file"] { display: none; }
    .upload-text {
      color: #6b5d4f;
      font-size: 15px;
      margin-bottom: 12px;
    }
    .upload-hint {
      color: #a89680;
      font-size: 13px;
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
      cursor: pointer;
      transition: all 0.3s ease;
    }
    .btn:hover {
      background: #3d3222;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(44, 36, 22, 0.15);
    }
    .error {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      padding: 12px;
      border-radius: 2px;
      margin-top: 20px;
      font-size: 14px;
      display: none;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Upload Your Document</h1>
    <div class="upload-area" id="upload-area">
      <div class="upload-text">Drop your file here or click to browse</div>
      <div class="upload-hint">Supported: JPG, PNG, PDF (Max 10MB)</div>
      <input type="file" id="file-input" accept="image/*,application/pdf" />
    </div>
    <button class="btn" id="upload-btn" style="display: none;">Upload Document</button>
    <div id="error-message" class="error"></div>
    <div style="margin-top: 32px; padding-top: 24px; border-top: 1px solid #e8e3da;">
      <a id="signout-link" href="#" style="color: #6b5d4f; font-size: 14px; text-decoration: none;">
        Sign Out
      </a>
    </div>
  </div>

  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script>
    const { createClient } = supabase;
    const supabaseClient = createClient(
      "${process.env.SUPABASE_URL}",
      "${process.env.SUPABASE_ANON_KEY}",
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          storage: window.localStorage
        }
      }
    );
    // Debug: see what session we have on /uploadpage
    supabaseClient.auth.getSession().then(({ data, error }) => {
      console.log("DEBUG /uploadpage session:", data, "error:", error);
    });

    // ---- Sign Out Handler ----
    const signOutLink = document.getElementById('signout-link');

    if (signOutLink) {
      signOutLink.onclick = async (e) => {
        e.preventDefault();
        try {
          await supabaseClient.auth.signOut();
        } catch (err) {
          console.error('Sign out error:', err);
        }
        // Always send user back to auth page
        window.location.href = '/auth';
      };
    }

    const uploadArea = document.getElementById("upload-area");
    const fileInput = document.getElementById("file-input");
    const uploadBtn = document.getElementById("upload-btn");
    const errorDiv = document.getElementById("error-message");
    let selectedFile = null;

    // Check authentication
    // supabaseClient.auth.getSession().then(({ data: { session } }) => {
    //   if (!session) {
    //     window.location.href = "/auth";
    //   }
    // });

    // Check authentication (debug version)
    (async () => {
      const { data, error } = await supabaseClient.auth.getSession();
      console.log("INITIAL SESSION ON /uploadpage:", data, "ERROR:", error);

      // For now, DON'T auto-redirect – just show a message if not logged in.
      if (!data?.session) {
        const errorDiv = document.getElementById("error-message");
        if (errorDiv) {
          errorDiv.textContent = "No active session detected. If you just logged in, try refreshing this page.";
          errorDiv.style.display = "block";
        }
      }
    })();

    uploadArea.onclick = () => fileInput.click();

    fileInput.onchange = (e) => {
      selectedFile = e.target.files[0];
      if (selectedFile) {
        uploadArea.innerHTML = \`
          <div class="upload-text">✓ \${selectedFile.name}</div>
          <div class="upload-hint">\${(selectedFile.size / 1024 / 1024).toFixed(2)} MB</div>
        \`;
        uploadBtn.style.display = "inline-block";
      }
    };

    uploadBtn.onclick = async () => {
      if (!selectedFile) return;

      errorDiv.style.display = "none";
      uploadBtn.disabled = true;
      uploadBtn.textContent = "Uploading...";

      try {
        const { data: { session } } = await supabaseClient.auth.getSession();
        if (!session) {
          throw new Error("Not authenticated");
        }

        const formData = new FormData();
        formData.append("file", selectedFile);

        const response = await fetch("/upload", {
          method: "POST",
          headers: {
            Authorization: \`Bearer \${session.access_token}\`,
          },
          body: formData,
        });

        if (!response.ok) {
          const error = await response.json();
          throw new Error(error.error || "Upload failed");
        }

        // Success - response is HTML page
        const html = await response.text();
        document.open();
        document.write(html);
        document.close();
      } catch (error) {
        console.error("Upload error:", error);
        errorDiv.textContent = error.message;
        errorDiv.style.display = "block";
        uploadBtn.disabled = false;
        uploadBtn.textContent = "Upload Document";
      }
    };

    // Drag and drop
    uploadArea.ondragover = (e) => {
      e.preventDefault();
      uploadArea.classList.add("dragover");
    };

    uploadArea.ondragleave = () => {
      uploadArea.classList.remove("dragover");
    };

    uploadArea.ondrop = (e) => {
      e.preventDefault();
      uploadArea.classList.remove("dragover");
      const file = e.dataTransfer.files[0];
      if (file) {
        selectedFile = file;
        fileInput.files = e.dataTransfer.files;
        uploadArea.innerHTML = \`
          <div class="upload-text">✓ \${file.name}</div>
          <div class="upload-hint">\${(file.size / 1024 / 1024).toFixed(2)} MB</div>
        \`;
        uploadBtn.style.display = "inline-block";
      }
    };
  </script>
</body>
</html>`);
});

/* ================= HEALTH ================= */

app.get("/health", (req, res) => res.json({ status: "ok" }));

app.get("/", (req, res) => res.redirect("/auth"));

/* ================= ERROR HANDLING ================= */

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: `File too large. Maximum size is ${
          MAX_FILE_SIZE / 1024 / 1024
        }MB`,
      });
    }
    return res.status(400).json({ error: err.message });
  }

  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
});

app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

/* ================= START ================= */

// Ensure uploads directory exists
fs.mkdir(path.join(__dirname, "uploads"), { recursive: true }).catch(() => {});

const server = app.listen(PORT, () => {
  console.log(`RevuNote backend running on port ${PORT}`);
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("SIGTERM received, shutting down gracefully...");
  server.close(() => {
    console.log("Server closed");
    process.exit(0);
  });
});
