const express = require("express");
const multer = require("multer");
const cors = require("cors");
const fs = require("fs").promises;
const axios = require("axios");
const sharp = require("sharp");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const FormData = require('form-data');
const path = require('path');

const app = express();

app.use(cors({
  origin: [
    'https://www.revunotetyh.space',
    'https://revunotetyh.space',
    'http://localhost:3000'  // for local testing
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Add these middleware lines:
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/* ================= CONFIG ================= */

const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/* ================= SUPABASE ================= */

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

// Serve static files
app.use('/images', express.static(path.join(__dirname, 'public/images')));

/* ================= TOKEN BROKER ENDPOINT ================= */

app.post("/api/get-google-token", async (req, res) => {
  try {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({ error: "userId is required" });
    }

    // Get user's tokens from Supabase
    const { data: user, error: fetchError } = await supabaseAdmin
      .from("user_connections")
      .select("google_refresh_token, google_access_token, google_token_expires_at")
      .eq("user_id", userId)
      .single();

    if (fetchError || !user || !user.google_refresh_token) {
      return res.status(404).json({ 
        error: "No Google credentials found for user" 
      });
    }

    // Check if access token is still valid
    if (user.google_access_token && user.google_token_expires_at) {
      const expiresAt = new Date(user.google_token_expires_at);
      const now = new Date();
      const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60000);

      // If token expires in more than 5 minutes, return it
      if (expiresAt > fiveMinutesFromNow) {
        return res.json({ access_token: user.google_access_token });
      }
    }

    // Refresh the token
    const tokenResponse = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        refresh_token: user.google_refresh_token,
        grant_type: "refresh_token",
      }),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }
    );

    if (tokenResponse.status !== 200) {
      console.error("Token refresh failed:", tokenResponse.data);
      return res.status(500).json({ 
        error: "Failed to refresh token" 
      });
    }

    const tokens = tokenResponse.data;

    // Calculate expiration time (typically 3600 seconds = 1 hour)
    const expiresAt = new Date(Date.now() + (tokens.expires_in || 3600) * 1000);

    // Update token in database
    await supabaseAdmin
      .from("user_connections")
      .update({
        google_access_token: tokens.access_token,
        google_token_expires_at: expiresAt.toISOString(),
      })
      .eq("user_id", userId);

    console.log("Token refreshed successfully for user:", userId);

    return res.json({ access_token: tokens.access_token });

  } catch (error) {
    console.error("Error in get-google-token:", error);
    return res.status(500).json({ 
      error: "Internal server error",
      message: error.message 
    });
  }
});

/* ================= STORE GOOGLE TOKENS ================= */

app.post("/api/store-google-tokens", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    
    // Get tokens from request body
    const { providerToken, providerRefreshToken } = req.body;
    
    if (!providerRefreshToken) {
      console.warn("No refresh token provided for user:", userId);
      return res.status(400).json({ 
        error: "No refresh token available. User may need to re-authenticate." 
      });
    }

    // Calculate expiration
    const expiresAt = new Date(Date.now() + 3600 * 1000);

    // Store in database
    const { error: updateError } = await supabaseAdmin
      .from("user_connections")
      .upsert({
        user_id: userId,
        email: req.user.email,
        provider: "google",
        google_access_token: providerToken,
        google_refresh_token: providerRefreshToken,
        google_token_expires_at: expiresAt.toISOString()},
        {
          onConflict: 'user_id,provider'
        }
      );

    if (updateError) {
      console.error("Failed to store tokens:", updateError);
      return res.status(500).json({ error: "Failed to store tokens" });
    }

    console.log("Google tokens stored for user:", userId);
    return res.json({ success: true });

  } catch (error) {
    console.error("Error storing tokens:", error);
    return res.status(500).json({ error: error.message });
  }
});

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

/* ================= GOOGLE DRIVE PROXY ENDPOINTS ================= */

// List folders
app.post("/api/drive/list-folders", async (req, res) => {
  try {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({ error: "userId is required" });
    }

    // Get user's token
    const { data: user } = await supabaseAdmin
      .from("user_connections")
      .select("google_access_token, google_refresh_token, google_token_expires_at")
      .eq("user_id", userId)
      .single();

    if (!user?.google_refresh_token) {
      return res.status(404).json({ error: "No Google credentials found" });
    }

    // Check if token is still valid, refresh if needed
    let accessToken = user.google_access_token;
    
    if (user.google_token_expires_at) {
      const expiresAt = new Date(user.google_token_expires_at);
      const now = new Date();
      const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60000);

      if (expiresAt <= fiveMinutesFromNow) {
        // Refresh the token
        const tokenResponse = await axios.post(
          "https://oauth2.googleapis.com/token",
          new URLSearchParams({
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            refresh_token: user.google_refresh_token,
            grant_type: "refresh_token",
          }),
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          }
        );

        accessToken = tokenResponse.data.access_token;

        // Update token in database
        const expiresAt = new Date(Date.now() + (tokenResponse.data.expires_in || 3600) * 1000);
        await supabaseAdmin
          .from("user_connections")
          .update({
            google_access_token: accessToken,
            google_token_expires_at: expiresAt.toISOString(),
          })
          .eq("user_id", userId);
      }
    }

// Fetch ALL folders with pagination
    let allFolders = [];
    let pageToken = null;

    do {
      const params = {
        q: "mimeType='application/vnd.google-apps.folder' and trashed=false and 'me' in owners",
        fields: "files(id,name),nextPageToken",
        pageSize: 100 // Max per page
      };

      if (pageToken) {
        params.pageToken = pageToken;
      }

      const response = await axios.get(
        "https://www.googleapis.com/drive/v3/files",
        {
          params,
          headers: {
            Authorization: `Bearer ${accessToken}`
          }
        }
      );

      if (response.data.files) {
        allFolders = allFolders.concat(response.data.files);
      }

      pageToken = response.data.nextPageToken;

    } while (pageToken);

    return res.json({ files: allFolders });

  } catch (error) {
    console.error("Error listing folders:", error.response?.data || error.message);
    return res.status(500).json({ 
      error: "Failed to list folders",
      message: error.response?.data?.error?.message || error.message 
    });
  }
});

// Create folder
app.post("/api/drive/create-folder", async (req, res) => {
  try {
    const { userId, folderName } = req.body;

    if (!userId || !folderName) {
      return res.status(400).json({ error: "userId and folderName are required" });
    }

    // Get user's token (same refresh logic as above)
    const { data: user } = await supabaseAdmin
      .from("user_connections")
      .select("google_access_token, google_refresh_token, google_token_expires_at")
      .eq("user_id", userId)
      .single();

    if (!user?.google_refresh_token) {
      return res.status(404).json({ error: "No Google credentials found" });
    }

    let accessToken = user.google_access_token;
    
    // Check/refresh token (same logic as list-folders)
    if (user.google_token_expires_at) {
      const expiresAt = new Date(user.google_token_expires_at);
      const now = new Date();
      const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60000);

      if (expiresAt <= fiveMinutesFromNow) {
        const tokenResponse = await axios.post(
          "https://oauth2.googleapis.com/token",
          new URLSearchParams({
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            refresh_token: user.google_refresh_token,
            grant_type: "refresh_token",
          }),
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          }
        );

        accessToken = tokenResponse.data.access_token;

        const expiresAt = new Date(Date.now() + (tokenResponse.data.expires_in || 3600) * 1000);
        await supabaseAdmin
          .from("user_connections")
          .update({
            google_access_token: accessToken,
            google_token_expires_at: expiresAt.toISOString(),
          })
          .eq("user_id", userId);
      }
    }

    // Create folder
    const response = await axios.post(
      "https://www.googleapis.com/drive/v3/files",
      {
        name: folderName,
        mimeType: "application/vnd.google-apps.folder"
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        }
      }
    );

    return res.json(response.data);

  } catch (error) {
    console.error("Error creating folder:", error.response?.data || error.message);
    return res.status(500).json({ 
      error: "Failed to create folder",
      message: error.response?.data?.error?.message || error.message 
    });
  }
});

// Create file from text
app.post("/api/drive/create-file", async (req, res) => {
  try {
    const { userId, fileName, fileContent, folderId } = req.body;

    if (!userId || !fileName || !fileContent) {
      return res.status(400).json({ error: "userId, fileName, and fileContent are required" });
    }

    // Get token (same logic)
    const { data: user } = await supabaseAdmin
      .from("user_connections")
      .select("google_access_token, google_refresh_token, google_token_expires_at")
      .eq("user_id", userId)
      .single();

    if (!user?.google_refresh_token) {
      return res.status(404).json({ error: "No Google credentials found" });
    }

    let accessToken = user.google_access_token;
    
    // Refresh if needed (same logic)
    if (user.google_token_expires_at) {
      const expiresAt = new Date(user.google_token_expires_at);
      const now = new Date();
      const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60000);

      if (expiresAt <= fiveMinutesFromNow) {
        const tokenResponse = await axios.post(
          "https://oauth2.googleapis.com/token",
          new URLSearchParams({
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            refresh_token: user.google_refresh_token,
            grant_type: "refresh_token",
          }),
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          }
        );

        accessToken = tokenResponse.data.access_token;

        const expiresAt = new Date(Date.now() + (tokenResponse.data.expires_in || 3600) * 1000);
        await supabaseAdmin
          .from("user_connections")
          .update({
            google_access_token: accessToken,
            google_token_expires_at: expiresAt.toISOString(),
          })
          .eq("user_id", userId);
      }
    }

    // Create multipart upload
    const boundary = "foo_bar_baz";
    const metadata = {
      name: fileName,
      ...(folderId && { parents: [folderId] })
    };

    const multipartBody = 
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: text/plain\r\n\r\n` +
      `${fileContent}\r\n` +
      `--${boundary}--`;

    const response = await axios.post(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
      multipartBody,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": `multipart/related; boundary=${boundary}`
        }
      }
    );

    return res.json(response.data);

  } catch (error) {
    console.error("Error creating file:", error.response?.data || error.message);
    return res.status(500).json({ 
      error: "Failed to create file",
      message: error.response?.data?.error?.message || error.message 
    });
  }
});

// Move file
app.patch("/api/drive/move-file", async (req, res) => {
  try {
    const { userId, fileId, newParentId } = req.body;

    if (!userId || !fileId || !newParentId) {
      return res.status(400).json({ error: "userId, fileId, and newParentId are required" });
    }

    // Get token (same logic)
    const { data: user } = await supabaseAdmin
      .from("user_connections")
      .select("google_access_token, google_refresh_token, google_token_expires_at")
      .eq("user_id", userId)
      .single();

    if (!user?.google_refresh_token) {
      return res.status(404).json({ error: "No Google credentials found" });
    }

    let accessToken = user.google_access_token;
    
    // Refresh if needed
    if (user.google_token_expires_at) {
      const expiresAt = new Date(user.google_token_expires_at);
      const now = new Date();
      const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60000);

      if (expiresAt <= fiveMinutesFromNow) {
        const tokenResponse = await axios.post(
          "https://oauth2.googleapis.com/token",
          new URLSearchParams({
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            refresh_token: user.google_refresh_token,
            grant_type: "refresh_token",
          }),
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          }
        );

        accessToken = tokenResponse.data.access_token;

        const newExpiresAt = new Date(Date.now() + (tokenResponse.data.expires_in || 3600) * 1000);
        await supabaseAdmin
          .from("user_connections")
          .update({
            google_access_token: accessToken,
            google_token_expires_at: newExpiresAt.toISOString(),
          })
          .eq("user_id", userId);
      }
    }

    // Move file
    const response = await axios.patch(
      `https://www.googleapis.com/drive/v3/files/${fileId}`,
      {},
      {
        params: {
          addParents: newParentId,
          removeParents: "root"
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        }
      }
    );

    return res.json(response.data);

  } catch (error) {
    console.error("Error moving file:", error.response?.data || error.message);
    return res.status(500).json({ 
      error: "Failed to move file",
      message: error.response?.data?.error?.message || error.message 
    });
  }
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


/* ================= USER DRIVE FOLDER SETUP ================= */

async function ensureUserDriveFolder(userId, userEmail) {
  // try {
  //   // Check if user already has a folder
  //   const { data: existingFolder, error: fetchError } = await supabaseAdmin
  //     .from('user_drive_folders')
  //     .select('drive_folder_id')
  //     .eq('user_id', userId)
  //     .single();
    
  //   if (existingFolder && !fetchError) {
  //     console.log('User already has drive folder:', existingFolder.drive_folder_id);
  //     return existingFolder.drive_folder_id;
  //   }
    
  //   // Create new folder via n8n
  //   console.log('Creating new Drive folder for user:', userEmail);
    
  //   const response = await axios.post(
  //     process.env.N8N_CREATE_FOLDER_WEBHOOK_URL, // You'll need to add this env var
  //     {
  //       userId: userId,
  //       email: userEmail,
  //       folderName: `RevuNote - ${userEmail}`
  //     },
  //     { timeout: 30000 }
  //   );
    
  //   if (response.data && response.data.folderId) {
  //     // Store folder info in database
  //     const { error: insertError } = await supabaseAdmin
  //       .from('user_drive_folders')
  //       .insert({
  //         user_id: userId,
  //         email: userEmail,
  //         drive_folder_id: response.data.folderId,
  //         drive_folder_name: response.data.folderName || `RevuNote - ${userEmail}`
  //       });
      
  //     if (insertError) {
  //       console.error('Failed to store folder in DB:', insertError);
  //     } else {
  //       console.log('Drive folder created and stored:', response.data.folderId);
  //     }
      
  //     return response.data.folderId;
  //   }
    
  //   return null;
  // } catch (err) {
  //   console.error('Error ensuring user drive folder:', err);
  //   return null;
  // }

    // Disabled for now - implement later
  console.log('Folder creation disabled for user:', userEmail);
  return null;
}

/* ================= UPLOAD PIPELINE ================= */

app.post("/upload", requireAuth, upload.single("file"), async (req, res) => {
  let originalPath, processedPath;

  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    // Ensure user has a Drive folder (create if needed)
    const userFolderId = null // await ensureUserDriveFolder(req.user.id, req.user.email);
    
    // if (!userFolderId) {
    //   console.warn('Could not get/create user folder, proceeding anyway');
    // }

    originalPath = req.file.path;
    
    // Only process images with Sharp, skip PDFs
    const isPDF = req.file.mimetype === 'application/pdf';
    
    if (!isPDF) {
      processedPath = `${originalPath}-processed.png`;
      await sharp(originalPath)
        .grayscale()
        .threshold(160)
        .normalize()
        .toFile(processedPath);
    }

    // OCR is disabled for now
    const text = "__OCR_DISABLED__";
    const confidence = 0;

    // ===== SEND FILE TO N8N WEBHOOK =====
    const formData = new FormData();
    
    // Read the original file and attach it
    const fileBuffer = await fs.readFile(originalPath);
    formData.append('file', fileBuffer, {
      filename: req.file.originalname,
      contentType: req.file.mimetype
    });
    
    // Add user folder ID so n8n knows where to put the file
    if (userFolderId) {
      formData.append('userFolderId', userFolderId);
    }
    
    // Add other metadata
    formData.append('userId', req.user.id);
    formData.append('userEmail', req.user.email);
    formData.append('filename', req.file.originalname);

    const n8nResponse = await axios.post(
      process.env.N8N_WEBHOOK_URL,
      formData,
      {
        headers: formData.getHeaders(),
        timeout: 30000,
        validateStatus: () => true
      }
    );
    
    console.log('n8n Response Status:', n8nResponse.status);
    
    if (n8nResponse.status !== 200 && n8nResponse.status !== 201) {
      console.error('n8n webhook failed:', n8nResponse.status, n8nResponse.data);
    }
    // ===== END N8N WEBHOOK =====

    const safeFilename = escapeHtml(req.file.originalname);
    const safeFilesize = formatFileSize(req.file.size);

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>RevuNote – Upload Received</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@300;400&family=Inter:wght@300;400;500&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #fafaf8;
      color: #2c2416;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    
    .container {
      max-width: 880px;
      margin: 0 auto;
      padding: 0 40px;
      width: 100%;
    }
    
    /* Header */
    header {
      padding: 48px 0;
      border-bottom: 1px solid #e8e3da;
    }
    
    .header-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    
    .logo {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 20px;
      font-weight: 300;
      letter-spacing: 0.5px;
      color: #2c2416;
      text-decoration: none;
    }
    
    .header-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 14px;
      padding: 10px 24px;
      border: 1px solid transparent;
      transition: all 0.2s ease;
      letter-spacing: 0.3px;
    }
    
    .header-nav a:hover {
      color: #2c2416;
      border-color: #d1c7b8;
    }
    
    /* Main Content */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 80px 0;
    }
    
    .success-container {
      max-width: 580px;
      width: 100%;
      text-align: center;
    }
    
    .success-icon {
      width: 64px;
      height: 64px;
      margin: 0 auto 32px;
      color: #2c2416;
      opacity: 0.6;
    }
    
    h1 {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 42px;
      font-weight: 300;
      line-height: 1.2;
      margin-bottom: 20px;
      letter-spacing: -0.5px;
      color: #2c2416;
    }
    
    .message {
      font-size: 16px;
      color: #6b5d4f;
      margin-bottom: 48px;
      line-height: 1.7;
      font-weight: 300;
    }
    
    .file-info {
      background: white;
      border: 1px solid #e8e3da;
      padding: 24px;
      margin-bottom: 48px;
      text-align: left;
    }
    
    .file-name {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 18px;
      color: #2c2416;
      margin-bottom: 8px;
      font-weight: 400;
    }
    
    .file-size {
      font-size: 14px;
      color: #6b5d4f;
    }
    
    .btn {
      display: inline-block;
      padding: 16px 48px;
      background: #2c2416;
      color: #fafaf8;
      text-decoration: none;
      font-size: 14px;
      letter-spacing: 0.5px;
      border: 1px solid #2c2416;
      transition: all 0.3s ease;
    }
    
    .btn:hover {
      background: #3d3222;
      border-color: #3d3222;
    }
    
    /* Footer */
    footer {
      padding: 48px 0;
      border-top: 1px solid #e8e3da;
    }
    
    .footer-content {
      text-align: center;
    }
    
    .footer-nav {
      display: flex;
      justify-content: center;
      gap: 32px;
      margin-bottom: 24px;
    }
    
    .footer-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }
    
    .footer-nav a:hover {
      color: #2c2416;
    }
    
    .footer-legal {
      font-size: 12px;
      color: #a89680;
    }
    
    @media (max-width: 768px) {
      .container {
        padding: 0 24px;
      }
      
      h1 {
        font-size: 32px;
      }
      
      .header-content {
        flex-direction: column;
        gap: 24px;
      }
      
      .footer-nav {
        flex-direction: column;
        gap: 16px;
      }
    }
  </style>
</head>
<body>
  <header>
    <div class="container">
      <div class="header-content">
        <a href="/landing" class="logo">RevuNote</a>
        <nav class="header-nav">
          <a href="/landing">Home</a>
          <a href="/uploadpage">Upload</a>
        </nav>
      </div>
    </div>
  </header>

  <main>
    <div class="container">
      <div class="success-container">
        <svg class="success-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M20 6L9 17l-5-5"/>
        </svg>
        
        <h1>Document received</h1>
        <p class="message">Your document has been uploaded successfully and is being processed. You'll receive updates if needed.</p>
        
        <div class="file-info">
          <div class="file-name">${safeFilename}</div>
          <div class="file-size">${safeFilesize}</div>
        </div>
        
        <a href="/uploadpage" class="btn">Upload another document</a>
      </div>
    </div>
  </main>

  <footer>
    <div class="container">
      <div class="footer-content">
        <nav class="footer-nav">
          <a href="/landing">Home</a>
          <a href="/privacy">Privacy</a>
          <a href="mailto:contact@revunotetyh.space">Contact</a>
        </nav>
        <div class="footer-legal">
          © 2026 RevuNote. All rights reserved.
        </div>
      </div>
    </div>
  </footer>
</body>
</html>`);
  } catch (err) {
    console.error("Upload error:", err);
    res.status(500).json({ error: "Upload failed", message: err.message });
  } finally {
    await cleanupFiles(originalPath, processedPath);
  }
});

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
  <title>Sign in — RevuNote</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@300;400&family=Inter:wght@300;400;500&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #fafaf8;
      color: #2c2416;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    
    .container {
      max-width: 880px;
      margin: 0 auto;
      padding: 0 40px;
      width: 100%;
    }
    
    /* Header */
    header {
      padding: 48px 0;
      border-bottom: 1px solid #e8e3da;
    }
    
    .header-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    
    .logo {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 20px;
      font-weight: 300;
      letter-spacing: 0.5px;
      color: #2c2416;
      text-decoration: none;
    }
    
    .header-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 14px;
      padding: 10px 24px;
      border: 1px solid transparent;
      transition: all 0.2s ease;
      letter-spacing: 0.3px;
    }
    
    .header-nav a:hover {
      color: #2c2416;
      border-color: #d1c7b8;
    }
    
    /* Main Content */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 80px 0;
    }
    
    .auth-container {
      max-width: 520px;
      width: 100%;
      text-align: center;
    }
    
    h1 {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 42px;
      font-weight: 300;
      line-height: 1.2;
      margin-bottom: 20px;
      letter-spacing: -0.5px;
      color: #2c2416;
    }
    
    .subtitle {
      font-size: 16px;
      color: #6b5d4f;
      margin-bottom: 48px;
      line-height: 1.6;
      font-weight: 300;
    }
    
    .auth-box {
      background: white;
      border: 1px solid #e8e3da;
      padding: 48px;
      margin-bottom: 32px;
    }
    
    .google-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 14px;
      padding: 16px 40px;
      font-size: 14px;
      background: #2c2416;
      color: #fafaf8;
      border: 1px solid #2c2416;
      cursor: pointer;
      width: 100%;
      max-width: 400px;
      transition: all 0.3s ease;
      letter-spacing: 0.3px;
    }
    
    .google-btn:hover:not(:disabled) {
      background: #3d3222;
      border-color: #3d3222;
    }
    
    .google-btn:disabled {
      background: #a89680;
      border-color: #a89680;
      cursor: not-allowed;
      opacity: 0.7;
    }
    
    .error {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      padding: 16px;
      margin-bottom: 24px;
      font-size: 14px;
      display: none;
      text-align: left;
      line-height: 1.5;
    }
    
    .terms {
      font-size: 13px;
      color: #a89680;
      margin-top: 32px;
      line-height: 1.6;
    }
    
    .terms a {
      color: #6b5d4f;
      text-decoration: underline;
      text-decoration-color: #d1c7b8;
      transition: all 0.2s;
    }
    
    .terms a:hover {
      color: #2c2416;
      text-decoration-color: #2c2416;
    }
    
    /* Footer */
    footer {
      padding: 48px 0;
      border-top: 1px solid #e8e3da;
    }
    
    .footer-content {
      text-align: center;
    }
    
    .footer-nav {
      display: flex;
      justify-content: center;
      gap: 32px;
      margin-bottom: 24px;
    }
    
    .footer-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }
    
    .footer-nav a:hover {
      color: #2c2416;
    }
    
    .footer-legal {
      font-size: 12px;
      color: #a89680;
    }
    
    @media (max-width: 768px) {
      .container {
        padding: 0 24px;
      }
      
      h1 {
        font-size: 32px;
      }
      
      .auth-box {
        padding: 32px 24px;
      }
      
      .header-content {
        flex-direction: column;
        gap: 24px;
      }
      
      .footer-nav {
        flex-direction: column;
        gap: 16px;
      }
    }
  </style>
</head>
<body>
  <header>
    <div class="container">
      <div class="header-content">
        <a href="${baseUrl}/landing" class="logo">RevuNote</a>
        <nav class="header-nav">
          <a href="${baseUrl}/landing">Home</a>
          <a href="${baseUrl}/privacy">Privacy</a>
          <a href="${baseUrl}/auth">Sign in</a>
        </nav>
      </div>
    </div>
  </header>

  <main>
    <div class="container">
      <div class="auth-container">
        <h1>Sign in</h1>
        <p class="subtitle">Access your document intelligence workspace</p>
        
        <div class="auth-box">
          <div id="error-message" class="error"></div>
          
          <button id="google-login" class="google-btn">
            <svg width="18" height="18" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
              <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
              <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
              <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
            </svg>
            <span id="btn-text">Continue with Google</span>
          </button>
          
          <div class="terms">
            By signing in, you agree to our <a href="${baseUrl}/privacy">Privacy Policy</a>
          </div>
        </div>
      </div>
    </div>
  </main>

  <footer>
    <div class="container">
      <div class="footer-content">
        <nav class="footer-nav">
          <a href="${baseUrl}/landing">Home</a>
          <a href="${baseUrl}/privacy">Privacy</a>
          <a href="mailto:contact@revunotetyh.space">Contact</a>
        </nav>
        <div class="footer-legal">
          © 2026 RevuNote. All rights reserved.
        </div>
      </div>
    </div>
  </footer>

  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script>
    const { createClient } = supabase;
    const client = createClient("${supabaseUrl}", "${supabaseAnonKey}");
    let activeSession = null;

    async function waitForSession(maxRetries = 30, delay = 150) {
      for (let i = 0; i < maxRetries; i++) {
        const { data: { session } } = await client.auth.getSession();
        if (session) return session;
        await new Promise(r => setTimeout(r, delay));
      }
      return null;
    }

    (async () => {
      const session = await waitForSession();
      if (session) {
        activeSession = session;
        console.log("Session locked:", session.user.email);
        window.location.href = "${baseUrl}/uploadpage";
      }
    })();

    const errorDiv = document.getElementById("error-message");
    const loginBtn = document.getElementById("google-login");
    const btnText = document.getElementById("btn-text");

    loginBtn.onclick = async () => {
      loginBtn.disabled = true;
      btnText.textContent = "Signing in...";
      try {
        const { error } = await client.auth.signInWithOAuth({
          provider: "google",
          options: { 
            redirectTo: "${baseUrl}/uploadpage",
            queryParams: {
              access_type: 'offline',
              prompt: 'consent', 
              scope: 'openid email profile https://www.googleapis.com/auth/drive'
            }
          }
        });
        if (error) throw error;
      } catch (error) {
        errorDiv.textContent = error.message;
        errorDiv.style.display = "block";
        loginBtn.disabled = false;
        btnText.textContent = "Continue with Google";
      }
    };

    client.auth.getSession().then(({ data: { session } }) => {
      if (session) window.location.href = "${baseUrl}/uploadpage";
    });
  </script>
</body>
</html>`);
});

/* ================= UPLOAD PAGE ================= */

app.get("/uploadpage", (req, res) => {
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
  <title>Upload Document — RevuNote</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@300;400&family=Inter:wght@300;400;500&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #fafaf8;
      color: #2c2416;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    
    .container {
      max-width: 880px;
      margin: 0 auto;
      padding: 0 40px;
      width: 100%;
    }
    
    /* Header */
    header {
      padding: 48px 0;
      border-bottom: 1px solid #e8e3da;
    }
    
    .header-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
      max-width: 880px;
      margin: 0 auto;
      padding: 0 40px;
    }
    
    .logo {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 20px;
      font-weight: 300;
      letter-spacing: 0.5px;
      color: #2c2416;
      text-decoration: none;
    }
    
    .header-nav {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    
    .header-nav a,
    .header-nav button {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 14px;
      padding: 10px 24px;
      border: 1px solid transparent;
      background: none;
      cursor: pointer;
      transition: all 0.2s ease;
      letter-spacing: 0.3px;
      font-family: inherit;
    }
    
    .header-nav a:hover,
    .header-nav button:hover {
      color: #2c2416;
      border-color: #d1c7b8;
    }
    
    /* Main Content */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 80px 0;
    }
    
    .upload-container {
      max-width: 680px;
      width: 100%;
    }
    
    h1 {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 42px;
      font-weight: 300;
      line-height: 1.2;
      margin-bottom: 16px;
      letter-spacing: -0.5px;
      color: #2c2416;
      text-align: center;
    }
    
    .subtitle {
      font-size: 16px;
      color: #6b5d4f;
      margin-bottom: 56px;
      line-height: 1.6;
      font-weight: 300;
      text-align: center;
    }
    
    .upload-area {
      background: white;
      border: 2px dashed #d1c7b8;
      padding: 80px 40px;
      margin-bottom: 32px;
      cursor: pointer;
      transition: all 0.3s ease;
      text-align: center;
    }
    
    .upload-area:hover {
      border-color: #2c2416;
      background: #fafaf8;
    }
    
    .upload-area.dragover {
      border-color: #2c2416;
      background: #f5f1e8;
      border-style: solid;
    }
    
    .upload-area.has-file {
      border-style: solid;
      border-color: #2c2416;
      background: white;
    }
    
    input[type="file"] { display: none; }
    
    .upload-icon {
      width: 48px;
      height: 48px;
      margin: 0 auto 24px;
      opacity: 0.3;
    }
    
    .upload-text {
      font-family: 'Crimson Pro', Georgia, serif;
      color: #2c2416;
      font-size: 20px;
      margin-bottom: 12px;
      font-weight: 300;
    }
    
    .upload-hint {
      color: #a89680;
      font-size: 14px;
      letter-spacing: 0.3px;
    }
    
    .file-info {
      display: none;
      margin-top: 24px;
      padding-top: 24px;
      border-top: 1px solid #e8e3da;
    }
    
    .file-info.visible {
      display: block;
    }
    
    .file-name {
      color: #2c2416;
      font-size: 15px;
      font-weight: 400;
      margin-bottom: 8px;
    }
    
    .file-size {
      color: #6b5d4f;
      font-size: 13px;
    }
    
    .btn {
      display: inline-block;
      padding: 16px 48px;
      background: #2c2416;
      color: #fafaf8;
      font-size: 14px;
      letter-spacing: 0.5px;
      border: 1px solid #2c2416;
      cursor: pointer;
      transition: all 0.3s ease;
      font-family: inherit;
      width: 100%;
    }
    
    .btn:hover:not(:disabled) {
      background: #3d3222;
      border-color: #3d3222;
    }
    
    .btn:disabled {
      background: #a89680;
      border-color: #a89680;
      cursor: not-allowed;
      opacity: 0.7;
    }
    
    .btn.hidden {
      display: none;
    }
    
    .error {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #991b1b;
      padding: 16px;
      margin-bottom: 24px;
      font-size: 14px;
      display: none;
      line-height: 1.5;
    }
    
    .loading {
      display: none;
      text-align: center;
      padding: 24px;
    }
    
    .loading.visible {
      display: block;
    }
    
    .spinner {
      border: 2px solid #e8e3da;
      border-top: 2px solid #2c2416;
      border-radius: 50%;
      width: 32px;
      height: 32px;
      animation: spin 1s linear infinite;
      margin: 0 auto 16px;
    }
    
    .loading-text {
      color: #6b5d4f;
      font-size: 14px;
    }
    
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    
    /* Footer */
    footer {
      padding: 48px 0;
      border-top: 1px solid #e8e3da;
    }
    
    .footer-content {
      text-align: center;
      max-width: 880px;
      margin: 0 auto;
      padding: 0 40px;
    }
    
    .footer-nav {
      display: flex;
      justify-content: center;
      gap: 32px;
      margin-bottom: 24px;
    }
    
    .footer-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }
    
    .footer-nav a:hover {
      color: #2c2416;
    }
    
    .footer-legal {
      font-size: 12px;
      color: #a89680;
    }
    
    @media (max-width: 768px) {
      .container {
        padding: 0 24px;
      }
      
      h1 {
        font-size: 32px;
      }
      
      .upload-area {
        padding: 60px 24px;
      }
      
      .header-content {
        flex-direction: column;
        gap: 24px;
      }
      
      .footer-nav {
        flex-direction: column;
        gap: 16px;
      }
    }
  </style>
</head>
<body>
  <header>
    <div class="container">
      <div class="header-content">
        <a href="${baseUrl}/landing" class="logo">RevuNote</a>
        <nav class="header-nav">
          <a href="${baseUrl}/landing">Home</a>
          <a href="${baseUrl}/privacy">Privacy</a>
          <button id="signout">Sign out</button>
        </nav>
      </div>
    </div>
  </header>

  <main>
    <div class="container">
      <div class="upload-container">
        <h1>Upload document</h1>
        <p class="subtitle">Extract and organize information from your research materials</p>
        
        <div id="error-message" class="error"></div>
        
        <div class="upload-area" id="upload-area">
          <svg class="upload-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>
          </svg>
          <div class="upload-text">Drop file or click to browse</div>
          <div class="upload-hint">Images and PDFs • Maximum 10MB</div>
          <input type="file" id="file-input" accept="image/*,application/pdf" />
          
          <div class="file-info" id="file-info">
            <div class="file-name" id="file-name"></div>
            <div class="file-size" id="file-size"></div>
          </div>
        </div>
        
        <div class="loading" id="loading">
          <div class="spinner"></div>
          <div class="loading-text">Processing document...</div>
        </div>
        
        <button class="btn hidden" id="upload-btn">Upload document</button>
      </div>
    </div>
  </main>

  <footer>
    <div class="container">
      <div class="footer-content">
        <nav class="footer-nav">
          <a href="${baseUrl}/landing">Home</a>
          <a href="${baseUrl}/privacy">Privacy</a>
          <a href="mailto:contact@revunotetyh.space">Contact</a>
        </nav>
        <div class="footer-legal">
          © 2026 RevuNote. All rights reserved.
        </div>
      </div>
    </div>
  </footer>

  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script>
    const { createClient } = supabase;
    const client = createClient("${supabaseUrl}", "${supabaseAnonKey}");

    let activeSession = null;

    function showError(msg) {
      const el = document.getElementById("error-message");
      el.textContent = msg;
      el.style.display = "block";
      setTimeout(() => el.style.display = "none", 5000);
    }

    function setLoading(isLoading) {
      document.getElementById("upload-btn").disabled = isLoading;
      document.getElementById("loading").classList.toggle("visible", isLoading);
      document.getElementById("upload-area").style.display = isLoading ? "none" : "block";
      document.getElementById("upload-btn").style.display = isLoading ? "none" : "inline-block";
    }

    function formatFileSize(bytes) {
      if (bytes < 1024) return bytes + " B";
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
      return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    }

    async function waitForSession() {
      for (let i = 0; i < 30; i++) {
        const { data } = await client.auth.getSession();
        if (data.session) {
          console.log("Session:", data.session.user.email);
          return data.session;
        }
        await new Promise(r => setTimeout(r, 150));
      }
      return null;
    }

    (async () => {
      activeSession = await waitForSession();
      if (!activeSession) {
        console.error("No session, redirecting");
        window.location.href = "/auth";
        return;
      }
    console.log("Session data:", {
      hasProviderToken: !!activeSession.provider_token,
      hasProviderRefreshToken: !!activeSession.provider_refresh_token,
      providerToken: activeSession.provider_token?.substring(0, 20) + "...",
      providerRefreshToken: activeSession.provider_refresh_token?.substring(0, 20) + "..."
    });
      // Store Google tokens if this is a fresh login
      try {
        const storeResponse = await fetch("${baseUrl}/api/store-google-tokens", {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + activeSession.access_token,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
        providerToken: activeSession.provider_token,
        providerRefreshToken: activeSession.provider_refresh_token
      })
        });
        
        if (storeResponse.ok) {
          console.log(" Google tokens stored");
        } else {
          console.warn("Could not store tokens:", await storeResponse.text());
        }
      } catch (err) {
        console.warn("Error storing tokens:", err);
      }
    })();


    document.getElementById("signout").onclick = async (e) => {
      e.preventDefault();
      await client.auth.signOut();
      window.location.href = "/auth";
    };

    const uploadArea = document.getElementById("upload-area");
    const fileInput = document.getElementById("file-input");
    const uploadBtn = document.getElementById("upload-btn");
    const fileInfo = document.getElementById("file-info");
    const fileName = document.getElementById("file-name");
    const fileSize = document.getElementById("file-size");

    uploadArea.onclick = () => fileInput.click();

    uploadArea.ondragover = (e) => {
      e.preventDefault();
      uploadArea.classList.add("dragover");
    };

    uploadArea.ondragleave = () => uploadArea.classList.remove("dragover");

    uploadArea.ondrop = (e) => {
      e.preventDefault();
      uploadArea.classList.remove("dragover");
      if (e.dataTransfer.files.length > 0) {
        fileInput.files = e.dataTransfer.files;
        handleFileSelect();
      }
    };

    fileInput.onchange = handleFileSelect;

    function handleFileSelect() {
      const file = fileInput.files[0];
      if (!file) return;

      const maxSize = 10 * 1024 * 1024;
      if (file.size > maxSize) {
        showError("File too large (max 10MB)");
        fileInput.value = "";
        fileInfo.classList.remove("visible");
        uploadArea.classList.remove("has-file");
        uploadBtn.classList.add("hidden");
        return;
      }

      fileName.textContent = file.name;
      fileSize.textContent = formatFileSize(file.size);
      fileInfo.classList.add("visible");
      uploadArea.classList.add("has-file");
      uploadBtn.classList.remove("hidden");
    }

    uploadBtn.onclick = async () => {
      const file = fileInput.files[0];
      if (!file) return showError("No file selected");
      if (!activeSession) {
        showError("Not authenticated");
        setTimeout(() => window.location.href = "/auth", 2000);
        return;
      }

      console.log("🚀 Uploading:", file.name);
      setLoading(true);

      try {
        const formData = new FormData();
        formData.append("file", file);

        const res = await fetch("https://revunote-0r9p.onrender.com/upload", {
          method: "POST",
          headers: { Authorization: "Bearer " + activeSession.access_token },
          body: formData
        });

        console.log("📡 Status:", res.status);

        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: "Upload failed" }));
          throw new Error(err.error || err.message || "Upload failed");
        }

        console.log("Success");
        document.open();
        document.write(await res.text());
        document.close();

      } catch (err) {
        console.error("Error:", err);
        showError(err.message);
      } finally {
        setLoading(false);
      }
    };
  </script>
</body>
</html>`);
});

/* ================= LANDING PAGE ================= */

app.get('/landing', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>RevuNote - Document Intelligence for Serious Work</title>
      <style>
        * {
          margin: 0;
          padding: 0;
          box-sizing: border-box;
        }
        
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
          background: #0a0a0a;
          color: #ffffff;
          overflow-x: hidden;
        }
        
        /* Background Slideshow */
        .slideshow {
          position: fixed;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          z-index: 0;
          overflow: hidden;
        }
        
        .slideshow-image {
          position: absolute;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          background-size: cover;
          background-position: center;
          opacity: 0;
          transition: opacity 2s ease-in-out;
        }
        
        .slideshow-image.active {
          opacity: 0.4;
        }
        
        .slideshow::after {
          content: '';
          position: absolute;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          background: linear-gradient(135deg, rgba(10, 10, 10, 0.7) 0%, rgba(26, 26, 46, 0.8) 100%);
          z-index: 1;
        }
        
        /* Navigation */
        nav {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 20px 60px;
          background: rgba(10, 10, 10, 0.8);
          backdrop-filter: blur(10px);
          z-index: 1000;
          border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        }
        
        .logo {
          font-size: 28px;
          font-weight: 700;
          letter-spacing: -0.5px;
          color: #ffffff;
        }
        
        .nav-links {
          display: flex;
          gap: 40px;
          align-items: center;
        }
        
        .nav-links a {
          color: rgba(255, 255, 255, 0.7);
          text-decoration: none;
          font-size: 15px;
          transition: color 0.3s;
          font-weight: 500;
        }
        
        .nav-links a:hover {
          color: #ffffff;
        }
        
        .btn-login {
          padding: 10px 24px;
          background: transparent;
          border: 1px solid rgba(255, 255, 255, 0.3);
          color: #ffffff;
          border-radius: 6px;
          cursor: pointer;
          transition: all 0.3s;
          font-weight: 500;
          text-decoration: none;
          display: inline-block;
        }
        
        .btn-login:hover {
          background: rgba(255, 255, 255, 0.1);
          border-color: rgba(255, 255, 255, 0.5);
        }
        
        /* Hero Section */
        .hero {
          min-height: 100vh;
          display: flex;
          align-items: center;
          padding: 0 60px;
          position: relative;
          z-index: 10;
        }
        
        .hero-content {
          max-width: 650px;
          padding-top: 80px;
        }
        
        .hero h1 {
          font-size: 64px;
          font-weight: 700;
          line-height: 1.1;
          margin-bottom: 24px;
          letter-spacing: -2px;
        }
        
        .hero p {
          font-size: 20px;
          color: rgba(255, 255, 255, 0.9);
          line-height: 1.6;
          margin-bottom: 40px;
          font-weight: 400;
        }
        
        .btn-primary {
          padding: 16px 36px;
          background: #ffffff;
          color: #0a0a0a;
          border: none;
          border-radius: 8px;
          font-size: 16px;
          font-weight: 600;
          cursor: pointer;
          transition: all 0.3s;
          text-decoration: none;
          display: inline-block;
        }
        
        .btn-primary:hover {
          transform: translateY(-2px);
          box-shadow: 0 12px 40px rgba(255, 255, 255, 0.3);
        }
        
        /* Trust Logos */
        .trust-section {
          padding: 60px;
          background: rgba(0, 0, 0, 0.6);
          backdrop-filter: blur(10px);
          border-top: 1px solid rgba(255, 255, 255, 0.1);
          border-bottom: 1px solid rgba(255, 255, 255, 0.1);
          position: relative;
          z-index: 10;
        }
        
        .trust-title {
          text-align: center;
          font-size: 14px;
          color: rgba(255, 255, 255, 0.5);
          text-transform: uppercase;
          letter-spacing: 2px;
          margin-bottom: 40px;
          font-weight: 600;
        }
        
        .trust-logos {
          display: flex;
          justify-content: center;
          align-items: center;
          gap: 60px;
          flex-wrap: wrap;
          opacity: 0.6;
        }
        
        .trust-logo {
          font-size: 24px;
          font-weight: 600;
          color: rgba(255, 255, 255, 0.7);
        }
        
        /* Features Section */
        .features {
          padding: 120px 60px;
          background: rgba(10, 10, 10, 0.95);
          position: relative;
          z-index: 10;
        }
        
        .features h2 {
          font-size: 48px;
          font-weight: 700;
          text-align: center;
          margin-bottom: 80px;
          letter-spacing: -1px;
        }
        
        .feature-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
          gap: 40px;
          max-width: 1200px;
          margin: 0 auto;
        }
        
        .feature-card {
          padding: 40px;
          background: rgba(255, 255, 255, 0.03);
          border-radius: 16px;
          border: 1px solid rgba(255, 255, 255, 0.1);
          transition: all 0.3s;
        }
        
        .feature-card:hover {
          background: rgba(255, 255, 255, 0.05);
          border-color: rgba(255, 255, 255, 0.2);
          transform: translateY(-4px);
        }
        
        .feature-card h3 {
          font-size: 24px;
          margin-bottom: 12px;
          font-weight: 600;
        }
        
        .feature-card p {
          color: rgba(255, 255, 255, 0.6);
          line-height: 1.6;
          font-size: 16px;
        }
        
        /* CTA Section */
        .cta {
          padding: 100px 60px;
          background: rgba(10, 10, 10, 0.95);
          text-align: center;
          position: relative;
          z-index: 10;
        }
        
        .cta h2 {
          font-size: 48px;
          font-weight: 700;
          margin-bottom: 20px;
          letter-spacing: -1px;
        }
        
        .cta p {
          font-size: 20px;
          color: rgba(255, 255, 255, 0.7);
          margin-bottom: 40px;
        }
        
        /* Responsive */
        @media (max-width: 768px) {
          nav {
            padding: 20px 30px;
          }
          
          .nav-links {
            gap: 20px;
          }
          
          .hero {
            padding: 0 30px;
          }
          
          .hero h1 {
            font-size: 40px;
          }
          
          .features {
            padding: 60px 30px;
          }
          
          .features h2 {
            font-size: 36px;
          }
          
          .feature-grid {
            grid-template-columns: 1fr;
          }
          
          .cta {
            padding: 60px 30px;
          }
          
          .cta h2 {
            font-size: 36px;
          }
        }
      </style>
    </head>
    <body>
      <!-- Background Slideshow -->
      <div class="slideshow">
        <div class="slideshow-image active" style="background-image: url('/images/office1.png')"></div>
        <div class="slideshow-image" style="background-image: url('/images/office2.png')"></div>
        <div class="slideshow-image" style="background-image: url('/images/office3.png')"></div>
        <div class="slideshow-image" style="background-image: url('/images/office4.png')"></div>
      </div>
      
      <!-- Navigation -->
      <nav>
        <div class="logo">RevuNote</div>
        <div class="nav-links">
          <a href="#features">Features</a>
          <a href="#about">About</a>
          <a href="/privacy">Privacy</a>
          <a href="/auth" class="btn-login">Sign In</a>
        </div>
      </nav>
      
      <!-- Hero Section -->
      <section class="hero">
        <div class="hero-content">
          <h1>Document Intelligence for Serious Work</h1>
          <p>Extract, organize, and preserve information from research materials with precision. Built for intellectual work.</p>
          <a href="/auth" class="btn-primary">Get Started</a>
        </div>
      </section>
      
      <!-- Trust Section -->
      <section class="trust-section">
        <div class="trust-title">Trusted by Students & Researchers</div>
        <div class="trust-logos">
          <div class="trust-logo">Google Drive</div>
          <div class="trust-logo">AI-Powered</div>
          <div class="trust-logo">Secure</div>
        </div>
      </section>
      
      <!-- Features -->
      <section class="features" id="features">
        <h2>Everything You Need</h2>
        <div class="feature-grid">
          <div class="feature-card">
            <h3>Smart Organization</h3>
            <p>AI automatically categorizes your documents into relevant folders based on content analysis.</p>
          </div>
          <div class="feature-card">
            <h3>OCR & Extraction</h3>
            <p>Extract text from images and handwritten notes with advanced OCR technology.</p>
          </div>
          <div class="feature-card">
            <h3>Privacy First</h3>
            <p>Your documents are processed securely. We never train AI models on your data.</p>
          </div>
          <div class="feature-card">
            <h3>Instant Processing</h3>
            <p>Upload from anywhere - Google Docs, WhatsApp, or web. Organized in seconds.</p>
          </div>
          <div class="feature-card">
            <h3>Multi-Platform</h3>
            <p>Works seamlessly across Google Docs add-on, web upload, and WhatsApp integration.</p>
          </div>
          <div class="feature-card">
            <h3>Research Ready</h3>
            <p>Built specifically for academic work, research papers, and professional documentation.</p>
          </div>
        </div>
      </section>
      
      <!-- CTA -->
      <section class="cta">
        <h2>Ready to Get Organized?</h2>
        <p>Join students and researchers using RevuNote to manage their documents.</p>
        <a href="/auth" class="btn-primary">Start Free</a>
      </section>
      
      <script>
        // Slideshow functionality
        const images = document.querySelectorAll('.slideshow-image');
        let currentIndex = 0;
        
        function nextSlide() {
          images[currentIndex].classList.remove('active');
          currentIndex = (currentIndex + 1) % images.length;
          images[currentIndex].classList.add('active');
        }
        
        // Change image every 5 seconds
        setInterval(nextSlide, 5000);
      </script>
    </body>
    </html>
  `);
});

/* ================= Look up User ID by Email ===================*/
// Look up user ID by email
app.post("/api/get-user-id-by-email", async (req, res) => {
  try {
    const { email } = req.body;
    
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const { data: user, error } = await supabaseAdmin
      .from("user_connections")
      .select("user_id, email")
      .eq("email", email)
      .single();
    
    if (error || !user) {
      return res.status(404).json({ 
        error: "User not found. Please sign in to RevuNote first.",
        email: email 
      });
    }
    
    return res.json({ 
      userId: user.user_id,
      email: user.email 
    });
    
  } catch (error) {
    console.error("Error looking up user:", error);
    return res.status(500).json({ error: error.message });
  }
});

/* ================= PRIVACY POLICY PAGE ================= */

app.get("/privacy", (req, res) => {
  const baseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
  
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Privacy Policy — RevuNote</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Crimson+Pro:wght@300;400&family=Inter:wght@300;400;500&display=swap" rel="stylesheet">
  <style>
    * { 
      box-sizing: border-box; 
      margin: 0; 
      padding: 0; 
    }
    
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #fafaf8;
      color: #2c2416;
      line-height: 1.6;
      font-weight: 300;
      font-size: 16px;
    }
    
    .container {
      max-width: 720px;
      margin: 0 auto;
      padding: 0 40px;
    }
    
    /* Header */
    header {
      padding: 48px 0;
      border-bottom: 1px solid #e8e3da;
    }
    
    .header-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    
    .logo {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 20px;
      font-weight: 300;
      letter-spacing: 0.5px;
      color: #2c2416;
      text-decoration: none;
    }
    
    .header-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 14px;
      padding: 10px 24px;
      border: 1px solid transparent;
      transition: all 0.2s ease;
      letter-spacing: 0.3px;
    }
    
    .header-nav a:hover {
      color: #2c2416;
      border-color: #d1c7b8;
    }
    
    /* Main Content */
    main {
      padding: 80px 0 120px;
    }
    
    .page-title {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 42px;
      font-weight: 300;
      line-height: 1.2;
      margin-bottom: 16px;
      letter-spacing: -0.5px;
      color: #2c2416;
    }
    
    .last-updated {
      font-size: 14px;
      color: #a89680;
      margin-bottom: 48px;
      padding-bottom: 32px;
      border-bottom: 1px solid #e8e3da;
    }
    
    .content {
      max-width: 640px;
    }
    
    .content h2 {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 28px;
      font-weight: 400;
      margin-top: 48px;
      margin-bottom: 20px;
      color: #2c2416;
      line-height: 1.3;
    }
    
    .content h3 {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 20px;
      font-weight: 400;
      margin-top: 32px;
      margin-bottom: 16px;
      color: #2c2416;
    }
    
    .content p {
      margin-bottom: 20px;
      color: #6b5d4f;
      line-height: 1.8;
    }
    
    .content ul {
      margin: 20px 0;
      padding-left: 24px;
      color: #6b5d4f;
      line-height: 1.8;
    }
    
    .content li {
      margin-bottom: 12px;
    }
    
    .content a {
      color: #2c2416;
      text-decoration: underline;
      text-decoration-color: #d1c7b8;
      transition: text-decoration-color 0.2s;
    }
    
    .content a:hover {
      text-decoration-color: #2c2416;
    }
    
    .content strong {
      font-weight: 500;
      color: #2c2416;
    }
    
    /* Footer */
    footer {
      padding: 60px 0;
      border-top: 1px solid #e8e3da;
      margin-top: 80px;
    }
    
    .footer-content {
      text-align: center;
    }
    
    .footer-logo {
      font-family: 'Crimson Pro', Georgia, serif;
      font-size: 18px;
      font-weight: 300;
      margin-bottom: 20px;
      color: #2c2416;
    }
    
    .footer-tagline {
      font-size: 13px;
      color: #a89680;
      margin-bottom: 32px;
      letter-spacing: 0.5px;
    }
    
    .footer-nav {
      display: flex;
      justify-content: center;
      gap: 32px;
      margin-bottom: 32px;
    }
    
    .footer-nav a {
      color: #6b5d4f;
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }
    
    .footer-nav a:hover {
      color: #2c2416;
    }
    
    .footer-legal {
      font-size: 12px;
      color: #a89680;
    }
    
    @media (max-width: 768px) {
      .container {
        padding: 0 24px;
      }
      
      .page-title {
        font-size: 32px;
      }
      
      .content h2 {
        font-size: 24px;
      }
      
      .header-content {
        flex-direction: column;
        gap: 24px;
      }
    }
  </style>
</head>
<body>
  <header>
    <div class="container">
      <div class="header-content">
        <a href="${baseUrl}/landing" class="logo">RevuNote</a>
        <nav class="header-nav">
          <a href="${baseUrl}/landing">Home</a>
          <a href="${baseUrl}/privacy">Privacy</a>
          <a href="${baseUrl}/auth">Sign in</a>
        </nav>
      </div>
    </div>
  </header>

  <main>
    <div class="container">
      <h1 class="page-title">Privacy Policy</h1>
      <p class="last-updated">Last Updated: January 2026</p>
      
      <div class="content">
        <p>RevuNote ("RevuNote," "we," "our," or "us") is committed to protecting your privacy. This Privacy Policy explains how we collect, use, disclose, and safeguard your information when you use our website, applications, and services (collectively, the "Service").</p>
        
        <p>By accessing or using the Service, you agree to the practices described in this Privacy Policy.</p>

        <h2>1. Information We Collect</h2>
        
        <h3>1.1 Information You Provide Directly</h3>
        <p>We collect information you voluntarily provide, including:</p>
        <ul>
          <li>Files and documents you upload</li>
          <li>Text extracted from uploaded documents</li>
          <li>Metadata related to uploads (file name, file size, file type)</li>
        </ul>

        <h3>1.2 Authentication Information</h3>
        <p>When you sign in using Google OAuth, we receive:</p>
        <ul>
          <li>Your email address</li>
          <li>Your name and profile image (if available)</li>
          <li>A unique user identifier</li>
          <li>OAuth access and refresh tokens required to provide authorized services</li>
        </ul>
        <p>We do not collect or store your Google account password.</p>

        <h3>1.3 Automatically Collected Information</h3>
        <p>We may automatically collect limited technical information, such as:</p>
        <ul>
          <li>IP address</li>
          <li>Browser type and device information</li>
          <li>Usage and diagnostic data</li>
        </ul>
        <p>This information is used solely for security, performance monitoring, and service improvement.</p>

        <h2>2. How We Use Your Information</h2>
        <p>We use collected information to:</p>
        <ul>
          <li>Authenticate and manage user accounts</li>
          <li>Process and analyze uploaded documents</li>
          <li>Perform authorized integrations and automations</li>
          <li>Operate, maintain, and improve the Service</li>
          <li>Detect, prevent, and address security or technical issues</li>
        </ul>
        <p>We do not sell your personal information.</p>

        <h2>3. Third-Party Services</h2>
        <p>RevuNote relies on third-party services to operate, including but not limited to:</p>
        <ul>
          <li>Google OAuth for authentication</li>
          <li>Supabase for authentication and database services</li>
          <li>n8n for workflow automation</li>
          <li>Cloud infrastructure providers for hosting and processing</li>
        </ul>
        <p>These services receive only the information necessary to perform their functions and are subject to their own privacy and security obligations.</p>

        <h2>4. Google API and Google Drive Access</h2>
        <p>If you explicitly authorize RevuNote to access Google services (such as Google Drive):</p>
        <ul>
          <li>Access is limited to the scopes you approve</li>
          <li>OAuth tokens are securely stored and used only to perform actions you initiate</li>
          <li>Access may be revoked at any time through your Google account settings</li>
        </ul>
        <p>RevuNote's use of Google user data complies with the Google API Services User Data Policy, including the Limited Use requirements.</p>

        <h2>5. Data Retention</h2>
        <ul>
          <li>Uploaded files may be stored temporarily to perform processing</li>
          <li>Extracted text and metadata may be retained to provide ongoing service functionality</li>
          <li>OAuth tokens are retained only as long as necessary and are deleted or invalidated when no longer required</li>
        </ul>
        <p>You may request deletion of your data at any time.</p>

        <h2>6. Data Security</h2>
        <p>We implement reasonable administrative, technical, and organizational safeguards designed to protect your information, including:</p>
        <ul>
          <li>Secure authentication mechanisms</li>
          <li>Encrypted network communications</li>
          <li>Restricted access to sensitive credentials and systems</li>
        </ul>
        <p>While no system can guarantee absolute security, we take appropriate steps to reduce risk.</p>

        <h2>7. Your Rights</h2>
        <p>Depending on your jurisdiction, you may have the right to:</p>
        <ul>
          <li>Access your personal information</li>
          <li>Request correction or deletion of your data</li>
          <li>Withdraw consent or revoke authorized integrations</li>
        </ul>
        <p>Requests may be submitted using the contact information below.</p>

        <h2>8. Children's Privacy</h2>
        <p>RevuNote is not intended for individuals under the age of 13. We do not knowingly collect personal information from children.</p>

        <h2>9. Changes to This Privacy Policy</h2>
        <p>We may update this Privacy Policy from time to time. Any changes will be posted on this page with an updated "Last Updated" date. Continued use of the Service after changes constitutes acceptance of the revised policy.</p>

        <h2>10. Contact Information</h2>
        <p>If you have questions or concerns regarding this Privacy Policy or our data practices, please contact:</p>
        <p><strong>RevuNote</strong><br>
        Email: <a href="mailto:info@revunotetyh.space">info@revunotetyh.space</a></p>
      </div>
    </div>
  </main>

  <footer>
    <div class="container">
      <div class="footer-content">
        <div class="footer-logo">RevuNote</div>
        <div class="footer-tagline">Document Intelligence</div>
        <nav class="footer-nav">
          <a href="${baseUrl}/landing">Home</a>
          <a href="${baseUrl}/privacy">Privacy</a>
          <a href="${baseUrl}/auth">Sign in</a>
          <a href="mailto:contact@revunotetyh.space">Contact</a>
        </nav>
        <div class="footer-legal">
          © 2026 RevuNote. All rights reserved.
        </div>
      </div>
    </div>
  </footer>
</body>
</html>`);
});

/* ================= HEALTH & ERROR HANDLING ================= */

app.get("/health", (req, res) => res.json({ status: "ok" }));
app.get("/", (req, res) => res.redirect("/landing"));

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: `File too large. Max ${MAX_FILE_SIZE / 1024 / 1024}MB` });
    }
    return res.status(400).json({ error: err.message });
  }
  console.error("Error:", err);
  res.status(500).json({ error: "Internal server error" });
});

app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

/* ================= START ================= */

fs.mkdir(path.join(__dirname, "uploads"), { recursive: true }).catch(() => {});

const server = app.listen(PORT, () => {
  console.log(`RevuNote backend running on port ${PORT}`);
});

process.on("SIGTERM", () => {
  console.log("SIGTERM received, shutting down...");
  server.close(() => {
    console.log("Server closed");
    process.exit(0);
  });
});