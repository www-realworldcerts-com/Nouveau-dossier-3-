import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildCourseContent, topicsFromCourse } from '../scripts/build-course-content.mjs';
import { loadCourseCatalog } from '../src/sales/course-catalog.mjs';
import { detectCourseLanguage } from '../src/sales/course-language.mjs';
import { courseMaterialFor, sanitizeCourseMaterial } from '../src/financial/fulfillment-service.mjs';
import { AUTHORED_COURSE_SLUGS, courseContentFile, isCourseSellable, loadCourseContent } from '../src/sales/course-content.mjs';

const ALLOWED_TAGS = new Set(['p', 'br', 'ul', 'ol', 'li', 'strong', 'em']);

test('every catalog course has a non-empty content file that is not the catalog description', () => {
    const catalog = loadCourseCatalog();
    assert.equal(catalog.courses.length, 298);
    const dir = path.join(process.cwd(), 'content', 'courses');
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.html')).sort();
    assert.equal(files.length, catalog.courses.length, 'one content file per course, no extras');

    for (const course of catalog.courses) {
        const file = courseContentFile(course.slug, { dir });
        assert.ok(file && fs.existsSync(file), `missing content file for ${course.slug}`);
        const html = fs.readFileSync(file, 'utf8');
        assert.ok(html.trim().length > 400, `${course.slug} content is too small`);
        if (course.description.trim()) {
            assert.ok(!html.includes(course.description), `${course.slug} repeats the catalog description verbatim`);
        }
        assert.ok(!html.includes('http://') && !html.includes('https://'), `${course.slug} has an external link`);
        assert.ok(!/<\/?(?:script|style|iframe|img|a)\b/i.test(html), `${course.slug} has a forbidden tag`);
        for (const match of html.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)) {
            assert.ok(ALLOWED_TAGS.has(match[1].toLowerCase()), `${course.slug} uses tag ${match[1]}`);
        }
        assert.equal(sanitizeCourseMaterial(html), html.trim(), `${course.slug} must pass the sanitizer unchanged`);
    }
});

test('each guide uses the language of its course', () => {
    const catalog = loadCourseCatalog();
    const byLanguage = { en: [], fr: [], es: [], tr: [] };
    for (const course of catalog.courses) {
        const lang = detectCourseLanguage(course);
        assert.ok(byLanguage[lang], `unexpected language ${lang} for ${course.slug}`);
        byLanguage[lang].push(course.slug);
    }
    assert.equal(byLanguage.es.length, 7);
    assert.equal(byLanguage.fr.length, 6);
    assert.equal(byLanguage.tr.length, 1);
    assert.equal(byLanguage.en.length, 284);

    const markers = {
        en: 'study guide',
        fr: 'guide d’étude',
        es: 'guía de estudio',
        tr: 'çalışma rehberi'
    };
    const otherMarkers = {
        en: ['guide d’étude', 'guía de estudio', 'çalışma rehberi'],
        fr: ['study guide', 'guía de estudio', 'çalışma rehberi'],
        es: ['study guide', 'guide d’étude', 'çalışma rehberi'],
        tr: ['study guide', 'guide d’étude', 'guía de estudio']
    };

    const noDescription = new Set(catalog.courses.filter((course) => !course.description.trim()).map((course) => course.slug));
    for (const [lang, slugs] of Object.entries(byLanguage)) {
        for (const slug of slugs) {
            if (noDescription.has(slug)) continue;
            const html = fs.readFileSync(courseContentFile(slug), 'utf8');
            assert.ok(html.includes(markers[lang]), `${slug} (${lang}) misses its language marker`);
            for (const bad of otherMarkers[lang]) {
                assert.ok(!html.includes(bad), `${slug} (${lang}) contains ${bad}`);
            }
        }
    }
});

test('the generated units and labels stay in the course language', () => {
    const catalog = loadCourseCatalog();
    const french = catalog.courses.find((course) => course.slug === 'tests-psychotechniques-m-moire-intelligence-logique-etc');
    const spanish = catalog.courses.find((course) => course.slug === 'comptia-cloud-certificaci-n-2025-domina-la-nube');
    const turkish = catalog.courses.find((course) => course.slug === 'etik-hacking-ve-yapay-zeka-entegrasyonunda-ustala-ma');
    const english = catalog.bySlug['financial-risk-manager-test-bank'];

    assert.equal(detectCourseLanguage(french), 'fr');
    assert.equal(detectCourseLanguage(spanish), 'es');
    assert.equal(detectCourseLanguage(turkish), 'tr');
    assert.equal(detectCourseLanguage(english), 'en');

    const frHtml = buildCourseContent(french);
    assert.match(frHtml, /Unités d’étude/);
    assert.match(frHtml, /Auto-évaluation/);
    assert.match(frHtml, /Plan d’étude/);
    assert.match(frHtml, /Unité 1 — /);
    assert.ok(!/Study units|Self-check|Study plan/.test(frHtml));

    const esHtml = buildCourseContent(spanish);
    assert.match(esHtml, /Unidades de estudio/);
    assert.match(esHtml, /Comprobación/);
    assert.match(esHtml, /Plan de estudio/);
    assert.match(esHtml, /Unidad 1 — /);
    assert.ok(!/Study units|Self-check|Study plan/.test(esHtml));

    const trHtml = buildCourseContent(turkish);
    assert.match(trHtml, /Çalışma birimleri/);
    assert.match(trHtml, /Kendi kendine kontrol/);
    assert.match(trHtml, /Çalışma planı/);
    assert.match(trHtml, /Birim 1 — /);
    assert.ok(!/Study units|Self-check|Study plan/.test(trHtml));
});

test('the three courses without a description carry real authored subject content', () => {
    const catalog = loadCourseCatalog();
    const authored = catalog.courses.filter((course) => !course.description.trim()).map((course) => course.slug).sort();
    assert.deepEqual(authored, [
        'anab-accredited-food-handler-certification-preptest',
        'sitecore-content-management-training-certification-preptest',
        'solidworks-certification-preptest'
    ]);
    for (const slug of authored) {
        const course = catalog.bySlug[slug];
        assert.equal(String(course.description).trim(), '', `${slug} is expected to have no description`);
        assert.deepEqual(topicsFromCourse(course), []);

        const html = fs.readFileSync(courseContentFile(slug), 'utf8');
        assert.ok(!/Exam scope for|Core terms and definitions|Practice questions and error log/.test(html),
            `${slug} still has generic setup units`);
        assert.ok(html.length > 4000, `${slug} authored guide is too short`);
        assert.match(html, /<strong>Self-check<\/strong>/);
        assert.match(html, /Answer:/);
    }

    const solidworks = fs.readFileSync(courseContentFile('solidworks-certification-preptest'), 'utf8');
    assert.match(solidworks, /fully defined/);
    assert.match(solidworks, /concentric/);
    assert.match(solidworks, /design table/i);
    assert.match(solidworks, /section view/);

    const food = fs.readFileSync(courseContentFile('anab-accredited-food-handler-certification-preptest'), 'utf8');
    assert.match(food, /41°F to 135°F/);
    assert.match(food, /165°F/);
    assert.match(food, /HACCP/);
    assert.match(food, /handwashing|Wash hands/i);

    const sitecore = fs.readFileSync(courseContentFile('sitecore-content-management-training-certification-preptest'), 'utf8');
    assert.match(sitecore, /Standard Values/);
    assert.match(sitecore, /placeholder/i);
    assert.match(sitecore, /workflow/i);
    assert.match(sitecore, /web database/);
});

test('courseMaterialFor serves the course content file, not the catalog description', () => {
    const material = courseMaterialFor('financial-risk-manager-test-bank');
    assert.match(material.html, /study guide/);
    assert.match(material.html, /Self-check/);
    assert.match(material.text, /Study units/);
    assert.ok(!material.html.includes('interactive multiple-choice questions'));

    const food = courseMaterialFor('anab-accredited-food-handler-certification-preptest');
    assert.match(food.html, /temperature danger zone/i);
});

test('content files cannot escape the content directory or serve unknown slugs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'course-content-'));
    assert.equal(courseContentFile('../package.json', { dir }), null);
    assert.equal(courseContentFile('a/b', { dir }), null);
    assert.equal(courseContentFile('', { dir }), null);
    assert.equal(loadCourseContent('no-such-course', { dir }), null);
    assert.equal(courseMaterialFor('no-such-course'), null);
});

test('checkout is open only for courses with a hand-authored guide file', () => {
    const catalog = loadCourseCatalog();
    assert.deepEqual([...AUTHORED_COURSE_SLUGS].sort(), [
        'anab-accredited-food-handler-certification-preptest',
        'sitecore-content-management-training-certification-preptest',
        'solidworks-certification-preptest'
    ]);

    for (const course of catalog.courses) {
        assert.equal(isCourseSellable(course.slug), AUTHORED_COURSE_SLUGS.has(course.slug), course.slug);
    }
    assert.equal(catalog.courses.filter((course) => isCourseSellable(course.slug)).length, 3);
    assert.equal(isCourseSellable('financial-risk-manager-test-bank'), false, 'a generated guide is not sellable');
    assert.equal(isCourseSellable('no-such-course'), false);

    // The gate also needs the file on disk: an authored slug with no file is closed.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'course-sellable-'));
    assert.equal(isCourseSellable('solidworks-certification-preptest', { dir }), false);
    fs.writeFileSync(path.join(dir, 'solidworks-certification-preptest.html'), '<p>Real content</p>');
    assert.equal(isCourseSellable('solidworks-certification-preptest', { dir }), true);
});

test('the content builder keeps a guide free of scripts and links even when a topic has them', () => {
    const html = buildCourseContent({
        slug: 'sample',
        title: 'Sample <Course>',
        description: '<ul><li><p><strong>Topic:</strong> See <a href="https://example.com">notes</a> <script>alert(1)</script><img src="x.png"></p></li></ul>'
    });
    assert.ok(!html.includes('<a '));
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('https://'));
    assert.match(html, /Sample &lt;Course&gt;/);
    assert.equal(sanitizeCourseMaterial(html), html.trim());
});
