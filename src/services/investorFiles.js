const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { getReportFileFor } = require('./investorService');

/**
 * Attachments for investor reports (EFTPOS printouts, Uber / DoorDash
 * statements). They are kept outside public/, so only the shop's manager, its
 * investor and head office can open them, through sendReportFile().
 */
const UPLOAD_DIR = path.join(__dirname, '../../uploads/investor-reports');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED = /^(image\/|application\/pdf$)/;

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6);
      cb(null, `report-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    }
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED.test(file.mimetype)) cb(null, true);
    else cb(new Error('Attach a photo or a PDF'));
  }
});

/** multer's single-file upload, turning its errors into req.uploadError. */
function uploadOne(field) {
  const handler = upload.single(field);
  return (req, res, next) => handler(req, res, err => {
    if (err) {
      req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? 'The file is too big (15 MB max)' : (err.message || 'Upload failed');
    }
    next();
  });
}

/** One optional file per source: file_eftpos, file_uber, file_doordash → req.filesBySource */
function uploadPerSource(keys) {
  const handler = upload.fields(keys.map(k => ({ name: `file_${k}`, maxCount: 1 })));
  return (req, res, next) => handler(req, res, err => {
    if (err) {
      req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? 'The file is too big (15 MB max)' : (err.message || 'Upload failed');
      Object.values(req.files || {}).flat().forEach(f => removeFile(f.filename));
    }
    req.filesBySource = {};
    if (!err) keys.forEach(k => { const f = req.files && req.files[`file_${k}`]; if (f && f[0]) req.filesBySource[k] = f[0]; });
    next();
  });
}

// Cash photos stay where the cash reports have always kept them
const CASH_DIR = path.join(__dirname, '../../public/uploads/cash');
fs.mkdirSync(CASH_DIR, { recursive: true });

const salesUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, file.fieldname === 'photos' ? CASH_DIR : UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6);
      const prefix = file.fieldname === 'photos' ? 'cash' : 'report';
      cb(null, `${prefix}-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    }
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'photos') {
      if (file.mimetype.startsWith('image/')) cb(null, true);
      else cb(new Error('Cash photos must be pictures'));
    } else if (ALLOWED.test(file.mimetype)) cb(null, true);
    else cb(new Error('Attach a photo or a PDF'));
  }
});

/**
 * The Sales Report day form in one go: one optional file per source
 * (file_eftpos, ...) → req.filesBySource, and up to 5 cash photos → req.cashPhotos.
 */
function uploadSalesDay(keys) {
  const handler = salesUpload.fields(keys.map(k => ({ name: `file_${k}`, maxCount: 1 })).concat([{ name: 'photos', maxCount: 5 }]));
  return (req, res, next) => handler(req, res, err => {
    req.filesBySource = {};
    req.cashPhotos = [];
    if (err) {
      req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? 'A file is too big (15 MB max)'
        : err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Up to 5 cash photos' : (err.message || 'Upload failed');
      keys.forEach(k => { const f = req.files && req.files[`file_${k}`]; if (f && f[0]) removeFile(f[0].filename); });
      return next();
    }
    keys.forEach(k => { const f = req.files && req.files[`file_${k}`]; if (f && f[0]) req.filesBySource[k] = f[0]; });
    req.cashPhotos = (req.files && req.files.photos) || [];
    next();
  });
}

function removeFile(name) {
  if (name) fs.unlink(path.join(UPLOAD_DIR, path.basename(name)), () => {});
}

async function sendReportFile(req, res) {
  try {
    const row = await getReportFileFor(req.user, req.params.id);
    if (!row) return res.status(404).send('File not found');
    const full = path.join(UPLOAD_DIR, path.basename(row.file_name));
    if (!fs.existsSync(full)) return res.status(404).send('File not found');
    const name = (row.original_name || path.basename(full)).replace(/["\r\n]/g, '');
    res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, max-age=0');
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    console.error('[InvestorFiles] send error', e);
    res.status(500).send('Failed to open file');
  }
}

module.exports = { UPLOAD_DIR, uploadOne, uploadPerSource, uploadSalesDay, removeFile, sendReportFile };
