#!/usr/bin/env node

/**
 * diagnose.mjs — Full system diagnostic for career-ops.
 *
 * Runs every health check in one shot, then prints a single pass/fail summary.
 *
 * Sections:
 *   1. Environment + setup     (delegates to doctor.mjs)
 *   2. CV & profile sync       (delegates to cv-sync-check.mjs)
 *   3. Pipeline integrity      (delegates to verify-pipeline.mjs)
 *   4. Playwright launch probe (inline — actually launches chromium)
 *   5. portals.yml lint        (inline — YAML parse + required keys)
 *
 * Exit codes:
 *   0 = all sections passed
 *   1 = at least one section failed
 */

import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = __dirname;

const isTTY = process.stdout.isTTY;
const green = (s) => isTTY ? `\x1b[32m${s}\x1b[0m` : s;
const red = (s) => isTTY ? `\x1b[31m${s}\x1b[0m` : s;
const yellow = (s) => isTTY ? `\x1b[33m${s}\x1b[0m` : s;
const dim = (s) => isTTY ? `\x1b[2m${s}\x1b[0m` : s;
const bold = (s) => isTTY ? `\x1b[1m${s}\x1b[0m` : s;

function header(title) {
  const bar = '─'.repeat(60);
  console.log('');
  console.log(dim(bar));
  console.log(`${bold(title)}`);
  console.log(dim(bar));
}

function runScript(scriptName) {
  const scriptPath = join(projectRoot, scriptName);
  if (!existsSync(scriptPath)) {
    return { pass: false, label: `${scriptName} not found`, skipped: true };
  }
  const result = spawnSync(process.execPath, [scriptPath], {
    stdio: 'inherit',
    cwd: projectRoot,
  });
  return { pass: result.status === 0, label: scriptName };
}

async function probePlaywright() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return { pass: false, label: 'Playwright module not installed', fix: 'npm install' };
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.setContent('<html><body>ok</body></html>');
    const text = await page.evaluate(() => document.body.textContent);
    await browser.close();
    if (text !== 'ok') {
      return { pass: false, label: 'Playwright page eval returned unexpected output' };
    }
    return { pass: true, label: 'Playwright launched chromium, rendered a page, and closed cleanly' };
  } catch (err) {
    try { if (browser) await browser.close(); } catch {}
    return {
      pass: false,
      label: `Playwright launch failed: ${err.message.split('\n')[0]}`,
      fix: 'npx playwright install chromium',
    };
  }
}

async function lintPortals() {
  const portalsPath = join(projectRoot, 'portals.yml');
  if (!existsSync(portalsPath)) {
    return { pass: false, label: 'portals.yml not found', fix: 'cp templates/portals.example.yml portals.yml' };
  }

  const raw = readFileSync(portalsPath, 'utf-8');

  // Try js-yaml (it's a transitive dep via playwright). If unavailable, fall
  // back to a substring check so we don't hard-fail on a missing parser.
  let parsed = null;
  let parseError = null;
  try {
    const mod = await import('js-yaml').catch(() => null);
    if (mod?.default?.load) {
      parsed = mod.default.load(raw);
    } else if (mod?.load) {
      parsed = mod.load(raw);
    }
  } catch (err) {
    parseError = err.message;
  }

  if (parseError) {
    return { pass: false, label: `portals.yml failed to parse as YAML: ${parseError.split('\n')[0]}` };
  }

  // Required top-level keys per portals.example.yml + scan.mjs expectations.
  const requiredKeys = ['title_filter', 'tracked_companies'];
  const recommendedKeys = ['geographic_priority', 'exclude_locations', 'search_queries'];

  const issues = [];

  if (parsed && typeof parsed === 'object') {
    for (const key of requiredKeys) {
      if (!(key in parsed)) issues.push(`missing required top-level key: ${key}`);
    }
    for (const key of recommendedKeys) {
      if (!(key in parsed)) issues.push(`missing recommended top-level key: ${key}`);
    }
    if (parsed.title_filter && !parsed.title_filter.positive) {
      issues.push('title_filter.positive is required for scan.mjs');
    }
    if (parsed.tracked_companies && !Array.isArray(parsed.tracked_companies)) {
      issues.push('tracked_companies should be a list');
    }
  } else {
    // No parser available — fall back to substring check so we still surface
    // catastrophic misconfiguration without failing on a missing dep.
    for (const key of requiredKeys) {
      if (!raw.includes(`${key}:`)) issues.push(`missing required top-level key: ${key}`);
    }
  }

  if (issues.length === 0) {
    return { pass: true, label: `portals.yml valid (${parsed ? Object.keys(parsed).length : '?'} top-level keys)` };
  }
  return { pass: false, label: `portals.yml: ${issues.length} issue(s)`, fix: issues };
}

async function main() {
  console.log('');
  console.log(bold('career-ops diagnose'));
  console.log('Full system diagnostic — environment, content, pipeline, browser, config');

  const sections = [];

  header('1. Environment & setup — doctor.mjs');
  sections.push({ name: 'Environment & setup', ...runScript('doctor.mjs') });

  header('2. CV & profile sync — cv-sync-check.mjs');
  sections.push({ name: 'CV & profile sync', ...runScript('cv-sync-check.mjs') });

  header('3. Pipeline integrity — verify-pipeline.mjs');
  sections.push({ name: 'Pipeline integrity', ...runScript('verify-pipeline.mjs') });

  header('4. Playwright launch probe');
  const pw = await probePlaywright();
  if (pw.pass) {
    console.log(`${green('✓')} ${pw.label}`);
  } else {
    console.log(`${red('✗')} ${pw.label}`);
    if (pw.fix) console.log(`  ${dim('→ ' + pw.fix)}`);
  }
  sections.push({ name: 'Playwright launch probe', ...pw });

  header('5. portals.yml lint');
  const portals = await lintPortals().catch((err) => ({
    pass: false,
    label: `portals.yml lint threw: ${err.message}`,
  }));
  if (portals.pass) {
    console.log(`${green('✓')} ${portals.label}`);
  } else {
    console.log(`${red('✗')} ${portals.label}`);
    const fixes = Array.isArray(portals.fix) ? portals.fix : portals.fix ? [portals.fix] : [];
    for (const hint of fixes) console.log(`  ${dim('→ ' + hint)}`);
  }
  sections.push({ name: 'portals.yml lint', ...portals });

  // Summary
  const bar = '═'.repeat(60);
  console.log('');
  console.log(dim(bar));
  console.log(bold('diagnose summary'));
  console.log(dim(bar));
  let failed = 0;
  for (const s of sections) {
    const mark = s.pass ? green('✓ pass') : red('✗ fail');
    console.log(`  ${mark}  ${s.name}`);
    if (!s.pass) failed++;
  }
  console.log('');
  if (failed === 0) {
    console.log(green(bold('All sections passed.')));
    process.exit(0);
  } else {
    console.log(red(bold(`${failed} section${failed === 1 ? '' : 's'} failed — see output above.`)));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(red(`diagnose.mjs crashed: ${err.message}`));
  console.error(err.stack);
  process.exit(2);
});
