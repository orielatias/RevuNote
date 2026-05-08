function onOpen() {
  const ui = DocumentApp.getUi();
  ui.createMenu('RevuNote')
    .addItem('Open Sidebar', 'showSidebar')
    .addToUi();
}

function showSidebar() {
  const html = HtmlService.createHtmlOutputFromFile('Sidebar')
    .setTitle('RevuNote Saver');
  DocumentApp.getUi().showSidebar(html);
}

function triggerN8N() {
  const doc = DocumentApp.getActiveDocument();
  const body = doc.getBody().getText();
  const title = doc.getName();
  const docId = doc.getId();  // ← ADD THIS
  
  // Get user email
  const userEmail = Session.getActiveUser().getEmail();  // ← ADD THIS

  const payload = {
    title: title,
    content: body,
    url: doc.getUrl(),
    docId: docId,           // ← ADD THIS
    userId: userEmail,      // ← ADD THIS
    userEmail: userEmail    // ← ADD THIS
  };

  // Change to webhook-test
  const webhookUrl = "https://revunote-n8n.onrender.com/webhook/note-create";

  const options = {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload)
  };

  try {
    UrlFetchApp.fetch(webhookUrl, options);
    return 'Note sent to RevuNote successfully!';
  } catch (error) {
    return 'Error: ' + error.message;
  }
}