const multer = require('multer');
const upload = multer({ dest: 'uploads/' });

const express = require('express');
const app = express();
const fs = require('fs');
const axios = require('axios');

app.post('/upload', upload.single('file'), async (req, res) => {
  console.log('Received file:', req.file);

  try {
    const filePath = req.file.path;

    // Send file to n8n webhook
    const response = await axios.post(
      'https://revunote-n8n.onrender.com/webhook/revunote-intake',
      fs.createReadStream(filePath),
      {
        headers: {
          'Content-Type': 'application/octet-stream'
        }
      }
    );

    res.send('File sent to n8n successfully');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error sending file to n8n');
  }
});

const Tesseract = require("tesseract.js");

app.post("/ocr", upload.single("file"), async (req, res) => {
  try {
    const filePath = req.file.path;

    const result = await Tesseract.recognize(filePath, "eng");
    const text = result.data.text;

    console.log("Extracted text:", text);

    res.json({ text });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "OCR failed" });
  }
});


app.listen(3000, () => {
  console.log('Backend running on port 3000');
});
