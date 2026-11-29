RevuNote
AI-powered document intelligence and automated organization for students, researchers, and professionals.

RevuNote transforms unstructured notes and research materials into organized digital documents. It combines multimodal AI extraction, semantic classification, and Google Workspace integrations to reduce manual document management.
Features
- Upload images and PDFs through an authenticated web interface (up to 10 MB).
- Extract text, mathematical equations, chemical formulas, and diagram information using Gemini 2.5 Flash.
- Classify documents using GPT-4o Mini and match their topics to existing Google Drive folders.
- Automatically create folders when no suitable match exists.
- Generate Google Docs from extracted content and organize existing documents through a Google Docs sidebar.
- Link WhatsApp accounts and support Google Calendar event creation through backend integrations.
- Manage Google OAuth access and refresh tokens through Supabase-backed account connections.
Architecture
```mermaid
flowchart TD
    A[Web upload] --> B[Node.js / Express]
    B --> C[n8n image workflow]
    C --> D[Gemini 2.5 Flash: extraction]
    D --> E[GPT-4o Mini: classification]
    F[Google Docs sidebar] --> G[n8n document workflow]
    G --> E
    E --> H{Matching folder exists?}
    H -->|Yes| I[Use existing folder]
    H -->|No| J[Create new folder]
    I --> K[Create or move Google Doc]
    J --> K
    B --> L[Supabase Auth and database]
    B --> M[Google Drive and Calendar APIs]
```
AI processing pipeline
The image workflow forwards the uploaded original to Gemini 2.5 Flash for multimodal extraction. It retrieves the user's available Google Drive folders, then sends extracted content and folder names and IDs to GPT-4o Mini. The Google Docs workflow uses the same classification approach on existing document text.

The classifier is prompted to identify a one-to-three-word topic and select the best folder based on semantic meaning. Its structured output includes:
{
  "topic": "Calculus",
  "matchedFolderName": "Mathematics",
  "matchedFolderId": "example-folder-id",
  "confidence": 95,
  "language": "English",
  "notes": "The document discusses derivatives and integrals."
}
This is an illustrative response, not a measured model result. If there is no relevant folder, the classifier is instructed to return none for both folder fields. The workflow then branches to create a new folder or use an existing one. The confidence score is model-generated, not a calibrated probability.
Technology stack
Layer	Technology
Backend	Node.js, Express 5, JavaScript (CommonJS)
Web interface	HTML, CSS, JavaScript
Document extraction	Google Gemini 2.5 Flash
Semantic classification	OpenAI GPT-4o Mini
Workflow orchestration	n8n
Authentication and persistence	Supabase, Google OAuth 2.0
Workspace integrations	Google Drive API, Google Calendar API, Google Apps Script
Upload handling	Multer, Sharp, FormData
HTTP requests	Axios


Project structure
The supplied backend source distribution contains:
revunote-backend/
├── index.js                   # Express API and server-rendered web pages
├── package.json               # Dependencies
├── package-lock.json
├── jsons/
│   ├── Image Upload - Google Drive Organization.json
│   └── Doc Automation - Move to Folders.json
├── appScript/
│   ├── appscript.json         # Apps Script manifest
│   ├── code.gs                # Google Docs integration
│   └── Sidebar.html           # Document organization interface
└── public/images/             # Web interface assets
Local development
Prerequisites
- Node.js 20.6+ and npm (a currently supported Node.js LTS release is recommended)
- Supabase project with Google sign-in configured
- Google OAuth credentials and relevant Google API permissions
- n8n instance with OpenAI and Google Gemini credentials
Install
git clone https://github.com/orielatias/RevuNote.git
cd RevuNote
npm install
If using the ZIP distribution instead, run the commands from RevuNote/revunote-backend/.
Configuration
Create a local .env file with your own configuration:
PORT=3000
PUBLIC_BASE_URL=http://localhost:3000
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
N8N_WEBHOOK_URL=
N8N_CREATE_FOLDER_WEBHOOK_URL=
The application expects a Supabase user_connections table for account information and provider tokens. Configure the schema, OAuth redirect URLs, and relevant Google API permissions separately. Import the provided workflow JSON files into n8n, reconnect credentials, and configure webhook and backend URLs for your environment. Configure the Apps Script files in a Google Docs-bound Apps Script project to use the document sidebar.

Never commit secrets or live webhook credentials. Review exported workflow configurations before sharing them publicly.
Start the server
node --env-file=.env index.js
Open http://localhost:3000. The root route redirects to the landing page.
curl http://localhost:3000/health
Expected response: {"status":"ok"}.
Backend responsibilities
The Express application implements authenticated file ingestion, input validation, Google token storage and refresh, Drive folder and document operations, WhatsApp account linking, Calendar event creation, and temporary-file cleanup. Image preprocessing uses Sharp; the upload handler sends the original file to n8n. Local Tesseract OCR is currently disabled, with document extraction delegated to the external workflow.
Development status
End-to-end operation requires the external services and credentials described above. The supplied package contains a placeholder test script, not an automated test suite. Before production use, review endpoint authorization, token handling, webhook authentication, and error propagation. The supplied workflows establish the intended AI pipeline but do not establish measured classification accuracy or production reliability.
Author
Built by Oriel Atias.
