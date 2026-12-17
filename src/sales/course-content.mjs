import fs from 'node:fs';
import path from 'node:path';

/**
 * Paid course content files.
 *
 * Each catalog course has one study guide at `content/courses/<slug>.html`.
 * The access pass and the `/access/` page carry this material. It is separate
 * from the public catalog description.
 */

export const DEFAULT_COURSE_CONTENT_DIR = path.join(process.cwd(), 'content', 'courses');
export const DEFAULT_AUTHORED_LIST_FILE = path.join(process.cwd(), 'content', 'authored-courses.json');

// Courses with a hand-authored guide may be sold. The generated guides from
// catalog topics stay closed to checkout. `content/authored-courses.json` is
// the list: a course is added to it by `scripts/authored-course-content.mjs`
// only after its content file passes the format and language check.
const SAFE_SLUG = /^[a-z0-9][a-z0-9.-]*$/i;

// Normalize a slug: trim it and keep it only when it is safe to use in a
// file path. Returns null for anything that is not a plain course slug.
function normalizeSlug(value) {
    const safe = String(value ?? '').trim();
    return SAFE_SLUG.test(safe) ? safe : null;
}

export function readAuthoredSlugs({ file = DEFAULT_AUTHORED_LIST_FILE } = {}) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const list = Array.isArray(data?.slugs) ? data.slugs : [];
        return new Set(list.map(normalizeSlug).filter(Boolean));
    } catch {
        // Fail closed: a missing or unreadable list means nothing is sellable.
        return new Set();
    }
}

export function writeAuthoredSlugs(slugs, { file = DEFAULT_AUTHORED_LIST_FILE } = {}) {
    const resolved = path.resolve(file);
    const sorted = [...new Set([...slugs].map(normalizeSlug).filter(Boolean))].sort();
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify({ slugs: sorted }, null, 2) + '\n');
}

export function courseContentFile(slug, { dir = DEFAULT_COURSE_CONTENT_DIR } = {}) {
    const safe = normalizeSlug(slug);
    if (!safe) return null;
    return path.join(path.resolve(dir), `${safe}.html`);
}

export function loadCourseContent(slug, { dir = DEFAULT_COURSE_CONTENT_DIR } = {}) {
    const file = courseContentFile(slug, { dir });
    if (!file) return null;
    try {
        const content = fs.readFileSync(file, 'utf8');
        return content || null;
    } catch {
        return null;
    }
}

/** A course is sellable only when its slug is hand-authored and its guide exists. */
export function isCourseSellable(slug, { dir, sellableFile } = {}) {
    const safe = normalizeSlug(slug);
    if (!safe) return false;
    // Read the list on every call so a changed file is the one source of truth.
    const list = readAuthoredSlugs({ file: sellableFile ?? DEFAULT_AUTHORED_LIST_FILE });
    return list.has(safe) && loadCourseContent(safe, { dir }) !== null;
}
