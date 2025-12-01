const multer = require('multer');
const upload = multer({ dest: 'uploads/' });

const express = require('express');
const app = express();

app.use(express.json());

app.post('/upload', upload.single('file'), (req, res) => {
    console.log('Received file:', req.file);
    res.send('File received');
});

app.listen(3000, () => {
  console.log('Backend running on port 3000');
});
