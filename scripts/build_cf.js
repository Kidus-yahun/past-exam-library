const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_ASSETS = path.join(ROOT, 'dist-cf');
const OUT_WORKER = path.join(ROOT, 'dist-cf-worker');

const PUBLIC_FILES = [
    'index.html',
    'style.css',
    'script.js',
    'sw.js',
    'manifest.json',
    'favicon.ico',
    'robots.txt',
    'sitemap.xml'
];

const PUBLIC_DIRS = ['exams', 'icons', 'fonts'];

function copyDirRecursive(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copyDirRecursive(srcPath, destPath);
        } else if (entry.isFile()) {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}

fs.rmSync(OUT_ASSETS, { recursive: true, force: true });
fs.mkdirSync(OUT_ASSETS, { recursive: true });

let copiedCount = 0;
for (const file of PUBLIC_FILES) {
    const src = path.join(ROOT, file);
    if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(OUT_ASSETS, file));
        copiedCount++;
    }
}

for (const dir of PUBLIC_DIRS) {
    const srcDir = path.join(ROOT, dir);
    if (fs.existsSync(srcDir)) {
        copyDirRecursive(srcDir, path.join(OUT_ASSETS, dir));
    }
}

// Cloudflare Static Assets response headers
const headersContent = `/sw.js
  Service-Worker-Allowed: /
  Cache-Control: no-cache, no-store, must-revalidate

/exams/*
  Cache-Control: public, max-age=2592000, stale-while-revalidate=86400
  Accept-Ranges: bytes

/icons/*
  Cache-Control: public, max-age=2592000, immutable

/fonts/*
  Cache-Control: public, max-age=2592000, immutable

/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: strict-origin-when-cross-origin
`;

fs.writeFileSync(path.join(OUT_ASSETS, '_headers'), headersContent, 'utf8');

// Prepare self-contained Worker module bundle (excludes user hashes & private activity logs)
fs.rmSync(OUT_WORKER, { recursive: true, force: true });
fs.mkdirSync(OUT_WORKER, { recursive: true });

const dbRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'db.json'), 'utf8'));
const publicCatalog = {
    categories: dbRaw.categories || { grades: [], subjects: {} },
    exams: dbRaw.exams || [],
    questions: dbRaw.questions || []
};
fs.writeFileSync(path.join(OUT_WORKER, 'catalog.mjs'), `export default ${JSON.stringify(publicCatalog)};\n`, 'utf8');
fs.copyFileSync(path.join(ROOT, 'node_modules', 'bcryptjs', 'index.js'), path.join(OUT_WORKER, 'bcryptjs.mjs'));
fs.copyFileSync(path.join(ROOT, 'src', 'worker.js'), path.join(OUT_WORKER, 'worker.mjs'));

const CF_ACCOUNT_ID = 'c8bfe406c829b56dadf098cb2f5645c4';
const CF_WORKER_NAME = 'catholic-past-exam-library';
const CF_OUTPUT_ROOT = path.join(ROOT, '.cloudflare', 'output', 'v1');
const CF_WORKER_DIR = path.join(CF_OUTPUT_ROOT, 'workers', 'default');

function linkOrCopyFile(src, dest) {
    try {
        fs.linkSync(src, dest);
    } catch {
        fs.copyFileSync(src, dest);
    }
}

function linkOrCopyDirRecursive(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            linkOrCopyDirRecursive(srcPath, destPath);
        } else if (entry.isFile()) {
            linkOrCopyFile(srcPath, destPath);
        }
    }
}

// Build .cloudflare/output/v1 tree for `cf deploy --prebuilt`
fs.rmSync(path.join(ROOT, '.cloudflare', 'output'), { recursive: true, force: true });
fs.mkdirSync(path.join(CF_WORKER_DIR, 'bundle'), { recursive: true });

linkOrCopyDirRecursive(OUT_ASSETS, path.join(CF_WORKER_DIR, 'assets'));
linkOrCopyDirRecursive(OUT_WORKER, path.join(CF_WORKER_DIR, 'bundle'));

const rootConfig = {
    settings: {
        accountId: CF_ACCOUNT_ID
    },
    buildContext: {
        isPreview: false
    }
};

const workerConfig = {
    name: CF_WORKER_NAME,
    compatibilityDate: '2026-09-21',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: true,
    previewUrls: true,
    observability: {
        enabled: true
    },
    assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: [
            '/api/*',
            '/data',
            '/data/*',
            '/server',
            '/server/*',
            '/scripts',
            '/scripts/*',
            '/.env',
            '/.env/*',
            '/node_modules/*'
        ]
    },
    env: {
        ASSETS: { type: 'assets' }
    },
    manifest: {
        type: 'partial',
        mainModule: 'worker.mjs',
        modules: {}
    }
};

fs.writeFileSync(path.join(CF_OUTPUT_ROOT, 'config.json'), JSON.stringify(rootConfig, null, 2), 'utf8');
fs.writeFileSync(path.join(CF_WORKER_DIR, 'worker.config.json'), JSON.stringify(workerConfig, null, 2), 'utf8');

console.log(`[build_cf] Prepared Cloudflare static assets in dist-cf/ (${copiedCount} root files + ${PUBLIC_DIRS.join(', ')}), Worker bundle in dist-cf-worker/, and prebuilt tree in .cloudflare/output/v1/`);
