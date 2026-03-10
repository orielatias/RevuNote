const express = require("express");
const multer = require("multer");
const cors = require("cors");
const fs = require("fs").promises;
const axios = require("axios");
const sharp = require("sharp");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const FormData = require('form-data');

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
app.use(express.static(path.join(__dirname, 'public')));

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

/* ================= WHATSAPP PHONE LINKING ================= */

// Step 1: User texts "connect" to WhatsApp bot
// n8n calls this to generate a one-time link
app.post("/api/whatsapp/generate-link", async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) return res.status(400).json({ error: "phoneNumber required" });

    // Store pending link with 15 min expiry
    const token = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    await supabaseAdmin.from("whatsapp_pending_links").upsert({
      phone_number: phoneNumber,
      token,
      expires_at: expiresAt
    }, { onConflict: "phone_number" });

    const baseUrl = process.env.PUBLIC_BASE_URL || "http://localhost:3000";
    const link = `${baseUrl}/whatsapp-connect?token=${token}`;

    return res.json({ link });
  } catch (err) {
    console.error("generate-link error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// Step 2: User clicks link, lands here, must be logged in
app.get("/whatsapp-connect", async (req, res) => {
  const { token } = req.query;
  const baseUrl = process.env.PUBLIC_BASE_URL || "http://localhost:3000";

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Connect WhatsApp — RevuNote</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #0a0a0a; color: #fff;
      min-height: 100vh; display: flex; align-items: center; justify-content: center;
    }
    .card {
      background: rgba(255,255,255,0.04);
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 16px;
      padding: 48px 40px;
      max-width: 440px; width: 100%; text-align: center;
    }
    h1 { font-size: 32px; font-weight: 700; margin-bottom: 12px; letter-spacing: -1px; }
    p { color: rgba(255,255,255,0.55); font-size: 16px; line-height: 1.6; margin-bottom: 32px; }
    .btn {
      display: inline-block; width: 100%; padding: 16px;
      background: #fff; color: #0a0a0a;
      font-size: 15px; font-weight: 600; border: none; border-radius: 8px;
      cursor: pointer; transition: all 0.3s; font-family: inherit;
    }
    .btn:hover { transform: translateY(-2px); box-shadow: 0 12px 40px rgba(255,255,255,0.2); }
    .btn:disabled { opacity: 0.4; cursor: not-allowed; transform: none; box-shadow: none; }
    .status { margin-top: 20px; font-size: 14px; color: rgba(255,255,255,0.5); min-height: 20px; }
    .success { color: #86efac; }
    .error-msg { color: #fca5a5; }
    .logo { font-size: 20px; font-weight: 700; margin-bottom: 32px; opacity: 0.6; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">RevuNote</div>
    <h1>Connect WhatsApp</h1>
    <p>Sign in to link your WhatsApp number to your RevuNote account. Once connected, send images to the bot and they'll be organized automatically.</p>
    <button class="btn" id="btn">Sign in with Google</button>
    <div class="status" id="status"></div>
  </div>

  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script>
    const { createClient } = supabase;
    const client = createClient("${process.env.SUPABASE_URL}", "${process.env.SUPABASE_ANON_KEY}");
    const token = "${token}";
    const btn = document.getElementById("btn");
    const status = document.getElementById("status");

    async function tryConnect(session) {
      btn.disabled = true;
      status.textContent = "Linking your account...";
      try {
        const res = await fetch("${baseUrl}/api/whatsapp/confirm-link", {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + session.access_token,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ token })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to link");
        status.innerHTML = '<span class="success">Your WhatsApp is now connected! You can close this tab.</span>';
        btn.style.display = "none";
      } catch (err) {
        status.innerHTML = '<span class="error-msg">' + err.message + '</span>';
        btn.disabled = false;
      }
    }

    (async () => {
      const { data: { session } } = await client.auth.getSession();
      if (session) {
        btn.textContent = "Connect my account";
        btn.onclick = () => tryConnect(session);
      } else {
        btn.onclick = async () => {
          btn.disabled = true;
          status.textContent = "Redirecting to Google...";
          await client.auth.signInWithOAuth({
            provider: "google",
            options: {
              redirectTo: "${baseUrl}/whatsapp-connect?token=${token}",
              queryParams: { access_type: "offline", prompt: "consent",
                scope: "openid email profile https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar"
              }
            }
          });
        };
        // Auto-try if redirected back after OAuth
        client.auth.onAuthStateChange(async (event, session) => {
          if (event === "SIGNED_IN" && session) {
            await tryConnect(session);
          }
        });
      }
    })();
  </script>
</body>
</html>`);
});

// Step 3: Confirm the link — called from the connect page
app.post("/api/whatsapp/confirm-link", requireAuth, async (req, res) => {
  try {
    const { token } = req.body;
    const userId = req.user.id;

    // Look up pending link
    const { data: pending, error } = await supabaseAdmin
      .from("whatsapp_pending_links")
      .select("*")
      .eq("token", token)
      .single();

    if (error || !pending) return res.status(404).json({ error: "Invalid or expired link" });

    if (new Date(pending.expires_at) < new Date()) {
      return res.status(400).json({ error: "Link expired. Text 'connect' to the bot again." });
    }

    // Save phone number to user's record
    await supabaseAdmin
      .from("user_connections")
      .update({ phone_number: pending.phone_number })
      .eq("user_id", userId);

    // Clean up used token
    await supabaseAdmin
      .from("whatsapp_pending_links")
      .delete()
      .eq("token", token);

    return res.json({ success: true });
  } catch (err) {
    console.error("confirm-link error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// Lookup user by phone number (called by n8n)
app.post("/api/whatsapp/get-user-by-phone", async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) return res.status(400).json({ error: "phoneNumber required" });

    const { data: user, error } = await supabaseAdmin
      .from("user_connections")
      .select("user_id, email, google_access_token, google_refresh_token, google_token_expires_at")
      .eq("phone_number", phoneNumber)
      .single();

    if (error || !user) {
      return res.status(404).json({ error: "not_linked" }); // n8n checks for this
    }

    return res.json({ userId: user.user_id, email: user.email });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* ================= GOOGLE CALENDAR ENDPOINT ================= */

app.post("/api/calendar/create-event", async (req, res) => {
  try {
    const { userId, title, description, startDateTime, endDateTime, location, timeZone } = req.body;

    if (!userId || !title || !startDateTime) {
      return res.status(400).json({ error: "userId, title, and startDateTime required" });
    }

    // Get user tokens
    const { data: user } = await supabaseAdmin
      .from("user_connections")
      .select("google_access_token, google_refresh_token, google_token_expires_at")
      .eq("user_id", userId)
      .single();

    if (!user?.google_refresh_token) {
      return res.status(404).json({ error: "No Google credentials found" });
    }

    // Refresh token if needed
    let accessToken = user.google_access_token;
    if (user.google_token_expires_at) {
      const expiresAt = new Date(user.google_token_expires_at);
      if (expiresAt <= new Date(Date.now() + 5 * 60000)) {
        const tokenResponse = await axios.post(
          "https://oauth2.googleapis.com/token",
          new URLSearchParams({
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            refresh_token: user.google_refresh_token,
            grant_type: "refresh_token",
          }),
          { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
        );
        accessToken = tokenResponse.data.access_token;
        const newExpiry = new Date(Date.now() + (tokenResponse.data.expires_in || 3600) * 1000);
        await supabaseAdmin.from("user_connections").update({
          google_access_token: accessToken,
          google_token_expires_at: newExpiry.toISOString()
        }).eq("user_id", userId);
      }
    }

    // Build event object
    const tz = timeZone || "America/New_York";
    const event = {
      summary: title,
      description: description || "",
      ...(location && { location }),
      start: {
        dateTime: startDateTime, // ISO 8601 e.g. "2026-06-14T16:00:00"
        timeZone: tz
      },
      end: {
        dateTime: endDateTime || new Date(new Date(startDateTime).getTime() + 60 * 60000).toISOString(),
        timeZone: tz
      }
    };

    const response = await axios.post(
      "https://www.googleapis.com/calendar/v3/calendars/primary/events",
      event,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        }
      }
    );

    return res.json({
      success: true,
      eventId: response.data.id,
      eventLink: response.data.htmlLink
    });

  } catch (err) {
    console.error("Calendar error:", err.response?.data || err.message);
    return res.status(500).json({ error: err.response?.data?.error?.message || err.message });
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
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: #0a0a0a;
      color: #ffffff;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
    }

    /* Slideshow */
    .slideshow {
      position: fixed;
      top: 0; left: 0;
      width: 100%; height: 100%;
      z-index: 0;
      overflow: hidden;
    }

    .slideshow-image {
      position: absolute;
      top: 0; left: 0;
      width: 100%; height: 100%;
      background-size: cover;
      background-position: center;
      opacity: 0;
      transition: opacity 2s ease-in-out;
    }

    .slideshow-image.active { opacity: 0.75; }

    .slideshow::after {
      content: '';
      position: absolute;
      top: 0; left: 0;
      width: 100%; height: 100%;
      background: linear-gradient(135deg, rgba(10, 10, 10, 0.1) 0%, rgba(26, 26, 46, 0.2) 100%);
      z-index: 1;
    }

    /* Navigation */
    nav {
      position: fixed;
      top: 0; left: 0; right: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 20px 60px;
      background: rgba(10, 10, 10, 0.75);
      backdrop-filter: blur(10px);
      z-index: 1000;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }

    .logo {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.5px;
      color: #ffffff;
      text-decoration: none;
    }

    .nav-links {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .nav-links a {
      color: rgba(255, 255, 255, 0.65);
      text-decoration: none;
      font-size: 15px;
      font-weight: 500;
      padding: 8px 20px;
      border: 1px solid transparent;
      border-radius: 6px;
      transition: all 0.25s;
    }

    .nav-links a:hover {
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.05);
    }

    /* Main */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 120px 60px 80px;
      position: relative;
      z-index: 10;
    }

    .success-container {
      max-width: 560px;
      width: 100%;
      text-align: center;
    }

    .success-icon {
      width: 64px;
      height: 64px;
      margin: 0 auto 32px;
      color: #ffffff;
      opacity: 0.7;
    }

    h1 {
      font-size: 52px;
      font-weight: 700;
      line-height: 1.1;
      margin-bottom: 16px;
      letter-spacing: -2px;
      color: #ffffff;
    }

    .message {
      font-size: 17px;
      color: rgba(255, 255, 255, 0.6);
      margin-bottom: 40px;
      line-height: 1.7;
    }

    .file-info {
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 12px;
      padding: 24px 28px;
      margin-bottom: 40px;
      text-align: left;
      backdrop-filter: blur(8px);
    }

    .file-name {
      font-size: 16px;
      font-weight: 500;
      color: #ffffff;
      margin-bottom: 6px;
    }

    .file-size {
      font-size: 13px;
      color: rgba(255, 255, 255, 0.45);
    }

    .btn {
      display: inline-block;
      padding: 16px 48px;
      background: #ffffff;
      color: #0a0a0a;
      text-decoration: none;
      font-size: 15px;
      font-weight: 600;
      border-radius: 8px;
      transition: all 0.3s ease;
      letter-spacing: 0.2px;
      width: 100%;
      text-align: center;
    }

    .btn:hover {
      transform: translateY(-2px);
      box-shadow: 0 12px 40px rgba(255, 255, 255, 0.25);
    }

    /* Footer */
    footer {
      padding: 40px 60px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      position: relative;
      z-index: 10;
    }

    .footer-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
      max-width: 1200px;
      margin: 0 auto;
    }

    .footer-legal {
      font-size: 13px;
      color: rgba(255, 255, 255, 0.3);
    }

    .footer-nav {
      display: flex;
      gap: 32px;
    }

    .footer-nav a {
      color: rgba(255, 255, 255, 0.4);
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }

    .footer-nav a:hover { color: rgba(255, 255, 255, 0.8); }

    @media (max-width: 768px) {
      nav { padding: 20px 24px; }
      main { padding: 100px 24px 60px; }
      h1 { font-size: 36px; letter-spacing: -1px; }
      footer { padding: 32px 24px; }
      .footer-content { flex-direction: column; gap: 16px; text-align: center; }
    }
  </style>
</head>
<body>

  <div class="slideshow">
    <div class="slideshow-image active" style="background-image: url('/images/office1.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office2.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office3.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office4.png')"></div>
  </div>

  <nav>
    <a href="/landing" class="logo">RevuNote</a>
    <div class="nav-links">
      <a href="/landing">Home</a>
      <a href="/uploadpage">Upload</a>
    </div>
  </nav>

  <main>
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
  </main>

  <footer>
    <div class="footer-content">
      <div class="footer-legal">© 2026 RevuNote. All rights reserved.</div>
      <nav class="footer-nav">
        <a href="/landing">Home</a>
        <a href="/privacy">Privacy</a>
        <a href="mailto:contact@revunotetyh.space">Contact</a>
      </nav>
    </div>
  </footer>

  <script>
    const slides = document.querySelectorAll('.slideshow-image');
    let cur = 0;
    setInterval(() => {
      slides[cur].classList.remove('active');
      cur = (cur + 1) % slides.length;
      slides[cur].classList.add('active');
    }, 5000);
  </script>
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
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: #0a0a0a;
      color: #ffffff;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
    }

    /* Navigation */
    nav {
      position: fixed;
      top: 0; left: 0; right: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 20px 60px;
      background: rgba(10, 10, 10, 0.85);
      backdrop-filter: blur(10px);
      z-index: 1000;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }

    .logo {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.5px;
      color: #ffffff;
      text-decoration: none;
    }

    .nav-links {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .nav-links a {
      color: rgba(255, 255, 255, 0.65);
      text-decoration: none;
      font-size: 15px;
      font-weight: 500;
      padding: 8px 20px;
      border: 1px solid transparent;
      border-radius: 6px;
      transition: all 0.25s;
    }

    .nav-links a:hover {
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.05);
    }

    /* Main */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 120px 60px 80px;
    }

    .auth-container {
      max-width: 480px;
      width: 100%;
      text-align: center;
    }

    h1 {
      font-size: 52px;
      font-weight: 700;
      line-height: 1.1;
      margin-bottom: 16px;
      letter-spacing: -2px;
      color: #ffffff;
    }

    .subtitle {
      font-size: 18px;
      color: rgba(255, 255, 255, 0.55);
      margin-bottom: 48px;
      line-height: 1.6;
      font-weight: 400;
    }

    /* Auth Card */
    .auth-box {
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 16px;
      padding: 48px 40px;
      margin-bottom: 24px;
    }

    /* Error */
    .error {
      background: rgba(153, 27, 27, 0.2);
      border: 1px solid rgba(252, 165, 165, 0.3);
      color: #fca5a5;
      padding: 14px 18px;
      margin-bottom: 24px;
      font-size: 14px;
      display: none;
      text-align: left;
      line-height: 1.5;
      border-radius: 8px;
    }

    /* Google Button */
    .google-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      padding: 16px 32px;
      font-size: 15px;
      font-weight: 600;
      background: #ffffff;
      color: #0a0a0a;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      width: 100%;
      transition: all 0.3s ease;
      letter-spacing: 0.2px;
      font-family: inherit;
    }

    .google-btn:hover:not(:disabled) {
      transform: translateY(-2px);
      box-shadow: 0 12px 40px rgba(255, 255, 255, 0.2);
    }

    .google-btn:disabled {
      opacity: 0.75;
      cursor: not-allowed;
      transform: none;
      box-shadow: none;
    }

    .terms {
      font-size: 13px;
      color: rgba(255, 255, 255, 0.3);
      margin-top: 28px;
      line-height: 1.6;
    }

    .terms a {
      color: rgba(255, 255, 255, 0.55);
      text-decoration: underline;
      text-decoration-color: rgba(255, 255, 255, 0.2);
      transition: all 0.2s;
    }

    .terms a:hover {
      color: rgba(255, 255, 255, 0.9);
      text-decoration-color: rgba(255, 255, 255, 0.6);
    }

    /* Footer */
    footer {
      padding: 40px 60px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }

    .footer-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
      max-width: 1200px;
      margin: 0 auto;
    }

    .footer-legal {
      font-size: 13px;
      color: rgba(255, 255, 255, 0.3);
    }

    .footer-nav {
      display: flex;
      gap: 32px;
    }

    .footer-nav a {
      color: rgba(255, 255, 255, 0.4);
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }

    .footer-nav a:hover {
      color: rgba(255, 255, 255, 0.8);
    }

    @media (max-width: 768px) {
      nav { padding: 20px 24px; }
      main { padding: 100px 24px 60px; }
      h1 { font-size: 36px; letter-spacing: -1px; }
      .auth-box { padding: 32px 24px; }
      footer { padding: 32px 24px; }
      .footer-content { flex-direction: column; gap: 16px; text-align: center; }
    }
  </style>
</head>
<body>

  <nav>
    <a href="${baseUrl}/landing" class="logo">RevuNote</a>
    <div class="nav-links">
      <a href="${baseUrl}/landing">Home</a>
      <a href="${baseUrl}/privacy">Privacy</a>
    </div>
  </nav>

  <main>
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
  </main>

  <footer>
    <div class="footer-content">
      <div class="footer-legal">© 2026 RevuNote. All rights reserved.</div>
      <nav class="footer-nav">
        <a href="${baseUrl}/landing">Home</a>
        <a href="${baseUrl}/privacy">Privacy</a>
        <a href="mailto:contact@revunotetyh.space">Contact</a>
      </nav>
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
              scope: 'openid email profile https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar'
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
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: #0a0a0a;
      color: #ffffff;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
    }

    /* Slideshow */
    .slideshow {
      position: fixed;
      top: 0; left: 0;
      width: 100%; height: 100%;
      z-index: 0;
      overflow: hidden;
    }

    .slideshow-image {
      position: absolute;
      top: 0; left: 0;
      width: 100%; height: 100%;
      background-size: cover;
      background-position: center;
      opacity: 0;
      transition: opacity 2s ease-in-out;
    }

    .slideshow-image.active {
      opacity: 0.75;
    }

    .slideshow::after {
      content: '';
      position: absolute;
      top: 0; left: 0;
      width: 100%; height: 100%;
      background: linear-gradient(135deg, rgba(10, 10, 10, 0.1) 0%, rgba(26, 26, 46, 0.2) 100%);
      z-index: 1;
    }

    /* Navigation */
    nav {
      position: fixed;
      top: 0; left: 0; right: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 20px 60px;
      background: rgba(10, 10, 10, 0.75);
      backdrop-filter: blur(10px);
      z-index: 1000;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }

    .logo {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.5px;
      color: #ffffff;
      text-decoration: none;
    }

    .nav-links {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .nav-links a,
    .nav-links button {
      color: rgba(255, 255, 255, 0.65);
      text-decoration: none;
      font-size: 15px;
      font-weight: 500;
      padding: 8px 20px;
      background: none;
      border: 1px solid transparent;
      cursor: pointer;
      border-radius: 6px;
      transition: all 0.25s;
      font-family: inherit;
    }

    .nav-links a:hover,
    .nav-links button:hover {
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.05);
    }

    /* Main */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 120px 60px 80px;
      position: relative;
      z-index: 10;
    }

    .upload-container {
      max-width: 620px;
      width: 100%;
    }

    h1 {
      font-size: 52px;
      font-weight: 700;
      line-height: 1.1;
      margin-bottom: 16px;
      letter-spacing: -2px;
      text-align: center;
    }

    .subtitle {
      font-size: 18px;
      color: rgba(255, 255, 255, 0.7);
      margin-bottom: 56px;
      line-height: 1.6;
      font-weight: 400;
      text-align: center;
    }

    /* Error */
    .error {
      background: rgba(153, 27, 27, 0.2);
      border: 1px solid rgba(252, 165, 165, 0.3);
      color: #fca5a5;
      padding: 14px 18px;
      margin-bottom: 24px;
      font-size: 14px;
      display: none;
      line-height: 1.5;
      border-radius: 8px;
    }

    /* Upload Area */
    .upload-area {
      background: rgba(255, 255, 255, 0.06);
      border: 2px dashed rgba(255, 255, 255, 0.25);
      border-radius: 16px;
      padding: 80px 40px;
      margin-bottom: 24px;
      cursor: pointer;
      transition: all 0.3s ease;
      text-align: center;
      backdrop-filter: blur(8px);
    }

    .upload-area:hover {
      border-color: rgba(255, 255, 255, 0.6);
      background: rgba(255, 255, 255, 0.1);
    }

    .upload-area.dragover {
      border-color: #ffffff;
      background: rgba(255, 255, 255, 0.12);
      border-style: solid;
    }

    .upload-area.has-file {
      border-style: solid;
      border-color: rgba(255, 255, 255, 0.5);
      background: rgba(255, 255, 255, 0.08);
    }

    input[type="file"] { display: none; }

    .upload-icon {
      width: 48px;
      height: 48px;
      margin: 0 auto 24px;
      opacity: 0.5;
      color: #ffffff;
    }

    .upload-text {
      color: #ffffff;
      font-size: 20px;
      font-weight: 500;
      margin-bottom: 10px;
    }

    .upload-hint {
      color: rgba(255, 255, 255, 0.5);
      font-size: 14px;
      letter-spacing: 0.3px;
    }

    .file-info {
      display: none;
      margin-top: 28px;
      padding-top: 24px;
      border-top: 1px solid rgba(255, 255, 255, 0.15);
    }

    .file-info.visible { display: block; }

    .file-name {
      color: #ffffff;
      font-size: 15px;
      font-weight: 500;
      margin-bottom: 6px;
    }

    .file-size {
      color: rgba(255, 255, 255, 0.5);
      font-size: 13px;
    }

    /* Button */
    .btn {
      display: inline-block;
      padding: 16px 48px;
      background: #ffffff;
      color: #0a0a0a;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: 0.3px;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      transition: all 0.3s ease;
      font-family: inherit;
      width: 100%;
    }

    .btn:hover:not(:disabled) {
      transform: translateY(-2px);
      box-shadow: 0 12px 40px rgba(255, 255, 255, 0.25);
    }

    .btn:disabled {
      opacity: 0.75;
      cursor: not-allowed;
      transform: none;
      box-shadow: none;
    }

    .btn.hidden { display: none; }

    /* Loading */
    .loading {
      display: none;
      text-align: center;
      padding: 32px;
    }

    .loading.visible { display: block; }

    .spinner {
      border: 2px solid rgba(255, 255, 255, 0.15);
      border-top: 2px solid #ffffff;
      border-radius: 50%;
      width: 32px;
      height: 32px;
      animation: spin 1s linear infinite;
      margin: 0 auto 16px;
    }

    .loading-text {
      color: rgba(255, 255, 255, 0.6);
      font-size: 14px;
    }

    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }

    /* Footer */
    footer {
      padding: 40px 60px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      position: relative;
      z-index: 10;
    }

    .footer-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
      max-width: 1200px;
      margin: 0 auto;
    }

    .footer-legal {
      font-size: 13px;
      color: rgba(255, 255, 255, 0.3);
    }

    .footer-nav {
      display: flex;
      gap: 32px;
    }

    .footer-nav a {
      color: rgba(255, 255, 255, 0.4);
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }

    .footer-nav a:hover {
      color: rgba(255, 255, 255, 0.8);
    }

    @media (max-width: 768px) {
      nav { padding: 20px 24px; }
      main { padding: 100px 24px 60px; }
      h1 { font-size: 36px; letter-spacing: -1px; }
      .upload-area { padding: 60px 24px; }
      footer { padding: 32px 24px; }
      .footer-content { flex-direction: column; gap: 16px; text-align: center; }
    }
  </style>
</head>
<body>

  <!-- Slideshow background -->
  <div class="slideshow">
    <div class="slideshow-image active" style="background-image: url('/images/office1.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office2.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office3.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office4.png')"></div>
  </div>

  <nav>
    <a href="${baseUrl}/landing" class="logo">RevuNote</a>
    <div class="nav-links">
      <a href="${baseUrl}/landing">Home</a>
      <a href="${baseUrl}/privacy">Privacy</a>
      <button id="signout">Sign out</button>
    </div>
  </nav>

  <main>
    <div class="upload-container">
      <h1>Upload document</h1>
      <p class="subtitle">Extract and organize information from your research materials</p>

      <div id="error-message" class="error"></div>

      <div class="upload-area" id="upload-area">
        <svg class="upload-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>
        </svg>
        <div class="upload-text">Drop file or click to browse</div>
        <div class="upload-hint">Images and PDFs · Maximum 10MB</div>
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
  </main>

  <footer>
    <div class="footer-content">
      <div class="footer-legal">© 2026 RevuNote. All rights reserved.</div>
      <nav class="footer-nav">
        <a href="${baseUrl}/landing">Home</a>
        <a href="${baseUrl}/privacy">Privacy</a>
        <a href="mailto:contact@revunotetyh.space">Contact</a>
      </nav>
    </div>
  </footer>

  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script>
    // Slideshow
    const slides = document.querySelectorAll('.slideshow-image');
    let currentSlide = 0;
    setInterval(() => {
      slides[currentSlide].classList.remove('active');
      currentSlide = (currentSlide + 1) % slides.length;
      slides[currentSlide].classList.add('active');
    }, 5000);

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
        if (data.session) return data.session;
        await new Promise(r => setTimeout(r, 150));
      }
      return null;
    }

    (async () => {
      activeSession = await waitForSession();
      if (!activeSession) {
        window.location.href = "/auth";
        return;
      }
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
        if (!storeResponse.ok) console.warn("Could not store tokens:", await storeResponse.text());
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

    uploadArea.ondragover = (e) => { e.preventDefault(); uploadArea.classList.add("dragover"); };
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
      if (file.size > 10 * 1024 * 1024) {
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
      setLoading(true);
      try {
        const formData = new FormData();
        formData.append("file", file);
        const res = await fetch("https://revunote-0r9p.onrender.com/upload", {
          method: "POST",
          headers: { Authorization: "Bearer " + activeSession.access_token },
          body: formData
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: "Upload failed" }));
          throw new Error(err.error || err.message || "Upload failed");
        }
        document.open();
        document.write(await res.text());
        document.close();
      } catch (err) {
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
      <title>RevuNote - Document Intelligence</title>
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
          opacity: 0.75;
        }
        
        .slideshow::after {
          content: '';
          position: absolute;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          background: linear-gradient(135deg, rgba(10, 10, 10, 0.1) 0%, rgba(26, 26, 46, 0.2) 100%);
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
          <h1>Document Intelligence</h1>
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
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: #0a0a0a;
      color: #ffffff;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
    }

    /* Slideshow */
    .slideshow { position: fixed; top: 0; left: 0; width: 100%; height: 100%; z-index: 0; overflow: hidden; }
    .slideshow-image { position: absolute; top: 0; left: 0; width: 100%; height: 100%; background-size: cover; background-position: center; opacity: 0; transition: opacity 2s ease-in-out; }
    .slideshow-image.active { opacity: 0.75; }
    .slideshow::after { content: ''; position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: linear-gradient(135deg, rgba(10,10,10,0.1) 0%, rgba(26,26,46,0.2) 100%); z-index: 1; }

    /* Navigation */
    nav {
      position: fixed;
      top: 0; left: 0; right: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 20px 60px;
      background: rgba(10, 10, 10, 0.85);
      backdrop-filter: blur(10px);
      z-index: 1000;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }

    .logo {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.5px;
      color: #ffffff;
      text-decoration: none;
    }

    .nav-links {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .nav-links a {
      color: rgba(255, 255, 255, 0.65);
      text-decoration: none;
      font-size: 15px;
      font-weight: 500;
      padding: 8px 20px;
      border: 1px solid transparent;
      border-radius: 6px;
      transition: all 0.25s;
    }

    .nav-links a:hover {
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.05);
    }

    .btn-signin {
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

    .btn-signin:hover {
      background: rgba(255, 255, 255, 0.1);
      border-color: rgba(255, 255, 255, 0.5);
    }

    /* Main */
    main {
      flex: 1;
      padding: 140px 60px 100px;
      max-width: 800px;
      margin: 0 auto;
      width: 100%;
      position: relative;
      z-index: 10;
    }

    .page-title {
      font-size: 56px;
      font-weight: 700;
      line-height: 1.1;
      margin-bottom: 16px;
      letter-spacing: -2px;
      color: #ffffff;
    }

    .last-updated {
      font-size: 14px;
      color: rgba(255, 255, 255, 0.35);
      margin-bottom: 56px;
      padding-bottom: 40px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }

    .content h2 {
      font-size: 24px;
      font-weight: 600;
      margin-top: 52px;
      margin-bottom: 18px;
      color: #ffffff;
      letter-spacing: -0.3px;
    }

    .content h3 {
      font-size: 17px;
      font-weight: 600;
      margin-top: 28px;
      margin-bottom: 12px;
      color: rgba(255, 255, 255, 0.85);
    }

    .content p {
      margin-bottom: 18px;
      color: rgba(255, 255, 255, 0.55);
      line-height: 1.8;
      font-size: 15px;
    }

    .content ul {
      margin: 16px 0 20px 20px;
      color: rgba(255, 255, 255, 0.55);
      line-height: 1.8;
      font-size: 15px;
    }

    .content li { margin-bottom: 10px; }

    .content a {
      color: rgba(255, 255, 255, 0.85);
      text-decoration: underline;
      text-decoration-color: rgba(255, 255, 255, 0.25);
      transition: text-decoration-color 0.2s;
    }

    .content a:hover { text-decoration-color: rgba(255, 255, 255, 0.8); }
    .content strong { font-weight: 600; color: rgba(255, 255, 255, 0.85); }

    /* Footer */
    footer {
      padding: 40px 60px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      position: relative;
      z-index: 10;
    }

    .footer-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
      max-width: 1200px;
      margin: 0 auto;
    }

    .footer-legal { font-size: 13px; color: rgba(255, 255, 255, 0.3); }
    .footer-nav { display: flex; gap: 32px; }

    .footer-nav a {
      color: rgba(255, 255, 255, 0.4);
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }

    .footer-nav a:hover { color: rgba(255, 255, 255, 0.8); }

    @media (max-width: 768px) {
      nav { padding: 20px 24px; }
      main { padding: 100px 24px 60px; }
      .page-title { font-size: 36px; letter-spacing: -1px; }
      footer { padding: 32px 24px; }
      .footer-content { flex-direction: column; gap: 16px; text-align: center; }
      .footer-nav { flex-wrap: wrap; justify-content: center; gap: 16px; }
    }
  </style>
</head>
<body>

  <div class="slideshow">
    <div class="slideshow-image active" style="background-image: url('/images/office1.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office2.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office3.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office4.png')"></div>
  </div>

  <nav>
    <a href="${baseUrl}/landing" class="logo">RevuNote</a>
    <div class="nav-links">
      <a href="${baseUrl}/landing">Home</a>
      <a href="${baseUrl}/privacy">Privacy</a>
      <a href="${baseUrl}/auth" class="btn-signin">Sign In</a>
    </div>
  </nav>

  <main>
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
  </main>

  <footer>
    <div class="footer-content">
      <div class="footer-legal">© 2026 RevuNote. All rights reserved.</div>
      <nav class="footer-nav">
        <a href="${baseUrl}/landing">Home</a>
        <a href="${baseUrl}/privacy">Privacy</a>
        <a href="${baseUrl}/auth">Sign in</a>
        <a href="mailto:contact@revunotetyh.space">Contact</a>
      </nav>
    </div>
  </footer>

  <script>
    const slides = document.querySelectorAll('.slideshow-image');
    let cur = 0;
    setInterval(() => {
      slides[cur].classList.remove('active');
      cur = (cur + 1) % slides.length;
      slides[cur].classList.add('active');
    }, 5000);
  </script>

</body>
</html>`);
});

/* ================= CONTACT PAGE ================= */

app.get("/contact", (req, res) => {
  const baseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Contact Us — RevuNote</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: #0a0a0a;
      color: #ffffff;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
    }

    /* Slideshow */
    .slideshow { position: fixed; top: 0; left: 0; width: 100%; height: 100%; z-index: 0; overflow: hidden; }
    .slideshow-image { position: absolute; top: 0; left: 0; width: 100%; height: 100%; background-size: cover; background-position: center; opacity: 0; transition: opacity 2s ease-in-out; }
    .slideshow-image.active { opacity: 0.75; }
    .slideshow::after { content: ''; position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: linear-gradient(135deg, rgba(10,10,10,0.1) 0%, rgba(26,26,46,0.2) 100%); z-index: 1; }

    /* Navigation */
    nav {
      position: fixed;
      top: 0; left: 0; right: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 20px 60px;
      background: rgba(10, 10, 10, 0.85);
      backdrop-filter: blur(10px);
      z-index: 1000;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }

    .logo {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.5px;
      color: #ffffff;
      text-decoration: none;
    }

    .nav-links {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .nav-links a {
      color: rgba(255, 255, 255, 0.65);
      text-decoration: none;
      font-size: 15px;
      font-weight: 500;
      padding: 8px 20px;
      border: 1px solid transparent;
      border-radius: 6px;
      transition: all 0.25s;
    }

    .nav-links a:hover {
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.05);
    }

    .btn-signin {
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

    .btn-signin:hover {
      background: rgba(255, 255, 255, 0.1);
      border-color: rgba(255, 255, 255, 0.5);
    }

    /* Main */
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 120px 60px 80px;
      position: relative;
      z-index: 10;
    }

    .contact-container {
      max-width: 580px;
      width: 100%;
    }

    h1 {
      font-size: 52px;
      font-weight: 700;
      line-height: 1.1;
      margin-bottom: 12px;
      letter-spacing: -2px;
      color: #ffffff;
    }

    .subtitle {
      font-size: 17px;
      color: rgba(255, 255, 255, 0.55);
      margin-bottom: 48px;
      line-height: 1.6;
    }

    /* Form Card */
    .form-card {
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 16px;
      padding: 48px 40px;
      backdrop-filter: blur(8px);
    }

    .form-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
      margin-bottom: 20px;
    }

    .form-group {
      display: flex;
      flex-direction: column;
      margin-bottom: 20px;
    }

    .form-group:last-of-type {
      margin-bottom: 0;
    }

    label {
      font-size: 13px;
      font-weight: 500;
      color: rgba(255, 255, 255, 0.6);
      margin-bottom: 8px;
      letter-spacing: 0.3px;
      text-transform: uppercase;
    }

    input, textarea {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.15);
      border-radius: 8px;
      padding: 14px 16px;
      font-size: 15px;
      color: #ffffff;
      font-family: inherit;
      transition: all 0.25s;
      outline: none;
      width: 100%;
    }

    input::placeholder, textarea::placeholder {
      color: rgba(255, 255, 255, 0.25);
    }

    input:focus, textarea:focus {
      border-color: rgba(255, 255, 255, 0.5);
      background: rgba(255, 255, 255, 0.08);
    }

    textarea {
      resize: vertical;
      min-height: 140px;
    }

    /* Success / Error messages */
    .alert {
      padding: 14px 18px;
      border-radius: 8px;
      font-size: 14px;
      margin-bottom: 24px;
      display: none;
      line-height: 1.5;
    }

    .alert.success {
      background: rgba(34, 197, 94, 0.15);
      border: 1px solid rgba(34, 197, 94, 0.3);
      color: #86efac;
    }

    .alert.error {
      background: rgba(153, 27, 27, 0.2);
      border: 1px solid rgba(252, 165, 165, 0.3);
      color: #fca5a5;
    }

    /* Button */
    .btn {
      display: inline-block;
      width: 100%;
      padding: 16px;
      background: #ffffff;
      color: #0a0a0a;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: 0.2px;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      transition: all 0.3s ease;
      font-family: inherit;
      margin-top: 28px;
    }

    .btn:hover:not(:disabled) {
      transform: translateY(-2px);
      box-shadow: 0 12px 40px rgba(255, 255, 255, 0.25);
    }

    .btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
      transform: none;
      box-shadow: none;
    }

    /* Footer */
    footer {
      padding: 40px 60px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      position: relative;
      z-index: 10;
    }

    .footer-content {
      display: flex;
      justify-content: space-between;
      align-items: center;
      max-width: 1200px;
      margin: 0 auto;
    }

    .footer-legal { font-size: 13px; color: rgba(255, 255, 255, 0.3); }
    .footer-nav { display: flex; gap: 32px; }

    .footer-nav a {
      color: rgba(255, 255, 255, 0.4);
      text-decoration: none;
      font-size: 13px;
      transition: color 0.2s ease;
    }

    .footer-nav a:hover { color: rgba(255, 255, 255, 0.8); }

    @media (max-width: 768px) {
      nav { padding: 20px 24px; }
      main { padding: 100px 24px 60px; }
      h1 { font-size: 36px; letter-spacing: -1px; }
      .form-card { padding: 32px 24px; }
      .form-row { grid-template-columns: 1fr; }
      footer { padding: 32px 24px; }
      .footer-content { flex-direction: column; gap: 16px; text-align: center; }
    }
  </style>
</head>
<body>

  <div class="slideshow">
    <div class="slideshow-image active" style="background-image: url('/images/office1.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office2.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office3.png')"></div>
    <div class="slideshow-image" style="background-image: url('/images/office4.png')"></div>
  </div>

  <nav>
    <a href="${baseUrl}/landing" class="logo">RevuNote</a>
    <div class="nav-links">
      <a href="${baseUrl}/landing">Home</a>
      <a href="${baseUrl}/privacy">Privacy</a>
      <a href="${baseUrl}/contact">Contact</a>
      <a href="${baseUrl}/auth" class="btn-signin">Sign In</a>
    </div>
  </nav>

  <main>
    <div class="contact-container">
      <h1>Contact us</h1>
      <p class="subtitle">Have a question or feedback? We'd love to hear from you.</p>

      <div class="form-card">
        <div id="success-msg" class="alert success">Your message has been sent! We'll get back to you soon.</div>
        <div id="error-msg" class="alert error">Something went wrong. Please try again or email us directly.</div>

        <div class="form-row">
          <div class="form-group">
            <label for="firstName">First Name</label>
            <input type="text" id="firstName" placeholder="Jane" />
          </div>
          <div class="form-group">
            <label for="lastName">Last Name</label>
            <input type="text" id="lastName" placeholder="Smith" />
          </div>
        </div>

        <div class="form-group">
          <label for="email">Email</label>
          <input type="email" id="email" placeholder="jane@example.com" />
        </div>

        <div class="form-group">
          <label for="message">Message</label>
          <textarea id="message" placeholder="Tell us how we can help..."></textarea>
        </div>

        <button class="btn" id="submit-btn" onclick="submitForm()">Send message</button>
      </div>
    </div>
  </main>

  <footer>
    <div class="footer-content">
      <div class="footer-legal">© 2026 RevuNote. All rights reserved.</div>
      <nav class="footer-nav">
        <a href="${baseUrl}/landing">Home</a>
        <a href="${baseUrl}/privacy">Privacy</a>
        <a href="${baseUrl}/contact">Contact</a>
        <a href="mailto:contact@revunotetyh.space">Email us</a>
      </nav>
    </div>
  </footer>

  <script>
    // Slideshow
    const slides = document.querySelectorAll('.slideshow-image');
    let cur = 0;
    setInterval(() => {
      slides[cur].classList.remove('active');
      cur = (cur + 1) % slides.length;
      slides[cur].classList.add('active');
    }, 5000);

    async function submitForm() {
      const firstName = document.getElementById('firstName').value.trim();
      const lastName = document.getElementById('lastName').value.trim();
      const email = document.getElementById('email').value.trim();
      const message = document.getElementById('message').value.trim();
      const btn = document.getElementById('submit-btn');
      const successMsg = document.getElementById('success-msg');
      const errorMsg = document.getElementById('error-msg');

      // Reset alerts
      successMsg.style.display = 'none';
      errorMsg.style.display = 'none';

      // Validation
      if (!firstName || !lastName || !email || !message) {
        errorMsg.textContent = 'Please fill in all fields.';
        errorMsg.style.display = 'block';
        return;
      }

      if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
        errorMsg.textContent = 'Please enter a valid email address.';
        errorMsg.style.display = 'block';
        return;
      }

      btn.disabled = true;
      btn.textContent = 'Sending...';

      try {
        const res = await fetch('https://formspree.io/f/YOUR_FORM_ID', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ firstName, lastName, email, message })
        });

        if (res.ok) {
          successMsg.style.display = 'block';
          document.getElementById('firstName').value = '';
          document.getElementById('lastName').value = '';
          document.getElementById('email').value = '';
          document.getElementById('message').value = '';
          btn.textContent = 'Sent!';
        } else {
          throw new Error('Failed');
        }
      } catch {
        // Fallback: open mailto
        const mailto = \`mailto:contact@revunotetyh.space?subject=Message from \${firstName} \${lastName}&body=From: \${email}%0A%0A\${message}\`;
        window.location.href = mailto;
        successMsg.textContent = 'Opening your email client...';
        successMsg.style.display = 'block';
        btn.textContent = 'Send message';
        btn.disabled = false;
      }
    }
  </script>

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