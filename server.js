const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const TEMP_DIR = path.join(UPLOADS_DIR, '.tmp');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const SITE_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const MAX_ZIP_ENTRIES = 2000;
const MAX_UNZIPPED_BYTES = 100 * 1024 * 1024;

const upload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, callback) => {
      try {
        await fs.mkdir(TEMP_DIR, { recursive: true });
        callback(null, TEMP_DIR);
      } catch (error) {
        callback(error);
      }
    },
    filename: (_req, _file, callback) => callback(null, `${crypto.randomUUID()}.upload`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

function createSiteId() {
  return Array.from({ length: 5 }, () =>
    SITE_ID_ALPHABET[crypto.randomInt(SITE_ID_ALPHABET.length)],
  ).join('');
}

async function createUniqueSiteDirectory() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const siteId = createSiteId();
    const siteDir = path.join(UPLOADS_DIR, siteId);
    try {
      await fs.mkdir(siteDir);
      return { siteId, siteDir };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('無法產生未使用的網站 ID，請再試一次。');
}

function validateZipEntry(entryName) {
  // ZIP 使用正斜線，但也拒絕反斜線，避免不同平台對路徑的解讀不同。
  if (!entryName || entryName.includes('\\') || entryName.includes('\0')) {
    throw new Error('ZIP 內含不安全的檔案路徑。');
  }

  const normalized = path.posix.normalize(entryName);
  if (
    path.posix.isAbsolute(entryName) ||
    /^[a-zA-Z]:/.test(entryName) ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error('ZIP 內含不安全的檔案路徑。');
  }

  return normalized.replace(/\/$/, '');
}

async function extractZipSafely(zipPath, siteDir) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 檔案數量不可超過 ${MAX_ZIP_ENTRIES} 個。`);
  }

  let expandedBytes = 0;
  for (const entry of entries) {
    const relativePath = validateZipEntry(entry.entryName);
    if (!relativePath) continue;

    // ZIP Unix 權限中的 symlink 類型為 0120000；不允許建立連結。
    const unixFileType = (entry.header.attr >>> 16) & 0o170000;
    if (unixFileType === 0o120000) {
      throw new Error('ZIP 不可包含符號連結。');
    }

    const destination = path.resolve(siteDir, ...relativePath.split('/'));
    const relativeToRoot = path.relative(siteDir, destination);
    if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
      throw new Error('ZIP 內含不安全的檔案路徑。');
    }

    if (entry.isDirectory) {
      await fs.mkdir(destination, { recursive: true });
      continue;
    }

    expandedBytes += Number(entry.header.size) || 0;
    if (expandedBytes > MAX_UNZIPPED_BYTES) {
      throw new Error('ZIP 解壓縮後不可超過 100 MB。');
    }

    const data = entry.getData();
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, data, { flag: 'wx' });
  }
}

async function findIndexFiles(directory, prefix = '') {
  const found = [];
  const children = await fs.readdir(directory, { withFileTypes: true });
  for (const child of children) {
    const relativePath = prefix ? `${prefix}/${child.name}` : child.name;
    const fullPath = path.join(directory, child.name);
    if (child.isDirectory()) {
      found.push(...await findIndexFiles(fullPath, relativePath));
    } else if (child.isFile() && child.name.toLowerCase() === 'index.html') {
      found.push(relativePath);
    }
  }
  return found;
}

async function promoteSiteRoot(siteDir) {
  const indexFiles = await findIndexFiles(siteDir);
  if (indexFiles.some((file) => !file.includes('/'))) return;
  if (indexFiles.length !== 1) return;

  const indexParent = path.dirname(path.join(siteDir, indexFiles[0]));
  if (indexParent === siteDir) return;

  const children = await fs.readdir(indexParent, { withFileTypes: true });
  for (const child of children) {
    const from = path.join(indexParent, child.name);
    const to = path.join(siteDir, child.name);
    try {
      await fs.access(to);
      throw new Error(`ZIP 根目錄已有「${child.name}」，無法自動整理網站檔案。`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.rename(from, to);
  }
}

app.use(express.static(PUBLIC_DIR));

app.post('/api/upload', (req, res) => {
  upload.single('file')(req, res, async (uploadError) => {
    let siteDir;
    try {
      if (uploadError) {
        const status = uploadError instanceof multer.MulterError ? 400 : 500;
        return res.status(status).json({ error: uploadError.code === 'LIMIT_FILE_SIZE'
          ? '檔案大小不可超過 10 MB。'
          : uploadError.message });
      }
      if (!req.file) return res.status(400).json({ error: '請選擇一個 .html 或 .zip 檔案。' });

      const extension = path.extname(req.file.originalname).toLowerCase();
      if (extension !== '.html' && extension !== '.zip') {
        return res.status(400).json({ error: '只接受 .html 或 .zip 檔案。' });
      }

      const created = await createUniqueSiteDirectory();
      siteDir = created.siteDir;

      if (extension === '.html') {
        await fs.copyFile(req.file.path, path.join(siteDir, 'index.html'));
      } else {
        await extractZipSafely(req.file.path, siteDir);
        await promoteSiteRoot(siteDir);
      }

      const indexPath = path.join(siteDir, 'index.html');
      try {
        await fs.access(indexPath);
      } catch {
        throw new Error('找不到 index.html。請確認 HTML 檔案或 ZIP 網站根目錄內含 index.html。');
      }

      const publicUrl = `${req.protocol}://${req.get('host')}/s/${created.siteId}/`;
      return res.status(201).json({ siteId: created.siteId, url: publicUrl });
    } catch (error) {
      if (siteDir) await fs.rm(siteDir, { recursive: true, force: true }).catch(() => {});
      const clientError = /ZIP|index\.html|檔案/.test(error.message);
      return res.status(clientError ? 400 : 500).json({ error: error.message || '發布失敗。' });
    } finally {
      if (req.file?.path) await fs.rm(req.file.path, { force: true }).catch(() => {});
    }
  });
});

app.use('/s/:siteId', (req, res, next) => {
  if (!/^[a-z0-9]{5}$/.test(req.params.siteId)) return res.sendStatus(404);
  const siteDir = path.join(UPLOADS_DIR, req.params.siteId);
  express.static(siteDir, { index: 'index.html', fallthrough: true })(req, res, next);
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: '伺服器發生錯誤。' });
});

fs.mkdir(UPLOADS_DIR, { recursive: true })
  .then(() => app.listen(PORT, () => console.log(`網站發布服務已啟動：http://localhost:${PORT}`)))
  .catch((error) => {
    console.error('無法建立 uploads 資料夾：', error);
    process.exitCode = 1;
  });
