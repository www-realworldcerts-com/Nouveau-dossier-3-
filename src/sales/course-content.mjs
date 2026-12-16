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

const SAFE_SLUG = /^[a-z0-9][a-z0-9.-]*$/i;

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
