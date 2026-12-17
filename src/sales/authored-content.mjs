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
 * language as its catalog course: text-only tags with no attributes or links,
 * balanced tags, at least MIN_CONTENT_CHARS characters of text, and not a copy
 * of the public catalog description. An accepted file is written to
 * `content/courses/<slug>.html` and its slug is added to the sellable list.
 */

export const ALLOWED_TAGS = new Set(['p', 'br', 'ul', 'ol', 'li', 'strong', 'em']);
export const MIN_CONTENT_CHARS = 400;

function decodeEntities(text) {
    return String(text ?? '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&rsquo;|&#8217;/gi, "'");
}

export function contentText(html) {
    return decodeEntities(
        String(html ?? '')
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
    ).replace(/\s+/g, ' ').trim();
}

function unbalancedTag(html) {
    const stack = [];
    for (const match of String(html).matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi)) {
        const closing = match[1] === '/';
        const name = match[2].toLowerCase();
        if (name === 'br') continue;
        if (!ALLOWED_TAGS.has(name)) return name;
        if (!closing) {
            stack.push(name);
            continue;
        }
        if (stack.pop() !== name) return name;
    }
    return stack.length ? stack[stack.length - 1] : null;
}

/**
 * Check one authored content file against its catalog course.
 * Returns { ok, errors, language, expectedLanguage, chars }.
 */
export function checkAuthoredContent({ course, html } = {}) {
    const errors = [];
    const expectedLanguage = detectCourseLanguage(course);
    const raw = typeof html === 'string' ? html : '';
    const trimmed = raw.trim();
    const text = contentText(trimmed);

    if (!course) errors.push('unknown course slug');
    if (!trimmed) errors.push('content is empty');

    if (trimmed) {
        if (sanitizeCourseMaterial(trimmed) !== trimmed) {
            errors.push('format: only p, br, ul, ol, li, strong and em tags without attributes or scripts are allowed');
        }
        if (/https?:\/\//i.test(trimmed)) {
            errors.push('format: content must not contain links (http:// or https://)');
        }
        const badTag = unbalancedTag(trimmed);
        if (badTag) {
            errors.push(`format: unbalanced or unclosed <${badTag}> tag`);
        }
        if (!/<p\b/i.test(trimmed)) {
            errors.push('format: content needs at least one <p> paragraph');
        }
        if (text.length < MIN_CONTENT_CHARS) {
            errors.push(`format: content is too short: ${text.length} characters of text, needs at least ${MIN_CONTENT_CHARS}`);
        }
        const description = contentText(course?.description);
        if (description.length >= 40 && text.includes(description)) {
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
        return { ok: false, slug: safe, errors: check.errors, language: check.language, expectedLanguage: check.expectedLanguage };
    }

    const existed = fs.existsSync(target);
    fs.mkdirSync(path.resolve(dir), { recursive: true });
    fs.writeFileSync(target, html.trim() + '\n');

    const slugs = readAuthoredSlugs({ file: listFile });
    const alreadySellable = slugs.has(safe);
    slugs.add(safe);
    writeAuthoredSlugs(slugs, { file: listFile });

    return {
        ok: true,
        slug: safe,
        language: check.language,
        chars: check.chars,
        replaced: existed,
        alreadySellable,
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
