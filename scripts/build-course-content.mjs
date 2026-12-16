#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

import { loadCourseCatalog } from '../src/sales/course-catalog.mjs';

/**
 * Build the paid course content files.
 *
 * Each file in `content/courses/<slug>.html` is a study guide for one catalog
 * course, written in the language of that course (detected from its title and
 * description). The study units come from the course's own syllabus topics.
 *
 * Courses with no description have no source text, so this builder skips them
 * and requires their hand-authored file to exist already.
 *
 * Only text-level tags are written (p, ul, ol, li, strong, em, br), so the
 * material sanitizer keeps every word and drops nothing it needs to.
 */

export const DEFAULT_CONTENT_DIR = path.join(process.cwd(), 'content', 'courses');

const LANGUAGE_DICTIONARIES = {
    en: /\b(the|and|of|to|is|for|with|you|your|this|that|course|learn|exam|prepare)\b/gi,
    fr: /\b(le|la|les|des|du|un|une|et|pour|vous|votre|cours|avec|dans|sur|ce|cette|qui|que|sont|être|apprendre|préparer|examen|au|aux|par|plus)\b/gi,
    es: /\b(el|la|los|las|un|una|y|para|usted|su|curso|con|en|del|que|por|aprender|preparar|examen|este|esta|como|certificación|más)\b/gi,
    tr: /\b(ve|bir|ile|için|bu|kurs|sınav|olarak|daha)\b/gi
};

/** Detect the language of a course from its title and description. */
export function detectCourseLanguage(course) {
    const text = `${course?.title || ''} ${course?.description || ''}`.replace(/<[^>]+>/g, ' ');
    const scores = {};
    for (const [lang, pattern] of Object.entries(LANGUAGE_DICTIONARIES)) {
        scores[lang] = (text.match(pattern) || []).length;
    }
    if (/[ñ¿¡]/i.test(text)) scores.es += 15;
    if (/[àâçéèêëîïôùûüœ]/i.test(text)) scores.fr += 10;
    if (/[şğıİ]/i.test(text)) scores.tr += 15;
    let best = 'en';
    for (const lang of Object.keys(LANGUAGE_DICTIONARIES)) {
        if (lang !== 'en' && scores[lang] > scores[best] && scores[lang] > 8) best = lang;
    }
    return best;
}

const TEMPLATES = {
    en: {
        guide: 'study guide',
        intro: (title) => `This guide gives you a clear path through ${title}. Each study unit below names one topic from the course syllabus, explains what to learn, and gives you tasks to check your own work. Use it together with your notes and practice questions. It is independent study support, not an official exam paper.`,
        practice: (n) => `The course lists ${n} practice questions. Plan to attempt them after you finish the study units.`,
        units: 'Study units',
        unitLabel: (n, heading) => `Unit ${n} — ${heading}`,
        selfCheck: 'Self-check',
        check: [
            (h) => `Explain ${h} in your own words. Give one example from your work or study.`,
            (h) => `List two common mistakes people make in ${h}. Write the correct approach for each one.`,
            (h) => `Connect ${h} with another topic in this course. Explain the link in two sentences.`
        ],
        planTitle: 'Study plan',
        plan: [
            'Study one unit at a time. Close the page and write a short summary from memory when you finish.',
            'Review each summary after one day, then after three days, then after one week.',
            'After all units, attempt the practice questions without notes. Mark every wrong answer and return to its unit.',
            'On the day before the exam, read only your own summaries and the self-check tasks.'
        ],
        checklistTitle: 'Exam-day checklist',
        checklist: [
            'Read each question fully and find the key word before you choose an answer.',
            'Answer the easy questions first. Mark hard ones and return to them later.',
            'Use the process of elimination when two answers look close.',
            'Keep time at the end to check that every question has an answer.'
        ]
    },
    fr: {
        guide: 'guide d’étude',
        intro: (title) => `Ce guide vous donne un parcours clair dans le cours ${title}. Chaque unité d’étude ci-dessous nomme un thème du programme, explique quoi apprendre et vous donne des tâches pour vérifier votre travail. Utilisez-le avec vos notes et vos questions d’entraînement. C’est un support d’étude indépendant, pas un sujet d’examen officiel.`,
        practice: (n) => `Le cours indique ${n} questions d’entraînement. Prévoyez de les traiter après les unités d’étude.`,
        units: 'Unités d’étude',
        unitLabel: (n, heading) => `Unité ${n} — ${heading}`,
        selfCheck: 'Auto-évaluation',
        check: [
            (h) => `Expliquez ${h} avec vos propres mots. Donnez un exemple tiré de votre travail ou de vos études.`,
            (h) => `Citez deux erreurs fréquentes dans ${h}. Écrivez pour chacune la bonne démarche.`,
            (h) => `Reliez ${h} à un autre thème du cours. Expliquez le lien en deux phrases.`
        ],
        planTitle: 'Plan d’étude',
        plan: [
            'Étudiez une unité à la fois. À la fin, fermez la page et écrivez un court résumé de mémoire.',
            'Révisez chaque résumé après un jour, puis après trois jours, puis après une semaine.',
            'Après toutes les unités, faites les questions d’entraînement sans notes. Notez chaque erreur et revenez à son unité.',
            'La veille de l’examen, relisez seulement vos résumés et les tâches d’auto-évaluation.'
        ],
        checklistTitle: 'Liste de contrôle du jour de l’examen',
        checklist: [
            'Lisez chaque question en entier et repérez le mot clé avant de répondre.',
            'Répondez d’abord aux questions faciles. Marquez les questions difficiles et revenez-y plus tard.',
            'Utilisez l’élimination quand deux réponses se ressemblent.',
            'Gardez du temps à la fin pour vérifier que chaque question a une réponse.'
        ]
    },
    es: {
        guide: 'guía de estudio',
        intro: (title) => `Esta guía le da un camino claro por el curso ${title}. Cada unidad de estudio siguiente nombra un tema del programa, explica qué aprender y le da tareas para comprobar su trabajo. Úsela junto con sus apuntes y sus preguntas de práctica. Es un apoyo de estudio independiente, no un examen oficial.`,
        practice: (n) => `El curso indica ${n} preguntas de práctica. Planifique hacerlas después de las unidades de estudio.`,
        units: 'Unidades de estudio',
        unitLabel: (n, heading) => `Unidad ${n} — ${heading}`,
        selfCheck: 'Comprobación',
        check: [
            (h) => `Explique ${h} con sus propias palabras. Dé un ejemplo de su trabajo o de sus estudios.`,
            (h) => `Escriba dos errores comunes en ${h}. Indique el enfoque correcto para cada uno.`,
            (h) => `Relacione ${h} con otro tema del curso. Explique la relación en dos frases.`
        ],
        planTitle: 'Plan de estudio',
        plan: [
            'Estudie una unidad cada vez. Al terminar, cierre la página y escriba un resumen breve de memoria.',
            'Repase cada resumen al día siguiente, a los tres días y a la semana.',
            'Después de todas las unidades, haga las preguntas de práctica sin apuntes. Marque cada error y vuelva a su unidad.',
            'El día antes del examen, lea solo sus resúmenes y las tareas de comprobación.'
        ],
        checklistTitle: 'Lista para el día del examen',
        checklist: [
            'Lea cada pregunta completa y busque la palabra clave antes de responder.',
            'Responda primero las preguntas fáciles. Marque las difíciles y vuelva a ellas después.',
            'Use la eliminación cuando dos respuestas parezcan parecidas.',
            'Reserve tiempo al final para comprobar que toda pregunta tenga respuesta.'
        ]
    },
    tr: {
        guide: 'çalışma rehberi',
        intro: (title) => `Bu rehber, ${title} kursunda size net bir yol çizer. Aşağıdaki her çalışma birimi müfredattaki bir konuyu adlandırır, ne öğrenmeniz gerektiğini açıklar ve kendi çalışmanızı kontrol etmeniz için görevler verir. Rehberi notlarınız ve pratik sorularınızla birlikte kullanın. Bağımsız bir çalışma desteğidir; resmi bir sınav kâğıdı değildir.`,
        practice: (n) => `Kursta ${n} pratik soru listelenir. Çalışma birimlerini bitirdikten sonra bunları çözmeyi planlayın.`,
        units: 'Çalışma birimleri',
        unitLabel: (n, heading) => `Birim ${n} — ${heading}`,
        selfCheck: 'Kendi kendine kontrol',
        check: [
            (h) => `${h} konusunu kendi kelimelerinizle açıklayın. İşinizden veya çalışmanızdan bir örnek verin.`,
            (h) => `${h} konusunda insanların sık yaptığı iki hatayı yazın. Her biri için doğru yaklaşımı yazın.`,
            (h) => `${h} konusunu bu kurstaki başka bir konuyla bağlayın. Bağlantıyı iki cümleyle açıklayın.`
        ],
        planTitle: 'Çalışma planı',
        plan: [
            'Bir seferde bir birim çalışın. Bitirdiğinizde sayfayı kapatın ve kısa bir özet yazın.',
            'Her özeti bir gün sonra, üç gün sonra ve bir hafta sonra tekrar edin.',
            'Tüm birimlerden sonra pratik soruları notsuz çözün. Yanlış cevapları işaretleyin ve ilgili birime dönün.',
            'Sınavdan önceki gün yalnızca kendi özetlerinizi ve kendi kendine kontrol görevlerini okuyun.'
        ],
        checklistTitle: 'Sınav günü kontrol listesi',
        checklist: [
            'Her soruyu tam okuyun ve cevap vermeden önce anahtar kelimeyi bulun.',
            'Kolay soruları önce yanıtlayın. Zor soruları işaretleyip sonra dönün.',
            'İki cevap birbirine yakınsa eleme yöntemini kullanın.',
            'Sonunda her sorunun bir cevabı olduğunu kontrol etmek için zaman ayırın.'
        ]
    }
};

export function escapeContentHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function decodeEntities(text) {
    return String(text ?? '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&rsquo;|&#8217;/gi, "'")
        .replace(/&ldquo;|&rdquo;/gi, '"')
        .replace(/&ndash;|&mdash;/gi, '-');
}

function plainText(html) {
    return decodeEntities(
        String(html ?? '')
            .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1\s*>/gi, ' ')
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<[^>]+>/g, ' ')
    )
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function splitTopic(text) {
    const clean = plainText(text);
    if (!clean) return null;
    const match = clean.match(/^(.{2,90}?)\s*(?::|–|—| - )\s+(.+)$/);
    if (match) {
        return { heading: match[1].replace(/[.:;,-]+$/, '').trim(), body: match[2].trim() };
    }
    const heading = clean.length > 90 ? clean.slice(0, 87).replace(/\s+\S*$/, '') + '...' : clean;
    return { heading, body: clean };
}

export function topicsFromCourse(course) {
    const description = String(course?.description || '');
    const topics = [];
    for (const match of description.matchAll(/<li>([\s\S]*?)<\/li>/gi)) {
        const topic = splitTopic(match[1]);
        if (topic) topics.push(topic);
    }
    if (topics.length) return topics;

    const paragraphs = [...description.matchAll(/<p>([\s\S]*?)<\/p>/gi)]
        .map((match) => plainText(match[1]))
        .filter((text) => text.length >= 40);
    return paragraphs.map((text, index) => {
        const firstSentence = text.split(/(?<=[.!?])\s+/)[0] || text;
        const heading = firstSentence.length > 90
            ? `Part ${index + 1} — ` + firstSentence.slice(0, 70).replace(/\s+\S*$/, '') + '...'
            : firstSentence.replace(/[.!?]+$/, '');
        return { heading, body: text };
    });
}

export function buildCourseContent(course) {
    const title = String(course?.title || course?.slug || 'Course').trim();
    const language = detectCourseLanguage(course);
    const t = TEMPLATES[language] || TEMPLATES.en;
    const topics = topicsFromCourse(course).slice(0, 12);
    const practiceCount = Number(course?.practice_test_count) || 0;

    const lines = [];
    lines.push(`<p><strong>${escapeContentHtml(`${title} — ${t.guide}`)}</strong></p>`);
    lines.push(`<p>${escapeContentHtml(t.intro(title))}</p>`);
    if (practiceCount > 0) {
        lines.push(`<p>${escapeContentHtml(t.practice(practiceCount))}</p>`);
    }

    lines.push(`<p><strong>${escapeContentHtml(t.units)}</strong></p>`);
    topics.forEach((topic, index) => {
        lines.push(`<p><strong>${escapeContentHtml(t.unitLabel(index + 1, topic.heading))}</strong></p>`);
        if (topic.body && topic.body !== topic.heading) {
            lines.push(`<p>${escapeContentHtml(topic.body)}</p>`);
        }
        lines.push(`<p><strong>${escapeContentHtml(t.selfCheck)}</strong></p>`);
        lines.push('<ul>');
        for (const task of t.check) {
            lines.push(`<li>${escapeContentHtml(task(topic.heading))}</li>`);
        }
        lines.push('</ul>');
    });

    lines.push(`<p><strong>${escapeContentHtml(t.planTitle)}</strong></p>`);
    lines.push('<ol>');
    for (const step of t.plan) lines.push(`<li>${escapeContentHtml(step)}</li>`);
    lines.push('</ol>');

    lines.push(`<p><strong>${escapeContentHtml(t.checklistTitle)}</strong></p>`);
    lines.push('<ul>');
    for (const item of t.checklist) lines.push(`<li>${escapeContentHtml(item)}</li>`);
    lines.push('</ul>');

    return lines.join('\n') + '\n';
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const catalog = loadCourseCatalog();
    try {
        fs.mkdirSync(DEFAULT_CONTENT_DIR, { recursive: true });
        let generated = 0;
        let kept = 0;
        for (const course of catalog.courses) {
            const file = path.join(DEFAULT_CONTENT_DIR, `${course.slug}.html`);
            if (!String(course.description || '').trim()) {
                if (!fs.existsSync(file)) {
                    throw new Error(`Course ${course.slug} has no description; add its authored content file at ${file}`);
                }
                kept += 1;
                continue;
            }
            fs.writeFileSync(file, buildCourseContent(course));
            generated += 1;
        }
        console.log(JSON.stringify({ ok: true, courses: catalog.courses.length, generated, kept }, null, 2));
    } catch (error) {
        console.error(`build-course-content: ${error.message}`);
        process.exit(1);
    }
}
