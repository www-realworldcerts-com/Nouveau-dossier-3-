import fs from 'node:fs';
import path from 'node:path';

import { detectCourseLanguage, detectTextLanguage } from './course-language.mjs';
import {
    DEFAULT_AUTHORED_LIST_FILE,
    DEFAULT_COURSE_CONTENT_DIR,
    courseContentFile,
    loadCourseContent,
    readAuthoredSlugs,
    writeAuthoredSlugs
} from './course-content.mjs';
import { loadCourseCatalog } from './course-catalog.mjs';
import { sanitizeCourseMaterial } from '../financial/fulfillment-service.mjs';

/**
 * Accept and check real authored course content files.
 *
 * A source file is accepted only when it is plain study material in the same
 * language as its catalog course: text-only tags with no attributes, scripts or
 * links, at least MIN_CONTENT_CHARS characters of text, and not a copy of the
 * public catalog description. An accepted file is written to
 * `content/courses/<slug>.html` and its slug is added to the sellable list.
 */

const MIN_CONTENT_CHARS = 400;

function decodeEntities(text) {
    return String(text ?? '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&rsquo;|&#8217;/gi, "'");
}

function contentText(html) {
    return decodeEntities(String(html ?? '').replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Check one authored content file against its catalog course.
 * Returns { ok, errors, language, expectedLanguage, chars }.
 */
export function checkAuthoredContent({ course, html } = {}) {
    const errors = [];
    const expectedLanguage = detectCourseLanguage(course);
    const trimmed = typeof html === 'string' ? html.trim() : '';
    const text = contentText(trimmed);

    if (!course) errors.push('unknown course slug');
    if (!trimmed) errors.push('content is empty');

    if (trimmed) {
        if (sanitizeCourseMaterial(trimmed) !== trimmed) {
            errors.push('format: use only p, br, ul, ol, li, strong and em tags with no attributes, scripts or comments');
        }
        if (/https?:\/\//i.test(trimmed)) {
            errors.push('format: content must not contain links (http:// or https://)');
        }
        if (text.length < MIN_CONTENT_CHARS) {
            errors.push(`format: content is too short: ${text.length} characters of text, needs at least ${MIN_CONTENT_CHARS}`);
        }
        const description = contentText(course?.description);
        if (description && text.includes(description)) {
            errors.push('format: content repeats the public catalog description');
        }
    }

    const language = trimmed ? detectTextLanguage(text) : null;
    if (trimmed && language !== expectedLanguage) {
        errors.push(`language: content is ${language}, but the course language is ${expectedLanguage}`);
    }

    return { ok: errors.length === 0, errors, language, expectedLanguage, chars: text.length };
}

/**
 * Validate a source file for a catalog slug, then install it as the course's
 * paid content and add the slug to the sellable list.
 */
export function acceptAuthoredContent({
    slug,
    file,
    dir = DEFAULT_COURSE_CONTENT_DIR,
    listFile = DEFAULT_AUTHORED_LIST_FILE,
    catalog = loadCourseCatalog()
} = {}) {
    const safe = String(slug ?? '').trim();
    const course = catalog?.bySlug?.[safe];
    if (!course) {
        return { ok: false, slug: safe, errors: [`unknown course slug: ${safe || '(empty)'}`] };
    }
    const target = courseContentFile(safe, { dir });
    if (!target) {
        return { ok: false, slug: safe, errors: [`invalid course slug: ${safe}`] };
    }

    let html;
    try {
        html = fs.readFileSync(file, 'utf8');
    } catch (error) {
        return { ok: false, slug: safe, errors: [`cannot read source file: ${error.code || error.message}`] };
    }

    const check = checkAuthoredContent({ course, html });
    if (!check.ok) {
        return { ok: false, slug: safe, errors: check.errors };
    }

    fs.mkdirSync(path.resolve(dir), { recursive: true });
    fs.writeFileSync(target, html.trim() + '\n');

    const slugs = readAuthoredSlugs({ file: listFile });
    slugs.add(safe);
    writeAuthoredSlugs(slugs, { file: listFile });

    return {
        ok: true,
        slug: safe,
        language: check.language,
        chars: check.chars,
        contentFile: target,
        sellableFile: listFile
    };
}

/**
 * Report the content state of every sellable course.
 * Returns which sellable slugs have valid content, which have no file, and
 * which have a file that fails the format or language check.
 */
export function reportSellableContent({
    dir = DEFAULT_COURSE_CONTENT_DIR,
    listFile = DEFAULT_AUTHORED_LIST_FILE,
    catalog = loadCourseCatalog()
} = {}) {
    const sellable = [...readAuthoredSlugs({ file: listFile })].sort();
    const present = [];
    const missing = [];
    const invalid = [];

    for (const slug of sellable) {
        const course = catalog?.bySlug?.[slug];
        if (!course) {
            invalid.push({ slug, errors: ['unknown course slug'] });
            continue;
        }
        const html = loadCourseContent(slug, { dir });
        if (html === null) {
            missing.push(slug);
            continue;
        }
        const check = checkAuthoredContent({ course, html });
        if (check.ok) present.push(slug);
        else invalid.push({ slug, errors: check.errors });
    }

    const lackingContent = [...missing, ...invalid.map((entry) => entry.slug)].sort();
    return {
        ok: lackingContent.length === 0,
        sellableCount: sellable.length,
        present,
        missing,
        invalid,
        lackingContent
    };
}
