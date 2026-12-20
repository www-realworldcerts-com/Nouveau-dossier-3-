#!/usr/bin/env node
/**
 * Rebuild out/live-deploy from the files committed in HEAD, then check that the
 * overlay still matches HEAD. Uncommitted working-tree edits are not included,
 * except the three sellable course images, which are read from HEAD when
 * committed and from the working tree before their first commit.
 *
 * Usage:
 *   node scripts/prepare-live-deploy.mjs                 rebuild the overlay, then check it
 *   node scripts/prepare-live-deploy.mjs --check         check the existing overlay only
 *   node scripts/prepare-live-deploy.mjs --apply <dir>   copy the overlay into a swarm clone
 *                                                        and merge the package.json additions
 *                                                        (pg dependency and engines.node 22.x)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const deployRoot = path.join(repoRoot, 'out', 'live-deploy');
const overlayRoot = path.join(deployRoot, 'overlay');
const manifestPath = path.join(deployRoot, 'MANIFEST.sha256');
const additionsPath = path.join(deployRoot, 'PACKAGE_JSON_ADDITIONS.json');
const tarPath = path.join(deployRoot, 'rwc-live-server-overlay.tar.gz');
const vercelPath = path.join(overlayRoot, 'vercel.json');
const wrapperRel = 'api/live-server.mjs';
const wrapperText = 'export { default } from "../live-server/api/index.mjs";\n';

const usage = 'Usage: node scripts/prepare-live-deploy.mjs [--check] [--apply <dir>]\n';
let checkOnly = false;
let applyDir = null;
const rawArgs = process.argv.slice(2);
for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--help' || arg === '-h') {
        process.stdout.write(usage);
        process.exit(0);
    } else if (arg === '--check') {
        checkOnly = true;
    } else if (arg === '--apply' || arg.startsWith('--apply=')) {
        applyDir = arg === '--apply' ? rawArgs[++i] : arg.slice('--apply='.length);
        if (!applyDir) {
            process.stderr.write(`--apply needs a directory\n${usage}`);
            process.exit(2);
        }
    } else {
        process.stderr.write(`Unknown argument: ${arg}\n${usage}`);
        process.exit(2);
    }
}

function gitText(argv) {
    return execFileSync('git', argv, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
}
function gitBuffer(argv) {
    return execFileSync('git', argv, { cwd: repoRoot, maxBuffer: 128 * 1024 * 1024 });
}

const head = gitText(['rev-parse', 'HEAD']).trim();
const headShort = gitText(['rev-parse', '--short', 'HEAD']).trim();
const committed = new Set(gitText(['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean));

const blobCache = new Map();
function readHead(rel) {
    if (!committed.has(rel)) throw new Error(`Not in HEAD: ${rel}`);
    if (!blobCache.has(rel)) blobCache.set(rel, gitBuffer(['show', `HEAD:${rel}`]));
    return blobCache.get(rel);
}

// Find api/index.mjs and every local module it imports at runtime.
const serverFiles = new Set();
function walkServer(rel) {
    if (serverFiles.has(rel)) return;
    const src = readHead(rel).toString('utf8');
    serverFiles.add(rel);
    const re = /(?:import\s[^'"]*?from\s*|import\s*|export\s[^'"]*?from\s*)['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const match of src.matchAll(re)) {
        const spec = match[1] || match[2];
        if (!spec || !spec.startsWith('.')) continue;
        const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        const hit = [base, `${base}.mjs`, `${base}.js`, `${base}.json`, path.posix.join(base, 'index.mjs')]
            .find((candidate) => committed.has(candidate));
        if (!hit) throw new Error(`${rel} imports ${spec}, but that file is not committed`);
        walkServer(hit);
    }
}
walkServer('api/index.mjs');
for (const rel of serverFiles) {
    if (rel !== 'api/index.mjs' && !rel.startsWith('src/')) {
        throw new Error(`Unexpected server module: ${rel}`);
    }
}

const rootFiles = [
    'config/course-catalog.json',
    'content/authored-courses.json',
    'data/store-prices.json'
];
// Only the hand-authored (sellable) guides ship to the live repo. The 295
// generated guides are never served to buyers (checkout is gated), so shipping
// them only bloats the function bundle.
const authoredList = JSON.parse(readHead('content/authored-courses.json').toString('utf8'));
const sellableSlugs = new Set((Array.isArray(authoredList?.slugs) ? authoredList.slugs : []).map((slug) => String(slug ?? '').trim()));
const courseGuides = [...committed]
    .filter((rel) => rel.startsWith('content/courses/') && rel.endsWith('.html')
        && sellableSlugs.has(rel.slice('content/courses/'.length, -'.html'.length)))
    .sort();
for (const rel of [...rootFiles, ...courseGuides]) readHead(rel);

// The sellable course pages point at their catalogue SVGs. Include only those
// images, never the whole assets directory.
const courseCatalog = JSON.parse(readHead('config/course-catalog.json').toString('utf8'));
const catalogBySlug = new Map((courseCatalog.courses || []).map((course) => [course.slug, course]));
const courseImages = [...sellableSlugs].sort().map((slug) => {
    const image = catalogBySlug.get(slug)?.image;
    if (!image || !/^\/assets\/courses\/[a-z0-9-]+\.svg$/i.test(image)) {
        throw new Error(`Sellable course ${slug} has no catalogue SVG image`);
    }
    const rel = image.slice(1);
    if (!committed.has(rel) && !fs.existsSync(path.join(repoRoot, rel))) {
        throw new Error(`Missing sellable course image in HEAD or working tree: ${rel}`);
    }
    return rel;
});
function readCourseImage(rel) {
    if (committed.has(rel)) return readHead(rel);
    return fs.readFileSync(path.join(repoRoot, rel));
}

// Build the live repo's vercel.json from the committed vercel.json.
const sourceVercel = JSON.parse(readHead('vercel.json').toString('utf8'));
const sourceFunction = sourceVercel.functions?.['api/index.mjs'];
if (!sourceFunction) throw new Error('vercel.json has no functions["api/index.mjs"]');
const liveVercel = {
    version: sourceVercel.version ?? 2,
    cleanUrls: true,
    trailingSlash: false,
    functions: {
        'api/live-server.mjs': {
            ...sourceFunction,
            includeFiles: '{content/**,config/**,live-server/**}'
        }
    },
    rewrites: (sourceVercel.rewrites || []).map((rule) => {
        if (rule.destination !== '/api/index') {
            throw new Error(`Unexpected rewrite destination: ${rule.destination}`);
        }
        return { source: rule.source, destination: '/api/live-server' };
    })
};
const liveVercelText = `${JSON.stringify(liveVercel, null, 2)}\n`;

const pkg = JSON.parse(readHead('package.json').toString('utf8'));
if (!pkg.dependencies?.pg) throw new Error('package.json has no dependencies.pg');
const additions = {
    dependencies: { pg: pkg.dependencies.pg },
    engines: { node: pkg.engines?.node || '22.x' }
};
const additionsText = `${JSON.stringify(additions, null, 2)}\n`;

// Map each overlay path to its committed source path.
// Wrapper and merged vercel.json have no HEAD source and are checked separately.
const overlaySources = new Map();
for (const rel of serverFiles) {
    const dest = rel === 'api/index.mjs' ? 'live-server/api/index.mjs' : `live-server/${rel}`;
    overlaySources.set(dest, rel);
}
for (const rel of [...rootFiles, ...courseGuides, ...courseImages]) {
    overlaySources.set(rel, rel);
}
const expectedNames = [...overlaySources.keys(), wrapperRel, 'vercel.json'].sort();

function listFiles(dir, rel = '') {
    if (!fs.existsSync(dir)) return [];
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), next));
        else files.push(next);
    }
    return files;
}

function manifestText(files) {
    return files.map((rel) => {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(overlayRoot, rel))).digest('hex');
        return `${hash}  ${rel}`;
    }).join('\n') + '\n';
}

if (!checkOnly) {
    fs.mkdirSync(deployRoot, { recursive: true });
    fs.rmSync(overlayRoot, { recursive: true, force: true });
    for (const file of [manifestPath, additionsPath, tarPath]) fs.rmSync(file, { force: true });
    fs.mkdirSync(overlayRoot, { recursive: true });

    for (const [dest, source] of overlaySources) {
        const full = path.join(overlayRoot, dest);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, courseImages.includes(source) ? readCourseImage(source) : readHead(source));
    }
    fs.mkdirSync(path.dirname(path.join(overlayRoot, wrapperRel)), { recursive: true });
    fs.writeFileSync(path.join(overlayRoot, wrapperRel), wrapperText);
    fs.writeFileSync(vercelPath, liveVercelText);

    const overlayFiles = listFiles(overlayRoot).sort();
    fs.writeFileSync(manifestPath, manifestText(overlayFiles));
    fs.writeFileSync(additionsPath, additionsText);

    const tar = spawnSync('tar', ['-czf', tarPath, '-C', overlayRoot, '.'], { encoding: 'utf8' });
    if (tar.error || tar.status !== 0) {
        throw new Error(`tar failed: ${tar.error?.message || tar.stderr || `exit ${tar.status}`}`);
    }
}

// Check the overlay against HEAD and against the generated files.
const problems = [];
const actualFiles = listFiles(overlayRoot).sort();
const expectedSet = new Set(expectedNames);
const actualSet = new Set(actualFiles);

for (const rel of expectedNames) {
    if (!actualSet.has(rel)) problems.push(`missing from overlay: ${rel}`);
}
for (const rel of actualFiles) {
    if (!expectedSet.has(rel)) problems.push(`unexpected file in overlay: ${rel}`);
}

let matched = 0;
for (const [rel, source] of overlaySources) {
    const full = path.join(overlayRoot, rel);
    if (!fs.existsSync(full)) continue;
    const expected = courseImages.includes(source) ? readCourseImage(source) : readHead(source);
    if (fs.readFileSync(full).equals(expected)) matched += 1;
    else problems.push(`overlay differs from source: ${rel}`);
}
const wrapperFull = path.join(overlayRoot, wrapperRel);
if (fs.existsSync(wrapperFull) && fs.readFileSync(wrapperFull, 'utf8') !== wrapperText) {
    problems.push(`unexpected content: ${wrapperRel}`);
}
if (fs.existsSync(vercelPath) && fs.readFileSync(vercelPath, 'utf8') !== liveVercelText) {
    problems.push('vercel.json is stale against committed vercel.json');
}

if (!fs.existsSync(manifestPath)) problems.push('MANIFEST.sha256 is missing');
else if (actualFiles.length && fs.readFileSync(manifestPath, 'utf8') !== manifestText(actualFiles)) {
    problems.push('MANIFEST.sha256 does not match the overlay files');
}
if (!fs.existsSync(additionsPath)) problems.push('PACKAGE_JSON_ADDITIONS.json is missing');
else if (fs.readFileSync(additionsPath, 'utf8') !== additionsText) {
    problems.push('PACKAGE_JSON_ADDITIONS.json is stale against committed package.json');
}

if (problems.length) {
    process.stderr.write(`Overlay check failed against HEAD ${headShort} (${head}):\n`);
    for (const problem of problems) process.stderr.write(`- ${problem}\n`);
    process.exit(1);
}

const action = checkOnly ? 'Checked' : 'Rebuilt and checked';
process.stdout.write(
    `${action} out/live-deploy against HEAD ${headShort} (${head}): `
    + `${matched} copied files match HEAD, `
    + `${courseGuides.length} committed course guides, `
    + `wrapper and merged vercel.json valid, manifest matches.\n`
);

if (applyDir) {
    const targetRoot = path.resolve(applyDir);
    const targetPkgPath = path.join(targetRoot, 'package.json');
    if (!fs.existsSync(targetPkgPath)) {
        process.stderr.write(`Apply target has no package.json: ${targetRoot}\n`);
        process.exit(2);
    }

    // Copy the overlay files into the swarm clone.
    for (const rel of actualFiles) {
        const full = path.join(targetRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.copyFileSync(path.join(overlayRoot, rel), full);
    }

    // Merge the package.json additions into the swarm package.json.
    const targetPkg = JSON.parse(fs.readFileSync(targetPkgPath, 'utf8'));
    const deps = { ...targetPkg.dependencies, ...additions.dependencies };
    const sortedDeps = Object.fromEntries(Object.keys(deps).sort().map((name) => [name, deps[name]]));
    const merged = {
        ...targetPkg,
        dependencies: sortedDeps,
        engines: { ...targetPkg.engines, ...additions.engines }
    };
    fs.writeFileSync(targetPkgPath, `${JSON.stringify(merged, null, 2)}\n`);

    process.stdout.write(`Applied the overlay and package.json additions to ${targetRoot}\n`);
}
