const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
chromium.use(stealth);

const fs = require('fs');
const { execSync } = require('child_process');

const db = require('./db');
const { getSetting } = require('./db');
const { generateCoverLetter, solveCaptchaWithVision, classifyProjectForAutoBid } = require('./aiService');

/**
 * Auto-healing: Ensure Playwright browser binaries exist before launch.
 * If missing (e.g. wiped by disk cleanup or server reboot), auto-install on the fly.
 */
function ensurePlaywrightBrowser() {
  const cachePath = '/root/.cache/ms-playwright';
  const hasShell = fs.existsSync(cachePath) && fs.readdirSync(cachePath).some(dir => dir.startsWith('chromium_headless_shell') || dir.startsWith('chromium-'));
  if (!hasShell) {
    try {
      console.log('[Automation] Playwright browser executable not found. Auto-installing chromium...');
      execSync('npx playwright install chromium', { stdio: 'inherit' });
      console.log('[Automation] Playwright browser installed successfully.');
    } catch (e) {
      console.error('[Automation] Failed to auto-install Playwright browser:', e.message);
    }
  }
}

/**
 * Helper to extract budget numbers (min and max) from published budget string
 */
function parsePublishedBudget(budgetStr) {
  if (!budgetStr) return { min: 0, max: 0 };
  
  const clean = budgetStr.replace(/idr|rp/gi, '').trim();
  const parts = clean.split(/[-–—~]|sampai|s\/d|s\.d|to/i);
  
  const values = [];
  for (const part of parts) {
    let mult = 1;
    if (/jt|juta|million/i.test(part)) mult = 1000000;
    else if (/rb|ribu|k/i.test(part)) mult = 1000;
    
    let num = 0;
    if (mult > 1) {
      const match = part.match(/[\d]+(?:[.,]\d+)?/);
      if (match) {
        const floatVal = parseFloat(match[0].replace(',', '.'));
        if (floatVal < 1000) {
          num = Math.round(floatVal * mult);
        } else {
          num = parseInt(match[0].replace(/[^0-9]/g, ''), 10);
        }
      }
    } else {
      const rawDigits = parseInt(part.replace(/[^0-9]/g, ''), 10);
      if (!isNaN(rawDigits) && rawDigits > 0) {
        num = rawDigits;
      }
    }
    
    if (num > 0) {
      values.push(num);
    }
  }

  if (values.length === 0) return { min: 0, max: 0 };
  return {
    min: Math.min(...values),
    max: Math.max(...values)
  };
}

/**
 * Backward compatibility helpers
 */
function parsePublishedMaxBudget(budgetStr) {
  return parsePublishedBudget(budgetStr).max;
}

function parsePublishedMinBudget(budgetStr) {
  return parsePublishedBudget(budgetStr).min;
}

/**
 * Calculate final bid amount based on strategy (default: 'min' - paling low)
 */
function calculateBidAmount(budgetSalary, minAttr, maxAttr, strategy = 'min') {
  const parsed = parsePublishedBudget(budgetSalary);
  const formMin = (minAttr && parseInt(minAttr, 10) > 0) ? parseInt(minAttr, 10) : 0;
  const formMax = (maxAttr && parseInt(maxAttr, 10) > 0) ? parseInt(maxAttr, 10) : 0;

  let targetAmount;
  if (strategy === 'max') {
    targetAmount = parsed.max || formMax || 1000000;
  } else {
    // Strategy 'min' (paling low):
    // Prioritize lowest published budget, fallback to formMin or 500,000
    targetAmount = parsed.min || formMin || 500000;
  }

  // Safety clamps based on HTML form constraints from Projects.co.id
  if (formMin > 0) {
    targetAmount = Math.max(targetAmount, formMin);
  }
  if (formMax > 0) {
    targetAmount = Math.min(targetAmount, formMax);
  }

  return targetAmount;
}

/**
 * Handle automated bidding specifically for Projects.co.id
 */
async function applyProjectsCoId(page, item, profile, coverLetter, log) {
  const username = getSetting('projectscoid_user', 'AzakyHifdillah');
  const password = getSetting('projectscoid_pass', '456321987Azaky');

  log(`[Projects.co.id] Authenticating session for user: ${username}...`);
  
  // 1. Visit Login Page
  await page.goto('https://projects.co.id/public/home/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2000);
  
  const userField = await page.$('#LoginActivity__user_name');
  if (userField) {
    await userField.fill(username);
    await page.fill('#LoginActivity__password', password);
    await Promise.all([
      page.waitForURL('https://projects.co.id/**', { timeout: 15000 }).catch(() => {}),
      page.click('button[type="submit"]')
    ]);
    await page.waitForTimeout(3000);
    log(`[Projects.co.id] Logged in successfully. Current URL: ${page.url()}`);
  }

  // 2. Navigate directly to Place New Bid page
  let bidUrl = item.url;
  if (!bidUrl.includes('/place_new_bid/')) {
    bidUrl = bidUrl.replace('/view/', '/place_new_bid/');
  }

  log(`[Projects.co.id] Navigating to bid form: ${bidUrl}`);
  await page.goto(bidUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);

  const bidForm = await page.$('#form_browse_projects_place_new_bid');
  if (!bidForm) {
    const pageText = await page.textContent('body');
    if (/already placed|telah melakukan bid|telah mengajukan penawaran|selesai|closed|telah berakhir/i.test(pageText)) {
      log(`[Projects.co.id] Notice: Already placed bid or project unavailable.`);
      return { success: true, message: 'Already bid or closed' };
    }
    throw new Error('Could not find bid form on Projects.co.id');
  }

  // 3. Fill Bid Amount (Configured strategy: default 'min' - paling low)
  const bidStrategy = getSetting('autobid_bid_strategy', 'min');
  const amountInput = await page.$('#bid__amount');
  let finalBidAmount = '500000';
  if (amountInput) {
    const maxVal = await amountInput.getAttribute('max');
    const minVal = await amountInput.getAttribute('min');
    
    const bidAmount = calculateBidAmount(item.budget_salary, minVal, maxVal, bidStrategy);

    finalBidAmount = String(bidAmount);
    await amountInput.click({ clickCount: 3 });
    await amountInput.fill(String(bidAmount));
    log(`[Projects.co.id] Set bid amount to ${bidStrategy === 'max' ? 'MAX' : 'MIN (paling low)'} budget: Rp ${bidAmount.toLocaleString('id-ID')} (Published: ${item.budget_salary || 'N/A'}, Form bounds: min=${minVal || 'N/A'}, max=${maxVal || 'N/A'})`);
  }

  // 4. Fill Proposal Message via Summernote API
  const cleanCoverLetter = coverLetter.trim().length > 15 ? coverLetter.trim() : 'Halo, saya berpengalaman dalam website development dan siap mengerjakan proyek ini dengan profesional, rapi, dan tepat waktu.';
  
  await page.evaluate((text) => {
    const wrappedHtml = `<div>${text.replace(/\n/g, '<br>')}</div>`;
    
    if (window.jQuery) {
      if (typeof window.jQuery('#bid__message').code === 'function') {
        window.jQuery('#bid__message').code(wrappedHtml);
      } else if (typeof window.jQuery('#bid__message').summernote === 'function') {
        window.jQuery('#bid__message').summernote('code', wrappedHtml);
      }
    }
    
    const rawTextarea = document.querySelector('#bid__message');
    if (rawTextarea) {
      rawTextarea.value = wrappedHtml;
    }
  }, cleanCoverLetter);
  
  log(`[Projects.co.id] Injected AI proposal into Summernote editor (${cleanCoverLetter.length} chars).`);

  // Handle confirmation dialogs
  page.on('dialog', async dialog => {
    log(`[Projects.co.id] Dialog popped up: ${dialog.message()}`);
    await dialog.accept();
  });

  // 5. Submit with Captcha Solver & Retry Loop (up to 5 attempts)
  // ponytail: capped at 5 in-page retries; upgrade to external anti-captcha service if OCR accuracy drops
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    log(`[Projects.co.id] Bidding attempt ${attempt}/${maxAttempts}...`);

    // Ensure bid amount is populated
    if (amountInput) {
      const currentVal = await page.$eval('#bid__amount', el => el.value).catch(() => '');
      if (currentVal !== finalBidAmount) {
        await amountInput.click({ clickCount: 3 });
        await amountInput.fill(finalBidAmount);
      }
    }

    // Ensure Summernote proposal is populated
    await page.evaluate((text) => {
      const wrappedHtml = `<div>${text.replace(/\n/g, '<br>')}</div>`;
      if (window.jQuery) {
        if (typeof window.jQuery('#bid__message').code === 'function') {
          window.jQuery('#bid__message').code(wrappedHtml);
        } else if (typeof window.jQuery('#bid__message').summernote === 'function') {
          window.jQuery('#bid__message').summernote('code', wrappedHtml);
        }
      }
      const rawTextarea = document.querySelector('#bid__message');
      if (rawTextarea) rawTextarea.value = wrappedHtml;
    }, cleanCoverLetter);

    // Solve Captcha via Vision AI
    const capImg = await page.$('#captcha, img[src*="captcha"]');
    if (capImg) {
      let clueText = await page.$eval('#captcha_text', el => el.innerText.trim()).catch(() => '');

      // Refresh captcha on retry or if clue is empty to ensure synced image and prompt
      if (!clueText || attempt > 1) {
        const refreshBtn = await page.$('#captcha_refresh');
        if (refreshBtn) {
          await refreshBtn.click().catch(() => {});
          await page.waitForTimeout(1000);
        }
        await page.waitForFunction(() => {
          const el = document.querySelector('#captcha_text');
          return el && el.innerText.trim().length > 0;
        }, { timeout: 6000 }).catch(() => {});
        clueText = await page.$eval('#captcha_text', el => el.innerText.trim()).catch(() => '');
      }

      log(`[Projects.co.id] Captcha image detected (attempt ${attempt}/${maxAttempts}). Site clue: "${clueText}". Capturing screenshot...`);
      await page.waitForTimeout(800);

      const screenshotBuf = await capImg.screenshot();
      const base64 = screenshotBuf.toString('base64');

      const cluePrompt = clueText
        ? `Ini adalah gambar captcha Projects.co.id. Petunjuk: "Tulis nama ${clueText} ini". Cari kata di gambar yang sesuai petunjuk tersebut. Balas HANYA 1 kata atau nama tersebut secara persis tanpa penjelasan atau tanda baca.`
        : 'Transkripsi kata atau teks pada gambar captcha ini. Balas HANYA teks tersebut tanpa penjelasan.';

      const solvedCaptcha = await solveCaptchaWithVision(base64, cluePrompt);
      let cleaned = solvedCaptcha.replace(/[^a-zA-Z0-9 ]/g, '').trim().toLowerCase();
      cleaned = cleaned.replace(/^(jawabannya|jawaban|the answer is|answer is|kata)\s*[:=]?\s*/i, '').trim();

      log(`[Projects.co.id] Captcha solved by AI (attempt ${attempt}/${maxAttempts}): "${cleaned}"`);
      const capInput = await page.$('#bid__captcha');
      if (capInput) {
        await capInput.click({ clickCount: 3 });
        await capInput.fill(cleaned);
        await capInput.dispatchEvent('change');
      }
    }

    const submitBtn = await page.$('#place_new_bid');
    if (!submitBtn) throw new Error('Submit button #place_new_bid not found');

    log(`[Projects.co.id] Submitting proposal via #place_new_bid (attempt ${attempt}/${maxAttempts})...`);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle', timeout: 25000 }).catch(() => {}),
      submitBtn.click()
    ]);
    await page.waitForTimeout(4000);

    const postSubmitUrl = page.url();
    const postSubmitTitle = await page.title();
    log(`[Projects.co.id] Post-submit URL: ${postSubmitUrl} | Title: ${postSubmitTitle}`);

    if (
      postSubmitUrl.includes('bid_placed') ||
      postSubmitTitle.toLowerCase().includes('bid placed') ||
      postSubmitUrl.includes('user/my_bids') ||
      (postSubmitUrl.includes('/view/') && !postSubmitUrl.includes('/place_new_bid/'))
    ) {
      log(`[Projects.co.id] SUCCESS: Bid confirmed placed on Projects.co.id!`);
      return { success: true, bidAmount: finalBidAmount, message: 'Bid submitted successfully to Projects.co.id' };
    }

    const fieldErrors = await page.$$eval('.has-error .help-block, .error-message, .alert-danger', els =>
      els.map(e => e.innerText.trim()).filter(t => t.length > 0)
    );

    const errorMsg = fieldErrors.join(', ');
    const isCaptchaError = /captcha/i.test(errorMsg);

    if (isCaptchaError) {
      log(`[Projects.co.id] Captcha error on attempt ${attempt}/${maxAttempts}: "${errorMsg}"`);
      if (attempt === maxAttempts) {
        throw new Error(`Projects.co.id validation error after ${maxAttempts} attempts: ${errorMsg}`);
      }
      await page.waitForTimeout(2000);
      continue;
    }

    if (fieldErrors.length > 0) {
      throw new Error(`Projects.co.id validation error: ${errorMsg}`);
    }

    if (!page.url().includes('/place_new_bid/')) {
      log(`[Projects.co.id] Navigated away from form. Bid likely placed.`);
      return { success: true, bidAmount: finalBidAmount, message: 'Bid submitted successfully to Projects.co.id' };
    }

    if (attempt === maxAttempts) {
      throw new Error(`Projects.co.id bidding did not complete after ${maxAttempts} attempts.`);
    }

    log(`[Projects.co.id] Form still displayed without confirmation. Retrying (attempt ${attempt + 1}/${maxAttempts})...`);
    await page.waitForTimeout(2000);
  }

  return { success: true, bidAmount: finalBidAmount, message: 'Bid submitted successfully to Projects.co.id' };

}

/**
 * Universal auto-apply router
 */
async function applyToJob(itemId, customProposal = null) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) {
    throw new Error('Item not found');
  }

  const profile = db.prepare('SELECT * FROM user_profile WHERE id = 1').get();

  db.prepare('UPDATE items SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run('applying', itemId);

  let coverLetter = customProposal || item.ai_cover_letter;
  if (!coverLetter) {
    console.log(`[AutoApply] Generating AI proposal for: ${item.title}`);
    coverLetter = await generateCoverLetter(item, profile);
    db.prepare('UPDATE items SET ai_cover_letter = ? WHERE id = ?').run(coverLetter, itemId);
  }

  const logEntries = [];
  const log = (msg) => {
    const timestamp = new Date().toISOString();
    console.log(`[AutoApply][${itemId}] ${msg}`);
    logEntries.push(`[${timestamp}] ${msg}`);
  };

  log(`Target URL: ${item.url || 'No URL found'}`);

  if (!item.url) {
    const failMsg = 'Cannot auto-apply: missing application URL';
    log(failMsg);
    db.prepare('UPDATE items SET status = ?, apply_log = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run('failed', logEntries.join('\n'), itemId);
    return { success: false, log: logEntries.join('\n'), message: failMsg };
  }

  let browser;
  let applyResult = { success: true };
  try {
    ensurePlaywrightBrowser();
    log(`Launching browser with stealth mode...`);

    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu'
      ]
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      viewport: { width: 1366, height: 768 },
      locale: 'id-ID',
      timezoneId: 'Asia/Jakarta'
    });

    const page = await context.newPage();

    // Check if target is Projects.co.id
    if (item.url.includes('projects.co.id') || item.platform_source === 'Projects.co.id') {
      applyResult = await applyProjectsCoId(page, item, profile, coverLetter, log);
    } else {
      // General job application handler
      log(`Navigating to ${item.url}...`);
      await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2000);

      const pageTitle = await page.title();
      log(`Page loaded: "${pageTitle}"`);

      // Autofill standard form inputs
      const nameInput = await page.$('input[name*="name" i], input[id*="name" i], input[placeholder*="nama" i], input[placeholder*="name" i]');
      if (nameInput) await nameInput.fill(profile.full_name);

      const emailInput = await page.$('input[type="email"], input[name*="email" i], input[id*="email" i]');
      if (emailInput) await emailInput.fill(profile.email);

      const phoneInput = await page.$('input[type="tel"], input[name*="phone" i], input[name*="hp" i], input[id*="phone" i]');
      if (phoneInput) await phoneInput.fill(profile.phone);

      const descArea = await page.$('textarea[name*="cover" i], textarea[name*="message" i], textarea[name*="proposal" i], textarea');
      if (descArea) await descArea.fill(coverLetter);

      const linkInput = await page.$('input[name*="linkedin" i], input[placeholder*="linkedin" i]');
      if (linkInput && profile.linkedin) await linkInput.fill(profile.linkedin);

      const portInput = await page.$('input[name*="portfolio" i], input[name*="github" i], input[placeholder*="portfolio" i]');
      if (portInput && profile.portfolio) await portInput.fill(profile.portfolio);
    }

    log(`Application routine completed successfully.`);
    const finalLog = logEntries.join('\n');

    const bidAmt = applyResult.bidAmount ? `Rp ${parseInt(applyResult.bidAmount).toLocaleString('id-ID')}` : (item.bid_amount || '');

    db.prepare('UPDATE items SET status = ?, bid_amount = ?, apply_log = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run('applied', bidAmt, finalLog, itemId);

    await browser.close();
    return { success: true, log: finalLog, coverLetter, bidAmount: bidAmt };

  } catch (err) {
    if (browser) await browser.close();
    const errMsg = `Error during application automation: ${err.message}`;
    log(errMsg);
    const finalLog = logEntries.join('\n');

    db.prepare('UPDATE items SET status = ?, apply_log = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run('failed', finalLog, itemId);

    return { success: false, log: finalLog, error: err.message };
  }
}

/**
 * Auto-Bid Pipeline Worker
 */
let isAutoBidWorkerRunning = false;

async function runAutoBidRoutine(limit = 3) {
  if (isAutoBidWorkerRunning) {
    console.log('[AutoBid Routine] Already running, skipping concurrent run.');
    return { processed: 0, status: 'already_running' };
  }

  const enabled = getSetting('autobid_enabled', '0') === '1';
  if (!enabled) {
    console.log('[AutoBid Routine] Auto-bid is disabled in settings.');
    return { processed: 0, status: 'disabled' };
  }

  isAutoBidWorkerRunning = true;
  console.log('[AutoBid Routine] Scanning un-evaluated Projects.co.id freelance projects...');

  try {
    const candidates = db.prepare(`
      SELECT * FROM items 
      WHERE (platform_source = 'Projects.co.id' OR url LIKE '%projects.co.id%')
        AND status IN ('new', 'analyzed')
        AND auto_bid_evaluated = 0
      ORDER BY datetime(created_at) DESC
      LIMIT ?
    `).all(limit);

    console.log(`[AutoBid Routine] Found ${candidates.length} candidates.`);
    let processed = 0;

    for (const item of candidates) {
      console.log(`[AutoBid Routine] Evaluating item [${item.id}] "${item.title}" with AI...`);
      
      const classification = await classifyProjectForAutoBid(item);
      console.log(`[AutoBid Routine] Result: match=${classification.match}, category="${classification.category}", reason="${classification.reason}"`);

      db.prepare(`
        UPDATE items SET
          auto_bid_evaluated = 1,
          auto_bid_matched = ?,
          auto_bid_category = ?,
          auto_bid_reason = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        classification.match ? 1 : 0,
        classification.category,
        classification.reason,
        item.id
      );

      if (classification.match) {
        console.log(`[AutoBid Routine] MATCHED! Auto-placing bid on "${item.title}"...`);
        
        const logRes = db.prepare(`
          INSERT INTO autobid_logs (item_id, item_title, matched, category, reason, status, details)
          VALUES (?, ?, 1, ?, ?, 'bidding', 'Triggered auto bid execution')
        `).run(item.id, item.title, classification.category, classification.reason);

        const result = await applyToJob(item.id);
        
        db.prepare(`
          UPDATE autobid_logs SET
            status = ?,
            details = ?
          WHERE id = ?
        `).run(
          result.success ? 'bid_success' : 'bid_failed',
          result.success ? 'Bid placed successfully' : (result.error || 'Failed'),
          logRes.lastInsertRowid
        );

        processed++;
      } else {
        console.log(`[AutoBid Routine] SKIPPED: Does not match website bugfix/development criteria.`);
        db.prepare(`
          INSERT INTO autobid_logs (item_id, item_title, matched, category, reason, status, details)
          VALUES (?, ?, 0, ?, ?, 'skipped', 'AI filtered out')
        `).run(item.id, item.title, classification.category, classification.reason);
      }

      await new Promise(r => setTimeout(r, 2000));
    }

    return { processed, totalCandidates: candidates.length, status: 'completed' };
  } catch (err) {
    console.error('[AutoBid Routine] Exception occurred:', err);
    return { error: err.message, status: 'error' };
  } finally {
    isAutoBidWorkerRunning = false;
  }
}

module.exports = {
  applyToJob,
  runAutoBidRoutine,
  ensurePlaywrightBrowser,
  parsePublishedBudget,
  parsePublishedMinBudget,
  parsePublishedMaxBudget,
  calculateBidAmount
};
