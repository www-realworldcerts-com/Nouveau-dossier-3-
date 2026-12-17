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

export function readAuthoredSlugs({ file = DEFAULT_AUTHORED_LIST_FILE } = {}) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const list = data?.slugs;
        if (!Array.isArray(list)) return new Set();
        return new Set(list.map((slug) => String(slug ?? '').trim()).filter((slug) => SAFE_SLUG.test(slug)));
    } catch {
        return new Set();
    }
}

export function writeAuthoredSlugs(slugs, { file = DEFAULT_AUTHORED_LIST_FILE } = {}) {
    const sorted = [...new Set([...slugs].map((slug) => String(slug ?? '').trim()).filter((slug) => SAFE_SLUG.test(slug)))].sort();
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ slugs: sorted }, null, 2) + '\n');
}

export function courseContentFile(slug, { dir = DEFAULT_COURSE_CONTENT_DIR } = {}) {
    const safe = String(slug ?? '').trim();
    if (!SAFE_SLUG.test(safe)) return null;
    return path.join(path.resolve(dir), `${safe}.html`);
}

export function loadCourseContent(slug, options = {}) {
    const file = courseContentFile(slug, options);
    if (!file) return null;
    try {
        return fs.readFileSync(file, 'utf8') || null;
    } catch {
        return null;
    }
}

/** A course is sellable only when its guide is hand-authored and present. */
export function isCourseSellable(slug, { dir, sellableFile } = {}) {
    const safe = String(slug ?? '').trim();
    // Read the sellable list on every call so a changed file is the one source
    // of truth.
    const list = readAuthoredSlugs({ file: sellableFile ?? DEFAULT_AUTHORED_LIST_FILE });
    return list.has(safe) && loadCourseContent(safe, { dir }) !== null;
}
