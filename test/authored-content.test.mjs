import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    checkAuthoredContent,
    acceptAuthoredContent,
    reportSellableContent
} from '../src/sales/authored-content.mjs';
import { loadCourseCatalog } from '../src/sales/course-catalog.mjs';
import {
    courseContentFile,
    isCourseSellable,
    readAuthoredSlugs
} from '../src/sales/course-content.mjs';

const catalog = loadCourseCatalog();
const EN_SLUG = 'financial-risk-manager-test-bank';
const OTHER_EN_SLUG = 'solidworks-certification-preptest';
const FR_COURSE_SLUG = 'sitecore-content-management-training-certification-preptest';

const ENGLISH_GUIDE = `<p><strong>Financial risk — study guide</strong></p>
<p>This guide covers the ideas that a financial risk manager exam tests. Each unit gives you the key terms, a short explanation and questions to check your own work. Read the unit, then try the task without looking at the notes. The exam expects you to know the definitions and to apply them to a short case.</p>
<p><strong>Unit 1 — Market risk</strong></p>
<ul>
<li>Value at risk is a number that estimates the loss a portfolio can have in a set time with a set confidence level.</li>
<li>Stress testing asks what happens to the portfolio when prices move in an extreme way.</li>
<li>You should check the model and the data before you trust the result.</li>
</ul>
<p><strong>Self-check</strong></p>
<ul>
<li>What does value at risk measure? Answer: the loss a portfolio can have in a set time with a set confidence level.</li>
<li>Why do you run a stress test? Answer: to see the loss in an extreme market move.</li>
</ul>`;

const FRENCH_GUIDE = `<p><strong>Risque financier — guide d’étude</strong></p>
<p>Ce guide vous donne un parcours clair pour préparer votre examen. Chaque unité explique les notions avec des exemples et vous donne des tâches pour vérifier votre travail. Lisez l’unité, puis faites l’exercice sans regarder vos notes. Dans cette unité, vous apprenez les définitions et vous les appliquez à un cas court.</p>
<p><strong>Unité 1 — Le risque de marché</strong></p>
<ul>
<li>La valeur à risque est un nombre qui estime la perte d’un portefeuille dans un temps donné avec un niveau de confiance donné.</li>
<li>Le test de stress demande ce qui arrive au portefeuille quand les prix bougent d’une façon extrême.</li>
<li>Vous devez vérifier le modèle et les données avant de faire confiance au résultat.</li>
</ul>
<p><strong>Auto-évaluation</strong></p>
<ul>
<li>Que mesure la valeur à risque ? Réponse : la perte d’un portefeuille dans un temps donné avec un niveau de confiance donné.</li>
<li>Pourquoi faites-vous un test de stress ? Réponse : pour voir la perte dans un marché extrême.</li>
</ul>`;

function tempEnv() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authored-content-'));
    const listFile = path.join(dir, 'authored-courses.json');
    const contentDir = path.join(dir, 'courses');
    fs.mkdirSync(contentDir, { recursive: true });
    return { dir: contentDir, listFile };
}

function writeSource(text) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'authored-source-')), 'guide.html');
    fs.writeFileSync(file, text);
    return file;
}

test('the repo sellable courses all have valid content', () => {
    const report = reportSellableContent();
    assert.equal(report.ok, true);
    assert.equal(report.sellableCount, 3);
    assert.deepEqual(report.present, [...readAuthoredSlugs()].sort());
    assert.deepEqual(report.missing, []);
    assert.deepEqual(report.invalid, []);
    assert.deepEqual(report.lackingContent, []);
});

test('a valid source file is accepted by slug and makes the course sellable', () => {
    const { dir, listFile } = tempEnv();
    const source = writeSource(ENGLISH_GUIDE);

    const result = acceptAuthoredContent({ slug: EN_SLUG, file: source, dir, listFile });
    assert.equal(result.ok, true, result.errors?.join('; '));
    assert.equal(result.language, 'en');
    assert.equal(result.replaced, false);
    assert.equal(result.alreadySellable, false);
    assert.ok(result.chars >= 400);

    assert.equal(fs.readFileSync(courseContentFile(EN_SLUG, { dir }), 'utf8'), ENGLISH_GUIDE.trim() + '\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(listFile, 'utf8')), { slugs: [EN_SLUG] });

    assert.equal(isCourseSellable(EN_SLUG, { dir, sellableFile: listFile }), true);
    assert.equal(isCourseSellable(EN_SLUG), false, 'another directory does not change the default repo state');

    const report = reportSellableContent({ dir, listFile, catalog });
    assert.equal(report.ok, true);
    assert.deepEqual(report.present, [EN_SLUG]);
    assert.deepEqual(report.lackingContent, []);

    const again = acceptAuthoredContent({ slug: EN_SLUG, file: source, dir, listFile });
    assert.equal(again.ok, true);
    assert.equal(again.replaced, true);
    assert.equal(again.alreadySellable, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(listFile, 'utf8')), { slugs: [EN_SLUG] });
});

test('content in the wrong language is rejected and nothing is written', () => {
    const { dir, listFile } = tempEnv();
    const course = catalog.bySlug[EN_SLUG];
    const check = checkAuthoredContent({ course, html: FRENCH_GUIDE });
    assert.equal(check.ok, false);
    assert.equal(check.language, 'fr');
    assert.equal(check.expectedLanguage, 'en');
    assert.ok(check.errors.some((error) => error.startsWith('language:')), check.errors.join('; '));

    const source = writeSource(FRENCH_GUIDE);
    const result = acceptAuthoredContent({ slug: EN_SLUG, file: source, dir, listFile });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.startsWith('language:')));
    assert.equal(fs.existsSync(courseContentFile(EN_SLUG, { dir })), false);
    assert.equal(fs.existsSync(listFile), false);
});

test('bad format is rejected: scripts, attributes, links, unbalanced tags, short text', () => {
    const course = catalog.bySlug[EN_SLUG];
    const cases = [
        [`${ENGLISH_GUIDE}<script>alert(1)</script>`, 'scripts'],
        [ENGLISH_GUIDE.replace('<p><strong>Financial', '<p onclick="x"><strong>Financial'), 'attributes'],
        [`${ENGLISH_GUIDE}<p>See https://example.com for more.</p>`, 'links'],
        ['<p><strong>Unclosed paragraph</p>', 'unbalanced'],
        ['<p>Hello there.</p>', 'too short']
    ];
    for (const [html, label] of cases) {
        const check = checkAuthoredContent({ course, html });
        assert.equal(check.ok, false, `${label} content must be rejected`);
        assert.ok(check.errors.length > 0, `${label} must state a reason`);
    }

    const short = checkAuthoredContent({ course, html: '<p>Hello there.</p>' });
    assert.ok(short.errors.some((error) => error.includes('too short')), short.errors.join('; '));

    const repeated = checkAuthoredContent({ course, html: `<p>${catalog.bySlug[EN_SLUG].description}</p>` });
    assert.ok(repeated.errors.some((error) => error.includes('catalog description')), repeated.errors.join('; '));
});

test('unknown slugs and missing source files are rejected', () => {
    const { dir, listFile } = tempEnv();
    const source = writeSource(ENGLISH_GUIDE);

    const unknown = acceptAuthoredContent({ slug: 'no-such-course', file: source, dir, listFile });
    assert.equal(unknown.ok, false);
    assert.ok(unknown.errors[0].includes('unknown course slug'));

    const missing = acceptAuthoredContent({ slug: EN_SLUG, file: path.join(dir, 'does-not-exist.html'), dir, listFile });
    assert.equal(missing.ok, false);
    assert.ok(missing.errors[0].includes('cannot read source file'));
    assert.equal(fs.existsSync(listFile), false);
});

test('the report lists sellable courses that lack valid content', () => {
    const { dir, listFile } = tempEnv();
    fs.writeFileSync(listFile, JSON.stringify({
        slugs: [EN_SLUG, OTHER_EN_SLUG, FR_COURSE_SLUG, 'no-such-course']
    }));
    fs.writeFileSync(courseContentFile(EN_SLUG, { dir }), ENGLISH_GUIDE);
    fs.writeFileSync(courseContentFile(FR_COURSE_SLUG, { dir }), FRENCH_GUIDE);

    const report = reportSellableContent({ dir, listFile, catalog });
    assert.equal(report.ok, false);
    assert.equal(report.sellableCount, 4);
    assert.deepEqual(report.present, [EN_SLUG]);
    assert.deepEqual(report.missing, [OTHER_EN_SLUG]);
    assert.deepEqual(report.invalid.map((entry) => entry.slug).sort(), ['no-such-course', FR_COURSE_SLUG].sort());
    assert.deepEqual(report.lackingContent, [FR_COURSE_SLUG, OTHER_EN_SLUG, 'no-such-course'].sort());
    const languageProblem = report.invalid.find((entry) => entry.slug === FR_COURSE_SLUG);
    assert.ok(languageProblem.errors.some((error) => error.startsWith('language:')));
});

test('a sellable slug without its content file stays closed to checkout', () => {
    const { dir, listFile } = tempEnv();
    fs.writeFileSync(listFile, JSON.stringify({ slugs: [OTHER_EN_SLUG] }));

    assert.equal(isCourseSellable(OTHER_EN_SLUG, { dir, sellableFile: listFile }), false);
    fs.writeFileSync(courseContentFile(OTHER_EN_SLUG, { dir }), ENGLISH_GUIDE);
    assert.equal(isCourseSellable(OTHER_EN_SLUG, { dir, sellableFile: listFile }), true);
    assert.equal(isCourseSellable(EN_SLUG, { dir, sellableFile: listFile }), false);
});
