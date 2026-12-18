const fs = require('fs');
const path = require('path');
const { config } = require('../config/env');

function getLocalFile(filePath, fileName, directory) {
  if (typeof filePath === 'string' && fs.existsSync(filePath)) {
    return filePath;
  }

  const name = fileName || (filePath ? path.basename(filePath) : null);
  if (!name) return null;

  const localPath = path.join(directory, path.basename(name));
  return fs.existsSync(localPath) ? localPath : null;
}

async function ensureLocalAttachmentFile(attachment) {
  return attachment
    ? getLocalFile(attachment.file_path, attachment.file_name, config.paths.screenshots)
    : null;
}

async function ensureLocalExportFile(record) {
  return record
    ? getLocalFile(record.file_path, record.filename, config.paths.exports)
    : null;
}

module.exports = {
  ensureLocalAttachmentFile,
  ensureLocalExportFile,
};
