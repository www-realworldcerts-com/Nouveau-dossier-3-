#!/usr/bin/env node
import fs from 'node:fs';

import { DEFAULT_AUTHORED_LIST_FILE, DEFAULT_COURSE_CONTENT_DIR } from '../src/sales/course-content.mjs';
import { acceptAuthoredContent, reportSellableContent } from '../src/sales/authored-content.mjs';

/**
 * Accept and check authored course content by slug.
 *
 * Usage:
 *   node scripts/authored-course-content.mjs add <slug> <source-file>
 *   node scripts/authored-course-content.mjs report
 *   node scripts/authored-course-content.mjs check
 *
 * Options:
 *   --dir <dir>      content directory (default content/courses)
 *   --list <file>    sellable list (default content/authored-courses.json)
 *   --json           machine-readable output
 *   --strict         exit 1 when a sellable course lacks valid content
 */

const USAGE = `Usage:
  node scripts/authored-course-content.mjs add <slug> <source-file> [--dir <dir>] [--list <file>] [--json]
  node scripts/authored-course-content.mjs report [--dir <dir>] [--list <file>] [--json] [--strict]
  node scripts/authored-course-content.mjs check [--dir <dir>] [--list <file>] [--json]

add     check a source file (format and language) and install it for <slug>
report  list sellable courses and which ones lack valid content
check   same report, exit 1 when a sellable course lacks valid content
`;

const argv = process.argv.slice(2);
const options = { json: false, strict: false, dir: DEFAULT_COURSE_CONTENT_DIR, listFile: DEFAULT_AUTHORED_LIST_FILE };
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--help' || arg === '-h') { process.stdout.write(USAGE); process.exit(0); }
    else if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--list') options.listFile = argv[++i];
    else if (arg.startsWith('--')) { console.error(`Unknown option: ${arg}\n\n${USAGE}`); process.exit(1); }
    else positional.push(arg);
}

const command = positional[0] || 'report';

function printReport(report) {
    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }
    console.log(`Sellable courses: ${report.sellableCount}`);
    console.log(`With valid content: ${report.present.length}`);
    for (const slug of report.present) console.log(`  ok       ${slug}`);
    console.log(`Lacking content: ${report.lackingContent.length}`);
    for (const slug of report.missing) console.log(`  missing  ${slug}`);
    for (const entry of report.invalid) {
        console.log(`  invalid  ${entry.slug}`);
        for (const error of entry.errors) console.log(`           - ${error}`);
    }
    console.log(report.ok ? 'Every sellable course has valid content.' : 'Some sellable courses lack valid content.');
}

if (command === 'add') {
    const slug = positional[1];
    const source = positional[2];
    if (!slug || !source) {
        console.error(USAGE);
        process.exit(1);
    }
    const result = acceptAuthoredContent({ slug, file: source, dir: options.dir, listFile: options.listFile });
    if (options.json) {
        console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
        console.log(`Accepted ${result.slug} (${result.language}, ${result.chars} characters).`);
        console.log(`Content file: ${result.contentFile}`);
        console.log(`Sellable list: ${result.sellableFile}`);
    } else {
        console.error(`Rejected ${result.slug || '(no slug)'}:`);
        for (const error of result.errors) console.error(`  - ${error}`);
    }
    process.exit(result.ok ? 0 : 1);
}

if (command === 'report' || command === 'check') {
    const report = reportSellableContent({ dir: options.dir, listFile: options.listFile });
    printReport(report);
    const strict = options.strict || command === 'check';
    process.exit(strict && !report.ok ? 1 : 0);
}

if (command === 'help') {
    process.stdout.write(USAGE);
    process.exit(0);
}

console.error(`Unknown command: ${command}\n\n${USAGE}`);
process.exit(1);
