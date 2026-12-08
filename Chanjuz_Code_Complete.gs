/**
 * CHANJUZ RAW MATERIAL INVESTMENT
 * Google Apps Script backend for the Chanjuz main HTML application.
 *
 * Supports the exact actions used by the current HTML:
 *   loadData, syncDelta, listBackups, restoreBackup, backupNow, drive, email
 *
 * SETUP:
 * 1. Replace the token placeholder below with your own long private token.
 * 2. Save the project.
 * 3. Deploy > New deployment > Web app > Execute as: Me.
 * 4. Set access to Anyone, authorize, and copy the /exec URL into Google Setup.
 * 5. In Project Settings, set Time zone to Africa/Nairobi.
 * 6. Run setupDailyBackup() manually once from the editor.
 */

var CHANJUZ_SHARED_TOKEN = 'REPLACE_WITH_YOUR_OWN_LONG_PRIVATE_TOKEN';
var CHANJUZ_ROOT_FOLDER = 'Chanjuz Raw Material Investment';
var CHANJUZ_BACKUP_FOLDER = 'Chanjuz Automatic Backups';
var CHANJUZ_DATABASE_FILE = 'CHANJUZ_CENTRAL_DATABASE.json';
var CHANJUZ_EMAIL = 'cnjuguna253@gmail.com';
var CHANJUZ_MAX_BACKUPS_RETURNED = 60;

/** Simple health check. Does not expose database contents or credentials. */
function doGet() {
  return jsonResponse_({
    success: true,
    service: 'Chanjuz Cloud Service',
    message: 'Chanjuz cloud service is running.'
  });
}

/** Main authenticated API endpoint used by the HTML application. */
function doPost(e) {
  var req;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error('No request body received.');
    }

    req = JSON.parse(e.postData.contents);
    if (!req || typeof req !== 'object') throw new Error('Invalid request.');
    assertAuthorized_(req.token);

    switch (req.action) {
      case 'loadData':
        return withScriptLock_(function () {
          var db = readDatabase_();
          return jsonResponse_({ success: true, data: db, updatedAt: db.updatedAt || null });
        });

      case 'syncDelta':
        return withScriptLock_(function () {
          var db = readDatabase_();
          var salesUpserts = requireArray_(req.salesUpserts, 'salesUpserts');
          var salesDeletes = requireArray_(req.salesDeletes, 'salesDeletes');
          var expenseUpserts = requireArray_(req.expenseUpserts, 'expenseUpserts');
          var expenseDeletes = requireArray_(req.expenseDeletes, 'expenseDeletes');

          db.sales = mergeRecords_(db.sales, salesUpserts, salesDeletes, 'salesNo');
          db.expenses = mergeRecords_(db.expenses, expenseUpserts, expenseDeletes, 'id');
          db.schemaVersion = 1;
          db.updatedAt = new Date().toISOString();
          writeDatabase_(db);

          // A dated snapshot is made after every successful change-sync request.
          createSnapshot_(db, 'change');
          return jsonResponse_({
            success: true,
            message: 'Sales and expenses synchronized; backup snapshot created.',
            updatedAt: db.updatedAt
          });
        });

      case 'listBackups':
        return withScriptLock_(function () {
          var folder = getBackupFolder_();
          var files = folder.getFiles();
          var items = [];
          while (files.hasNext()) {
            var file = files.next();
            if (/\.json$/i.test(file.getName())) {
              items.push({
                id: file.getId(),
                name: file.getName(),
                updated: file.getLastUpdated().toISOString()
              });
            }
          }
          items.sort(function (a, b) { return b.updated.localeCompare(a.updated); });
          return jsonResponse_({ success: true, backups: items.slice(0, CHANJUZ_MAX_BACKUPS_RETURNED) });
        });

      case 'restoreBackup':
        return withScriptLock_(function () {
          if (!req.fileId) throw new Error('Select a backup file first.');
          var backupFolder = getBackupFolder_();
          var file = DriveApp.getFileById(String(req.fileId));
          if (!isDirectChildOf_(file, backupFolder.getId())) {
            throw new Error('The selected file is not in the Chanjuz backup folder.');
          }

          var restored = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
          validateDatabase_(restored);

          // Preserve the current database before replacing it with the selected backup.
          var current = readDatabase_();
          createSnapshot_(current, 'restore-safety-copy');

          restored.schemaVersion = 1;
          restored.updatedAt = new Date().toISOString();
          writeDatabase_(restored);
          return jsonResponse_({
            success: true,
            data: restored,
            message: 'Selected backup restored to the central database.'
          });
        });

      case 'backupNow':
        return withScriptLock_(function () {
          var db = readDatabase_();
          var file = createSnapshot_(db, 'manual');
          return jsonResponse_({
            success: true,
            message: 'Manual backup saved to Google Drive.',
            fileId: file.getId(),
            fileUrl: file.getUrl()
          });
        });

      case 'drive':
      case 'email':
        return handlePdfAction_(req);

      default:
        throw new Error('Unsupported action: ' + String(req.action || '(missing)'));
    }
  } catch (err) {
    return jsonResponse_({
      success: false,
      message: err && err.message ? err.message : String(err)
    });
  }
}

/** Compare token values without an early character-by-character exit. */
function assertAuthorized_(providedToken) {
  if (!CHANJUZ_SHARED_TOKEN || CHANJUZ_SHARED_TOKEN.indexOf('REPLACE_') === 0) {
    throw new Error('Set CHANJUZ_SHARED_TOKEN in Code.gs before using the service.');
  }
  var expected = String(CHANJUZ_SHARED_TOKEN);
  var supplied = String(providedToken || '');
  var mismatch = expected.length ^ supplied.length;
  var max = Math.max(expected.length, supplied.length);
  for (var i = 0; i < max; i++) {
    mismatch |= (expected.charCodeAt(i % (expected.length || 1)) || 0) ^
                (supplied.charCodeAt(i % (supplied.length || 1)) || 0);
  }
  if (mismatch !== 0) throw new Error('Unauthorized request. The app token must exactly match Code.gs.');
}

/** Serialize database writes and restores to prevent simultaneous file updates. */
function withScriptLock_(callback) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return callback();
  } finally {
    lock.releaseLock();
  }
}

function requireArray_(value, fieldName) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(fieldName + ' must be an array.');
  return value;
}

/** Merge records by their stable app keys, applying deletes before upserts. */
function mergeRecords_(existing, upserts, deletes, keyName) {
  var map = Object.create(null);
  (existing || []).forEach(function (item) {
    if (item && item[keyName] != null) map[String(item[keyName])] = item;
  });
  (deletes || []).forEach(function (id) {
    if (id != null) delete map[String(id)];
  });
  (upserts || []).forEach(function (item) {
    if (!item || item[keyName] == null || String(item[keyName]).trim() === '') {
      throw new Error('A record is missing its required ' + keyName + ' identifier.');
    }
    map[String(item[keyName])] = item;
  });
  return Object.keys(map).map(function (key) { return map[key]; });
}

function validateDatabase_(db) {
  if (!db || typeof db !== 'object' ||
      !Array.isArray(db.sales) || !Array.isArray(db.expenses)) {
    throw new Error('The selected file is not a valid Chanjuz database backup.');
  }
}

function readDatabase_() {
  var folder = getRootFolder_();
  var files = folder.getFilesByName(CHANJUZ_DATABASE_FILE);
  if (!files.hasNext()) {
    return { schemaVersion: 1, sales: [], expenses: [], updatedAt: null };
  }
  var db = JSON.parse(files.next().getBlob().getDataAsString('UTF-8'));
  db.sales = Array.isArray(db.sales) ? db.sales : [];
  db.expenses = Array.isArray(db.expenses) ? db.expenses : [];
  db.schemaVersion = db.schemaVersion || 1;
  return db;
}

function writeDatabase_(db) {
  validateDatabase_(db);
  var folder = getRootFolder_();
  var files = folder.getFilesByName(CHANJUZ_DATABASE_FILE);
  var content = JSON.stringify(db);
  if (files.hasNext()) {
    files.next().setContent(content);
  } else {
    folder.createFile(CHANJUZ_DATABASE_FILE, content, MimeType.PLAIN_TEXT);
  }
}

function createSnapshot_(db, reason) {
  validateDatabase_(db);
  var folder = getBackupFolder_();
  var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd_HHmmss_SSS');
  var safeReason = String(reason || 'backup').replace(/[^a-z0-9_-]/gi, '-');
  var filename = 'Chanjuz_Backup_' + stamp + '_' + safeReason + '.json';
  return folder.createFile(filename, JSON.stringify(db, null, 2), MimeType.PLAIN_TEXT);
}

function getRootFolder_() {
  var folders = DriveApp.getFoldersByName(CHANJUZ_ROOT_FOLDER);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(CHANJUZ_ROOT_FOLDER);
}

/** Reuses an existing backup folder from older versions, or creates it under the root. */
function getBackupFolder_() {
  var root = getRootFolder_();
  var childFolders = root.getFoldersByName(CHANJUZ_BACKUP_FOLDER);
  if (childFolders.hasNext()) return childFolders.next();

  // Compatibility: earlier Chanjuz script versions created this folder at My Drive root.
  var existing = DriveApp.getFoldersByName(CHANJUZ_BACKUP_FOLDER);
  if (existing.hasNext()) return existing.next();

  return root.createFolder(CHANJUZ_BACKUP_FOLDER);
}

function isDirectChildOf_(file, folderId) {
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === folderId) return true;
  }
  return false;
}

/** Run manually once. Daily trigger time uses the Apps Script project timezone. */
function setupDailyBackup() {
  // Remove only this project's previous Chanjuz daily-backup trigger.
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'runDailyBackup') {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  // Create one daily trigger. The exact timezone is controlled in Project Settings.
  ScriptApp.newTrigger('runDailyBackup')
    .timeBased()
    .everyDays(1)
    .atHour(2)
    .create();

  Logger.log('Chanjuz daily backup trigger installed for approximately 2:00 AM project time.');
  return 'Daily backup trigger installed. Set the project time zone to Africa/Nairobi for Kenya time.';
}

/** Trigger handler: creates one nightly snapshot of the central database. */
function runDailyBackup() {
  return withScriptLock_(function () {
    var db = readDatabase_();
    var file = createSnapshot_(db, 'daily');
    return 'Daily backup created: ' + file.getName();
  });
}

/** Upload a generated PDF to Drive or email it as an attachment. */
function handlePdfAction_(req) {
  if (!req.base64 || !req.filename) throw new Error('Missing PDF content or filename.');
  var bytes = Utilities.base64Decode(String(req.base64));
  var filename = String(req.filename).replace(/[\\/:*?"<>|]/g, '_');
  var blob = Utilities.newBlob(bytes, req.mimeType || 'application/pdf', filename);

  if (req.action === 'drive') {
    var file = getRootFolder_().createFile(blob);
    file.setDescription('Chanjuz ' + (req.recordType || 'record') + ' ' + (req.recordId || ''));
    return jsonResponse_({
      success: true,
      fileId: file.getId(),
      fileUrl: file.getUrl(),
      message: 'PDF uploaded to Drive.'
    });
  }

  var recipient = String(req.recipient || CHANJUZ_EMAIL);
  GmailApp.sendEmail(
    recipient,
    req.subject || 'Chanjuz Business Record',
    'Attached is your Chanjuz PDF record.\nRecord type: ' + (req.recordType || '') +
      '\nReference: ' + (req.recordId || ''),
    { attachments: [blob], name: 'Chanjuz Raw Material Investment' }
  );
  return jsonResponse_({ success: true, message: 'PDF emailed successfully.' });
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
