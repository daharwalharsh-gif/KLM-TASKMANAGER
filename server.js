// ══════════════════════════════════════════════════════
// 🚀 AUTO-INSTALL BOOTSTRAP
// Agar koi dependency missing hai to automatic npm install chala dega
// (Hostinger pe pehli baar SSH terminal kholne ki zaroorat nahi)
// ══════════════════════════════════════════════════════
(function autoInstallDependencies() {
  // Vercel / serverless: filesystem is read-only at runtime and dependencies
  // are already installed during the build step. Skip entirely.
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) return;

  const fs = require('fs');
  const path = require('path');
  const { execSync } = require('child_process');

  const pkgPath = path.join(__dirname, 'package.json');
  const nodeModulesPath = path.join(__dirname, 'node_modules');

  if (!fs.existsSync(pkgPath)) return; // safety guard

  let needsInstall = false;
  let missingPkg = '';

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = Object.keys(pkg.dependencies || {});

    // Check 1: node_modules folder exists?
    if (!fs.existsSync(nodeModulesPath)) {
      needsInstall = true;
    } else {
      // Check 2: Saari dependencies node_modules me hain?
      for (const dep of deps) {
        if (!fs.existsSync(path.join(nodeModulesPath, dep))) {
          needsInstall = true;
          missingPkg = dep;
          break;
        }
      }
    }
  } catch (err) {
    console.error('  ⚠️  package.json read error:', err.message);
    return;
  }

  if (needsInstall) {
    console.log('  📦 Dependencies missing' + (missingPkg ? ` (${missingPkg})` : '') + ' — installing...');
    console.log('  ⏳ Ye 1-2 minute le sakta hai, please wait...');
    try {
      execSync('npm install --production --no-audit --no-fund', {
        stdio: 'inherit',
        cwd: __dirname
      });
      console.log('  ✅ Dependencies installed successfully!');
    } catch (err) {
      console.error('  ❌ npm install failed:', err.message);
      console.error('  ⚠️  Please run "npm install" manually via SSH/Terminal');
      process.exit(1);
    }
  }
})();

require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs'); // sirf legacy bcrypt hashes ko compare karne ke liye (auto-migrate)
const jwt = require('jsonwebtoken');
const path = require('path');
const nodemailer = require('nodemailer');

// Plain text password storage + legacy bcrypt migration.
// User ne explicitly maanga hai ki sheet me password as-is (plain) dikhe taaki admin
// dekh sake. Trade-off: sheet ko trusted logon ke saath hi share rakhna.
function checkPassword(plain, stored) {
  if (!stored || plain == null) return false;
  if (plain === stored) return { ok: true, legacy: false };
  if (/^\$2[aby]\$/.test(stored)) {
    try {
      if (bcrypt.compareSync(plain, stored)) return { ok: true, legacy: true };
    } catch(_) {}
  }
  return { ok: false };
}

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.SESSION_SECRET || 'taskmanager_secret_2026';

const cookieParser = require('cookie-parser');
app.use(cookieParser());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// HTML kabhi cache na ho — warna naya deploy user tak pahunchta hi nahi.
// Vercel par file ka mtime hamesha ek hi (2018) rehta hai, isliye express ka
// apna ETag sirf FILE KE SIZE par bante hai aur Last-Modified bekaar ho jaata
// hai. Aise me browser purana app.html pakde reh sakta hai aur user ko lagta
// hai ki fix aaya hi nahi. no-store lagane se har baar taaza file aati hai.
// (Image/SVG par koi rok nahi — wo pehle jaise hi cache hote hain.)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.html?$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// ══════════════════════════════════════════════════════
// DATABASE — in-memory alasql engine backed by a persistence layer.
// DB_BACKEND options:
//   'hybrid' (default) — users + checklist_tasks in PostgreSQL, everything
//                        else (FMS, delegation, approvals, …) in Google Sheets
//   'pg'               — all tables in PostgreSQL
//   'sheets'           — all tables in Google Sheets (original)
// All three expose the SAME db.query / db.execute / db.getConnection API —
// server code below is identical regardless of backend.
// ══════════════════════════════════════════════════════
const DB_BACKEND = (process.env.DB_BACKEND || 'hybrid').toLowerCase();
const db = DB_BACKEND === 'sheets' ? require('./sheets-db')
         : DB_BACKEND === 'pg'     ? require('./pg-db')
         :                           require('./hybrid-db');
// Schema is defined in the adapter — no runtime migrations needed.
// init() loads all tables into the in-memory store on boot.
const _dbReady = db.init()
  .then(() => console.log(`  ✅ Database ready (backend: ${DB_BACKEND})`))
  .catch(err => {
    console.error(`  ❌ Database init failed (backend: ${DB_BACKEND}):`, err.message);
    if (DB_BACKEND === 'sheets') {
      console.error('  💡 Set GOOGLE_SHEET_ID in .env and share the sheet with the service account.');
    } else {
      console.error('  💡 Set PG_HOST / PG_PORT / PG_USER / PG_PASSWORD / PG_DATABASE in .env.');
    }
  });

// ══════════════════════════════════════════════════════
// SERVERLESS CONSISTENCY (Vercel / Lambda)
// The in-memory alasql store is designed for ONE long-lived process. On
// serverless, many short-lived instances each hold their own frozen
// snapshot: writes from instance A never reach instance B, and the
// debounced 1.5 s flush is killed before it runs. Result: deleted/edited
// data reappears, new rows vanish, "step not found", etc.
// Fix: make every /api request behave statelessly —
//   1. reload fresh data from the sheet BEFORE the handler runs, and
//   2. flush pending writes to the sheet BEFORE the response is sent.
// Costs one extra Sheets round-trip per request; acceptable for an
// internal tool, and the only way in-memory caching can stay correct
// across serverless instances.
// ══════════════════════════════════════════════════════
// 1. Reload-before — only for data routes (skip static assets).
//    Mutations (POST/PUT/DELETE/PATCH) pe force=true → TTL ignore, hamesha
//    fresh PG state se shuru ho (warna stale memory ka full-rewrite flush
//    dusre instance ka data mita deta — CSV bulk upload adhoora reh jaata tha).
// Login read-only hai (sirf users padhta hai) — ise force PG reload ki zaroorat
// nahi; entry point fast rahe. Baaki mutations pe force zaroori (data-loss guard).
//
// Ye guard pehle sirf Vercel par lagta tha. Par jo bhi process isi Postgres se
// juda ho (local dev server bhi) uski purani memory ka full-table flush live
// data mita sakta hai — isliye ab ye har jagah chalta hai.
const READONLY_POST = new Set(['/login', '/password/verify']);   // verify: Forgot Password? me purana password jaanchna (1 Dec 2026)
app.use('/api', async (req, res, next) => {
  // Notebook apni alag PG table (notebook_items) seedha padhta-likhta hai, alasql
  // memory nahi — uske liye poora force reload sirf der lagata tha (tick/pin ~1-2 sec).
  if (req.path === '/notebook' || req.path.startsWith('/notebook/')) return next();
  const isMutation = req.method !== 'GET' && req.method !== 'HEAD' && !READONLY_POST.has(req.path);
  try { await db.reload(isMutation); }
  catch (err) { console.error('  ❌ Pre-request reload failed:', err.message); }
  next();
});

if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
  // 2. Flush-after — wrap res.json so pending writes hit the sheet
  //    before the response is sent and the instance is reaped.
  app.use((req, res, next) => {
    const origJson = res.json.bind(res);
    res.json = function (body) {
      db.flushNow()
        .then(() => origJson(body))
        .catch(err => {
          console.error('  ❌ Pre-response flush failed:', err.message);
          // Pehle yahan .finally() tha — flush fail hone par bhi client ko
          // "success" (aur nayi id) chala jaata tha, jabki record database me
          // pahuncha hi nahi. Client wo id yaad rakh leta aur agli baar Save
          // karne par "Rate list not found" milta. Ab saaf bata dete hain
          // taaki user dobara koshish kar sake aur kaam na khoye.
          if (res.headersSent) return;
          res.status(503);
          origJson({ error: 'Database tak save nahi pahuncha — thodi der me dobara Save karein.' });
        });
      return res;
    };
    next();
  });
}

// ══════════════════════════════════════════════════════
// EMAIL CONFIGURATION (Gmail SMTP via Nodemailer)
// ══════════════════════════════════════════════════════
const mailTransporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

(async () => {
  try {
    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      await mailTransporter.verify();
      console.log('  ✅ Gmail SMTP Ready');
    } else {
      console.log('  ⚠️  SMTP credentials missing — emails disabled');
    }
  } catch (err) {
    console.error('  ❌ SMTP verification failed:', err.message);
  }
})();

// Reusable email sender — never throws (failures are logged only)
async function sendMail(to, subject, html) {
  if (!to || !process.env.SMTP_USER) return;
  try {
    await mailTransporter.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'Task Manager'}" <${process.env.SMTP_USER}>`,
      to, subject, html
    });
    console.log(`  📧 Email sent to ${to} — ${subject}`);
  } catch (err) {
    console.error(`  ❌ Email failed (${to}):`, err.message);
  }
}

// Helper: get user's notification email + name
async function getNotifyTarget(userId) {
  try {
    const [rows] = await db.query(
      'SELECT name, notification_email FROM users WHERE id=? LIMIT 1',
      [userId]
    );
    if (!rows[0] || !rows[0].notification_email) return null;
    return { name: rows[0].name, email: rows[0].notification_email };
  } catch { return null; }
}

// Email template for delegation task
function delegationEmailHtml({ assigneeName, assignerName, desc, dueDate, priority, approval, remarks }) {
  const appUrl = process.env.APP_URL || '#';
  return `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f6f9fc;padding:20px;">
    <div style="background:#fff;border-radius:8px;padding:30px;box-shadow:0 2px 8px rgba(0,0,0,0.05);">
      <h2 style="color:#1976d2;margin-top:0;">📋 New Task Assigned to You</h2>
      <p>Hi <b>${assigneeName || 'there'}</b>,</p>
      <p><b>${assignerName || 'Someone'}</b> ne aapko ek naya delegation task assign kiya hai:</p>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;">
        <tr><td style="padding:8px;background:#f0f4f8;width:140px;"><b>Task</b></td><td style="padding:8px;">${desc}</td></tr>
        <tr><td style="padding:8px;background:#f0f4f8;"><b>Due Date</b></td><td style="padding:8px;">${dueDate}</td></tr>
        <tr><td style="padding:8px;background:#f0f4f8;"><b>Priority</b></td><td style="padding:8px;text-transform:capitalize;">${priority}</td></tr>
        <tr><td style="padding:8px;background:#f0f4f8;"><b>Approval Required</b></td><td style="padding:8px;text-transform:capitalize;">${approval}</td></tr>
        ${remarks ? `<tr><td style="padding:8px;background:#f0f4f8;"><b>Remarks</b></td><td style="padding:8px;">${remarks}</td></tr>` : ''}
      </table>
      <a href="${appUrl}" style="display:inline-block;background:#1976d2;color:#fff;text-decoration:none;padding:12px 24px;border-radius:6px;font-weight:600;">Open Task Manager</a>
      <p style="color:#777;font-size:12px;margin-top:30px;">Ye automated email hai — Sohan Healthcare Task Manager se.</p>
    </div>
  </div>`;
}

// ══════════════════════════════════════════════════════
// v16: DELEGATION REMINDER EMAILS (daily at 12:00 PM)
// Ek hi mail address ko 3-4 employees use karte hain — isliye user-wise
// section banakar ek hi mail me sab tasks bhejte hain. Reminder window:
// due_date <= today+2 AND status='pending'. Task complete ya delete hone
// par reminders bandh ho jaate hain. Same task ek din me 2 baar reminder
// nahi bhejti (last_reminder_date column tracking).
// ══════════════════════════════════════════════════════

// Build the combined reminder email HTML for a single notification_email
// `byUser` = { "User Name": [task, task, ...], ... }
function reminderEmailHtml(byUser, todayStr) {
  const appUrl = process.env.APP_URL || '#';
  const userNames = Object.keys(byUser);
  const totalTasks = userNames.reduce((s, n) => s + byUser[n].length, 0);

  // Per-user blocks — user ka naam clearly upar, neeche uski tasks ki table
  const sections = userNames.map(name => {
    const tasks = byUser[name];
    const rows = tasks.map(t => {
      const isOverdue = t.due_date < todayStr;
      const dueLabel = isOverdue
        ? `<span style="color:#dc2626;font-weight:700">${t.due_date} ⏰ Overdue</span>`
        : (t.due_date === todayStr
            ? `<span style="color:#d97706;font-weight:700">${t.due_date} (Today)</span>`
            : `<b>${t.due_date}</b>`);
      return `<tr>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:13px">${t.description||'—'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:13px;white-space:nowrap">${dueLabel}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:12px;text-transform:capitalize;color:#64748b">${t.priority||'low'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:12px;color:#64748b">${t.assignerName||'—'}</td>
      </tr>`;
    }).join('');
    return `
    <div style="background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin-bottom:14px">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">
        <span style="background:#1976d2;color:#fff;width:34px;height:34px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:14px">${(name||'?').charAt(0).toUpperCase()}</span>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1e293b">${name||'Unknown'}</div>
          <div style="font-size:12px;color:#64748b">${tasks.length} pending task${tasks.length>1?'s':''}</div>
        </div>
      </div>
      <table style="width:100%;border-collapse:collapse;background:#fafbfc;border-radius:8px;overflow:hidden">
        <thead>
          <tr style="background:#f1f5f9">
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Task</th>
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Due Date</th>
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Priority</th>
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Assigned By</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  }).join('');

  return `
  <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;background:#f6f9fc;padding:20px;">
    <div style="background:#fff;border-radius:10px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,0.05)">
      <h2 style="color:#dc2626;margin:0 0 4px 0">⏰ Pending Task Reminder</h2>
      <p style="margin:0 0 18px 0;color:#475569;font-size:14px">
        Aaj <b>${todayStr}</b> — neeche di gayi tasks 2 din ya usse kam me due hain. Please complete on time.
        ${userNames.length > 1 ? `<br><span style="font-size:12px;color:#64748b">Ye mail <b>${userNames.length} user${userNames.length>1?'s':''}</b> ke liye hai (same email account): ${userNames.join(', ')}</span>` : ''}
      </p>
      ${sections}
      <a href="${appUrl}" style="display:inline-block;background:#1976d2;color:#fff;text-decoration:none;padding:11px 22px;border-radius:6px;font-weight:600;margin-top:6px">Open Task Manager</a>
      <p style="color:#94a3b8;font-size:11px;margin-top:18px;border-top:1px solid #eef2f7;padding-top:12px">
        Total <b>${totalTasks}</b> pending task${totalTasks>1?'s':''}. Reminders task complete hone tak roz 12:00 PM par jaayengi.
        Stop karne ke liye task ko complete/delete kar do.
      </p>
    </div>
  </div>`;
}

// Run the daily delegation reminder pass.
// Filter: status='pending' AND due_date <= (today + 2 days) AND last_reminder_date != today
async function runDelegationReminders() {
  try {
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const cutoff = new Date(today.getTime() + 2 * 24 * 60 * 60 * 1000)
      .toISOString().split('T')[0];

    const [tasks] = await db.query(`
      SELECT t.id, t.description, t.assigned_to, t.assigned_by, t.priority,
             COALESCE(t.approval,'no') AS approval, t.remarks,
             DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,
             u1.name AS assigneeName, u1.notification_email AS assigneeEmail,
             COALESCE(u2.name,'—') AS assignerName
      FROM delegation_tasks t
      JOIN users u1 ON t.assigned_to = u1.id
      LEFT JOIN users u2 ON t.assigned_by = u2.id
      WHERE t.status = 'pending'
        AND t.due_date <= ?
        AND (t.last_reminder_date IS NULL OR t.last_reminder_date < ?)
      ORDER BY u1.notification_email, t.due_date ASC
    `, [cutoff, todayStr]);

    if (!tasks.length) {
      console.log(`  🔔 Reminder pass @ ${todayStr}: 0 pending tasks in window`);
      return { sent: 0, skipped: 0 };
    }

    // Group by notification_email — ek email pe ek hi mail jaayegi
    const groups = {};
    for (const t of tasks) {
      const email = (t.assigneeEmail || '').trim().toLowerCase();
      if (!email) continue; // skip users without notification_email
      if (!groups[email]) groups[email] = { byUser: {}, taskIds: [] };
      if (!groups[email].byUser[t.assigneeName]) groups[email].byUser[t.assigneeName] = [];
      groups[email].byUser[t.assigneeName].push(t);
      groups[email].taskIds.push(t.id);
    }

    let sent = 0, failed = 0;
    for (const email of Object.keys(groups)) {
      const { byUser, taskIds } = groups[email];
      const totalForEmail = taskIds.length;
      const userNames = Object.keys(byUser);
      const subject = userNames.length === 1
        ? `⏰ ${totalForEmail} pending task${totalForEmail>1?'s':''} for ${userNames[0]}`
        : `⏰ ${totalForEmail} pending task${totalForEmail>1?'s':''} (${userNames.length} users)`;
      try {
        await sendMail(email, subject, reminderEmailHtml(byUser, todayStr));
        // Mark all included tasks as reminded today (prevents same-day duplicates if pass re-runs)
        if (taskIds.length) {
          await db.query(
            `UPDATE delegation_tasks SET last_reminder_date=? WHERE id IN (${taskIds.map(()=>'?').join(',')})`,
            [todayStr, ...taskIds]
          );
        }
        sent++;
      } catch (e) {
        console.error('  ❌ Reminder failed for', email, e.message);
        failed++;
      }
    }
    console.log(`  🔔 Reminder pass @ ${todayStr}: ${sent} email(s) sent, ${failed} failed, ${tasks.length} tasks covered, ${Object.keys(groups).length} unique inbox(es)`);
    return { sent, failed };
  } catch (err) {
    console.error('  ❌ runDelegationReminders error:', err.message);
    return { error: err.message };
  }
}

// Scheduler — checks every minute, fires once at the first 12:00 onwards each day.
// Server restart-safe: agar 12 PM ke baad start hua aur aaj abhi tak run nahi hua,
// to seedha fire ho jaata hai (taaki Hostinger restart pe miss na ho).
let _lastReminderRunDate = ''; // YYYY-MM-DD of last successful run
function reminderScheduler() {
  setInterval(async () => {
    try {
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const hour = now.getHours();
      // Fire any time at/after 12:00 PM — ek din me ek hi baar
      if (hour >= 12 && _lastReminderRunDate !== todayStr) {
        _lastReminderRunDate = todayStr;
        console.log(`  🔔 Triggering daily delegation reminders (${now.toLocaleString()})`);
        await runDelegationReminders();
      }
    } catch(e) { console.error('  ❌ Scheduler tick error:', e.message); }
  }, 60 * 1000); // tick every 60 seconds
  console.log('  ✅ Delegation reminder scheduler started (fires daily at 12:00 PM)');
}

// Manual trigger endpoint for testing / catch-up (admin only)
app.post('/api/admin/run-reminders', requireAuth, requireAdmin, async (req, res) => {
  const r = await runDelegationReminders();
  res.json(r);
});

// Kick off scheduler after SMTP verify (deferred 5s so verify can finish first)
setTimeout(() => {
  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    reminderScheduler();
  } else {
    console.log('  ⚠️  Reminder scheduler skipped — SMTP credentials missing');
  }
}, 5000);

// ══════════════════════════════════════════════════════
// MIDDLEWARE
// ══════════════════════════════════════════════════════
// Sirf YYYY-MM-DD format ki valid date return karta hai, warna null.
// Iska use SQL me date interpolate karne se pehle hota hai taaki SQL
// injection na ho (alasql ko raw string milti hai).
function safeDate(v) {
  if (typeof v !== 'string') return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

function requireAuth(req, res, next) {
  const token = req.cookies?.token || req.headers['authorization']?.replace('Bearer ','');
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.session = { userId: decoded.userId, role: decoded.role, name: decoded.name };
    next();
  } catch(e) { res.status(401).json({ error: 'Invalid token' }); }
}
function requireAdmin(req, res, next) {
  if (req.session.role === 'admin') return next();
  res.status(403).json({ error: 'Admin only' });
}
function requireAdminOrHod(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'hod' || req.session.role === 'pc') return next();
  res.status(403).json({ error: 'Admin or HOD only' });
}
function requireAdminOrPC(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'pc') return next();
  res.status(403).json({ error: 'Admin or PC only' });
}
// ── MIS reports ka extra access ──
// In emails ko SIRF MIS ki saari reports dikhti hain (role user hi rehta hai).
// Baaki admin cheezein — transfers, week plan, employee records, users, bulk delete —
// inke liye pehle jaisi hi band hain.
const MIS_VIEW_EMAILS = new Set([
  'kiran@klmahajan.com',      // Ms. Kiran
  'merchant@klmahajan.com',   // Ms. Aarti
  'amit@invincible.in',       // Mr. Amit
  'ttyagi@klmahajan.com',     // Mr. Tribhuvan Tyagi
  'operations@klmahajan.com', // Mr. Shubham
  'gm@klmahajan.com'          // Mr. Edwin — Production GM
]);
async function misEmailAllowed(uid) {
  try {
    const [u] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [uid]);
    return MIS_VIEW_EMAILS.has(String(u[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requireMisView(req, res, next) {
  const r = req.session.role;
  if (r === 'admin' || r === 'hod' || r === 'pc') return next();
  if (await misEmailAllowed(req.session.userId)) return next();
  res.status(403).json({ error: 'Admin or HOD only' });
}
// O to D reports pehle sirf admin ke liye the — wahi rehta hai, bas upar wali
// MIS-email list ko bhi allow kar diya.
// ── Kis user ko kis-kis ke task dikhein ──
// Mr. Edwin (Production GM): Checklist me Tyagi ji aur Dharmender ji,
// Delegation me Rohit aur Deepak Pal. Apne task hamesha dikhte hain.
const TASK_VIEW_USERS = {
  'gm@klmahajan.com': {
    checklist:  ['ttyagi@klmahajan.com', 'dk4184625@gmail.com'],
    delegation: ['rohit@klmahajan.com', 'qc@klmahajan.com']
  }
};
async function taskViewIds(uid, type) {
  try {
    const [me] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [uid]);
    const cfg = TASK_VIEW_USERS[String(me[0]?.email || '').trim().toLowerCase()];
    if (!cfg) return null;
    const want = (cfg[type === 'delegation' ? 'delegation' : 'checklist'] || [])
      .map(e => String(e).trim().toLowerCase());
    if (!want.length) return null;
    const [all] = await db.query('SELECT id, email FROM users');
    const ids = all.filter(u => want.includes(String(u.email || '').trim().toLowerCase()))
                   .map(u => String(u.id));
    ids.push(String(uid));                     // apne task bhi
    return [...new Set(ids)];
  } catch (e) { return null; }
}
// MIS in emails ko poori dikhti hai — HOD hone par bhi department se nahi bandhte
const MIS_FULL_EMAILS = new Set(['gm@klmahajan.com']);
async function misHodScoped(req) {
  if (req.session.role !== 'hod') return false;
  try {
    const [u] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return !MIS_FULL_EMAILS.has(String(u[0]?.email || '').trim().toLowerCase());
  } catch (e) { return true; }
}
async function requireOtodView(req, res, next) {
  if (req.session.role === 'admin') return next();
  if (await misEmailAllowed(req.session.userId)) return next();
  res.status(403).json({ error: 'Admin only' });
}
function getTable(type) {
  return type === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
}

// ── MIS ka MINUS % ──
// Harsh (21 Sep 2026): "10 task hain, ek done hua to 90 minus, doosra hua
// to 80 minus" — yaani jitna kaam BAAKI hai utne HISSE ka minus.
//
//   Minus % = (pending + revision) / total x 100
//   Done aur Not Applicable ka koi minus nahi.
//
//   10 me se 0 done  -> 10 baaki -> 100% minus
//   10 me se 1 done  ->  9 baaki ->  90% minus
//   10 me se 2 done  ->  8 baaki ->  80% minus
//   sab done         ->  0 baaki ->   0% minus
//
// Ye SCORE nahi, MINUS hai — isliye jitna BADA number utna BURA.
// Frontend me laal rang isi hisaab se lagta hai.
//
// PEHLE flat 10% per baaki task tha. Wo sirf 10 task walo par sahi
// baithta tha — Harsh (22 Sep 2026): "kisi ne sabhi task done kar liye to
// usko 0 show nahi ho raha, 100 minus me ja raha hai". Kiran ke 260 me se
// sirf 9 pending the aur 90% minus aa raha tha, Kashvi ke 225 me se 18
// pending the aur poora 100%. Ab hissa ginte hain, isliye jisne jitna
// nipta diya utna minus kam.
function misScore(total, completed, overdue, revised, pending) {
  total = parseInt(total) || 0;
  revised = parseInt(revised) || 0;
  pending = parseInt(pending) || 0;
  if (!total) return null;
  const baaki = pending + revised;             // jo kaam abhi khatam nahi hua
  const minus = (baaki / total) * 100;
  return Math.round(Math.max(0, Math.min(100, minus)) * 10) / 10;
}

// ── MIS sirf AAJ TAK ka kaam ginti hai ──
// Harsh (22 Sep 2026): "jinki date nahi aa rahi unki kyu show ho rahi hai,
// aane wale ki? … current date lo, piche ke din."
//
// Aage ki date wale task par abhi samay baaki hai — wo na minus me jaate
// hain, na pending list me. Isliye range ka END aaj se aage nahi jaata.
// Numerator aur denominator DONO isi se bante hain, isliye hisaab poora
// rehta hai: Riya ke 6 checklist me se 4 ki date 23-26 Sep thi (aaj 22),
// to ab wo 2 me se 2 done = 0% minus, pehle 6 me se 4 baaki = 66.7% tha.
//
// CURDATE() bhi bilkul yahi deta hai (pg-db.js ka isoDate), isliye SQL ke
// overdue wale hisaab se poori tarah milta hai.
//
// NOTE: week_plans (Next Week Plan) aur FMS ka weekly target ASLI end se
// hi chalte hain — wo aage ki cheezein hain, unhe kaatna galat hoga.
function misEndCap(end) {
  const today = new Date().toISOString().slice(0, 10);
  return (!end || end > today) ? today : end;
}

// ══════════════════════════════════════════════════════
// GOOGLE SHEETS HELPERS
// ══════════════════════════════════════════════════════
let _sheetsReadClient = null;
let _sheetsWriteClient = null;

async function getSheetsClient(scopes) {
  const { google } = require('googleapis');
  const creds = process.env.GOOGLE_CREDENTIALS
    ? JSON.parse(process.env.GOOGLE_CREDENTIALS)
    : require('./credentials.json');
  const isWrite = scopes.some(s => !s.includes('readonly'));
  if (isWrite) {
    if (_sheetsWriteClient) return _sheetsWriteClient;
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    _sheetsWriteClient = google.sheets({ version: 'v4', auth: await auth.getClient() });
    return _sheetsWriteClient;
  } else {
    if (_sheetsReadClient) return _sheetsReadClient;
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
    _sheetsReadClient = google.sheets({ version: 'v4', auth: await auth.getClient() });
    return _sheetsReadClient;
  }
}

// ── Google Drive (FMS extra-input file uploads — image/PDF Drive folder me save, link sheet me) ──
const DRIVE_UPLOAD_FOLDER_ID = process.env.DRIVE_UPLOAD_FOLDER_ID || '1qXC1QGafRf1QZ2R5WCZPbghb46zvx4xV';
// Apps Script web app URL — set hone par uploads user ke apne Google account se Drive folder me jaate hain
// (setup: apps-script-drive-upload.gs dekho). Service accounts My Drive me upload nahi kar sakte (Google policy),
// isliye bina Apps Script ke files Postgres me store hoti hain aur public /f/:id link sheet me jaata hai.
const APPS_SCRIPT_UPLOAD_URL = process.env.APPS_SCRIPT_UPLOAD_URL || '';

// ── FMS file storage (Postgres, alasql layer ke BAHAR — bade blobs memory-engine me nahi rakhte) ──
let _fmsFilesReady = false;
async function fmsFilesPool() {
  const pool = require('./pg-db')._getPool();
  if (!_fmsFilesReady) {
    await pool.query(`CREATE TABLE IF NOT EXISTS fms_files (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL DEFAULT '',
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    _fmsFilesReady = true;
  }
  return pool;
}

// Pre-warm Google auth on startup (reduces cold start time)
(async () => {
  try {
    await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    console.log('  ✅ Google Auth pre-warmed');
  } catch(e) { console.log('  ⚠️ Google Auth pre-warm failed:', e.message); }
})();

function extractSpreadsheetId(raw) {
  const s = (raw || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : s;
}

// Tab ka naam bilkul waisa jaisa sheet me hai.
// Harsh (10 Oct 2026): "All PMS Level 2 KLM" add karte waqt "not found" — tab ka
// asli naam "NEW PMS " hai (aakhir me space), likha gaya "NEW PMS". Google dono ko
// alag maanta hai ("Unable to parse range"). Ab aage-peeche/beech ke space aur
// chhote-bade akshar ka farak maaf — sheet ke asli tab ka naam use hota hai.
// Na mile to likha hua hi lautta hai (aur tabs ki list error me dikhti hai).
const _tabTitlesCache = new Map();   // spreadsheetId -> { at, titles }
async function sheetTabTitles(sheetsApi, spreadsheetId) {
  const c = _tabTitlesCache.get(spreadsheetId);
  if (c && Date.now() - c.at < 60000) return c.titles;
  const m = await sheetsApi.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' });
  const titles = (m.data.sheets || []).map(x => x.properties.title);
  _tabTitlesCache.set(spreadsheetId, { at: Date.now(), titles });
  return titles;
}
async function resolveTabName(sheetsApi, spreadsheetId, name) {
  const want = String(name == null ? '' : name);
  if (!want.trim() || !spreadsheetId) return want;
  const norm = s => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
  try {
    const titles = await sheetTabTitles(sheetsApi, spreadsheetId);
    if (titles.includes(want)) return want;
    return titles.find(t => norm(t) === norm(want)) || want;
  } catch (e) { return want; }   // sheet hi na khule to asli error aage wali call dikhayegi
}
// "Unable to parse range" ko samajhne layak error me badlo — sheet ke saare tabs ke saath
async function tabNotFoundMsg(sheetsApi, spreadsheetId, name) {
  try {
    const titles = await sheetTabTitles(sheetsApi, spreadsheetId);
    return `Tab "${name}" is sheet me nahi mila. Is sheet ke tabs: ${titles.map(t => `"${t}"`).join(', ')}`;
  } catch (e) { return `Tab "${name}" is sheet me nahi mila`; }
}

function colToIdx(col) {
  if (!col) return -1;
  col = col.toUpperCase().trim();
  let idx = 0;
  for (let i = 0; i < col.length; i++) idx = idx * 26 + (col.charCodeAt(i) - 64);
  return idx - 1;
}

function idxToCol(idx) {
  let s = '', n = idx + 1;
  while (n > 0) { const r = (n-1) % 26; s = String.fromCharCode(65+r) + s; n = Math.floor((n-1)/26); }
  return s;
}

// ── Ek row ka doer kaun hai ──
// Harsh (23 Sep 2026): "jiska jo naam hai usko usi ki details show hongi …
// O to D me jaise Aarti hai to Aarti ki details … E col me jo hai".
//
// Step ka "doer_filter_col" ab EK se ZYADA column rakh sakta hai, "|" se alag.
// Pehla column jisme kuch likha ho wahi chalta hai. Merchant O2D me "E|J" —
// pehle E (Merchant name) kyunki Harsh ne wahi bataya, aur jahan E khaali hai
// (51 rows) wahan J (Merchant) se kaam chal jaata hai, taaki koi row bina
// doer ke na rahe.
// Khaali row — na Timestamp (A) na naam (B). Asli order nahi, sheet me bacha
// hua kachra hai. Harsh (29 Sep 2026): Invincible CRM FMS ke "Delivery
// confirmation" me 131 pending dikh rahe the, jinme 129 aisi rows thi (sheet
// row 565-895) — order ka data hat chuka tha par column N me purani Actual
// date reh gayi thi, usi se Planned (Q) apne aap ban jaata tha. List me sirf
// Planned aata tha, baaki sab "—". Aisi row na pending ginti hai, na done.
// (Jaancha: 16 me se baaki 15 FMS me ek bhi aisi row nahi hai.)
function isBlankFmsRow(row) {
  return !String((row && row[0]) || '').trim() && !String((row && row[1]) || '').trim();
}
// All PMS Level 2 KLM ("NEW PMS " tab): Q (Status) me "Cancel" ya S (PROCESS) me
// "OUT SOURCE PURCHASE / OUT SOURCE JOB WORK" wali row kaam hi nahi hai — na MIS /
// New FMS Report me gini jaati hai, na FMS Tasks / FMS Dashboard me Done ke liye aati
// hai. Sirf isi sheet par; baaki FMS pehle jaise. (Harsh, 16 Dec 2026)
const FMS_SKIP_ROW_RULES = {
  '1jlknTV4aSBMHSkMbVH9OXgI5FiQH01_cxzxR6OG0ztU': [{ c: 16, re: /cancel/i }, { c: 18, re: /out\s*source/i }]
};
// sheet (fms_sheets row) -> row => true (chhodo) | null (is sheet par koi rok nahi)
function fmsSkipRowFn(sheet) {
  const rules = FMS_SKIP_ROW_RULES[extractSpreadsheetId(sheet && sheet.sheet_id)];
  if (!rules) return null;
  return row => rules.some(r => r.re.test(String((row && row[r.c]) || '')));
}
// Row ki pehchaan — column A (timestamp) + B (naam). Ye kabhi nahi badalte.
// Done likhne se theek pehle isse milate hain: list khulne ke baad kisi ne sheet
// me row jodi/hatai/sort ki ho to row number par ab doosra order hota hai —
// tab likhte nahi, warna data galat row me chala jaata. (Harsh, 6 Oct 2026)
function fmsRowKey(row) {
  return [row && row[0], row && row[1]].map(v => String(v == null ? '' : v).trim()).join('|');
}

function parseDoerFilter(step) {
  const idxs = String(step.doer_filter_col || '').split('|')
    .map(c => colToIdx(c.trim())).filter(i => i >= 0);
  let raw = {};
  try { raw = JSON.parse(step.doer_filter_map || '{}') || {}; } catch (e) { raw = {}; }
  const n2u = {};
  for (const [nm, v] of Object.entries(raw)) {
    const arr = Array.isArray(v) ? v : ((v !== '' && v !== null && v !== undefined) ? [v] : []);
    if (arr.length) n2u[String(nm).trim().toLowerCase()] = arr.map(String);
  }
  return { idxs, n2u, on: idxs.length > 0 && Object.keys(n2u).length > 0 };
}
// stepDoerIds me se wahi lautata hai jo is row ke naam se match karein.
// Naam mile hi nahi (ya cell khaali) to sab lauta dete hain — kaam kisi ke
// khaate me na jaaye, isse to behtar hai ki sabko dikh jaye.
function rowDoerUids(row, f, stepDoerIds) {
  if (!f.on) return stepDoerIds;
  let cell = '';
  for (const ix of f.idxs) {
    const v = String(row[ix] || '').trim().toLowerCase();
    if (v) { cell = v; break; }
  }
  if (!cell) return stepDoerIds;
  let mapped = f.n2u[cell];
  if (mapped === undefined) {
    const parts = cell.split(/[,/&+]/).map(x => x.trim()).filter(Boolean);
    const hit = parts.filter(n => f.n2u[n] !== undefined);
    if (!hit.length) return stepDoerIds;
    mapped = [...new Set(hit.flatMap(n => f.n2u[n]))];
  }
  const here = stepDoerIds.filter(id => mapped.includes(id));
  return here.length ? here : stepDoerIds;
}

// ══════════════════════════════════════════════════════
// SHARED FMS STATS ENGINE  (single source of truth)
// ══════════════════════════════════════════════════════
// Pehle /api/mis/all aur /api/mis/fms dono apne-apne tareeke se Google Sheets
// padhte the — alag filtering, alag aggregation, silent error swallow. Isi se
// "kabhi kya dikhata hai" aur "HOD ko alag total" wale bugs aate the.
//
// Ab dono ek hi function se data lete hain:
//   • Har sheet ek hi baar padhi jaati hai (request ke andar) + 60s ka cache
//     => refresh karne par numbers STABLE rehte hain (deterministic).
//   • Step-level pending/done ek hi jagah count hota hai => per-FMS overview aur
//     per-user attribution kabhi disagree nahi karte.
//   • Read fail ho to sheet ka naam `errors[]` me aata hai (silently 0 nahi hota)
//     => total achanak change nahi hota; UI warning dikha sakta hai.
//   • HOD ke liye department filter dono jagah EK jaisa lagta hai.

const _fmsSheetCache = new Map(); // key: spreadsheetId|range  -> { rows, ts }
const FMS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min — FMS sheets slowly change; kam baar heavy read
// FMS Tasks list (/rows) tez — 23 Nov 2026: ek FMS ke saare steps ek hi sheet read se, 60s tak.
// Done / bulk Done is spreadsheet ka cache turant saaf karte hain (aur _fmsSheetGen badhate hain,
// taaki likhne se pehle shuru hua purana read cache me na baithe). ?fresh=1 = seedha sheet se.
const FMS_ROWS_TTL_MS = 60 * 1000;
const _fmsSheetGen = new Map();      // spreadsheetId -> kitni baar likha gaya
const _fmsRowsInflight = new Map();  // ek saath aaye same read ek hi baar
function fmsSheetWritten(spreadsheetId) {
  _fmsSheetGen.set(spreadsheetId, (_fmsSheetGen.get(spreadsheetId) || 0) + 1);
}
async function fmsRowsSheetRead(sheetsApi, spreadsheetId, range, fresh) {
  const key = `${spreadsheetId}|rows|${range}`;
  const g0 = _fmsSheetGen.get(spreadsheetId) || 0;
  const hit = _fmsSheetCache.get(key);
  if (!fresh && hit && hit.gen === g0 && Date.now() - hit.ts < FMS_ROWS_TTL_MS) return hit.rows;
  const fk = `${key}|${g0}`;
  if (!fresh && _fmsRowsInflight.has(fk)) return _fmsRowsInflight.get(fk);
  const p = (async () => {
    const ts = Date.now();
    const r = await sheetsValuesGetRetry(sheetsApi, spreadsheetId, range);
    const rows = r.data.values || [];
    if ((_fmsSheetGen.get(spreadsheetId) || 0) === g0) _fmsSheetCache.set(key, { rows, ts, gen: g0 });
    return rows;
  })();
  if (!fresh) { _fmsRowsInflight.set(fk, p); p.finally(() => _fmsRowsInflight.delete(fk)).catch(() => {}); }
  return p;
}

// MIS ek saath 16 FMS sheets padhta hai, isliye Google kabhi-kabhi 429 (quota)
// ya 5xx de deta hai. Pehle aisi ek-do reads chup-chaap fail ho jaati thi aur
// report me "X sheet(s) did not load — click Generate again" aa jaata tha.
// Ab thoda ruk kar dobara koshish hoti hai, har baar intezaar dugna.
const SHEETS_RETRY_CODES = new Set([429, 500, 502, 503, 504]);
async function sheetsValuesGetRetry(api, spreadsheetId, range, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await api.spreadsheets.values.get({ spreadsheetId, range });
    } catch (e) {
      lastErr = e;
      if (!SHEETS_RETRY_CODES.has(e.code || e.status)) throw e;   // asli galti — turant bata do
      if (i === tries - 1) break;
      await new Promise(r => setTimeout(r, 400 * Math.pow(2, i) + Math.floor(Math.random() * 250)));
    }
  }
  throw lastErr;
}

async function fetchSheetRows(sheet) {
  const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
  const tabName = sheet.sheet_name || 'Sheet1';
  const headerRowIdx = (sheet.header_row || 1) - 1;

  // Range plan/actual columns ke hisaab se
  const [steps] = await db.query('SELECT plan_col, actual_col FROM fms_steps WHERE fms_id=?', [sheet.id]);
  // Steps ke extra column (Status wagairah) bhi range me lo — Hold wahin likha hota hai
  let extraCols = [];
  try {
    const [ex] = await db.query('SELECT col_letter FROM fms_extra_rows WHERE step_id IN (SELECT id FROM fms_steps WHERE fms_id=?)', [sheet.id]);
    extraCols = (ex || []).map(r => colToIdx(r.col_letter)).filter(x => x >= 0);
  } catch (e) {}
  const allCols = steps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)])
    .concat(extraCols).filter(x => x >= 0);
  if (!allCols.length) return [];
  const lastCol = idxToCol(Math.max(...allCols));
  const range = `${tabName}!A:${lastCol}`;

  const cacheKey = `${spreadsheetId}|${range}`;
  const hit = _fmsSheetCache.get(cacheKey);
  if (hit && (Date.now() - hit.ts) < FMS_CACHE_TTL_MS) return hit.rows;

  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const response = await sheetsValuesGetRetry(sheetsApi, spreadsheetId, range);
  const allRowsData = response.data.values || [];
  const rows = allRowsData.slice(headerRowIdx + 1);
  _fmsSheetCache.set(cacheKey, { rows, ts: Date.now() });
  return rows;
}

// Plan cell se date nikaalo — 'YYYY-MM-DD' ya 'DD/MM/YYYY' / 'DD-MM-YYYY' formats.
function parsePlanDate(planVal) {
  const dateMatch = String(planVal || '').match(/(\d{4}-\d{2}-\d{2})|(\d{2}[\/\-]\d{2}[\/\-]\d{4})/);
  if (!dateMatch) return '';
  const raw = dateMatch[0];
  if (raw.includes('-') && raw.length === 10 && raw[4] === '-') return raw;
  const parts = raw.split(/[\/\-]/);
  return parts.length === 3 ? `${parts[2]}-${parts[1]}-${parts[0]}` : '';
}

// ══════════════════════════════════════════════════════
// New FMS Report — har step ka TAT (planned days), Planned vs Actual GAP (delay),
// aur step count. TAT column sheet me Planned se 1 column left hota hai (numeric).
// Delay = Actual date − Planned date (din). +ve = late, 0/−ve = on-time/early.
// ══════════════════════════════════════════════════════
// Boxing PMS + Garments PMS — ID se match karte hain taaki FMS ka naam badalne par
// report khaali na ho jaye (pehle sirf naam se match tha aur rename hote hi tut gaya tha).
// Naam bhi fallback me rakhe hain (purane + naye dono).
const TAT_REPORT_FMS_IDS = [1, 2];
const TAT_REPORT_FMS_NAMES = ['boxing pms', 'garments pms', 'pms boxing', 'pms level 2 garments'];
function isTatReportFms(sh) {
  return TAT_REPORT_FMS_IDS.includes(Number(sh.id)) ||
         TAT_REPORT_FMS_NAMES.includes(String(sh.fms_name || '').trim().toLowerCase());
}
async function computeFmsTAT() {
  const result = { perFms: [], errors: [] };
  let [sheets] = await db.query('SELECT * FROM fms_sheets ORDER BY fms_name ASC');
  sheets = sheets.filter(isTatReportFms);
  if (!sheets.length) return result;

  // Saare sheets parallel fetch (cached 60s)
  const rowsBySheet = new Map();
  await Promise.all(sheets.map(async sheet => {
    try { rowsBySheet.set(sheet.id, { rows: await fetchSheetRows(sheet) }); }
    catch (e) {
      // Wajah chhupao mat — warna pata hi nahi chalta ki sheet kyu nahi aayi
      console.error('FMS sheet read failed:', sheet.fms_name || sheet.sheet_name, e.code || '', e.message);
      rowsBySheet.set(sheet.id, { error: true, reason: e.message });
    }
  }));

  for (const sheet of sheets) {
    const fmsName = sheet.fms_name || sheet.sheet_name;
    const fetched = rowsBySheet.get(sheet.id);
    if (!fetched || fetched.error) {
      result.errors.push(fmsName);
      result.perFms.push({ fmsId: sheet.id, fmsName, stepCount: 0, steps: [], error: (fetched && fetched.reason) ? ('Sheet read failed: ' + fetched.reason) : 'Sheet read failed (try again)' });
      continue;
    }
    const rows = fetched.rows;
    const skipRow = fmsSkipRowFn(sheet);      // PMS Level 2: Cancel / Outsource row nahi ginte
    const [steps] = await db.query('SELECT step_order, step_name, plan_col, actual_col FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [sheet.id]);

    const perStep = [];
    for (const st of steps) {
      const pi = colToIdx(st.plan_col), ai = colToIdx(st.actual_col);
      if (pi < 0 || ai < 0) continue;
      const tatIdx = pi - 1; // TAT usually Planned se 1 left

      let total = 0, done = 0, pending = 0;
      let delayN = 0, sumDelay = 0, maxDelay = null, minDelay = null, late = 0, onTime = 0;
      const tatCounts = {};
      for (const row of rows) {
        if (skipRow && skipRow(row)) continue;
        const pv = (row[pi] || '').trim();
        if (!pv) continue; // planned khaali = ye step is row ke liye applicable nahi
        const av = (row[ai] || '').trim();
        total++;
        // TAT (numeric) — sirf tabhi jab plan-1 cell ek chhota integer ho
        if (tatIdx >= 0) {
          const raw = String(row[tatIdx] ?? '').trim();
          const t = parseInt(raw, 10);
          if (raw !== '' && String(t) === raw && t > 0 && t <= 999) tatCounts[t] = (tatCounts[t] || 0) + 1;
        }
        const pd = parsePlanDate(pv);
        if (av) {
          done++;
          const ad = parsePlanDate(av);
          if (pd && ad) {
            const delay = Math.round((new Date(ad) - new Date(pd)) / 86400000);
            delayN++; sumDelay += delay;
            if (maxDelay === null || delay > maxDelay) maxDelay = delay;
            if (minDelay === null || delay < minDelay) minDelay = delay;
            if (delay > 0) late++; else onTime++;
          }
        } else pending++;
      }
      // Representative TAT = sabse common value
      let tat = null, best = -1;
      for (const [k, c] of Object.entries(tatCounts)) if (c > best) { best = c; tat = parseInt(k, 10); }
      const avgDelay = delayN > 0 ? Math.round((sumDelay / delayN) * 10) / 10 : null;

      perStep.push({
        order: st.step_order, name: st.step_name, tat,
        total, done, pending,
        avgDelay, maxDelay, minDelay, late, onTime, measured: delayN
      });
    }

    result.perFms.push({ fmsId: sheet.id, fmsName, stepCount: perStep.length, steps: perStep });
  }
  return result;
}

// Returns { perFms: [...], perUser: { uid: {pending,done,total} }, errors: [name] }
// hodDept '' => admin/pc (sab kuch). hodDept set => sirf un steps jinme us dept ka doer hai.
// opts (sirf Owner Dashboard use karta hai — MIS/FMS tabs pe koi asar nahi):
//   • minPlanDate: 'YYYY-MM-DD' — is date se pehle ke plan wale rows count NAHI hote
//   • excludeSpreadsheetIds: [id] — ye spreadsheets poori tarah skip
// ══ HOLD ══════════════════════════════════════════════════════════
// Kuch FMS ke status dropdown me Done / Cancel / Hold hote hain. Hold ka
// matlab kaam abhi baaki hai — isliye:
//   • FMS Tasks me wo row PENDING hi dikhti rahe (actual date bhari ho tab bhi)
//   • MIS me uski ginti hi na ho — na pending, na done. Score par koi asar nahi.
// Status column wahi maana jaata hai jiske dropdown me "hold" likha ho.
async function holdColIdx(stepId) {
  try {
    const [ex] = await db.query('SELECT col_letter, dropdown_options FROM fms_extra_rows WHERE step_id=?', [stepId]);
    for (const r of (ex || [])) {
      const opts = String(r.dropdown_options || '').toLowerCase();
      if (r.col_letter && opts.split(',').map(o => o.trim()).includes('hold')) return colToIdx(r.col_letter);
    }
  } catch (e) {}
  return -1;
}
function isHold(v) { return String(v || '').trim().toLowerCase() === 'hold'; }

async function computeFmsStats(hodDept = '', collectPending = false, opts = {}) {
  // opts.range = {start:'YYYY-MM-DD', end:'YYYY-MM-DD'} — is window me hue "done"
  // (actual date) aur is window ke plan wale pending alag se count hote hain (MIS ke liye).
  const result = { perFms: [], perUser: {}, perUserSteps: {}, errors: [] };
  if (collectPending) result.perUserPending = {}; // uid -> [ {fmsName, stepName, planValue, planDate, isLate} ]
  const _today = new Date().toISOString().split('T')[0];
  let [sheets] = await db.query('SELECT * FROM fms_sheets ORDER BY fms_name ASC');
  if (opts.excludeSpreadsheetIds && opts.excludeSpreadsheetIds.length) {
    sheets = sheets.filter(sh => !opts.excludeSpreadsheetIds.includes(extractSpreadsheetId(sh.sheet_id)));
  }
  if (!sheets.length) return result;

  // ── Har FMS sheet ke rows ko PARALLEL me pre-fetch karo ──
  // Pehle ye loop ke andar ek-ek karke (sequentially) hota tha => 10-15
  // sheets par 30+ sec lagta tha aur UI "Loading..." par atak jaati thi.
  // Ab saari reads ek saath chalti hain (har read 60s cache me rehti hai).
  // Calculation logic NEECHE bilkul same hai — sirf fetch parallel hua.
  const rowsBySheet = new Map(); // sheet.id -> { rows } | { error: true }
  await Promise.all(sheets.map(async sheet => {
    try {
      rowsBySheet.set(sheet.id, { rows: await fetchSheetRows(sheet) });
    } catch (e) {
      console.error('FMS sheet read failed:', sheet.fms_name || sheet.sheet_name, e.code || '', e.message);
      rowsBySheet.set(sheet.id, { error: true, reason: e.message });
    }
  }));

  for (const sheet of sheets) {
    const fmsName = sheet.fms_name || sheet.sheet_name;
    const [steps] = await db.query('SELECT * FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [sheet.id]);

    // Doers per step (id + dept)
    for (const step of steps) {
      const [doers] = await db.query(
        `SELECT u.id, u.name, u.department FROM fms_step_doers fsd
         JOIN users u ON fsd.user_id=u.id WHERE fsd.step_id=?`, [step.id]);
      step.doers = doers;
    }

    // HOD filter: sirf woh steps jahan us dept ka koi doer hai
    const activeSteps = hodDept
      ? steps.filter(s => s.doers.some(d => (d.department || '') === hodDept))
      : steps;
    if (!activeSteps.length) continue;

    // Pre-fetched rows uthao (upar parallel me fetch ho chuke).
    const fetched = rowsBySheet.get(sheet.id);
    if (!fetched || fetched.error) {
      // Silent 0 NAHI — error report karo taaki total achanak na badle
      result.errors.push(fmsName);
      result.perFms.push({ fmsId: sheet.id, fmsName, pending: 0, done: 0, total: 0, steps: [], error: (fetched && fetched.reason) ? ('Sheet read failed: ' + fetched.reason) : 'Sheet read failed (try again)' });
      continue;
    }
    const rows = fetched.rows;
    const skipRow = fmsSkipRowFn(sheet);      // PMS Level 2: Cancel / Outsource row nahi ginte

    let fmsPending = 0, fmsDone = 0, fmsOverdue = 0, fmsDoneInRange = 0, fmsPendingInRange = 0, fmsOverdueInRange = 0;
    const perStep = [];

    for (const step of activeSteps) {
      const planIdx = colToIdx(step.plan_col);
      const actualIdx = colToIdx(step.actual_col);
      if (planIdx < 0 || actualIdx < 0) continue;

      // Row Filter Column (Row Filter mapping — FMS Admin me "NAAM -> DOER MAPPING"):
      // admin ne column ke har naam pe specific doer(s) tick kiye ho sakte hain. Jab set hai,
      // per-DOER credit (pending/done/overdue/steps) sirf UN rows se ban na chahiye jo us doer
      // ko mapped hain — poore step ka total sabko de dena galat hai (ye hi bug tha: Aaradhna
      // ko Riya ki rows bhi count ho rahi thi). Row-level FMS Tasks page isi mapping ko already
      // follow karti hai (/api/fms-tasks/.../rows) — yahan wahi matching logic reuse karte hain.
      const stepFilter = parseDoerFilter(step);       // "E|J" jaisa bhi chalta hai
      const stepHoldIdx = await holdColIdx(step.id);   // Hold wala status column

      // Per-user attribution: HOD view me sirf dept-doers ko credit (consistency)
      const creditDoers = hodDept ? step.doers.filter(d => (d.department || '') === hodDept) : step.doers;
      const creditDoerIds = creditDoers.map(d => String(d.id));

      // Ek row ke liye — kaun-kaun doer(s) credited honge
      const doersForRow = row => rowDoerUids(row, stepFilter, creditDoerIds);

      let stepPending = 0, stepDone = 0, stepOverdue = 0, stepDoneInRange = 0, stepPendingInRange = 0, stepOverdueInRange = 0;
      const stepPendingRows = []; // collectPending ke liye — pending row ka detail (+ kis doer ko credited)
      const perDoerStep = {}; // uid -> {pending,done,overdue,doneInRange,pendingInRange} — SIRF is doer ki rows se
      for (const id of creditDoerIds) perDoerStep[id] = { pending: 0, done: 0, overdue: 0, doneInRange: 0, pendingInRange: 0, overdueInRange: 0 };

      let _ri = 0;                                     // row ka number — ek row ek hi baar gini jaaye (owner dashboard)
      for (const row of rows) {
        _ri++;
        if (isBlankFmsRow(row)) continue;              // bina order wali kachra row
        if (skipRow && skipRow(row)) continue;         // Cancel / Outsource — na pending, na done
        const planVal = (row[planIdx] || '').trim();
        const actualVal = (row[actualIdx] || '').trim();
        // Hold — MIS me na pending, na done. Poori tarah chhoda.
        if (stepHoldIdx >= 0 && isHold(row[stepHoldIdx])) continue;
        // Owner dashboard cutoff: plan date minPlanDate se pehle ya maxPlanDate ke baad ho to row count NAHI
        if ((opts.minPlanDate || opts.maxPlanDate) && planVal) {
          const pd = parsePlanDate(planVal);
          if (pd && opts.minPlanDate && pd < opts.minPlanDate) continue;
          if (pd && opts.maxPlanDate && pd > opts.maxPlanDate) continue;
        }
        const rowDoerIds = doersForRow(row);
        if (planVal && !actualVal) {
          stepPending++;
          const planDate = parsePlanDate(planVal);
          const isOverdue = !!(planDate && planDate < _today);
          const inRange = !!(opts.range && planDate && planDate >= opts.range.start && planDate <= opts.range.end);
          // OVERDUE = plan date nikal chuki aur abhi tak done nahi
          if (isOverdue) stepOverdue++;
          if (inRange) stepPendingInRange++;
          if (isOverdue && inRange) stepOverdueInRange++;
          for (const id of rowDoerIds) {
            perDoerStep[id].pending++;
            if (isOverdue) perDoerStep[id].overdue++;
            if (inRange) perDoerStep[id].pendingInRange++;
            if (isOverdue && inRange) perDoerStep[id].overdueInRange++;
          }
          // Ginti (pendingInRange) range ki hoti hai, par ye LIST pehle saari
          // purani pending bhi utha leti thi — header par 1 likha aata tha aur
          // neeche 40 rows. Ab dono ek hi range ki.
          // (Jahan range di hi nahi gayi, wahan pehle jaisa hi — sab aata hai.)
          if (collectPending && (!opts.range || inRange)) {
            stepPendingRows.push({
              fmsName, stepName: step.step_name, planValue: planVal,
              planDate, isLate: isOverdue, creditUids: rowDoerIds, rk: _ri
            });
          }
        }
        else if (planVal && actualVal) {
          stepDone++;
          // Range me hua done = actual (done hone ki) date is window me
          let inRangeDone = false;
          if (opts.range) {
            const actualDate = parsePlanDate(actualVal);
            if (actualDate && actualDate >= opts.range.start && actualDate <= opts.range.end) { stepDoneInRange++; inRangeDone = true; }
          }
          for (const id of rowDoerIds) {
            perDoerStep[id].done++;
            if (inRangeDone) perDoerStep[id].doneInRange++;
          }
        }
      }

      fmsPending += stepPending;
      fmsDone += stepDone;
      fmsOverdue += stepOverdue;
      fmsDoneInRange += stepDoneInRange;
      fmsPendingInRange += stepPendingInRange;
      fmsOverdueInRange += stepOverdueInRange;

      for (const d of creditDoers) {
        const ds = perDoerStep[String(d.id)];
        if (!result.perUser[d.id]) result.perUser[d.id] = { pending: 0, done: 0, total: 0, overdue: 0, doneInRange: 0, pendingInRange: 0, overdueInRange: 0 };
        result.perUser[d.id].pending += ds.pending;
        result.perUser[d.id].done    += ds.done;
        result.perUser[d.id].total   += ds.pending + ds.done;
        result.perUser[d.id].overdue        += ds.overdue;
        result.perUser[d.id].doneInRange    += ds.doneInRange;
        result.perUser[d.id].pendingInRange += ds.pendingInRange;
        result.perUser[d.id].overdueInRange += ds.overdueInRange;
        // Step-wise reporting per user (MIS breakdown popup ke liye) — is doer ki apni rows ka hisaab
        if (ds.pending + ds.done + ds.overdue + ds.doneInRange > 0) {
          if (!result.perUserSteps[d.id]) result.perUserSteps[d.id] = [];
          result.perUserSteps[d.id].push({
            fmsName, stepName: step.step_name, stepOrder: step.step_order,
            pending: ds.pending, done: ds.done, overdue: ds.overdue,
            doneInRange: ds.doneInRange, pendingInRange: ds.pendingInRange,
            overdueInRange: ds.overdueInRange
          });
        }
        if (collectPending && stepPendingRows.length) {
          const mine = stepPendingRows.filter(pr => pr.creditUids.includes(String(d.id)));
          if (mine.length) {
            if (!result.perUserPending[d.id]) result.perUserPending[d.id] = [];
            for (const pr of mine) result.perUserPending[d.id].push({ fmsName: pr.fmsName, stepName: pr.stepName, planValue: pr.planValue, planDate: pr.planDate, isLate: pr.isLate, rk: pr.rk });
          }
        }
      }

      perStep.push({
        stepName: step.step_name,
        stepOrder: step.step_order,
        doers: step.doers.map(d => d.name).join(', ') || '—',
        pending: stepPending,
        done: stepDone,
        overdue: stepOverdue,
        doneInRange: stepDoneInRange,
        pendingInRange: stepPendingInRange,
        overdueInRange: stepOverdueInRange,
        total: stepPending + stepDone
      });
    }

    result.perFms.push({
      fmsId: sheet.id,
      fmsName,
      pending: fmsPending,
      done: fmsDone,
      overdue: fmsOverdue,
      doneInRange: fmsDoneInRange,
      pendingInRange: fmsPendingInRange,
      overdueInRange: fmsOverdueInRange,
      total: fmsPending + fmsDone,
      steps: perStep
    });
  }

  return result;
}

// ══════════════════════════════════════════════════════
// AUTH
// ══════════════════════════════════════════════════════
app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const [rows] = await db.query('SELECT * FROM users WHERE email = ?', [email]);
    const user = rows[0];
    const check = user ? checkPassword(password, user.password) : { ok: false };
    if (!check.ok) return res.status(401).json({ error: 'Invalid email or password' });
    // Legacy bcrypt hash → migrate to plain text (admin can now see in sheet)
    if (check.legacy) {
      try { await db.query('UPDATE users SET password=? WHERE id=?', [password, user.id]); } catch(_) {}
    }

    // Issue JWT token
    const token = jwt.sign(
      { userId: user.id, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    const isProduction = process.env.NODE_ENV === 'production';
    res.cookie('token', token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    res.json({ id: user.id, name: user.name, title: user.title || '', email: user.email, role: user.role, token });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ success: true });
});
// Login page ka "Forgot Password?" (1 Dec 2026) — koi bhi apna password khud badal sake:
// pehle email + purana password (login jaisa hi check), sahi ho to naya password do baar.
// Bina login ke chalta hai, isliye har baar purana password dobara jaanchte hain.
async function pwUserCheck(email, oldPassword) {
  email = String(email || '').trim();
  if (!email || typeof oldPassword !== 'string' || !oldPassword) return null;
  const [rows] = await db.query('SELECT id, email, password FROM users WHERE email = ?', [email]);
  const user = rows[0];
  const check = user ? checkPassword(oldPassword, user.password) : { ok: false };
  return check && check.ok ? user : null;
}
app.post('/api/password/verify', async (req, res) => {
  try {
    const { email, oldPassword } = req.body || {};
    const user = await pwUserCheck(email, oldPassword);
    if (!user) return res.status(401).json({ error: 'Email or old password is incorrect' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/password/change', async (req, res) => {
  try {
    const { email, oldPassword, newPassword } = req.body || {};
    if (typeof newPassword !== 'string' || newPassword.trim().length < 4)
      return res.status(400).json({ error: 'New password must be at least 4 characters' });
    if (newPassword.length > 100) return res.status(400).json({ error: 'New password is too long' });
    if (newPassword === oldPassword) return res.status(400).json({ error: 'New password must be different from the old password' });
    const user = await pwUserCheck(email, oldPassword);
    if (!user) return res.status(401).json({ error: 'Email or old password is incorrect' });
    await db.query('UPDATE users SET password=? WHERE id=?', [newPassword, user.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id,name,title,email,notification_email,role,phone,profile_image,department,week_off FROM users WHERE id=?', [req.session.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    // extra_off fetch separately — safe if column not yet added
    try {
      const [ex] = await db.query('SELECT extra_off FROM users WHERE id=?', [req.session.userId]);
      rows[0].extra_off = ex[0]?.extra_off || '';
    } catch(e) { rows[0].extra_off = ''; }
    // Open Challenges form FMS dropdown me dikhe ya nahi (admin + chuninda doers)
    rows[0].canChallenges = req.session.role === 'admin' ||
      CHALLENGE_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Invincible Catalogues me upload/delete kar sakta hai ya sirf dekh sakta hai
    rows[0].canCatalogues = req.session.role === 'admin' ||
      CAT_UPLOAD_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Whether the Legal Case form shows in the FMS dropdown
    rows[0].canLegal = req.session.role === 'admin' ||
      LEGAL_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Daily PC Report form Forms dropdown me dikhe ya nahi (admin + Ekta/Sachin)
    rows[0].canPcReport = req.session.role === 'admin' ||
      PCR_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // PC Sampling Report ka tab dikhe ya nahi
    rows[0].canPcSampling = !PCR_HIDE_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Sabki leave dekh/approve kar sakta hai ya nahi (admin + HR)
    rows[0].canLeaves = req.session.role === 'admin' ||
      LEAVE_APPROVER_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Master Rate List me kaam kar sakta hai ya sirf dekh sakta hai
    rows[0].canRateList = req.session.role === 'admin' ||
      RL_EDIT_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Voucher + Final Issue me entry, baaki Master Rate List sirf dekhna (Deepak Pal, 30 Dec 2026)
    rows[0].rlEntryOnly = req.session.role !== 'admin' &&
      RL_ENTRY_ONLY_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Voucher form me Kariger / Product Name / Line Man list ke ＋ / 🗑 dikhe ya nahi — sirf admin (21 Dec 2026)
    rows[0].canKarList = req.session.role === 'admin';
    // Meca Offline ka tab dikhe ya nahi
    rows[0].canMeca = req.session.role === 'admin' ||
      MECA_VIEW_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    // Voucher Dashboard sirf dekhne wale (sidebar me dikhe)
    rows[0].canVoucherView = VD_VIEW_EMAILS.has((rows[0].email || '').trim().toLowerCase());
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// DASHBOARD
// ══════════════════════════════════════════════════════
app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin' || role === 'pc';
    const isHod = role === 'hod';
    const isPC = role === 'pc';
    const filterEmployee = req.query.employee;
    const hodDept = req.query.hodDept || '';
    // PC date range filter — default to today if not provided
    const dateFrom = req.query.dateFrom || '';
    const dateTo   = req.query.dateTo   || '';

    let userFilter, params;

    if (isAdmin && filterEmployee && filterEmployee !== 'all') {
      userFilter = 'AND t.assigned_to = ?'; params = [filterEmployee];
    } else if (isAdmin) {
      userFilter = ''; params = [];
    } else if (isHod) {
      if (filterEmployee && filterEmployee !== 'all') {
        userFilter = 'AND t.assigned_to = ?'; params = [filterEmployee];
      } else {
        // HOD ka department DB se fetch karo — query param pe depend mat karo
        let resolvedDept = hodDept;
        if (!resolvedDept) {
          const [meRow] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
          resolvedDept = meRow[0]?.department || '';
        }
        if (!resolvedDept) {
          // Department set nahi hai — sirf apni tasks dikhao
          userFilter = 'AND t.assigned_to = ?'; params = [uid];
        } else {
          const [deptUsers] = await db.query('SELECT id FROM users WHERE department=? AND role NOT IN (?,?)', [resolvedDept, 'admin','hod']);
          if (!deptUsers.length) {
            // Dept mein koi user nahi — apni tasks dikhao
            userFilter = 'AND t.assigned_to = ?'; params = [uid];
          } else {
            const ids = deptUsers.map(u=>u.id);
            // HOD khud bhi include karo
            if (!ids.includes(uid)) ids.push(uid);
            userFilter = `AND t.assigned_to IN (${ids.map(()=>'?').join(',')})`;
            params = ids;
          }
        }
      }
    } else {
      userFilter = 'AND t.assigned_to = ?'; params = [uid];
    }

    // Date rules alag-alag:
    // • Delegation — assign hote hi dikhe (future due date wale bhi), koi date-cap nahi
    // • Checklist  — sirf aaj tak ke (current + overdue), future usi din dikhega + FY (1 April) cutoff
    // PC: agar date range diya hai toh dono pe wahi chalta hai
    const df = safeDate(dateFrom), dt = safeDate(dateTo);
    const pcRange = (isPC && df && dt) ? `AND t.due_date BETWEEN '${df}' AND '${dt}'` : '';
    const delegDateClause = pcRange; // delegation: default me koi cap nahi
    const chkDateClause = pcRange || `AND t.due_date <= CURDATE()`;

    const taskType = req.query.taskType || 'both';
    let pending = 0, revised = 0, completed = 0;

    // Checklist: 1 April (FY start) se pehle ke task kahin nahi dikhte
    const chkFyClause = ` AND t.due_date >= '${ownerFyStart()}'`;

    if (taskType === 'delegation' || taskType === 'both') {
      const [d] = await db.query(`SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN status='revised' THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed FROM delegation_tasks t WHERE 1=1 ${userFilter} ${delegDateClause}`, params);
      pending += parseInt(d[0].pending)||0; revised += parseInt(d[0].revised)||0; completed += parseInt(d[0].completed)||0;
    }
    if (taskType === 'checklist' || taskType === 'both') {
      const [d] = await db.query(`SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN status='revised' THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed FROM checklist_tasks t WHERE 1=1 ${userFilter} ${chkDateClause}${chkFyClause}`, params);
      pending += parseInt(d[0].pending)||0; revised += parseInt(d[0].revised)||0; completed += parseInt(d[0].completed)||0;
    }

    let delegationPending = [], checklistPending = [];
    if (taskType === 'delegation' || taskType === 'both') {
      const [rows] = await db.query(`SELECT t.id,'delegation' AS type,t.description,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,COALESCE(t.approval,'no') AS approval,COALESCE(t.waiting_approval,0) AS waiting_approval,t.remarks,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,u1.name AS assignedToName,COALESCE(u2.name,'—') AS assignedByName,COALESCE(u2.email,'') AS assignedByEmail,COALESCE(u2.role,'') AS assignedByRole FROM delegation_tasks t JOIN users u1 ON t.assigned_to=u1.id LEFT JOIN users u2 ON t.assigned_by=u2.id WHERE t.status='pending' ${delegDateClause} ${userFilter} ORDER BY t.due_date ASC LIMIT 500`, params);
      delegationPending = rows;
    }
    if (taskType === 'checklist' || taskType === 'both') {
      const [rows] = await db.query(`SELECT t.id,'checklist' AS type,t.description,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,'no' AS approval,0 AS waiting_approval,t.remarks,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,u1.name AS assignedToName,COALESCE(u2.name,'—') AS assignedByName,COALESCE(u2.email,'') AS assignedByEmail,COALESCE(u2.role,'') AS assignedByRole FROM checklist_tasks t JOIN users u1 ON t.assigned_to=u1.id LEFT JOIN users u2 ON t.assigned_by=u2.id WHERE t.status='pending' ${chkDateClause}${chkFyClause} ${userFilter} ORDER BY t.due_date ASC LIMIT 500`, params);
      checklistPending = rows;
    }
    // Transfer info — jis task ka transfer approval pending hai wo dashboard par
    // bhi halke laal me highlight hota hai (All Tasks jaisa hi).
    const todayPending = [...delegationPending, ...checklistPending];
    try {
      const [trRows] = await db.query(
        `SELECT tt.task_id, tt.task_type, tt.to_user, u1.name AS fromName, u2.name AS toName, u3.name AS byName
         FROM task_transfers tt
         LEFT JOIN users u1 ON tt.from_user = u1.id
         LEFT JOIN users u2 ON tt.to_user = u2.id
         LEFT JOIN users u3 ON tt.requested_by = u3.id
         WHERE tt.status='pending'`);
      const trMap = {};
      for (const r of trRows) trMap[`${r.task_type}_${r.task_id}`] = r;
      for (const t of todayPending) {
        const tr = trMap[`${t.type}_${t.id}`];
        t.transferPending = tr ? 1 : 0;
        t.transferFrom = tr ? (tr.fromName || '') : '';
        t.transferTo   = tr ? (tr.toName || '') : '';
        t.transferBy   = tr ? (tr.byName || '') : '';
        t.transferIncoming = (tr && String(tr.to_user) === String(uid)) ? 1 : 0;
      }
    } catch (e) { /* transfer info optional */ }

    res.json({ pending, revised, completed, todayPending });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// NEW TASK NOTIFICATION — naya task mila to bell me (Harsh, 22 Dec 2026)
// ══════════════════════════════════════════════════════
// Kisi ko naya Delegation / Checklist task diya jaaye (Assign Task) to uske bell me
// "🆕 New task assigned" aata hai — aaj aur kal (IST) tak. Delegation ka created_at
// user ki chuni hui "assigned date" hai (peeche ki bhi ho sakti hai), isliye kab diya
// ye wahan se pakka pata nahi chalta — assign hote hi ek chhoti row alag PG table me
// likhte hain (notebook_items jaisi, alasql ke bahar — baaki tables par koi asar nahi).
// Checklist ki poori series = ek row (pehli id + ginti). Khud ko diya task = kuch nahi.
// Task delete / transfer ho jaaye, ya delegation Done ho jaaye, to bell se hat jaata hai.
const TAN_TABLE = 'task_assign_notifs';
let _tanReady = null;
function tanPool() {
  const pool = require('./pg-db')._getPool();
  if (!_tanReady) _tanReady = (async () => {
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${TAN_TABLE} (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        task_type TEXT NOT NULL,
        task_id INTEGER,
        task_count INTEGER NOT NULL DEFAULT 1,
        description TEXT NOT NULL DEFAULT '',
        assigned_by INTEGER,
        frequency TEXT NOT NULL DEFAULT '',
        first_due TEXT NOT NULL DEFAULT '',
        last_due TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS ${TAN_TABLE}_user_idx ON ${TAN_TABLE} (user_id, created_at)`);
    } catch (e) {
      // do request ek saath table banayein to ek ko "already exists" milta hai — table to ban hi gayi
      if (!/already exists|duplicate key/i.test(String(e.message))) { _tanReady = null; throw e; }
    }
  })();
  return _tanReady.then(() => pool);
}
// Task banne ke baad likho. Ye fail ho jaaye to bhi task bana rahe — sirf log.
async function tanAdd(req, n) {
  try {
    const uid = parseInt(n.userId, 10);
    if (!uid || uid === parseInt(req.session.userId, 10)) return;    // khud ko diya — notification nahi
    const firstId = parseInt(n.taskId, 10);
    const pool = await tanPool();
    await pool.query(
      `INSERT INTO ${TAN_TABLE} (user_id, task_type, task_id, task_count, description, assigned_by, frequency, first_due, last_due)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [uid, n.type === 'delegation' ? 'delegation' : 'checklist', Number.isFinite(firstId) ? firstId : null,
       Math.max(1, parseInt(n.count, 10) || 1), String(n.desc || '').slice(0, 2000), parseInt(n.by, 10) || null,
       String(n.frequency || ''), String(n.firstDue || '').slice(0, 10), String(n.lastDue || n.firstDue || '').slice(0, 10)]);
  } catch (e) { console.error('New-task notification FAILED:', e.message); }
}
// Bell ke liye — aaj + kal (IST) me mile naye task, jo abhi bhi isi user ke paas hain
async function tanList(uid) {
  const pool = await tanPool();
  const { rows } = await pool.query(
    `SELECT id, task_type, task_id, task_count, description, assigned_by, frequency, first_due, last_due,
            to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS at
     FROM ${TAN_TABLE}
     WHERE user_id = $1
       AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day') AT TIME ZONE 'Asia/Kolkata'
     ORDER BY id DESC LIMIT 50`, [uid]);
  if (!rows.length) return [];
  // Delegation: abhi bhi mere naam par aur Done nahi. Checklist: series ki koi row abhi bhi mere naam par.
  const delIds = rows.filter(r => r.task_type === 'delegation' && r.task_id != null).map(r => r.task_id);
  const delStatus = new Map();
  if (delIds.length) {
    const [d] = await db.query(
      `SELECT id, status FROM delegation_tasks WHERE assigned_to=? AND id IN (${delIds.map(() => '?').join(',')})`, [uid, ...delIds]);
    for (const x of d) delStatus.set(String(x.id), String(x.status || ''));
  }
  const [us] = await db.query('SELECT id, name FROM users');
  const nameOf = new Map(us.map(u => [String(u.id), u.name || '']));
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);   // IST
  const out = [];
  for (const r of rows) {
    if (r.task_id != null) {
      if (r.task_type === 'delegation') {
        const st = delStatus.get(String(r.task_id));
        if (!st || st === 'completed') continue;
      } else {
        const [c] = await db.query('SELECT id FROM checklist_tasks WHERE assigned_to=? AND id>=? AND id<=?',
          [uid, r.task_id, r.task_id + (r.task_count || 1) - 1]);
        if (!c.length) continue;
      }
    }
    out.push({
      id: r.id, type: r.task_type, description: r.description, frequency: r.frequency,
      first_due: r.first_due, last_due: r.last_due, count: r.task_count,
      by: nameOf.get(String(r.assigned_by)) || '', at: r.at,
      day: String(r.at || '').slice(0, 10) === today ? 'today' : 'yesterday'
    });
  }
  return out;
}

// ══════════════════════════════════════════════════════
// NOTIFICATIONS — bell icon ke liye: user ke overdue tasks +
// monthly/quarterly/yearly checklist jo 2 din me due hain
// ══════════════════════════════════════════════════════
app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const fyStart = ownerFyStart();
    const today = new Date().toISOString().slice(0, 10);
    const plus2 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

    // Overdue — delegation (sab) + checklist (FY ke andar, dashboard jaisa hi rule)
    const [delOver] = await db.query(
      `SELECT id,'delegation' AS type,description,DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date,'' AS frequency
       FROM delegation_tasks WHERE assigned_to=? AND status='pending' AND due_date < '${today}'
       ORDER BY due_date ASC LIMIT 100`, [uid]);
    const [chkOver] = await db.query(
      `SELECT id,'checklist' AS type,description,DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date,frequency
       FROM checklist_tasks WHERE assigned_to=? AND status='pending' AND due_date < '${today}' AND due_date >= '${fyStart}'
       ORDER BY due_date ASC LIMIT 100`, [uid]);

    // Aane wale — DAILY chhod ke sab (weekly/monthly/quarterly/yearly/one-time), aaj ke baad se +2 din tak
    const [upcoming] = await db.query(
      `SELECT id,'checklist' AS type,description,DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date,frequency
       FROM checklist_tasks WHERE assigned_to=? AND status='pending'
         AND COALESCE(frequency,'') <> 'daily'
         AND due_date > '${today}' AND due_date <= '${plus2}'
       ORDER BY due_date ASC LIMIT 100`, [uid]);

    // NEW PMS — PI / Style ka Full Kitting, Cutting, Stitching complete (pichhle 3 din).
    // null = sheet abhi nahi padh paaye (tab browser purani yaad rakhta hai, dobara nahi bajta)
    let production = [];
    try {
      if (await pms2NotifyAllowed(uid)) {
        const from = new Date(Date.now() + 330 * 60000 - (PMS2_DONE_DAYS - 1) * 86400000).toISOString().slice(0, 10);
        production = (await pms2DoneLoad()).filter(x => x.at.slice(0, 10) >= from).slice(0, 150);
      }
    } catch (e) {
      console.error('PMS notifications FAILED:', e.message);
      production = null;
    }

    // Naye mile task (aaj + kal). null = padh nahi paaye (browser purani yaad rakhta hai)
    let newTasks = [];
    try { newTasks = await tanList(uid); }
    catch (e) { console.error('New-task notifications FAILED:', e.message); newTasks = null; }

    res.json({ overdue: [...delOver, ...chkOver], upcoming, production, newTasks });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// TASKS
// ══════════════════════════════════════════════════════
app.get('/api/tasks', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin';
    const isHod = role === 'hod';
    const { type, mine } = req.query;
    const isMine = (mine === '1' || mine === 'true');
    // Sabki tasks SIRF admin aur PC ko dikhti hain. MIS-view wali email list ko
    // ek baar yahan bhi jod diya gaya tha — us se aam user ko sabke task dikhne
    // lag gaye the, isliye hata diya. Unhe MIS reports ab bhi poori dikhti hain,
    // par All Tasks me apna hi kaam.
    const seesAll = isAdmin || role === 'pc';
    const table = getTable(type || 'delegation');
    const isDeleg = (type || 'delegation') === 'delegation';
    let where = 'WHERE 1=1';
    const params = [];

    if (isMine) {
      // "Delegate by Me" mode — sirf woh tasks jinhe MAINE assign kiya hai.
      // Role-based scoping skip — koi bhi role apne assign kiye tasks dekh sakta hai.
      where += ' AND t.assigned_by = ?';
      params.push(uid);
    } else if (seesAll) {
      // Admin/PC (aur MIS-view wali email list) — sabki tasks dikhti hain
    } else if (await taskViewIds(uid, type || 'delegation')) {
      // Jinke liye naam-wise list tay hai (jaise Edwin) — sirf unhi ke task
      const ids = await taskViewIds(uid, type || 'delegation');
      where += ` AND t.assigned_to IN (${ids.map(() => '?').join(',')})`;
      params.push(...ids);
    } else if (isHod) {
      // HOD — apne department ke users ki tasks
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (!deptUsers.length) {
        return res.json({ grouped: [] });
      }
      const ids = deptUsers.map(u=>u.id);
      where += ` AND t.assigned_to IN (${ids.map(()=>'?').join(',')})`;
      params.push(...ids);
    } else {
      // Regular user — apni tasks, PLUS wo tasks jinka transfer MUJHE ho raha hai.
      // Transfer approve hone tak task purane doer ke naam hi rehta hai, isliye bina
      // is OR ke naye doer ko kuch dikhta hi nahi tha ("Aarti ke paas show nahi ho raha").
      let incomingIds = [];
      try {
        const [inc] = await db.query(
          `SELECT task_id FROM task_transfers WHERE status='pending' AND to_user=? AND task_type=?`,
          [uid, type || 'delegation']);
        incomingIds = inc.map(r => r.task_id).filter(x => x !== null && x !== undefined && x !== '');
      } catch (e) { incomingIds = []; }
      if (incomingIds.length) {
        where += ` AND (t.assigned_to = ? OR t.id IN (${incomingIds.map(() => '?').join(',')}))`;
        params.push(uid, ...incomingIds);
      } else {
        where += ' AND t.assigned_to = ?';
        params.push(uid);
      }
    }

    // All Tasks — Delegation me upcoming/future tasks bhi dikhao (taaki kal/parso ke task pehle se visible ho aur transfer ho sakein).
    // Checklist: by default future wale chhupao, BUT if includeFuture=1 query param diya hai (Transfer modal use karta hai)
    // to upcoming bhi dikhao taaki future checklist tasks bhi transfer ho sake.
    const includeFuture = req.query.includeFuture === '1' || req.query.includeFuture === 'true';
    if (!isDeleg && !includeFuture) {
      where += ' AND t.due_date <= CURDATE()';
    }
    if (!isDeleg) {
      // Checklist: 1 April (FY start) se pehle ke task kahin nahi dikhte
      where += ` AND t.due_date >= '${ownerFyStart()}'`;
    }

    const [tasks] = await db.query(`SELECT t.id,'${type||'delegation'}' AS type,t.description,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,${isDeleg?"'' AS frequency,":"COALESCE(t.frequency,'') AS frequency,"}${isDeleg?"COALESCE(t.approval,'no') AS approval,COALESCE(t.waiting_approval,0) AS waiting_approval,t.remarks,":"'no' AS approval,0 AS waiting_approval,t.remarks,"}DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,DATE_FORMAT(t.created_at,'%Y-%m-%d') AS assigned_on,u1.name AS assignedToName,COALESCE(u2.name,'—') AS assignedByName,COALESCE(u2.email,'') AS assignedByEmail,COALESCE(u2.role,'') AS assignedByRole,t.completed_at,t.completed_by FROM ${table} t JOIN users u1 ON t.assigned_to=u1.id LEFT JOIN users u2 ON t.assigned_by=u2.id ${where} ORDER BY t.due_date ASC`, params);

    // "Done kisne kiya" — id se naam. (alasql ka LEFT JOIN bharosemand nahi,
    // isliye yahan ek hi users query se map bana kar bhar dete hain.)
    try {
      const [uRows] = await db.query('SELECT id, name FROM users');
      const nameById = {};
      for (const u of uRows) nameById[String(u.id)] = u.name || '';
      for (const t of tasks) {
        t.completed_at = t.completed_at || '';
        t.completedByName = t.completed_by ? (nameById[String(t.completed_by)] || '') : '';
      }
    } catch (e) {
      for (const t of tasks) { t.completed_at = t.completed_at || ''; t.completedByName = ''; }
    }

    // ── Comments attach karo (count + latest) taaki table me dikh sakein ──
    // Pehle comment sirf 💬 modal kholne par dikhta tha; list me koi ishara nahi tha.
    // Ek hi query me is type ke saare comments, phir JS me map — per-task query nahi.
    try {
      const tType = type || 'delegation';
      const [cRows] = await db.query(
        `SELECT tc.task_id, tc.comment, tc.created_at, u.name AS userName
         FROM task_comments tc JOIN users u ON tc.user_id=u.id
         WHERE tc.task_type=? ORDER BY tc.created_at ASC`, [tType]);
      const byTask = {};
      for (const c of cRows) {
        const k = String(c.task_id);
        if (!byTask[k]) byTask[k] = { count: 0, last: null, lastBy: '' };
        byTask[k].count++;
        byTask[k].last = c.comment;          // ASC order — aakhri hi latest
        byTask[k].lastBy = c.userName || '';
      }
      for (const t of tasks) {
        const c = byTask[String(t.id)];
        t.commentCount = c ? c.count : 0;
        t.lastComment = c ? c.last : '';
        t.lastCommentBy = c ? c.lastBy : '';
      }
    } catch (e) { /* comments optional — inke bina bhi tasks aane chahiye */ }

    // ── Transfer info attach karo ──
    // Jis task ka transfer maanga gaya hai (approval pending), wo list me halke
    // laal rang me highlight hota hai. Transfer approve ho chuka ho to task apne
    // aap naye doer ke paas chala jaata hai, isliye sirf 'pending' dekhte hain.
    try {
      const tType = type || 'delegation';
      const [trRows] = await db.query(
        `SELECT tt.task_id, tt.to_user, tt.created_at, u1.name AS fromName, u2.name AS toName, u3.name AS byName
         FROM task_transfers tt
         LEFT JOIN users u1 ON tt.from_user = u1.id
         LEFT JOIN users u2 ON tt.to_user = u2.id
         LEFT JOIN users u3 ON tt.requested_by = u3.id
         WHERE tt.task_type=? AND tt.status='pending'`, [tType]);
      const trByTask = {};
      for (const r of trRows) trByTask[String(r.task_id)] = r;
      for (const t of tasks) {
        const tr = trByTask[String(t.id)];
        t.transferPending = tr ? 1 : 0;
        t.transferFrom = tr ? (tr.fromName || '') : '';
        t.transferTo   = tr ? (tr.toName || '') : '';
        t.transferBy   = tr ? (tr.byName || '') : '';
        // Ye transfer MUJHE mil raha hai? (naye doer ko alag badge dikhta hai)
        t.transferIncoming = (tr && String(tr.to_user) === String(uid)) ? 1 : 0;
      }
    } catch (e) { /* transfer info optional */ }

    // mine=1 mode me hamesha flat tasks return karte hain (grouped nahi)
    if (isMine) {
      return res.json({ tasks });
    }
    if (seesAll || isHod) {
      const grouped = {};
      tasks.forEach(t => {
        if (!grouped[t.assigned_to]) grouped[t.assigned_to] = { userId: t.assigned_to, name: t.assignedToName, tasks: [] };
        grouped[t.assigned_to].tasks.push(t);
      });
      return res.json({ grouped: Object.values(grouped) });
    }
    res.json({ tasks });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/tasks', requireAuth, async (req, res) => {
  try {
    const { type, desc, assignedTo, approverEmail, date, priority, approval, remarks } = req.body;
    const isAdmin = req.session.role === 'admin';
    const isHod   = req.session.role === 'hod';
    const isUser  = req.session.role === 'user';
    // Admin, HOD and regular users can all assign to others; fallback to self if not specified
    const targetUser = (isAdmin || isHod || isUser) && assignedTo ? parseInt(assignedTo) : req.session.userId;
    if (!desc || !date) return res.status(400).json({ error: 'Description and date required' });
    // Delegation ab koi bhi doer kar sakta hai (kisi dusre doer ko task de sakta hai).
    // Jise task mila wo use Done kar sakta hai; approval='yes' wale (EA) flow me Done
    // par request dene wale ke paas approval jaati hai — wo pehle jaisa hi chalta hai.
    if ((type||'checklist') === 'delegation') {
      // Approver: agar approverEmail diya hai to usse dhundo, warna logged-in user
      let assignedBy = req.session.userId;
      if (approverEmail) {
        const [aprRows] = await db.query('SELECT id FROM users WHERE email=? LIMIT 1', [approverEmail]);
        if (aprRows.length) assignedBy = aprRows[0].id;
      }
      // created_at = user ka chuna hua assigned DATE (timestamp nahi).
      // Modal ke date-picker se aata hai; valid na ho to aaj ki date.
      const assignedDate = safeDate(req.body.assignedDate) || new Date().toISOString().slice(0,10);
      const [ins] = await db.query(`INSERT INTO delegation_tasks (description,assigned_to,assigned_by,due_date,status,priority,approval,remarks,created_at) VALUES (?,?,?,?,?,?,?,?,?)`, [desc, targetUser, assignedBy, date, 'pending', priority||'low', approval||'no', remarks||'', assignedDate]);
      // 🔔 Jise mila uske bell me "New task assigned"
      await tanAdd(req, { userId: targetUser, type: 'delegation', taskId: ins && ins.insertId, desc, by: assignedBy, firstDue: date });
      // 📧 Send delegation email (non-blocking — fire and forget)
      (async () => {
        const target = await getNotifyTarget(targetUser);
        if (!target) return;
        const [aprRows] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [assignedBy]);
        const assignerName = aprRows[0]?.name || 'Admin';
        await sendMail(
          target.email,
          `📋 New Task Assigned: ${(desc||'').slice(0,60)}`,
          delegationEmailHtml({
            assigneeName: target.name,
            assignerName,
            desc, dueDate: date,
            priority: priority||'low',
            approval: approval||'no',
            remarks: remarks||''
          })
        );
      })();
    } else {
      const [ins] = await db.query(`INSERT INTO checklist_tasks (description,assigned_to,assigned_by,due_date,status,priority,remarks) VALUES (?,?,?,?,?,?,?)`, [desc, targetUser, req.session.userId, date, 'pending', priority||'low', remarks||'']);
      await tanAdd(req, { userId: targetUser, type: 'checklist', taskId: ins && ins.insertId, desc, by: req.session.userId, firstDue: date });
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══ WEEKLY OFF PAR PADNE WALA TASK — AGLE WORKING DIN (Harsh, 12 Oct 2026) ══
// "Sunday ke din task kyu dikh raha" — weekly off sirf DAILY task me chhoot-ta
// tha; weekly/monthly/quarterly task Sunday (ya jo bhi off ho) par pad jaata
// tha. Ab aisa task agle working din par aata hai — jo na us insaan ka weekly
// off ho, na extra off, na chhutti (Holidays list). Kaam chhoot-ta nahi.
function offDayChecker(weekOffStr, extraOffStr, holidaySet) {
  const off = String(weekOffStr || '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
  let extra = [];
  try { extra = extraOffStr ? JSON.parse(extraOffStr) : []; } catch (e) { extra = []; }
  if (!Array.isArray(extra)) extra = [];
  const hol = holidaySet || new Set();
  // extra_off = [{ day: 0-6, weeks: [1..5] }] — "mahine ka 2nd/4th Saturday" jaisa
  const isWeekOff = iso => {
    const d = new Date(iso + 'T00:00:00Z');
    if (isNaN(d)) return false;
    const dow = d.getUTCDay(), nth = Math.ceil(d.getUTCDate() / 7);
    return off.includes(dow) || extra.some(e => e && e.day === dow && Array.isArray(e.weeks) && e.weeks.includes(nth));
  };
  const nextWorking = iso => {
    const d = new Date(iso + 'T00:00:00Z');
    for (let i = 0; i < 21; i++) {
      d.setUTCDate(d.getUTCDate() + 1);
      const s = d.toISOString().slice(0, 10);
      if (!isWeekOff(s) && !hol.has(s)) return s;
    }
    return iso;                      // 3 hafte tak koi working din nahi — jaisa tha waisa
  };
  return { isWeekOff, nextWorking };
}
async function loadHolidaySet() {
  const [h] = await db.query('SELECT holiday_date FROM holidays');
  return new Set((h || []).map(r => String(r.holiday_date || '').slice(0, 10)).filter(Boolean));
}
// Ek user ki tareekhein: weekly off wali agle working din par; ek din do baar na ho
async function shiftOffDayDates(userId, dates) {
  const [uRows] = await db.query('SELECT week_off, extra_off FROM users WHERE id=? LIMIT 1', [userId]);
  const chk = offDayChecker(uRows[0]?.week_off, uRows[0]?.extra_off, await loadHolidaySet());
  const seen = new Set(), out = [];
  for (const raw of dates) {
    const d = String(raw || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const t = chk.isWeekOff(d) ? chk.nextWorking(d) : d;
    if (seen.has(t)) continue;       // daily me Sunday->Monday pehle se hai — dobara nahi
    seen.add(t); out.push(t);
  }
  return out.sort();
}

app.post('/api/tasks/bulk-checklist', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { desc, assignedTo, priority, remarks, dates, frequency } = req.body;
    if (!desc || !assignedTo || !dates || !dates.length) return res.status(400).json({ error: 'Missing fields' });
    const freq = (frequency || '').toLowerCase().trim();

    // ── DUPLICATE GUARD ──
    // Pehle yahan koi jaanch nahi thi: wahi checklist task dobara banane par
    // ek poori nayi series ban jaati thi. Doer purani wali Done karta, par nayi
    // series ka aaj ka task pending dikhta rehta — "Done karne ke baad bhi
    // wapas aa gaya". (Ek monthly task galti se daily bana to 365 rows ban
    // gayi thi.) Ab aisa hone se pehle saaf bataya jaata hai.
    if (!req.body.force) {
      // Rows seedha lekar JS me gin lete hain — alasql ke MIN/MAX alias
      // bharose ke nahi (undefined de dete hain).
      const [exist] = await db.query(
        'SELECT frequency, status, due_date FROM checklist_tasks WHERE assigned_to=? AND description=?',
        [parseInt(assignedTo), desc]);
      if (exist && exist.length) {
        const byFreq = new Map();
        for (const r of exist) {
          const k = String(r.frequency || '').trim() || '(bina frequency)';
          let g = byFreq.get(k);
          if (!g) { g = { frequency: k, count: 0, pending: 0, firstDue: null, lastDue: null }; byFreq.set(k, g); }
          g.count++;
          if (String(r.status) === 'pending') g.pending++;
          const d = String(r.due_date || '');
          if (d) {
            if (!g.firstDue || d < g.firstDue) g.firstDue = d;
            if (!g.lastDue || d > g.lastDue) g.lastDue = d;
          }
        }
        const dupe = [...byFreq.values()].sort((x, y) => y.count - x.count);
        const [uRow] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [parseInt(assignedTo)]);
        const who = uRow[0]?.name || 'is doer';
        const parts = dupe.map(d =>
          `${d.frequency} — ${d.count} task (${d.pending} pending), ${d.firstDue || '?'} se ${d.lastDue || '?'} tak`);
        return res.status(409).json({
          error: `Ye checklist task "${who}" ke liye pehle se bana hua hai:\n• ${parts.join('\n• ')}\n\n` +
                 `Dobara banaoge to purani series ke saath-saath nayi bhi chalegi — doer ko ek hi kaam do baar dikhega. ` +
                 `Pehle purani series hata do, ya frequency badalni ho to usi task ko edit karo.`,
          duplicate: true,
          existing: dupe
        });
      }
    }
    // Weekly off par padne wali tareekhein agle working din par (upar dekho)
    let finalDates = dates;
    try { finalDates = await shiftOffDayDates(parseInt(assignedTo), dates); }
    catch (e) { finalDates = dates; }  // user/holidays na padh paaye to jaisi aayi waisi
    if (!finalDates.length) return res.status(400).json({ error: 'Koi working din nahi mila — weekly off / chhutti check karo' });
    const values = finalDates.map(date => [desc, parseInt(assignedTo), req.session.userId, date, 'pending', priority||'low', remarks||'', freq]);
    const [ins] = await db.query(`INSERT INTO checklist_tasks (description,assigned_to,assigned_by,due_date,status,priority,remarks,frequency) VALUES ?`, [values]);
    // 🔔 Poori series ek hi notification (pehli id se finalDates.length rows)
    const sorted = finalDates.map(d => String(d).slice(0, 10)).sort();
    await tanAdd(req, { userId: assignedTo, type: 'checklist', taskId: ins && ins.insertId, count: finalDates.length, desc,
      by: req.session.userId, frequency: freq, firstDue: sorted[0], lastDue: sorted[sorted.length - 1] });
    res.json({ success: true, count: finalDates.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// EA accounts — inke DIYE hue delegation task sirf ye khud (ya admin/PC) Done kar
// sakte hain; jise task mila wo sirf dekh sakta hai. (User: "bass Priyanka hi Done karengi")
const EA_EMAILS = new Set(['ea@klmahajan.com']);

app.put('/api/tasks/:id/status', requireAuth, async (req, res) => {
  try {
    const { status, type, newDate, reason } = req.body;
    const table = getTable(type||'delegation');
    const isAdmin = req.session.role === 'admin';
    const isPC = req.session.role === 'pc';
    const uid = req.session.userId;
    // Delegation ab admin-only nahi: JISE task mila hai wo khud Done kar sakta hai
    // (neeche wala check ye ensure karta hai). Jis task par approval='yes' hai (EA wala
    // case) uska Done seedha complete nahi hota — request dene wale ke paas approval
    // jaati hai, wo pehle jaisa hi chalta hai.
    const [rows] = await db.query(`SELECT * FROM ${table} WHERE id=?`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Task not found' });
    const task = rows[0];

    // ══ PAKKI ROK ══════════════════════════════════════════════════
    // Done kiya hua task wapas pending nahi kiya ja sakta — kisi bhi raste se.
    // (Revise / Not Applicable pehle jaise chalte hain.) App me pending par
    // wapas le jaane ka koi button hai bhi nahi; ye sirf galti se bachne ke liye.
    if (String(status || '').trim() === 'pending' && String(task.status || '') === 'completed') {
      return res.status(400).json({ error: 'A completed task cannot be moved back to Pending' });
    }

    const isDelegType = (type || 'delegation') === 'delegation';
    // Task kisne diya — uska email + role chahiye (do alag rules isi par tikte hain)
    let assignerEmail = '', assignerRole = '';
    if (isDelegType) {
      const [abRows] = await db.query('SELECT email, role FROM users WHERE id=? LIMIT 1', [task.assigned_by]);
      assignerEmail = String(abRows[0]?.email || '').trim().toLowerCase();
      assignerRole  = String(abRows[0]?.role || '').trim().toLowerCase();
    }
    // EA-lock: EA (Priyanka) ka diya ya approval='yes' — sirf message alag hota hai
    const isEATask   = isDelegType && (String(task.approval || 'no') === 'yes' || EA_EMAILS.has(assignerEmail));
    // DELEGATION ka rule: Done HAMESHA TASK DENE WALA hi karega — chahe doer ne diya
    // ho ya admin ne. Jise task mila use sirf dikhta hai. (Admin/PC ke paas override
    // rehta hai. Checklist par ye rule nahi lagta — wahan doer khud Done karta hai.)
    const assignerOnly = isDelegType;
    const amDoer     = String(task.assigned_to) === String(uid);
    const amAssigner = String(task.assigned_by) === String(uid);

    if (assignerOnly) {
      if (!isAdmin && !isPC && !amAssigner) {
        return res.status(403).json({
          error: isEATask
            ? 'Ye task sirf dene wale (EA) hi Done kar sakte hain'
            : 'Ye task sirf dene wale hi Done kar sakte hain'
        });
      }
    } else {
      // Checklist: jise task mila wahi (ya admin/PC) status badal sakta hai.
      if (!isAdmin && !isPC && !amDoer) return res.status(403).json({ error: 'Not allowed' });
    }
    // Timestamp: status='completed' pe NOW(); warna NULL (un-complete pe clear).
    const nowTs = new Date().toISOString().slice(0,19).replace('T',' ');
    const completedAt = status === 'completed' ? nowTs : null;
    // Kisne done kiya — audit ke liye. Complete na ho to khaali.
    const completedBy = status === 'completed' ? String(uid) : null;
    if (status === 'completed' && task.waiting_approval) {
      await db.query(`DELETE FROM task_approvals WHERE task_id=? AND task_type=? AND status='pending'`, [req.params.id, type]);
      if (type === 'checklist') await db.query(`UPDATE ${table} SET status='completed',completed_at=?,completed_by=? WHERE id=?`, [nowTs, String(uid), req.params.id]);
      else await db.query(`UPDATE ${table} SET status='completed',waiting_approval=0,completed_at=?,completed_by=? WHERE id=?`, [nowTs, String(uid), req.params.id]);
      return res.json({ success: true, needsApproval: false });
    }
    // EA khud (assigner) Done kare to approval-request nahi banti — wo khud hi approver hai.
    // (Doer yahan tak pahunch hi nahi sakta — upar 403 ho jaata hai.)
    const needsApproval = isEATask && !isAdmin && !isPC && !amAssigner;
    if (needsApproval) {
      const [existing] = await db.query(`SELECT id FROM task_approvals WHERE task_id=? AND task_type=? AND status='pending'`, [req.params.id, type]);
      if (existing[0]) return res.status(400).json({ error: 'Approval already pending' });
      await db.query(`INSERT INTO task_approvals (task_id,task_type,requested_by,requested_to,action_type,status,note) VALUES (?,?,?,?,?,'pending',?)`, [req.params.id, type, uid, task.assigned_by, status, reason||'']);
      if (newDate && status === 'revised') await db.query(`UPDATE ${table} SET waiting_approval=1,due_date=? WHERE id=?`, [newDate, req.params.id]);
      else await db.query(`UPDATE ${table} SET waiting_approval=1 WHERE id=?`, [req.params.id]);
      return res.json({ success: true, needsApproval: true });
    }
    // Revise/status-change ke waqt likha gaya reason ab task ke REMARKS me save hota
    // hai. Pehle ye sirf approval-note me jaata tha; admin direct action kare (jo
    // delegation me hamesha hota hai) to reason poori tarah kho jaata tha — isliye
    // "remarks daale to dikhte nahi" wali problem thi. Purana remark rehta hai,
    // naya uske aage " | " se jud jaata hai (kuch overwrite nahi hota).
    const reasonText = String(reason || '').trim();
    const prevRemarks = String(task.remarks || '').trim();
    const mergedRemarks = reasonText ? (prevRemarks ? `${prevRemarks} | ${reasonText}` : reasonText) : null;
    const rSet = mergedRemarks !== null ? ',remarks=?' : '';
    const rParam = mergedRemarks !== null ? [mergedRemarks] : [];

    if (newDate && status === 'revised') {
      await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,due_date=?,completed_at=?,completed_by=?${rSet} WHERE id=?`,
        [status, newDate, completedAt, completedBy, ...rParam, req.params.id]);
    } else {
      // checklist_tasks mein waiting_approval column nahi hota
      if (type === 'checklist') await db.query(`UPDATE ${table} SET status=?,completed_at=?,completed_by=?${rSet} WHERE id=?`,
        [status, completedAt, completedBy, ...rParam, req.params.id]);
      else await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,completed_at=?,completed_by=?${rSet} WHERE id=?`,
        [status, completedAt, completedBy, ...rParam, req.params.id]);
    }
    res.json({ success: true, needsApproval: false });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/tasks/:id/detail', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type } = req.query;
    const table = getTable(type||'delegation');
    const [rows] = await db.query(`SELECT t.*,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date FROM ${table} t WHERE t.id=?`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Task not found' });
    res.json({ task: rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/tasks/:id/edit', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type, desc, date, priority, approval, remarks } = req.body;
    const table = getTable(type||'delegation');
    if (type === 'delegation') await db.query(`UPDATE ${table} SET description=?,due_date=?,priority=?,approval=?,remarks=? WHERE id=?`, [desc, date, priority||'low', approval||'no', remarks||'', req.params.id]);
    else await db.query(`UPDATE ${table} SET description=?,due_date=?,remarks=? WHERE id=?`, [desc, date, remarks||'', req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/tasks/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type, skipCompleted } = req.query;
    const table = getTable(type||'delegation');
    // v16: bulk-delete flows pass skipCompleted=1 — refuse to delete completed tasks
    if (skipCompleted === '1' || skipCompleted === 'true') {
      const [rows] = await db.query(`SELECT status FROM ${table} WHERE id=?`, [req.params.id]);
      if (rows[0] && rows[0].status === 'completed') {
        return res.status(400).json({ error: 'Completed tasks cannot be deleted in bulk', skipped: true });
      }
    }
    await db.query(`DELETE FROM ${table} WHERE id=?`, [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bulk delete by user — v16: completed tasks excluded
app.delete('/api/tasks/user/:userId', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type } = req.query;
    const table = getTable(type || 'delegation');
    await db.query(`DELETE FROM ${table} WHERE assigned_to = ? AND status != 'completed'`, [req.params.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Transfer pending tasks to today
app.put('/api/tasks/user/:userId/transfer-today', requireAuth, requireAdmin, async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const { type } = req.query;
    const table = getTable(type || 'delegation');
    await db.query(`UPDATE ${table} SET due_date=? WHERE assigned_to=? AND status='pending'`,
      [today, req.params.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/tasks/delete-by-date', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { date } = req.body;
    if (!date) return res.status(400).json({ error: 'Date required' });
    // Completed task kabhi nahi hatate — wo history hai (MIS unhi par bani hai)
    const [result] = await db.query("DELETE FROM checklist_tasks WHERE due_date=? AND status<>'completed'", [date]);
    res.json({ success: true, deleted: result.affectedRows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// TIME SCHEDULER — roz ka routine. Sabke liye (admin samet) —
// har banda apna hi schedule dekhta aur badalta hai.
// ══════════════════════════════════════════════════════
function schIsoDate(v) {
  const t = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : '';
}
function schTime(v) {
  const t = String(v || '').trim();
  return /^\d{2}:\d{2}$/.test(t) ? t : (/^\d{2}:\d{2}:\d{2}$/.test(t) ? t.slice(0, 5) : '');
}

app.get('/api/scheduler', requireAuth, async (req, res) => {
  try {
    const from = schIsoDate(req.query.from), to = schIsoDate(req.query.to);
    const where = ['user_id=?']; const p = [req.session.userId];
    if (from) { where.push('sch_date >= ?'); p.push(from); }
    if (to) { where.push('sch_date <= ?'); p.push(to); }
    const [rows] = await db.query(
      `SELECT id, sch_date, start_time, end_time, title, remarks, status, completed_at
       FROM time_schedules WHERE ${where.join(' AND ')} ORDER BY sch_date ASC, start_time ASC`, p);
    res.json(rows.map(r => ({
      id: Number(r.id), date: schIsoDate(r.sch_date), startTime: schTime(r.start_time),
      endTime: schTime(r.end_time), title: r.title || '', remarks: r.remarks || '',
      status: r.status === 'completed' ? 'completed' : 'pending', completedAt: r.completed_at || ''
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Add — ek din ka, ya "repeat till" wali date tak har din ka
app.post('/api/scheduler', requireAuth, async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    const date = schIsoDate(req.body.date);
    const till = schIsoDate(req.body.till) || date;
    const startTime = schTime(req.body.startTime);
    const endTime = schTime(req.body.endTime);
    const remarks = String(req.body.remarks || '').trim();
    if (!title || !date || !startTime) return res.status(400).json({ error: 'Date, start time and task are required' });
    if (endTime && endTime < startTime) return res.status(400).json({ error: 'End time cannot be before start time' });
    if (till < date) return res.status(400).json({ error: 'Repeat-till date cannot be before the start date' });

    const dates = [];
    for (let d = date; d <= till && dates.length < 366; d = nextIsoDay(d)) dates.push(d);
    for (const d of dates) {
      await db.query(
        `INSERT INTO time_schedules (user_id, sch_date, start_time, end_time, title, remarks, status)
         VALUES (?,?,?,?,?,?,?)`,
        [req.session.userId, d, startTime, endTime, title, remarks, 'pending']);
    }
    res.json({ success: true, added: dates.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Done / Undo / edit
app.put('/api/scheduler/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [own] = await db.query('SELECT id FROM time_schedules WHERE id=? AND user_id=?', [id, req.session.userId]);
    if (!own[0]) return res.status(404).json({ error: 'Not found' });

    if (req.body.status) {
      const st = req.body.status === 'completed' ? 'completed' : 'pending';
      await db.query('UPDATE time_schedules SET status=?, completed_at=? WHERE id=?',
        [st, st === 'completed' ? new Date().toISOString().slice(0, 19).replace('T', ' ') : '', id]);
    } else {
      const title = String(req.body.title || '').trim();
      const startTime = schTime(req.body.startTime), endTime = schTime(req.body.endTime);
      const date = schIsoDate(req.body.date);
      if (!title || !date || !startTime) return res.status(400).json({ error: 'Date, start time and task are required' });
      if (endTime && endTime < startTime) return res.status(400).json({ error: 'End time cannot be before start time' });
      await db.query('UPDATE time_schedules SET sch_date=?, start_time=?, end_time=?, title=?, remarks=? WHERE id=?',
        [date, startTime, endTime, title, String(req.body.remarks || '').trim(), id]);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/scheduler/:id', requireAuth, async (req, res) => {
  try {
    const [r] = await db.query('DELETE FROM time_schedules WHERE id=? AND user_id=?',
      [parseInt(req.params.id), req.session.userId]);
    res.json({ success: true, deleted: r.affectedRows || 0 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// HOLIDAYS — company ki chhutti list. Pehle ye sirf browser ke
// localStorage me thi (har user ki apni), isliye kisi aur ko pata hi
// nahi chalta tha. Ab DB me hai — sab logo ko ek hi list dikhti hai
// aur app khulte hi notice popup aata hai.
// ══════════════════════════════════════════════════════
// YYYY-MM-DD ko local hi rakhte hue agla din. (toISOString UTC me convert kar
// deta hai — IST me aadhi raat 18:30 UTC hoti hai, isliye date ek din peeche
// chali jaati thi.)
function nextIsoDay(d) {
  const dt = new Date(d + 'T12:00:00');
  dt.setDate(dt.getDate() + 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
function holIso(v) {
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}
// from se to tak ki saari tareekhein (dono shaamil), zyada se zyada 366
function holDatesBetween(from, to) {
  const out = [];
  for (let d = from; d <= to && out.length < 366; d = nextIsoDay(d)) out.push(d);
  return out;
}

// Sabhi logged-in users padh sakte hain
app.get('/api/holidays', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT id, holiday_date, name, created_at FROM holidays ORDER BY holiday_date ASC');
    res.json(rows.map(r => ({ id: Number(r.id), date: holIso(r.holiday_date), name: r.name || '' }))
                 .filter(r => r.date));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Login page par tyohaar ki badhai ("Happy Dussehra") — bina login ke sirf
// AAJ (India ki tareekh) ki chhutti ka naam. Aur kuch nahi bhejte.
app.get('/api/holiday-today', async (req, res) => {
  try {
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);   // IST
    const [rows] = await db.query('SELECT holiday_date, name FROM holidays');
    const names = rows.filter(r => holIso(r.holiday_date) === today)
                      .map(r => String(r.name || '').trim()).filter(Boolean);
    res.json({ date: today, names });
  } catch (err) { res.json({ date: '', names: [] }); }
});

// ══ Chhutti ke din ke CHECKLIST task — skip ══
// Harsh (3 Oct 2026): "jo din holiday list me hai, us din ke sirf checklist task
// skip kar do" (2 Oct ke dikh rahe the — wo task chhutti jodne se pehle bane the).
// Delete NAHI karte (pehle delete karne se 19-27 Aug ki poori checklist ud gayi
// thi) — sirf pending ko 'not_applicable' aur remark me nishaan. Done kiye hue
// waise hi rehte hain. Chhutti hatao to sirf nishaan wale wapas pending.
const HOL_SKIP_TAG = 'Holiday — auto skip';
async function holSkipChecklist(dates, name) {
  let n = 0;
  for (const d of dates) {
    const [rows] = await db.query("SELECT id, remarks FROM checklist_tasks WHERE due_date=? AND status='pending'", [d]);
    for (const r of rows) {
      const prev = String(r.remarks || '').trim();
      const tag = `${HOL_SKIP_TAG}: ${name}`;
      await db.query("UPDATE checklist_tasks SET status='not_applicable', remarks=? WHERE id=? AND status='pending'",
        [prev ? `${prev} | ${tag}` : tag, r.id]);
      n++;
    }
  }
  return n;
}
async function holUnskipChecklist(date) {
  const [rows] = await db.query("SELECT id, remarks FROM checklist_tasks WHERE due_date=? AND status='not_applicable'", [date]);
  let n = 0;
  for (const r of rows) {
    const rem = String(r.remarks || '');
    if (!rem.includes(HOL_SKIP_TAG)) continue;          // kisi ne khud N/A kiya — mat chhedo
    const cleaned = rem.split(' | ').filter(p => !p.startsWith(HOL_SKIP_TAG)).join(' | ');
    await db.query("UPDATE checklist_tasks SET status='pending', remarks=? WHERE id=? AND status='not_applicable'", [cleaned, r.id]);
    n++;
  }
  return n;
}

// Add — sirf admin. { from, to, name } — range ki har date ek row banti hai.
app.post('/api/holidays', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const from = holIso(req.body.from || req.body.date);
    const to = holIso(req.body.to) || from;
    if (!from || !name) return res.status(400).json({ error: 'Date and holiday name are required' });
    if (to < from) return res.status(400).json({ error: 'To date cannot be before From date' });

    const dates = holDatesBetween(from, to);
    const [ex] = await db.query('SELECT holiday_date FROM holidays');
    const have = new Set(ex.map(r => holIso(r.holiday_date)));
    const fresh = dates.filter(d => !have.has(d));

    // Holiday add karne par ab KOI task delete nahi hota.
    // Pehle us date ke non-completed checklist tasks hata diye jaate the — isi se
    // 19-27 Aug 2026 ki poori checklist ud gayi thi (range add hui, 9 din saaf).
    // Task data kabhi delete nahi karna; holiday sirf list/poster/popup ke liye hai.
    for (const d of fresh) {
      await db.query('INSERT INTO holidays (holiday_date, name, created_by) VALUES (?,?,?)',
        [d, name, req.session.userId]);
    }
    // In dino ke pending checklist task skip (Not Applicable) — delete nahi
    const tasksSkipped = await holSkipChecklist(dates, name);
    res.json({ success: true, added: fresh.length, skipped: dates.length - fresh.length, deleted: 0, tasksSkipped });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/holidays/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [hr] = await db.query('SELECT holiday_date FROM holidays WHERE id=?', [parseInt(req.params.id)]);
    const [r] = await db.query('DELETE FROM holidays WHERE id=?', [parseInt(req.params.id)]);
    // Chhutti hati — us din ke auto-skip wale checklist task wapas pending
    // (agar usi din koi aur chhutti abhi bhi list me nahi hai)
    let tasksRestored = 0;
    const d = hr[0] ? holIso(hr[0].holiday_date) : '';
    if (d && (r.affectedRows || 0) > 0) {
      const [still] = await db.query('SELECT id FROM holidays WHERE holiday_date=?', [d]);
      if (!still.length) tasksRestored = await holUnskipChecklist(d);
    }
    res.json({ success: true, deleted: r.affectedRows || 0, tasksRestored });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Count checklist tasks for a user (all time or by year, optionally filtered by frequency).
// v16: completed tasks are EXCLUDED — bulk delete sirf pending/revised pe lagti hai.
// ── Saare checklist tasks ki master list (PDF / CSV ke liye) ──
// Ek doer ka ek task ek hi baar aata hai — chahe wo roz/hafte repeat hota ho.
// Har row: doer ka naam, email, task ka description, frequency, aur assign date
// (us task ki sabse pehli entry ka date). Poora data — koi date filter nahi.
app.get('/api/tasks/checklist-master', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT assigned_to, description, frequency, created_at FROM checklist_tasks');
    const [users] = await db.query('SELECT id, name, email, department FROM users');
    const uMap = {};
    for (const u of users) uMap[String(u.id)] = u;
    const out = {};
    for (const t of rows) {
      const desc = String(t.description || '').trim();
      if (!desc) continue;
      const key = [String(t.assigned_to), desc.toLowerCase(), String(t.frequency || '')].join('');
      const on = String(t.created_at || '').slice(0, 10);
      if (!out[key]) {
        const u = uMap[String(t.assigned_to)] || {};
        out[key] = {
          name: u.name || '', email: u.email || '', department: u.department || '',
          description: desc, frequency: String(t.frequency || ''), assignedOn: on, count: 1
        };
      } else {
        out[key].count++;
        if (on && (!out[key].assignedOn || on < out[key].assignedOn)) out[key].assignedOn = on;
      }
    }
    const list = Object.values(out).sort((a, b) =>
      String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()) ||
      String(a.description).toLowerCase().localeCompare(String(b.description).toLowerCase()));
    res.json({ total: list.length, rows: list });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/tasks/checklist-year-count', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { userId, year, frequency } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const where = ['assigned_to=?', "status!='completed'"];
    const params = [userId];
    if (year && year !== 'all') { where.push('YEAR(due_date)=?'); params.push(year); }
    if (frequency && frequency !== 'all') { where.push('frequency=?'); params.push(frequency); }
    const [rows] = await db.query(
      `SELECT COUNT(*) AS count FROM checklist_tasks WHERE ${where.join(' AND ')}`, params);
    res.json({ count: rows[0].count });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete checklist tasks for a user — optionally filtered by frequency.
// v16: completed tasks NEVER deleted in bulk; frequency filter respected.
app.post('/api/tasks/checklist-year-delete', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { userId, frequency } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const where = ['assigned_to=?', "status!='completed'"];
    const params = [userId];
    if (frequency && frequency !== 'all') { where.push('frequency=?'); params.push(frequency); }
    const [result] = await db.query(
      `DELETE FROM checklist_tasks WHERE ${where.join(' AND ')}`, params);
    res.json({ success: true, deleted: result.affectedRows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// APPROVALS
// ══════════════════════════════════════════════════════
app.get('/api/approvals', requireAuth, async (req, res) => {
  try {
    const role = req.session.role;
    const isAdminOrPC = role === 'admin' || role === 'pc';
    // Admin/PC sees all pending approvals; others see only theirs
    const whereClause = isAdminOrPC
      ? `WHERE ta.status='pending'`
      : `WHERE ta.requested_to=? AND ta.status='pending'`;
    const params = isAdminOrPC ? [] : [req.session.userId];
    const [rows] = await db.query(`SELECT ta.*,u1.name AS requestedByName,u2.name AS requestedToName,dt.description,dt.approval AS taskApproval FROM task_approvals ta JOIN users u1 ON ta.requested_by=u1.id JOIN users u2 ON ta.requested_to=u2.id LEFT JOIN delegation_tasks dt ON ta.task_id=dt.id AND ta.task_type='delegation' ${whereClause} ORDER BY ta.created_at DESC`, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/approvals/count', requireAuth, async (req, res) => {
  try {
    const role = req.session.role;
    const isAdminOrPC = role === 'admin' || role === 'pc';
    const [rows] = isAdminOrPC
      ? await db.query(`SELECT COUNT(*) AS count FROM task_approvals WHERE status='pending'`)
      : await db.query(`SELECT COUNT(*) AS count FROM task_approvals WHERE requested_to=? AND status='pending'`, [req.session.userId]);
    res.json({ count: rows[0].count });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/approvals/:id', requireAuth, async (req, res) => {
  try {
    const { action, note } = req.body;
    const role = req.session.role;
    const [rows] = await db.query('SELECT * FROM task_approvals WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Approval not found' });
    const appr = rows[0];
    // PC and admin can approve any; others only their own
    const canApprove = role === 'admin' || role === 'pc' || appr.requested_to === req.session.userId;
    if (!canApprove) return res.status(403).json({ error: 'Not allowed' });
    await db.query('UPDATE task_approvals SET status=?,note=? WHERE id=?', [action, note||'', req.params.id]);
    const table = getTable(appr.task_type);
    if (action === 'approved') {
      const completedAt = appr.action_type === 'completed' ? new Date().toISOString().slice(0,19).replace('T',' ') : null;
      // "Done kisne kiya" = jisne request bheji thi (approve karne wala nahi)
      const completedBy = appr.action_type === 'completed' ? String(appr.requested_by) : null;
      await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,completed_at=?,completed_by=? WHERE id=?`, [appr.action_type, completedAt, completedBy, appr.task_id]);
    } else await db.query(`UPDATE ${table} SET waiting_approval=0 WHERE id=?`, [appr.task_id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// MIS
// ══════════════════════════════════════════════════════
app.get('/api/mis', requireAuth, requireMisView, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    const endT = misEndCap(end);   // task ginti sirf aaj tak
    const isHod = await misHodScoped(req);
    // HOD ke liye apne department ka filter
    let deptFilter = '';
    let deptParams = [start, endT];
    if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      const dept = me[0]?.department || '';
      deptFilter = 'AND u.department=?';
      deptParams = [start, endT, dept];
    }

    const calc = rows => rows.map(r => {
      const total=parseInt(r.total)||0, overdue=parseInt(r.overdue)||0, revised=parseInt(r.revised)||0;
      const completed=parseInt(r.completed)||0, pending=parseInt(r.pending)||0;
      const score = misScore(total, completed, overdue, revised, pending);
      return { ...r, delayed: overdue, score: score === null ? 0 : score };
    });
    const [delRows] = await db.query(`SELECT u.id AS userId,u.name,COUNT(*) AS total,SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,SUM(CASE WHEN t.status='revised' THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id WHERE t.due_date BETWEEN ? AND ? ${deptFilter} GROUP BY u.id,u.name ORDER BY u.name`, deptParams);
    const [chlRows] = await db.query(`SELECT u.id AS userId,u.name,COUNT(*) AS total,SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,0 AS revised,SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue FROM checklist_tasks t JOIN users u ON t.assigned_to=u.id WHERE t.due_date BETWEEN ? AND ? ${deptFilter} GROUP BY u.id,u.name ORDER BY u.name`, deptParams);
    res.json({ delegation: calc(delRows), checklist: calc(chlRows) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// OWNER DASHBOARD — company-wide aggregate report
// FMS + Delegation + Checklist + Leave, ek hi call me.
// Filters: start, end (due_date range), department.
// SIRF in emails ko access (owner-only):
// ══════════════════════════════════════════════════════
const OWNER_EMAILS = ['daharwal.harsh@e-marketing.io', 'manik@klmahajan.com',
  'ea@klmahajan.com'];   // Ms. Priyanka (EA) — admin hain, inhe bhi poora dikhe
async function isOwnerUser(req) {
  try {
    const [u] = await db.query('SELECT email FROM users WHERE id=?', [req.session.userId]);
    return OWNER_EMAILS.includes(String(u[0]?.email || '').trim().toLowerCase());
  } catch { return false; }
}

// Owner Dashboard — 1 April (current financial year start) se pehle ka data NAHI dikhana.
// Jul 2026 me => '2026-04-01'; Jan-Mar me pichhle saal ka 1 April.
function ownerFyStart() {
  const now = new Date();
  const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return `${y}-04-01`;
}
// Ye FMS sheets owner dashboard me NAHI ginni ("Sales NBD FMS Incoming export")
const OWNER_FMS_EXCLUDE_IDS = ['1TM0wK9cvvE9MWNS_gF1I_JdTmgLTAEycexrJccibkhM'];

app.get('/api/owner-dashboard', requireAuth, async (req, res) => {
  try {
    if (!(await isOwnerUser(req))) return res.status(403).json({ error: 'Owner access only' });
    const { start, end, department } = req.query;
    const fyStart = ownerFyStart();
    const s = (start && start > fyStart) ? start : fyStart;   // 1 April se pehle ka data hide
    // Default: sirf aaj tak ke task (current + overdue) — future wale tabhi jab user khud TO date de
    const e = end || new Date().toISOString().split('T')[0];
    const useDept = department && department !== 'all';
    const dC = useDept ? 'AND u.department = ?' : '';
    const dP = useDept ? [department] : [];
    const num = v => parseInt(v) || 0;
    // Frequency filter — SIRF checklist_tasks pe (delegation me frequency column nahi).
    const freq = req.query.frequency;
    const useFreq = freq && freq !== 'all';
    const fC = (table) => (useFreq && table === 'checklist_tasks') ? 'AND t.frequency = ?' : '';
    const fP = (table) => (useFreq && table === 'checklist_tasks') ? [freq] : [];

    // ── Per-table aggregate (delegation / checklist) ──
    const taskTotals = async (table) => {
      const [r] = await db.query(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN t.status='revised' THEN 1 ELSE 0 END) AS revised,
           SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
         FROM ${table} t JOIN users u ON t.assigned_to=u.id
         WHERE t.due_date BETWEEN ? AND ? ${dC} ${fC(table)}`, [s, e, ...dP, ...fP(table)]);
      const x = r[0] || {};
      return { total:num(x.total), pending:num(x.pending), completed:num(x.completed), revised:num(x.revised), overdue:num(x.overdue) };
    };
    const delegation = await taskTotals('delegation_tasks');
    const checklist  = await taskTotals('checklist_tasks');

    // ── By department (merge del + chl) ──
    const deptAgg = async (table) => {
      const [r] = await db.query(
        `SELECT u.department AS dept, COUNT(*) AS total,
           SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
         FROM ${table} t JOIN users u ON t.assigned_to=u.id
         WHERE t.due_date BETWEEN ? AND ? ${dC} ${fC(table)} GROUP BY u.department`, [s, e, ...dP, ...fP(table)]);
      return r;
    };
    const deptMap = {};
    for (const src of [await deptAgg('delegation_tasks'), await deptAgg('checklist_tasks')]) {
      for (const row of src) {
        const d = row.dept || '(none)';
        deptMap[d] = deptMap[d] || { department:d, total:0, pending:0, completed:0, overdue:0 };
        deptMap[d].total+=num(row.total); deptMap[d].pending+=num(row.pending);
        deptMap[d].completed+=num(row.completed); deptMap[d].overdue+=num(row.overdue);
      }
    }
    const byDepartment = Object.values(deptMap).sort((a,b)=>b.total-a.total);

    // ── Monthly trend (merge del + chl) ──
    const trendAgg = async (table) => {
      const [r] = await db.query(
        `SELECT DATE_FORMAT(t.due_date,'%Y-%m') AS ym,
           SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending
         FROM ${table} t JOIN users u ON t.assigned_to=u.id
         WHERE t.due_date BETWEEN ? AND ? ${dC} ${fC(table)} GROUP BY DATE_FORMAT(t.due_date,'%Y-%m')`, [s, e, ...dP, ...fP(table)]);
      return r;
    };
    const trendMap = {};
    for (const src of [await trendAgg('delegation_tasks'), await trendAgg('checklist_tasks')]) {
      for (const row of src) {
        const m = row.ym; if (!m) continue;
        trendMap[m] = trendMap[m] || { month:m, completed:0, pending:0 };
        trendMap[m].completed+=num(row.completed); trendMap[m].pending+=num(row.pending);
      }
    }
    const trend = Object.values(trendMap).sort((a,b)=>a.month.localeCompare(b.month)).slice(-12);

    // ── Top users (merge del + chl) ──
    const userAgg = async (table) => {
      const [r] = await db.query(
        `SELECT u.id, u.name, u.department AS dept, COUNT(*) AS total,
           SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
         FROM ${table} t JOIN users u ON t.assigned_to=u.id
         WHERE t.due_date BETWEEN ? AND ? ${dC} ${fC(table)} GROUP BY u.id, u.name, u.department`, [s, e, ...dP, ...fP(table)]);
      return r;
    };
    const uMap = {};
    for (const src of [await userAgg('delegation_tasks'), await userAgg('checklist_tasks')]) {
      for (const row of src) {
        const id = row.id;
        uMap[id] = uMap[id] || { id, name:row.name, department:row.dept||'(none)', total:0, pending:0, completed:0, overdue:0 };
        uMap[id].total+=num(row.total); uMap[id].pending+=num(row.pending);
        uMap[id].completed+=num(row.completed); uMap[id].overdue+=num(row.overdue);
      }
    }
    const topUsers = Object.values(uMap).map(u => ({
      ...u, score: u.total > 0 ? Math.round((u.completed / u.total) * 100) : 0
    })).sort((a,b)=>b.total-a.total).slice(0, 20);

    // ── Leave ── (1 April se pehle ki leaves owner dashboard me nahi)
    const leaveDeptC = useDept ? 'AND u.department = ?' : '';
    const [lvR] = await db.query(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN l.status='pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN l.status='approved' THEN 1 ELSE 0 END) AS approved,
         SUM(CASE WHEN l.status='rejected' THEN 1 ELSE 0 END) AS rejected
       FROM leave_tracker l JOIN users u ON l.user_id=u.id WHERE l.start_date >= ? ${leaveDeptC}`, [fyStart, ...dP]);
    const lv = lvR[0] || {};
    const leave = { total:num(lv.total), pending:num(lv.pending), approved:num(lv.approved), rejected:num(lv.rejected) };
    const [lvTypeR] = await db.query(
      `SELECT l.type AS type, COUNT(*) AS n FROM leave_tracker l JOIN users u ON l.user_id=u.id WHERE l.start_date >= ? ${leaveDeptC} GROUP BY l.type`, [fyStart, ...dP]);
    const leaveByType = {};
    for (const row of lvTypeR) leaveByType[row.type || 'other'] = num(row.n);

    // ── FMS (Google Sheets — SLOW: 10 sheets read hoti hain). Isliye default me
    //    SKIP karte hain (loading:true) taaki dashboard turant render ho; frontend
    //    alag se ?fms=1 se ise background me maangta hai. ──
    let fms = { total:0, pending:0, done:0, sheets:0, error:null, loading:true };
    if (req.query.fms === '1') {
      fms.loading = false;
      try {
        const stats = await computeFmsStats(useDept ? department : '', false, { minPlanDate: s, maxPlanDate: e, excludeSpreadsheetIds: OWNER_FMS_EXCLUDE_IDS });
        const perFms = stats.perFms || [];
        fms.sheets = perFms.length;
        for (const f of perFms) { fms.pending += num(f.pending); fms.done += num(f.done); fms.total += num(f.total); }
        if (stats.errors && stats.errors.length) fms.error = stats.errors.join(', ');
      } catch (e) { fms.error = 'FMS data unavailable'; }
    }

    // ── Department list for the filter dropdown ──
    const [deptList] = await db.query(`SELECT DISTINCT department FROM users WHERE department IS NOT NULL AND department != '' ORDER BY department`);

    res.json({
      totals: { delegation, checklist, fms, leave },
      byDepartment, trend, topUsers, leaveByType,
      departments: deptList.map(d => d.department),
      generatedAt: new Date().toISOString()
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── OWNER DASHBOARD DETAILS — ek module ke pending items + doer ka naam ──
// module = delegation | checklist | fms | leave. Card click par popup me dikhta hai.
app.get('/api/owner-dashboard/details', requireAuth, async (req, res) => {
  try {
    if (!(await isOwnerUser(req))) return res.status(403).json({ error: 'Owner access only' });
    const { module, start, end, department, frequency } = req.query;
    const fyStart = ownerFyStart();
    const s = (start && start > fyStart) ? start : fyStart;   // 1 April se pehle ka data hide
    // Default: sirf aaj tak ke task (current + overdue) — future wale tabhi jab user khud TO date de
    const e = end || new Date().toISOString().split('T')[0];
    const useDept = department && department !== 'all';
    const dC = useDept ? 'AND u.department = ?' : '';
    const dP = useDept ? [department] : [];
    const today = new Date().toISOString().slice(0, 10);

    if (module === 'delegation' || module === 'checklist') {
      const table = module === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
      const isChl = module === 'checklist';
      const useFreq = isChl && frequency && frequency !== 'all';
      const fC = useFreq ? 'AND t.frequency = ?' : '';
      const fP = useFreq ? [frequency] : [];
      const [rows] = await db.query(
        `SELECT t.description, u.name AS doer, u.department AS dept,
           DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date, t.status${isChl ? ', t.frequency' : ''}
         FROM ${table} t JOIN users u ON t.assigned_to=u.id
         WHERE t.status='pending' AND t.due_date BETWEEN ? AND ? ${dC} ${fC}
         ORDER BY t.due_date ASC`, [s, e, ...dP, ...fP]);
      rows.forEach(r => { r.overdue = (r.due_date || '') < today; });
      return res.json({ module, count: rows.length, rows });
    }

    if (module === 'leave') {
      const [rows] = await db.query(
        `SELECT u.name AS doer, u.department AS dept, l.type, l.status,
           DATE_FORMAT(l.start_date,'%Y-%m-%d') AS start_date,
           DATE_FORMAT(l.end_date,'%Y-%m-%d') AS end_date, l.reason
         FROM leave_tracker l JOIN users u ON l.user_id=u.id
         WHERE l.start_date >= ? ${dC} ORDER BY l.applied_at DESC`, [fyStart, ...dP]);
      return res.json({ module, count: rows.length, rows });
    }

    if (module === 'fms') {
      const stats = await computeFmsStats(useDept ? department : '', true, { minPlanDate: s, maxPlanDate: e, excludeSpreadsheetIds: OWNER_FMS_EXCLUDE_IDS });
      const perUserPending = stats.perUserPending || {};
      const uids = Object.keys(perUserPending).map(x => parseInt(x)).filter(Boolean);
      const nameMap = {};
      if (uids.length) {
        const [us] = await db.query(`SELECT id,name,department FROM users WHERE id IN (${uids.map(() => '?').join(',')})`, uids);
        us.forEach(u => { nameMap[u.id] = u; });
      }
      const rows = [];
      for (const uid of Object.keys(perUserPending)) {
        const u = nameMap[uid] || { name: '(unknown)', department: '' };
        for (const item of perUserPending[uid]) {
          rows.push({ doer: u.name, dept: u.department, fmsName: item.fmsName, stepName: item.stepName, planValue: item.planValue, overdue: !!item.isLate });
        }
      }
      rows.sort((a, b) => (b.overdue - a.overdue) || String(a.doer).localeCompare(String(b.doer)));
      return res.json({ module, count: rows.length, rows, error: (stats.errors && stats.errors.length) ? stats.errors.join(', ') : null });
    }

    return res.status(400).json({ error: 'Unknown module' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══ OWNER DASHBOARD — "Tasks Requiring Attention" (Harsh, 12 Oct 2026) ══
// Owner_Dashboard_Suggested_Layout PDF: overdue (laal), agle 2 din me due (At risk,
// peela) aur haal me Done (hara) — har task ke saath doer, email, department, HOD,
// dene wala, planned, delay din, reason. Delegation + Checklist + FMS. Sirf padhna.
app.get('/api/owner-dashboard/attention', requireAuth, async (req, res) => {
  try {
    if (!(await isOwnerUser(req))) return res.status(403).json({ error: 'Owner access only' });
    const fyStart = ownerFyStart();
    const { start, department } = req.query;
    const s = (start && start > fyStart) ? start : fyStart;          // 1 April se pehle ka nahi
    const istToday = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const soon = addDays(istToday, 2), doneFrom = addDays(istToday, -3);
    const dayDiff = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
    const useDept = department && department !== 'all';
    const dC = useDept ? 'AND u.department = ?' : '';
    const dP = useDept ? [department] : [];
    // Department -> HOD ka naam
    const [hods] = await db.query("SELECT name, department FROM users WHERE role='hod'");
    const hodOf = {};
    for (const h of hods) {
      const d = String(h.department || '').trim(); if (!d) continue;
      hodOf[d] = hodOf[d] ? hodOf[d] + ', ' + h.name : h.name;
    }
    // completed_at UTC me likha hota hai — India ki tareekh
    const istDate = ts => { const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(String(ts || '')); if (!m) return String(ts || '').slice(0, 10);
      return new Date(Date.parse(m[1] + 'T' + m[2] + ':' + m[3] + ':00Z') + 330 * 60000).toISOString().slice(0, 10); };
    const tasks = [];
    for (const kind of ['delegation', 'checklist']) {
      const table = kind === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
      const [rows] = await db.query(
        `SELECT t.id, t.description, t.status, t.remarks, DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date, t.completed_at,
                u.name AS doer, u.email AS doerEmail, u.department AS dept, COALESCE(u2.name,'') AS owner
         FROM ${table} t JOIN users u ON t.assigned_to=u.id LEFT JOIN users u2 ON t.assigned_by=u2.id
         WHERE t.due_date >= ? AND ((t.status IN ('pending','revised') AND t.due_date <= ?) OR (t.status='completed' AND t.completed_at >= ?)) ${dC}`,
        [s, soon, doneFrom + ' 00:00:00', ...dP]);
      for (const r of rows) {
        const due = String(r.due_date || '').slice(0, 10);
        const base = { kind, id: r.id, task: r.description || '', doer: r.doer || '', doerEmail: r.doerEmail || '',
          dept: r.dept || '', hod: hodOf[String(r.dept || '').trim()] || '', owner: r.owner || '', planned: due,
          reason: String(r.remarks || '').trim() };
        if (r.status === 'completed') {
          const on = istDate(r.completed_at);
          tasks.push({ ...base, status: 'done', completedOn: on, delayDays: Math.max(0, dayDiff(due, on)) });
        } else if (due < istToday) {
          tasks.push({ ...base, status: 'overdue', delayDays: dayDiff(due, istToday) });
        } else {
          tasks.push({ ...base, status: 'atrisk', delayDays: 0, dueIn: dayDiff(istToday, due) });
        }
      }
    }
    // FMS — late steps aur jinki plan date agle 2 din me (Sales NBD wali FMS bahar).
    // FMS me hazaron rows hoti hain (PMS Level 2 akela ~9,000) — har row bhejne ki
    // jagah FMS + step ke hisaab se ginti aur sabse zyada pending wale doer.
    let fmsError = null;
    const fmsMap = new Map();
    const fmsTotals = { overdue: 0, atrisk: 0, pending: 0 };
    try {
      const stats = await computeFmsStats(useDept ? department : '', true,
        { minPlanDate: s, maxPlanDate: soon, excludeSpreadsheetIds: OWNER_FMS_EXCLUDE_IDS });
      const per = stats.perUserPending || {};
      const uids = Object.keys(per).map(x => parseInt(x, 10)).filter(Boolean);
      const um = {};
      if (uids.length) {
        const [us] = await db.query(`SELECT id,name,email,department FROM users WHERE id IN (${uids.map(() => '?').join(',')})`, uids);
        us.forEach(u => { um[u.id] = u; });
      }
      const seenRow = new Set();       // ek row ke 3 doer hon to bhi row ek hi baar gini jaaye
      for (const uid of Object.keys(per)) {
        const u = um[uid] || { name: '(unknown)', email: '', department: '' };
        for (const it of per[uid]) {
          const pd = /^\d{4}-\d{2}-\d{2}/.test(String(it.planDate || '')) ? String(it.planDate).slice(0, 10) : '';
          const status = it.isLate ? 'overdue' : (pd && pd <= soon ? 'atrisk' : 'pending');
          const key = it.fmsName + '|' + it.stepName;
          let g = fmsMap.get(key);
          if (!g) { g = { fmsName: it.fmsName, stepName: it.stepName, overdue: 0, atrisk: 0, pending: 0, oldest: '', doers: {} }; fmsMap.set(key, g); }
          const rowId = key + '|' + (it.rk != null ? it.rk : Math.random());
          if (!seenRow.has(rowId)) { seenRow.add(rowId); fmsTotals[status]++; g[status]++; }
          if (status === 'overdue' && pd && (!g.oldest || pd < g.oldest)) g.oldest = pd;
          const dk = u.email || u.name;
          g.doers[dk] = g.doers[dk] || { name: u.name, email: u.email || '', dept: u.department || '', n: 0 };
          g.doers[dk].n++;
        }
      }
      if (stats.errors && stats.errors.length) fmsError = stats.errors.join(', ');
    } catch (e) { fmsError = 'FMS data unavailable'; }
    const fms = [...fmsMap.values()].map(g => ({
      fmsName: g.fmsName, stepName: g.stepName, overdue: g.overdue, atrisk: g.atrisk, pending: g.pending,
      oldestPlanned: g.oldest, delayDays: g.oldest ? Math.max(0, dayDiff(g.oldest, istToday)) : 0,
      doers: Object.values(g.doers).sort((a, b) => b.n - a.n).slice(0, 3)
    })).sort((a, b) => (b.overdue - a.overdue) || (b.atrisk - a.atrisk));
    res.json({ today: istToday, soon, tasks, fms, fmsTotals, fmsError, generatedAt: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── FMS Dashboard — row-level pending tasks (like delegation/checklist) ──
app.get('/api/fms-dashboard', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin' || role === 'pc';
    const isHod = role === 'hod';
    const filterEmployee = req.query.employee;

    const today = new Date().toISOString().split('T')[0];

    // Determine which user IDs to show
    let targetUserIds = null; // null = all (admin)
    if (isAdmin && filterEmployee && filterEmployee !== 'all') {
      targetUserIds = [parseInt(filterEmployee)];
    } else if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      if (filterEmployee && filterEmployee !== 'all') {
        targetUserIds = [parseInt(filterEmployee)];
      } else {
        const [deptUsers] = await db.query('SELECT id FROM users WHERE department=? AND role NOT IN (?,?)', [dept, 'admin', 'hod']);
        targetUserIds = deptUsers.map(u => u.id);
        if (!targetUserIds.length) return res.json({ rows: [], pendingCount: 0 });
      }
    } else {
      // Regular employee — only their own steps
      targetUserIds = [uid];
    }

    // Get FMS sheets
    let fmsList;
    if (isAdmin && !filterEmployee || (isAdmin && filterEmployee === 'all')) {
      [fmsList] = await db.query('SELECT * FROM fms_sheets ORDER BY fms_name ASC');
    } else {
      // Get FMS where targetUserIds are doers
      [fmsList] = await db.query(
        `SELECT DISTINCT fs.* FROM fms_sheets fs
         JOIN fms_steps fst ON fst.fms_id=fs.id
         JOIN fms_step_doers fsd ON fsd.step_id=fst.id
         WHERE fsd.user_id IN (${targetUserIds.map(()=>'?').join(',')})
         ORDER BY fs.fms_name ASC`, targetUserIds);
    }

    if (!fmsList.length) return res.json({ rows: [], pendingCount: 0 });

    const allRows = [];

    for (const sheet of fmsList) {
      const fmsName = sheet.fms_name || sheet.sheet_name;

      // Get steps for this FMS that are assigned to targetUserIds
      let steps;
      if (isAdmin && (!filterEmployee || filterEmployee === 'all')) {
        [steps] = await db.query('SELECT * FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [sheet.id]);
      } else {
        [steps] = await db.query(
          `SELECT DISTINCT fst.* FROM fms_steps fst
           JOIN fms_step_doers fsd ON fsd.step_id=fst.id
           WHERE fst.fms_id=? AND fsd.user_id IN (${targetUserIds.map(()=>'?').join(',')})
           ORDER BY fst.step_order ASC`, [sheet.id, ...targetUserIds]);
      }
      if (!steps.length) continue;

      // Get doer names for each step
      for (const step of steps) {
        const [doers] = await db.query(
          `SELECT u.id, u.name FROM fms_step_doers fsd JOIN users u ON fsd.user_id=u.id WHERE fsd.step_id=?`, [step.id]);
        step.doerNames = doers.map(d => d.name).join(', ');
        step.doerIds = doers.map(d => d.id);
        step.doerNameById = {};
        doers.forEach(d => { step.doerNameById[String(d.id)] = d.name; });
      }

      try {
        const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
        const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
        const tabName = sheet.sheet_name || 'Sheet1';
        const headerRowIdx = (sheet.header_row || 1) - 1;

        const filteredSteps = steps; // fix: was undefined, use steps array
        const allCols = filteredSteps.flatMap(s => [colToIdx(s.plan_col), colToIdx(s.actual_col)]).filter(x => x >= 0);
        if (!allCols.length) continue;
        const maxCol = Math.max(...allCols);
        const lastCol = idxToCol(maxCol);
        const range = `${tabName}!A:${lastCol}`;

        const response = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range });
        const sheetData = response.data.values || [];
        const headers = sheetData[headerRowIdx] || [];
        const dataRows = sheetData.slice(headerRowIdx + 1);

        // Harsh (24 Sep 2026): "sab FMS ki PI number aani chahiye, plan value
        // hata do." Har sheet me PI number alag column me hai — Merchant O2D
        // me G, Export CRM me C, Boxing/Garments PMS me J, Purchase me I…
        // Isliye column hardcode nahi kiya, HEADER ke naam se dhoondhte hain.
        // "PI image" / "PI date" / "PI approval date" / "PI copy" nahi chahiye
        // — sirf theek "PI number" (ya "PI no").
        // Jin sheets me PI number hai hi nahi (Sampling, Sales NBD…) unme
        // "Invoice no." dekh lete hain; wo bhi na ho to khaali chhod dete hain.
        // Column ka naam bhi bhejte hain, taaki popup me sheet wala hi naam
        // dikhe aur kabhi galat na lage.
        const _hdrTxt = i => String(headers[i] == null ? '' : headers[i]).trim();
        let piIdx = headers.findIndex((_, i) => /^p\.?\s*i\.?\s*(number|no\.?)$/i.test(_hdrTxt(i)));
        if (piIdx < 0) piIdx = headers.findIndex((_, i) => /^invoice\s*(number|no\.?)$/i.test(_hdrTxt(i)));
        const piHead = piIdx >= 0 ? _hdrTxt(piIdx) : 'PI number';
        const skipRow = fmsSkipRowFn(sheet);    // PMS Level 2: Cancel / Outsource row pending me nahi

        for (const step of steps) {
          const planIdx = colToIdx(step.plan_col);
          const actualIdx = colToIdx(step.actual_col);
          if (planIdx < 0 || actualIdx < 0) continue;

          // Harsh (23 Sep 2026): "jiska jo naam hai usko usi ki details show
          // hongi". Ginti to per-doer ho gayi thi (computeFmsStats me), par ye
          // LIST par filter lagta hi nahi tha — header "Pending: 9" kehta tha
          // aur neeche 32 rows aati thi. Ab wahi row-doer hisaab yahan bhi.
          const stepFilter = parseDoerFilter(step);
          const stepDoerIds = (step.doerIds || []).map(String);

          dataRows.forEach((row, i) => {
            if (isBlankFmsRow(row)) return;          // bina order wali kachra row
            if (skipRow && skipRow(row)) return;     // Cancel / Outsource
            const planVal = (row[planIdx] || '').trim();
            const actualVal = (row[actualIdx] || '').trim();
            if (!planVal || actualVal) return; // skip if no plan or already done

            // Is row ka apna doer kaun — aur kya wo un logon me hai jinki
            // report maangi gayi hai
            const mine = rowDoerUids(row, stepFilter, stepDoerIds);
            if (targetUserIds && !mine.some(id => targetUserIds.includes(parseInt(id)))) return;

            // Parse plan date — try to extract date from value
            // planVal might be a date string like "2026-04-07" or "07/04/2026" or just text
            let planDate = '';
            const dateMatch = planVal.match(/(\d{4}-\d{2}-\d{2})|(\d{2}[\/\-]\d{2}[\/\-]\d{4})/);
            if (dateMatch) {
              const raw = dateMatch[0];
              if (raw.includes('-') && raw.length === 10 && raw[4] === '-') {
                planDate = raw; // already YYYY-MM-DD
              } else {
                // DD/MM/YYYY → YYYY-MM-DD
                const parts = raw.split(/[\/\-]/);
                if (parts.length === 3) planDate = `${parts[2]}-${parts[1]}-${parts[0]}`;
              }
            }

            // isLate: plan date is in the past and still pending
            const isLate = planDate && planDate < today;

            // Harsh (23 Sep 2026): "jo details popup hoti hai usme col B, C,
            // D tak bhi ho, A chhodke". Sheet ki B/C/D column (Merchant O2D me
            // Buyer name / Order date / Lead time) se pata chalta hai ki row
            // kis order ki hai. Header bhi bhejte hain taaki popup me sheet
            // wala hi naam dikhe, hardcode na karna pade.
            allRows.push({
              fmsName,
              fmsId: sheet.id,
              stepName: step.step_name,
              stepId: step.id,
              // Poore step ke doers nahi — SIRF is row ka doer
              doer: mine.map(id => step.doerNameById[id]).filter(Boolean).join(', ') || step.doerNames || '—',
              planValue: planVal,
              planDate: planDate || '',
              isLate,
              colB: (row[1] || '').toString().trim(),
              colC: (row[2] || '').toString().trim(),
              colD: (row[3] || '').toString().trim(),
              headB: (headers[1] || '').toString().trim(),
              headC: (headers[2] || '').toString().trim(),
              headD: (headers[3] || '').toString().trim(),
              piNo: piIdx >= 0 ? (row[piIdx] || '').toString().trim() : '',
              headPi: piHead,
              rowNumber: headerRowIdx + 1 + i + 1
            });
          });
        }
      } catch(e) {
        // Skip sheet on error, don't fail whole request
      }
    }

    res.json({ rows: allRows, pendingCount: allRows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/mis/detail', requireAuth, requireMisView, async (req, res) => {
  try {
    const { userId, type, start, end } = req.query;
    if (!userId || !start || !end) return res.status(400).json({ error: 'Missing params' });
    const endT = misEndCap(end);   // aage ki date wale task list me nahi aate
    const table = type === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
    const [tasks] = await db.query(`SELECT t.id,t.description,t.status,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,COALESCE(u2.name,'—') AS assigned_by_name FROM ${table} t LEFT JOIN users u2 ON t.assigned_by=u2.id WHERE t.assigned_to=? AND t.due_date BETWEEN ? AND ? ORDER BY t.due_date ASC`, [userId, start, endT]);
    res.json({ tasks });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── All MIS — per employee combined score ──
// ══════════════════════════════════════════════════════
// PC REPORTING — Sampling FMS me kaunsi row abhi kis step par ruki hai.
// Sheet ke step blocks (row 1 = "STEP n", row 2 = kaam ka naam, row 6 =
// TAT / Planned / Actual / Status / Time Delay / Doer) khud padh lete hain,
// isliye sheet me step badle to yahan apne aap badal jayega.
// Pending step = pehla step jiska Actual abhi khaali hai.
// ══════════════════════════════════════════════════════
// Kaun kaun si FMS sheet is report me aayegi — dropdown me yahi list dikhti hai.
// cols = us sheet ke apne info column (c = 0-based column number),
// group = kin columns par grouping ki ja sakti hai.
// Range har sheet ki asli chaudai se zyada rakha hai (A:DZ = 130 column).
// Pehle chhote range the — O to D ka "Post production Q.C report" step CU ke
// baad (column DB) par tha, isliye wo poora step aur uska 32 pending kaam
// report me aata hi nahi tha. Sheet me naya step jude to bhi ab chhootega nahi.
const PCR_SOURCES = {
  sampling: {
    label: 'Sampling FMS',
    id: '1Rqp2S6MqVqMhskj8CUcwipVoa601DwPNtzFhRrMkvvk', tab: 'FMS', headerRow: 6, range: 'A:DZ',
    keyCol: 1, idCol: 16,
    cols: [
      { k: 'buyer',      h: 'Buyer',            c: 1 },
      { k: 'style',      h: 'Style No.',        c: 2 },
      { k: 'size',       h: 'Size',             c: 3 },
      { k: 'colour',     h: 'Colour',           c: 4 },
      { k: 'merchant',   h: 'Merchant',         c: 5 },
      { k: 'process',    h: 'Sampling process', c: 10 },
      { k: 'department', h: 'Department',       c: 11 },
      { k: 'enquiry',    h: 'Enquiry date',     c: 6, date: true }
    ],
    group: ['process', 'department', 'merchant']
  },
  salesnbd: {
    label: 'Sales NBD — Incoming (domestic offline)',
    id: '1dTOORmrhgQxZlOxFDADkrGO6RT3I-Ml7fG7z4pf81co', tab: 'FMS', headerRow: 6, range: 'A:DZ',
    keyCol: 1, idCol: -1,
    cols: [
      { k: 'enquirer',   h: 'Enquirer',        c: 1 },
      { k: 'company',    h: 'Company',         c: 2 },
      { k: 'phone',      h: 'Phone',           c: 3 },
      { k: 'inquiry',    h: 'Inquiry',         c: 5 },
      { k: 'client',     h: 'Client',          c: 6 },
      { k: 'platform',   h: 'Platform',        c: 8 },
      { k: 'city',       h: 'City',            c: 9 },
      { k: 'orderValue', h: 'Order value',     c: 11 },
      { k: 'enquiry',    h: 'Date of inquiry', c: 7, date: true }
    ],
    group: ['client', 'platform', 'city', 'inquiry']
  },
  otod: {
    label: 'O to D — Merchant FMS',
    // Harsh (1 Oct 2026): "All PC Report me O to D chal nahi raha". FMS3 me sabse
    // upar ek extra row (=now()) hai, isliye yahan heading ROW 7 par hai (baaki
    // sheets me 6). Row 6 ko heading maanne se ek bhi step nahi milta tha — 0 pending.
    id: '1ZMZg07n062X4FErgQ4uxAo2mW17P2X8VWBCco7Ti8jY', tab: 'FMS3', headerRow: 7, range: 'A:DZ',
    keyCol: 6, idCol: -1,
    cols: [
      { k: 'piNo',      h: 'PI number',     c: 6 },
      { k: 'buyer',     h: 'Buyer name',    c: 1 },
      { k: 'merchant',  h: 'Merchant name', c: 4, alt: 9 },   // E khaali ho to J (Merchant)
      { k: 'poNo',      h: 'PO no.',        c: 11 },
      { k: 'qty',       h: 'Quantity',      c: 13 },
      { k: 'amount',    h: 'Order amount',  c: 14 },
      { k: 'shipment',  h: 'Shipment',      c: 15 },
      { k: 'process',   h: 'Process',       c: 16 },
      { k: 'leadTime',  h: 'Lead time',     c: 3 },
      { k: 'orderDate', h: 'Order date',    c: 2, date: true }
    ],
    group: ['merchant', 'shipment', 'process', 'buyer']
  },
  // PMS Garments / PMS Boxing — inka data PMS tab me hai (header row 6):
  // B Buyer name · C Code · D Size · E Colour · F Quantity · G Product Name
  // H Merchant · J PI number · K PI approval date · O Line · P Process · Q unique id
  pmsgarments: {
    label: 'PMS Garments',
    id: '1FvkfDw4yZd-obtigUSw53L8q67kKZp2EJAFsw7wNdhg', tab: 'PMS', headerRow: 6, range: 'A:DZ',
    keyCol: 1, idCol: 16,
    // Harsh (29 Sep 2026): All PC Report me O (Line) me "Outsource" ya
    // P (Process) me "Cancel" likha ho to wo row nahi aati.
    skipRows: [{ c: 14, re: /outsource/i }, { c: 15, re: /cancel/i }],
    cols: [
      { k: 'buyer',    h: 'Buyer',        c: 1 },
      { k: 'product',  h: 'Product',      c: 6 },
      { k: 'code',     h: 'Code',         c: 2 },
      { k: 'size',     h: 'Size',         c: 3 },
      { k: 'colour',   h: 'Colour',       c: 4 },
      { k: 'qty',      h: 'Quantity',     c: 5 },
      { k: 'merchant', h: 'Merchant',     c: 7 },
      { k: 'piNo',     h: 'PI number',    c: 9 },
      { k: 'line',     h: 'Line',         c: 14 },
      { k: 'process',  h: 'Process',      c: 15 },
      { k: 'piDate',   h: 'PI approval date', c: 10, date: true }
    ],
    group: ['merchant', 'line', 'process', 'buyer']
  },
  pmsboxing: {
    label: 'PMS Boxing',
    id: '1ipaNTZFEbcEGKCVF5FRHo40tR8g-kaRme-SsU99ZAmM', tab: 'PMS', headerRow: 6, range: 'A:DZ',
    keyCol: 1, idCol: 16,
    // Harsh (29 Sep 2026): All PC Report me O (Line) me "Outsource" ya
    // P (Process) me "Cancel" likha ho to wo row nahi aati.
    skipRows: [{ c: 14, re: /outsource/i }, { c: 15, re: /cancel/i }],
    cols: [
      { k: 'buyer',    h: 'Buyer',        c: 1 },
      { k: 'product',  h: 'Product',      c: 6 },
      { k: 'code',     h: 'Code',         c: 2 },
      { k: 'size',     h: 'Size',         c: 3 },
      { k: 'colour',   h: 'Colour',       c: 4 },
      { k: 'qty',      h: 'Quantity',     c: 5 },
      { k: 'merchant', h: 'Merchant',     c: 7 },
      { k: 'piNo',     h: 'PI number',    c: 9 },
      { k: 'line',     h: 'Line',         c: 14 },
      { k: 'process',  h: 'Process',      c: 15 },
      { k: 'piDate',   h: 'PI approval date', c: 10, date: true }
    ],
    group: ['merchant', 'line', 'process', 'buyer']
  },
  invincible: {
    label: 'Invincible Order To Dispatch FMS Offline Domestic',
    id: '1u0aO1WR6BgcSOGNlTxH8p73J9w5r6U2FGepqmZu1Pfw', tab: 'FMS', headerRow: 6, range: 'A:DZ',
    keyCol: 1, idCol: 12,
    cols: [
      { k: 'party',      h: 'Party name',      c: 1 },
      { k: 'qty',        h: 'Total quantity',  c: 2 },
      { k: 'creditDays', h: 'Credit days',     c: 3 },
      { k: 'terms',      h: 'Payment terms',   c: 4 },
      { k: 'mrp',        h: 'MRP',             c: 5 },
      { k: 'mobile',     h: 'Mobile number',   c: 10 },
      { k: 'dispatch',   h: 'Dispatch Status', c: 11 },
      { k: 'orderDate',  h: 'Date of order',   c: 9, date: true }
    ],
    group: ['terms', 'dispatch', 'party']
  },
  purchase: {
    label: 'Purchase FMS',
    id: '1NrXS-WHgR6ME3SDn6tau3Ty0O-4VR_KWNKm7maDaLnM', tab: 'FMS', headerRow: 6, range: 'A:DZ',
    keyCol: 1, idCol: 11,
    cols: [
      { k: 'poNo',     h: 'PO number',        c: 1 },
      { k: 'vendor',   h: 'Vendor name',      c: 2 },
      { k: 'qty',      h: 'Total quantity',   c: 3 },
      { k: 'sku',      h: 'Total SKU',        c: 4 },
      { k: 'buyer',    h: 'Buyer name',       c: 7 },
      { k: 'piNo',     h: 'PI number',        c: 8 },    // I — Harsh (1 Oct 2026)
      { k: 'leadTime', h: 'Lead time',        c: 10 },
      { k: 'delivery', h: 'Planned delivery', c: 6, date: true },
      { k: 'poDate',   h: 'PO date',          c: 5, date: true }
    ],
    group: ['vendor', 'buyer']
  }
};
function pcrSrc(q) { return PCR_SOURCES[String(q || '').trim()] ? String(q).trim() : 'sampling'; }

// ══════════════════════════════════════════════════════
// SALES BOOKING REPORT — do sheet, dono ka apna dhancha.
// Data 1 April 2026 se aage ka hi (financial year); usse pehle ka nahi aata.
//  • Invincible Offline O2D : B Party name, D credit days, E payment terms, F MRP
//  • O to D Merchant FMS    : B Buyer name, C Order date, G PI number, Q Process, O order amount
// Amount wale column ka total neeche dikhta hai.
// ══════════════════════════════════════════════════════
const SALES_SOURCES = {
  invincible: {
    label: 'Invincible Domestic Offline',
    id: '1u0aO1WR6BgcSOGNlTxH8p73J9w5r6U2FGepqmZu1Pfw',
    tab: 'FMS', headerRow: 6, range: 'A:M',
    dateCol: 0,                       // Timestamp — is sheet me har row me bhara hai
    cols: [
      { k: 'party',      h: 'Party name',    c: 1 },
      { k: 'creditDays', h: 'Credit days',   c: 3 },
      { k: 'terms',      h: 'Payment terms', c: 4 }
    ],
    amount: { k: 'amount', h: 'MRP (Amount)', c: 5 },
    group: { k: 'terms', h: 'Payment terms' }
  },
  merchant: {
    label: 'Export KLM',
    id: '1ZMZg07n062X4FErgQ4uxAo2mW17P2X8VWBCco7Ti8jY',
    tab: 'FMS3', headerRow: 6, range: 'A:U',
    dateCol: 0,                       // Timestamp (column A) — isi se saal/tareekh tay hoti hai
    cols: [
      { k: 'buyer',     h: 'Buyer name', c: 1 },
      { k: 'orderDate', h: 'Order date', c: 2, date: true },
      { k: 'piNo',      h: 'PI number',  c: 6 },
      { k: 'process',   h: 'Process',    c: 16 }
    ],
    amount: { k: 'amount', h: 'Order amount', c: 14 },
    group: { k: 'process', h: 'Process' }
  }
};
// Report ki shuruaat — isse pehle ki koi row report me nahi aati
const SALES_FROM = '2026-04-01';
const SALES_FROM_LABEL = 'From 01 Apr 2026';
const _salesCache = {};                 // src -> { rows, ts }
const SALES_CACHE_MS = 60 * 1000;

// 'DD/MM/YYYY hh:mm:ss' ya 'YYYY-MM-DD' -> { iso, year, month }
function salesDateBits(v) {
  const t = String(v || '').trim();
  let m = t.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) return { iso: m[3] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[1]).padStart(2, '0'), year: m[3], month: String(m[2]).padStart(2, '0') };
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { iso: m[0], year: m[1], month: m[2] };
  return { iso: '', year: '', month: '' };
}
function salesNum(v) {
  const n = parseFloat(String(v == null ? '' : v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

app.get('/api/sales-report', requireAuth, requireMisView, async (req, res) => {
  try {
    const key = SALES_SOURCES[String(req.query.src || '').trim()] ? String(req.query.src).trim() : 'invincible';
    const CFG = SALES_SOURCES[key];
    const hit = _salesCache[key];
    let data;
    if (hit && (Date.now() - hit.ts) < SALES_CACHE_MS) data = hit.rows;
    else {
      const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
      const r = await sheetsApi.spreadsheets.values.get({ spreadsheetId: CFG.id, range: CFG.tab + '!' + CFG.range });
      data = (r.data.values || []).slice(CFG.headerRow);
      _salesCache[key] = { rows: data, ts: Date.now() };
    }
    const rows = [];
    let rowNo = CFG.headerRow;
    for (const row of data) {
      rowNo++;
      const first = String((row || [])[CFG.cols[0].c] || '').trim();
      if (!first) continue;                       // khaali row chhodo
      const d = salesDateBits((row || [])[CFG.dateCol]);
      if (!d.iso || d.iso < SALES_FROM) continue;   // 1 April 2026 se pehle ka nahi
      const o = { sheetRow: rowNo, date: d.iso, month: d.month, ym: d.iso.slice(0, 7) };
      for (const c of CFG.cols) {
        const raw = (row || [])[c.c];
        o[c.k] = c.date ? (salesDateBits(raw).iso || String(raw || '').trim()) : String(raw || '').trim();
      }
      o[CFG.amount.k] = salesNum((row || [])[CFG.amount.c]);
      rows.push(o);
    }
    res.json({
      src: key, label: CFG.label, from: SALES_FROM, periodLabel: SALES_FROM_LABEL,
      sheetUrl: 'https://docs.google.com/spreadsheets/d/' + CFG.id + '/edit',
      cols: CFG.cols.map(c => ({ k: c.k, h: c.h, date: !!c.date })),
      amount: { k: CFG.amount.k, h: CFG.amount.h },
      group: CFG.group,
      sources: Object.keys(SALES_SOURCES).map(k => ({ key: k, label: SALES_SOURCES[k].label })),
      count: rows.length,
      total: rows.reduce((a, r) => a + (r[CFG.amount.k] || 0), 0),
      rows
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Ye report ab sabko dikhti hai — kisi email par rok nahi
const PCR_HIDE_EMAILS = new Set();
async function requirePcSampling(req, res, next) {
  try {
    const [u] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    if (PCR_HIDE_EMAILS.has(String(u[0]?.email || '').trim().toLowerCase()))
      return res.status(403).json({ error: 'Not allowed' });
  } catch (e) {}
  next();
}

// headerRow = sheet me heading kis row par hai (aam taur par 6). Step ka naam
// usse 4 row upar ("What") aur doer 3 row upar ("Who") hota hai.
// loose = sirf Invincible O2D ke liye (neeche dekho); baaki sab sheets pehle jaisi exact "Actual".
function pcrSteps(rows, headerRow = 6, loose = false) {
  const nameRow = rows[headerRow - 5] || [], whoRow = rows[headerRow - 4] || [], head = rows[headerRow - 1] || [];
  const H = c => String(head[c] || '').trim().toLowerCase();
  const steps = [];
  for (let c = 0; c < head.length; c++) {
    // Harsh (4 Nov 2026): Invincible O2D ke "PI Payment Recieved" step ki heading "Actual Date" hai —
    // exact "Actual" dhoondhne se wo step chhoot jaata tha (order Step 3 ke baad report se gayab, phir
    // Step 5 par "wapas pending"). Isliye Invincible (loose) me: "Actual…" jiske theek pehle "Planned…"
    // ho = step — aage heading badle tab bhi na chhoote. Baaki FMS ko nahi chheda (user: "baki fms ko mt chedna").
    if (loose ? (!/^actual/.test(H(c)) || !/^planned/.test(H(c - 1))) : H(c) !== 'actual') continue;
    // Is block ka naam aur "STEP n" — dono peeche ki taraf dekh kar.
    // Kuch sheet me step ke naam wali row me link pada hota hai (PMS Garments),
    // use naam nahi maante — aage peeche dekh kar asli naam uthate hain.
    let name = '', tatCol = -1;
    for (let k = c; k >= 0 && k > c - 8; k--) {
      const nm = String(nameRow[k] || '').trim();
      if (!name && nm && !/^https?:\/\//i.test(nm)) name = nm;
      if (tatCol < 0 && H(k) === 'tat') tatCol = k;
    }
    // Sheet me "STEP n" ke label aage-peeche pade hain, isliye kram se hi number dete hain
    const label = 'STEP ' + (steps.length + 1);
    let who = '';
    for (let k = c; k >= 0 && k > c - 8; k--) { if (String(whoRow[k] || '').trim()) { who = String(whoRow[k]).trim(); break; } }
    steps.push({
      no: steps.length + 1,
      label,
      name: name || ('Step ' + (steps.length + 1)),
      who,
      tatCol,
      // Planned column kabhi-kabhi "Planned TAT" / "Planned T&A" / "Planned Garments"
      // likha hota hai — sirf exact "Planned" dhoondhne se wo step chhoot jaata tha
      // (Garments ka "Issue for stitching" aur Boxing ka "Padding" 0 dikha rahe the).
      plannedCol: /^planned/.test(H(c - 1)) ? c - 1 : -1,
      actualCol: c,
      statusCol: H(c + 1) === 'status' ? c + 1 : -1,
      delayCol: H(c + 2) === 'time delay' ? c + 2 : -1,
      doerCol: H(c + 3) === 'doer' ? c + 3 : -1
    });
  }
  return steps;
}

app.get('/api/pc-reporting', requireAuth, requireMisView, requirePcSampling, async (req, res) => {
  try {
    const src = pcrSrc(req.query.src);
    const CFG = PCR_SOURCES[src];
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const r = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: CFG.id, range: `${CFG.tab}!${CFG.range}`
    });
    const all = r.data.values || [];
    const steps = pcrSteps(all, CFG.headerRow, src === 'invincible');
    const data = all.slice(CFG.headerRow);
    const today = new Date();
    const T = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    const rows = [];
    const usedKeys = new Set();                 // do rows ka ek hi rowKey na ho
    let rowNo = CFG.headerRow;                  // sheet ka row number (header ke baad se)
    for (const row of data) {
      rowNo++;
      const keyVal = String(row[CFG.keyCol] || '').trim();
      // Pehle yahan `if (!keyVal) continue` tha — yaani jis order ka PI number
      // (ya key column) abhi bhara nahi, wo poori row report se gayab ho jaati thi.
      // Isi se O to D ke STEP 1 par sheet me 4 pending hone ke bawajood 1 dikhta tha.
      // Ab row tabhi chhodte hain jab uske SAARE info column khaali hon (yaani
      // sach me koi order hai hi nahi) — warna sheet jaisa hi ginte hain.
      const hasInfo = keyVal || (CFG.cols || []).some(c => String(row[c.c] || '').trim());
      if (!hasInfo) continue;
      // Sheet ki apni rok (PMS Garments / Boxing: Outsource ya Cancel wali row nahi).
      // Yahin "continue" nahi karte — neeche rowKey banne tak chalne dete hain, taaki
      // ye row apni key "gher" le. Warna isi naam ki agli row ki key badal jaati
      // (#rowNo hat jaata) aur hati hui row ka remark us par dikhne lagta.
      const skipThis = !!(CFG.skipRows && CFG.skipRows.some(sk => sk.re.test(String(row[sk.c] || ''))));
      // Ek order sirf apne PEHLE atke step par dikhta hai — yaani wo step jiski
      // Planned date ban chuki hai par Actual abhi khaali hai. Aage wale step par
      // uska delay nahi ginte, kyunki pehla step hue bina wo ho hi nahi sakta
      // (Shark Boxing step 4 par atka hai to step 5/6/7 par late nahi dikhega).
      const firstStuck = steps.find(st => {
        const pl = st.plannedCol >= 0 ? String(row[st.plannedCol] || '').trim() : '';
        const ac = String(row[st.actualCol] || '').trim();
        return pl && !ac;
      });
      if (!firstStuck) continue;    // kisi bhi step ki planned date nahi bani / sab ho gaye
      const hits = [firstStuck];
      for (const cur of hits) {
      const waiting = false;
      const planned = prodIsoDate(row[cur.plannedCol]);
      const daysLate = planned ? Math.round((Date.parse(T) - Date.parse(planned)) / 86400000) : null;
      // Is sheet ke apne info columns
      const vals = {};
      let keyBits = [keyVal];
      for (const c of CFG.cols) {
        vals[c.k] = c.date ? prodIsoDate(row[c.c])
          : (String(row[c.c] || '').trim() || (c.alt != null ? String(row[c.alt] || '').trim() : ''));
        if (c.k !== CFG.cols[0].k) keyBits.push(vals[c.k]);
      }
      const uid = CFG.idCol >= 0 ? String(row[CFG.idCol] || '').trim() : '';
      // Remarks isi key par save hote hain. Jis row ka na unique id hai na key
      // (PI number abhi bhara nahi), uske liye sheet ka row number use karte hain —
      // taaki do aisi rows ka remark aapas me na mile.
      let rowKey = uid || (keyVal ? keyBits.slice(0, 3).join('|') : 'row:' + rowNo);
      // Do alag rows ki key ek jaisi ban gayi (jaise PMS Garments me jin rows ki
      // unique id khaali hai) — to doosri wali me sheet ka row number jod dete hain.
      // Pehli row ki key waisi hi rehti hai, isliye purane remarks nahi tootte.
      if (usedKeys.has(rowKey)) rowKey = rowKey + '#' + rowNo;
      usedKeys.add(rowKey);
      if (skipThis) continue;       // key le li, par report me nahi aati
      rows.push({
        rowKey,
        vals,
        // Google Sheet ki asli row number — ek jaisi dikhne wali rows alag pehchanne ke liye
        sheetRow: rowNo,
        stepNo: cur.no, stepLabel: cur.label, stepName: cur.name, stepWho: cur.who,
        tat: cur.tatCol >= 0 ? String(row[cur.tatCol] || '').trim() : '',
        planned,
        status: cur.statusCol >= 0 ? String(row[cur.statusCol] || '').trim() : '',
        timeDelay: cur.delayCol >= 0 ? String(row[cur.delayCol] || '').trim() : '',
        doer: cur.doerCol >= 0 ? String(row[cur.doerCol] || '').trim() : (cur.who || ''),
        daysLate, waiting
      });
      }
    }

    // App me likhe gaye remarks jod do (har sheet ke apne — row_key me src bhi hai)
    const notes = {};
    try {
      // Purane duplicate rows ho sakti hain (save wala bug) — hamesha SABSE NAYI
      // row ka remark lo, warna khaali/purani row jeet jaati thi.
      const [ns] = await db.query('SELECT id, row_key, step_no, remark, updated_at FROM pc_report_notes');
      ns.sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || ''))
        || (parseInt(a.id, 10) || 0) - (parseInt(b.id, 10) || 0));
      for (const n of ns) notes[String(n.row_key) + '|' + String(n.step_no)] = n.remark || '';
    } catch (e) { /* table abhi nahi bani */ }
    for (const x of rows) x.remark = notes[src + '|' + x.rowKey + '|' + x.stepNo] || '';

    const perStep = steps.map(s => ({
      no: s.no, label: s.label, name: s.name, who: s.who,
      pending: rows.filter(x => x.stepNo === s.no).length,
      late: rows.filter(x => x.stepNo === s.no && x.daysLate > 0).length,
      waiting: rows.filter(x => x.stepNo === s.no && x.waiting).length
    }));
    res.json({
      src, label: CFG.label, today: T,
      sources: Object.keys(PCR_SOURCES).map(k => ({ key: k, label: PCR_SOURCES[k].label })),
      cols: CFG.cols.map(c => ({ k: c.k, h: c.h, date: !!c.date })),
      group: CFG.group,
      steps: perStep, rows, total: rows.length
    });
  } catch (err) {
    console.error('PC Reporting FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/pc-reporting/remark', requireAuth, requireMisView, requirePcSampling, async (req, res) => {
  try {
    const src = pcrSrc(req.body.src);
    const rowKey = src + '|' + String(req.body.rowKey || '').trim();
    const stepNo = parseInt(req.body.stepNo, 10);
    const remark = String(req.body.remark ?? '').trim();
    if (!String(req.body.rowKey || '').trim() || !stepNo)
      return res.status(400).json({ error: 'rowKey and stepNo are required' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    // step_no DB me TEXT hai — pehle yahan number bheja jaata tha, isliye "pehle se
    // hai kya" wala check kabhi match nahi karta tha aur har save par nayi row ban
    // jaati thi. Duplicate rows ki wajah se padhte waqt purani/khaali row uth jaati
    // thi aur likha hua remark gayab lagta tha. Ab step_no string me compare hota hai.
    const stepStr = String(stepNo);
    const [ex] = await db.query('SELECT id FROM pc_report_notes WHERE row_key=? AND step_no=?', [rowKey, stepStr]);
    if (ex[0]) {
      // Purani duplicate rows bhi saath me sudhar jaati hain (sab ek hi value par)
      await db.query('UPDATE pc_report_notes SET remark=?, updated_by=?, updated_at=? WHERE row_key=? AND step_no=?',
        [remark, req.session.userId, now, rowKey, stepStr]);
    } else {
      await db.query('INSERT INTO pc_report_notes (row_key, step_no, remark, updated_by, updated_at) VALUES (?,?,?,?,?)',
        [rowKey, stepStr, remark, req.session.userId, now]);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// EMPLOYEE CAPACITY — kis employee ke paas kitna kaam hai (%) aur
// aur kitna diya ja sakta hai. Kaam ke teen source: Delegation,
// Checklist aur FMS. Har task ka ek maana hua time hai (neeche),
// working day 9 to 6 = 9 ghante, 1 ghanta break => 8 ghante.
// ══════════════════════════════════════════════════════
const CAP = {
  dayStart: '09:00', dayEnd: '18:00',
  breakMins: 60,
  workMins: 8 * 60,                                  // 9 to 6 me se break nikaal kar
  // Ek task par maana hua time (minute)
  mins: {
    delegation: { urgent: 90, high: 60, medium: 45, low: 30 },
    checklist: 20,
    fms: 15
  }
};
function capMinsFor(kind, priority) {
  if (kind === 'delegation') return CAP.mins.delegation[String(priority || 'low').toLowerCase()] || CAP.mins.delegation.low;
  if (kind === 'checklist') return CAP.mins.checklist;
  return CAP.mins.fms;
}
// Do tareekh ke beech kitne working day — user ke week off aur company holiday chhod kar
function capWorkingDays(from, to, weekOffStr, holidaySet) {
  const off = String(weekOffStr || '').split(',').map(x => parseInt(x.trim())).filter(n => !isNaN(n));
  let n = 0;
  for (let d = from; d <= to; d = nextIsoDay(d)) {
    const dow = new Date(d + 'T12:00:00').getDay();
    if (off.includes(dow)) continue;
    if (holidaySet.has(d)) continue;
    n++;
  }
  return n;
}

app.get('/api/mis/capacity', requireAuth, requireMisView, async (req, res) => {
  try {
    const today = new Date();
    const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const T = iso(today);
    const wkS = (() => { const d = new Date(today); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); })();
    const wkE = (() => { const d = new Date(wkS + 'T12:00:00'); d.setDate(d.getDate() + 6); return iso(d); })();
    const moS = T.slice(0, 8) + '01';
    const moE = (() => { const d = new Date(Number(T.slice(0, 4)), Number(T.slice(5, 7)), 0); return iso(d); })();

    const isHod = await misHodScoped(req);
    let hodDept = '';
    if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      hodDept = me[0]?.department || '';
    }

    // Company holidays
    const holidaySet = new Set();
    try {
      const [hs] = await db.query('SELECT holiday_date FROM holidays');
      for (const r of hs) { const d = holIso(r.holiday_date); if (d) holidaySet.add(d); }
    } catch (e) { /* holidays table optional */ }

    // Employees
    const [users] = await db.query(
      "SELECT id, name, title, email, department, role, week_off FROM users WHERE role NOT IN ('admin','pc') ORDER BY name ASC");
    const people = users.filter(u => !isHod || (u.department || '') === hodDept);
    const byId = {};
    for (const u of people) {
      byId[u.id] = {
        userId: u.id, name: u.name, title: u.title || '', email: u.email || '',
        department: u.department || '', weekOff: u.week_off || '',
        buckets: { day: mkB(), week: mkB(), month: mkB() },
        done: { delegation: 0, checklist: 0, fms: 0 },
        overdue: 0
      };
    }
    function mkB() { return { delegation: 0, checklist: 0, fms: 0, mins: 0, urgent: 0, high: 0, medium: 0, low: 0 }; }
    function addTask(uid, when, kind, priority, count) {
      const p = byId[uid]; if (!p) return;
      const c = count || 1;
      const m = capMinsFor(kind, priority) * c;
      for (const b of when) {
        p.buckets[b][kind] += c;
        p.buckets[b].mins += m;
        if (kind === 'delegation') p.buckets[b][String(priority || 'low').toLowerCase()] =
          (p.buckets[b][String(priority || 'low').toLowerCase()] || 0) + c;
      }
    }
    const windowOf = d => {
      const w = [];
      if (d === T) w.push('day');
      if (d >= wkS && d <= wkE) w.push('week');
      if (d >= moS && d <= moE) w.push('month');
      return w;
    };

    // ── Delegation (pending) ──
    const [del] = await db.query(
      `SELECT assigned_to AS uid, DATE_FORMAT(due_date,'%Y-%m-%d') AS d, priority, COUNT(*) AS n
       FROM delegation_tasks WHERE status IN ('pending','revised') AND due_date BETWEEN ? AND ?
       GROUP BY assigned_to, due_date, priority`, [moS, moE]);
    for (const r of del) addTask(r.uid, windowOf(r.d), 'delegation', r.priority, parseInt(r.n) || 0);

    // ── Checklist (pending) ──
    const [chl] = await db.query(
      `SELECT assigned_to AS uid, DATE_FORMAT(due_date,'%Y-%m-%d') AS d, COUNT(*) AS n
       FROM checklist_tasks WHERE status='pending' AND due_date BETWEEN ? AND ?
       GROUP BY assigned_to, due_date`, [moS, moE]);
    for (const r of chl) addTask(r.uid, windowOf(r.d), 'checklist', null, parseInt(r.n) || 0);

    // ── Overdue (aaj se pehle ka pending) — alag se, capacity me nahi ──
    const [odD] = await db.query(
      "SELECT assigned_to AS uid, COUNT(*) AS n FROM delegation_tasks WHERE status IN ('pending','revised') AND due_date < ? GROUP BY assigned_to", [T]);
    const [odC] = await db.query(
      "SELECT assigned_to AS uid, COUNT(*) AS n FROM checklist_tasks WHERE status='pending' AND due_date < ? GROUP BY assigned_to", [T]);
    for (const r of [...odD, ...odC]) if (byId[r.uid]) byId[r.uid].overdue += parseInt(r.n) || 0;

    // ── Done (is mahine) — score ke liye ──
    const [dnD] = await db.query(
      "SELECT assigned_to AS uid, COUNT(*) AS n FROM delegation_tasks WHERE status='completed' AND due_date BETWEEN ? AND ? GROUP BY assigned_to", [moS, moE]);
    const [dnC] = await db.query(
      "SELECT assigned_to AS uid, COUNT(*) AS n FROM checklist_tasks WHERE status='completed' AND due_date BETWEEN ? AND ? GROUP BY assigned_to", [moS, moE]);
    for (const r of dnD) if (byId[r.uid]) byId[r.uid].done.delegation += parseInt(r.n) || 0;
    for (const r of dnC) if (byId[r.uid]) byId[r.uid].done.checklist += parseInt(r.n) || 0;

    // ── FMS ──
    let fmsErrors = [];
    try {
      const st = await computeFmsStats('', false, { range: { start: moS, end: moE } });
      for (const [uid, v] of Object.entries(st.perUser || {})) {
        const p = byId[uid]; if (!p) continue;
        const pend = parseInt(v.pendingInRange) || 0;
        // FMS ka pending mahine bhar ka hai — hafte/din par barabar baant dete hain
        const mDays = capWorkingDays(moS, moE, p.weekOff, holidaySet) || 1;
        const perDay = pend / mDays;
        p.buckets.month.fms += pend;  p.buckets.month.mins += pend * CAP.mins.fms;
        const wDays = capWorkingDays(wkS < moS ? moS : wkS, wkE > moE ? moE : wkE, p.weekOff, holidaySet);
        const wk = Math.round(perDay * wDays);
        p.buckets.week.fms += wk;     p.buckets.week.mins += wk * CAP.mins.fms;
        const dy = Math.round(perDay);
        p.buckets.day.fms += dy;      p.buckets.day.mins += dy * CAP.mins.fms;
        p.done.fms += parseInt(v.doneInRange) || 0;
        p.overdue += parseInt(v.overdueInRange) || 0;
      }
      fmsErrors = st.errors || [];
    } catch (e) { fmsErrors = ['FMS data unavailable']; }

    // ── Har banda: capacity, load %, aur kitna aur diya ja sakta hai ──
    const rows = people.map(u => {
      const p = byId[u.id];
      const days = {
        day:   capWorkingDays(T, T, p.weekOff, holidaySet),
        week:  capWorkingDays(wkS, wkE, p.weekOff, holidaySet),
        month: capWorkingDays(moS, moE, p.weekOff, holidaySet)
      };
      const totalDone = p.done.delegation + p.done.checklist + p.done.fms;
      const totalWork = totalDone + p.overdue;
      // Score = kitna kaam samay par nipta — 0..100
      const score = totalWork > 0 ? Math.round((totalDone / totalWork) * 1000) / 10 : 100;
      const out = { userId: u.id, name: u.name, title: u.title || '', department: u.department || '',
                    email: u.email || '', weekOff: p.weekOff, score, overdue: p.overdue,
                    done: p.done, periods: {} };
      for (const k of ['day', 'week', 'month']) {
        const b = p.buckets[k];
        const capMins = days[k] * CAP.workMins;
        const loadPct = capMins > 0 ? Math.round((b.mins / capMins) * 1000) / 10 : 0;
        const freeMins = Math.max(0, capMins - b.mins);
        out.periods[k] = {
          workingDays: days[k],
          capacityHours: Math.round((capMins / 60) * 10) / 10,
          loadHours: Math.round((b.mins / 60) * 10) / 10,
          freeHours: Math.round((freeMins / 60) * 10) / 10,
          loadPct,
          tasks: { delegation: b.delegation, checklist: b.checklist, fms: b.fms,
                   total: b.delegation + b.checklist + b.fms },
          priority: { urgent: b.urgent || 0, high: b.high || 0, medium: b.medium || 0, low: b.low || 0 },
          // Khaali time me aur kitne task diye ja sakte hain
          canTake: {
            delegation: Math.floor(freeMins / CAP.mins.delegation.medium),
            checklist: Math.floor(freeMins / CAP.mins.checklist),
            fms: Math.floor(freeMins / CAP.mins.fms)
          }
        };
      }
      return out;
    });

    res.json({
      today: T, week: { start: wkS, end: wkE }, month: { start: moS, end: moE },
      settings: { dayStart: CAP.dayStart, dayEnd: CAP.dayEnd, breakMins: CAP.breakMins,
                  workHours: CAP.workMins / 60, mins: CAP.mins },
      rows, fmsErrors
    });
  } catch (err) {
    console.error('Employee capacity FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Default "admin" login (admin@admin.com) sirf dekhne ke liye hai — FMS steps me doer laga ho
// tab bhi MIS Report me uski row nahi dikhti. (Harsh, 16 Dec 2026)
const MIS_HIDE_EMAILS = ['admin@admin.com'];
async function misHiddenUserIds() {
  try {
    const [r] = await db.query('SELECT id, email FROM users');
    return new Set(r.filter(u => MIS_HIDE_EMAILS.includes(String(u.email || '').trim().toLowerCase())).map(u => String(u.id)));
  } catch (e) { return new Set(); }
}

app.get('/api/mis/all', requireAuth, requireMisView, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    const endT = misEndCap(end);   // task/FMS ginti sirf aaj tak
    const isHod = await misHodScoped(req);
    const uid = req.session.userId;

    // HOD ka department ek hi baar nikaal lo (FMS aur task filter dono me use hoga)
    let hodDept = '';
    if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      hodDept = me[0]?.department || '';
    }

    // Same deptFilter logic as /api/mis — tasks JOIN users se filter
    let deptFilter = '';
    let deptParams = [start, endT];
    if (isHod) {
      deptFilter = 'AND u.department=?';
      deptParams = [start, endT, hodDept];
    }

    const calc = (total, pending, overdue, revised, completed) => {
      total = parseInt(total)||0; pending = parseInt(pending)||0;
      overdue = parseInt(overdue)||0; revised = parseInt(revised)||0;
      completed = parseInt(completed)||0;
      const score = misScore(total, completed, overdue, revised, pending);
      return { total, pending, overdue, revised, completed, score: score === null ? 0 : score };
    };

    // Fetch delegation + checklist stats per user (same style as /api/mis)
    const [delRows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department,
        COUNT(*) AS total,
        SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN t.status='revised' THEN 1 ELSE 0 END) AS revised,
        SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.due_date BETWEEN ? AND ? ${deptFilter}
       GROUP BY u.id, u.name, u.department ORDER BY u.name`, deptParams);

    const [chlRows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department,
        COUNT(*) AS total,
        SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
        0 AS revised,
        SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM checklist_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.due_date BETWEEN ? AND ? ${deptFilter}
       GROUP BY u.id, u.name, u.department ORDER BY u.name`, deptParams);

    // Aage ki date wale task minus me nahi jaate (misEndCap), par inhe gin
    // lete hain taaki jis bande ka SAARA kaam aage ka hai wo report se gayab
    // na ho jaye — uske saamne "—" aur "🔜 N aane wale" dikhega.
    // Ye query sirf tab chalti hai jab range aaj se aage tak jaati ho.
    const upcomingMap = {};
    if (endT < end) {
      // Pehle sirf "due_date > endT" tha. Agar user ki chuni hui range poori
      // aage ki ho (maan lo 1-7 Oct, aaj 22 Sep), to wo 23-30 Sep ke task bhi
      // gin leta tha — jo range me the hi nahi. Isliye pehle range ki apni
      // BETWEEN, uske BAAD hi "aaj se aage" wali shart.
      const upParams = isHod ? [start, end, endT, hodDept] : [start, end, endT];
      for (const tbl of ['delegation_tasks', 'checklist_tasks']) {
        const [ur] = await db.query(
          `SELECT u.id AS userId, u.name, u.department, COUNT(*) AS n
           FROM ${tbl} t JOIN users u ON t.assigned_to=u.id
           WHERE t.due_date BETWEEN ? AND ? AND t.due_date > ?
             AND t.status NOT IN ('completed','not_applicable') ${deptFilter}
           GROUP BY u.id, u.name, u.department`, upParams);
        for (const r of ur) {
          const e = upcomingMap[r.userId] || (upcomingMap[r.userId] =
            { n: 0, name: r.name, department: r.department || '' });
          e.n += parseInt(r.n) || 0;
        }
      }
    }

    // Merge by userId
    const userMap = {};
    for (const r of delRows) {
      userMap[r.userId] = { userId: r.userId, name: r.name, department: r.department||'',
        delegation: calc(r.total, r.pending, r.overdue, r.revised, r.completed),
        delegationCompleted: parseInt(r.completed)||0,
        checklist: calc(0,0,0,0), checklistCompleted: 0 };
      userMap[r.userId].delegation.completed = parseInt(r.completed)||0;
    }
    for (const r of chlRows) {
      if (!userMap[r.userId]) {
        userMap[r.userId] = { userId: r.userId, name: r.name, department: r.department||'',
          delegation: calc(0,0,0,0), delegationCompleted: 0,
          checklist: calc(0,0,0,0), checklistCompleted: 0 };
        userMap[r.userId].delegation.completed = 0;
      }
      userMap[r.userId].checklist = calc(r.total, r.pending, r.overdue, 0, r.completed);
      userMap[r.userId].checklist.completed = parseInt(r.completed)||0;
      userMap[r.userId].checklistCompleted = parseInt(r.completed)||0;
    }

    // Title (Mr/Ms/Mrs) — id -> title map, ek hi baar
    const titleMap = {};
    try {
      const [tRows] = await db.query('SELECT id, title FROM users');
      for (const u of tRows) if (u.title) titleMap[u.id] = u.title;
    } catch (e) { /* title column optional */ }

    // Fetch week plan for each user — DATE_FORMAT taaki frontend ko clean YYYY-MM-DD mile (ISO timestamp nahi)
    let planMap = {};
    try {
      const [plans] = await db.query(
        `SELECT employee_id, target_count, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, improvement_pct FROM week_plans WHERE start_date BETWEEN ? AND ? ORDER BY start_date DESC`, [start, end]);
      for (const p of plans) {
        if (!planMap[p.employee_id]) planMap[p.employee_id] = p;
      }
    } catch(e) { /* week_plans table may not exist yet */ }

    // ── FMS contribution per user (shared engine — deterministic + cached) ──
    // computeFmsStats() se hi /api/mis/fms bhi data leta hai, isliye per-employee
    // FMS aur FMS Overview ke numbers ab HAMESHA match karte hain. HOD/admin dono
    // par EK jaisa dept-filter lagta hai. Read fail ho to fmsErrors me naam aata hai.
    let fmsUserMap = {};
    let fmsStepsMap = {};
    let fmsErrors = [];
    try {
      // ROLE-INDEPENDENT: hamesha all-doers crediting (hodDept='') taaki ek hi employee ka
      // FMS total/score admin aur HOD dono ko BILKUL EK JAISA dikhe. Dept ka filter sirf
      // niche rows (kaun-kaun employee dikhega) par lagta hai — numbers par nahi.
      // range pass hota hai => doneInRange (is window me kiye) + pendingInRange + overdue milte hain.
      const fmsStats = await computeFmsStats('', false, { range: { start, end: endT } });
      fmsUserMap = fmsStats.perUser || {};
      fmsStepsMap = fmsStats.perUserSteps || {};
      fmsErrors = fmsStats.errors || [];
    } catch (e) { fmsErrors = ['FMS data unavailable']; }

    // Weekly FMS target: har doer ko 20 done PER WEEK (Mon-Sat wala hafta).
    // Poore hafte ka target 20 hi rehta hai — 6-din ke Mon-Sat range pe ghat ke 17 nahi hona chahiye.
    // Range agar kai hafte ka hai to har hafte ka 20 jud jaata hai (2 hafte = 40).
    const rangeDays = Math.max(1, Math.round((new Date(end) - new Date(start)) / 86400000) + 1);
    const fmsWeeks = Math.max(1, Math.ceil(rangeDays / 7));
    const fmsTarget = 20 * fmsWeeks;

    // Agar koi user sirf FMS me kaam karta hai (del/chl me 0 tasks) to use bhi userMap me daalo.
    if (Object.keys(fmsUserMap).length) {
      const fmsUserIds = Object.keys(fmsUserMap).map(x => parseInt(x)).filter(x => !userMap[x]);
      if (fmsUserIds.length) {
        let userQ = `SELECT id, name, department FROM users WHERE id IN (${fmsUserIds.map(()=>'?').join(',')})`;
        const userQParams = [...fmsUserIds];
        if (isHod) { userQ += ' AND department=?'; userQParams.push(hodDept); }
        const [extraUsers] = await db.query(userQ, userQParams);
        for (const u of extraUsers) {
          userMap[u.id] = { userId: u.id, name: u.name, department: u.department||'',
            delegation: calc(0,0,0,0), delegationCompleted: 0,
            checklist: calc(0,0,0,0), checklistCompleted: 0 };
          userMap[u.id].delegation.completed = 0;
        }
      }
    }

    // Jiska is range me sirf aage ka kaam hai — usko bhi list me rakho
    for (const [uidStr, up] of Object.entries(upcomingMap)) {
      if (userMap[uidStr]) continue;
      userMap[uidStr] = { userId: parseInt(uidStr), name: up.name, department: up.department,
        delegation: calc(0,0,0,0,0), delegationCompleted: 0,
        checklist: calc(0,0,0,0,0), checklistCompleted: 0 };
    }

    const misHidden = await misHiddenUserIds();
    const rows = Object.values(userMap).map(u => {
      const d = u.delegation, c = u.checklist;
      const fms = fmsUserMap[u.userId] || { total: 0, pending: 0, done: 0, overdue: 0, doneInRange: 0, pendingInRange: 0, overdueInRange: 0 };
      const fmsDoneR = fms.doneInRange || 0;
      // Date range lagi hai to PENDING aur OVERDUE bhi usi range ke — jis task ki
      // planned date is window me hai wahi ginte hain. Header aur step-wise dono
      // ek hi cheez se bante hain, isliye jod hamesha match karta hai.
      const fmsOver = fms.overdueInRange || 0;
      const fmsPendActual = fms.pendingInRange || 0;
      const fmsRangeTotal = fmsDoneR + fmsPendActual;
      const totalAll = d.total + c.total + fmsRangeTotal;
      const pendingAll = d.pending + c.pending + fmsPendActual;
      const overdueAll = d.overdue + c.overdue + fmsOver;
      const revisedAll = d.revised;
      const completedAll = (d.completed||0) + (c.completed||0) + fmsDoneR;
      const overallScore = misScore(totalAll, completedAll, overdueAll, revisedAll, pendingAll);
      const plan = planMap[u.userId] || null;
      const isFmsDoer = (fms.total || 0) > 0 || fmsDoneR > 0;
      // FMS score ab TARGET-based: 20/week kiye to 100%
      const fmsDue = isFmsDoer ? Math.max(0, fmsTarget - fmsDoneR) : 0;
      const fmsScore = isFmsDoer ? Math.min(100, Math.round((fmsDoneR / fmsTarget) * 1000) / 10) : null;
      return { ...u,
        title: titleMap[u.userId] || '',
        fms: { total: fmsRangeTotal, pending: fmsPendActual, done: fmsDoneR, overdue: fmsOver,
               pendingAll: fms.pending || 0, overdueAll: fms.overdue || 0,
               backlog: fmsPendActual, target: isFmsDoer ? fmsTarget : 0, due: fmsDue,
               isDoer: isFmsDoer, score: fmsScore },
        fmsSteps: fmsStepsMap[u.userId] || [],
        upcomingAll: (upcomingMap[u.userId] || {}).n || 0,
        totalAll, pendingAll, overdueAll, revisedAll, completedAll, overallScore, plan };
    }).filter(u => !misHidden.has(String(u.userId)))
      .filter(u => u.totalAll > 0 || u.overdueAll > 0 || u.upcomingAll > 0 || (u.fms && u.fms.isDoer)).sort((a,b) => a.name.localeCompare(b.name));

    // Backward compatible: agar koi error nahi to seedha array bhejte hain (jaise pehle).
    // Error hone par object bhejte hain taaki frontend warning dikha sake.
    if (fmsErrors.length) return res.json({ rows, fmsErrors });
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── FMS MIS ──
app.get('/api/mis/fms', requireAuth, requireMisView, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    const endT = misEndCap(end);   // aage ki date wale FMS step nahi ginte
    const isHod = await misHodScoped(req);
    const uid = req.session.userId;

    // HOD ka department (FMS dept-filter ke liye)
    let hodDept = '';
    if (isHod) {
      const [meRow] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      hodDept = meRow[0]?.department || '';
    }

    // Same shared engine jo /api/mis/all use karta hai => numbers HAMESHA match honge
    // range => har step ka doneInRange (is window me kiye) + overdue bhi aata hai
    const fmsStats = await computeFmsStats(hodDept, false, { range: { start, end: endT } });
    res.json(fmsStats.perFms);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── New FMS Report (TAT): step-wise TAT + Planned vs Actual gap (delay) ──
app.get('/api/mis/fms-tat', requireAuth, requireMisView, async (req, res) => {
  try {
    const data = await computeFmsTAT();
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Export full MIS report into a Google Sheet tab ──
// Frontend builds the report rows (reusing the same /api/mis* data the
// page already renders) and sends them here. The tab name is FIXED
// server-side ('MIS Report') so this endpoint can NEVER overwrite a DB
// tab (users, tasks, fms_*, etc.). Admin/HOD/PC only.
app.post('/api/mis/export-sheet', requireAuth, requireMisView, async (req, res) => {
  try {
    const { rows } = req.body || {};
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: 'No report rows provided' });
    }
    const TAB = 'MIS Report';
    const result = await db.writeReportTab(TAB, rows);
    res.json({ ok: true, tab: TAB, rows: result.rows });
  } catch (err) {
    console.error('MIS export-sheet error:', err);
    res.status(500).json({ error: err.message || 'Sheet write failed' });
  }
});

// ══════════════════════════════════════════════════════
// EMPLOYEE RECORDS  (Admin / HOD / PC) — Plan vs Done
// ──────────────────────────────────────────────────────
// Ek hi CANONICAL source. Kisi bhi employee ke numbers (total / done / pending /
// score / committed plan) viewer ke role par DEPEND NAHI karte. Role sirf ye
// decide karta hai ki KAUN-KAUN employee dikhega:
//   • admin / pc  → sabhi employees
//   • hod         → sirf apne department ke employees
// Isi liye admin aur HOD dono ko ek hi employee ka EXACT same total/score dikhega.
// Har employee ke saath uska committed plan inline aata hai, aur pending tasks ki
// poori list (delegation + checklist + FMS) bhi.
// ══════════════════════════════════════════════════════
app.get('/api/employee-records', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'Dates required' });
    const endT = misEndCap(end);   // task/FMS ginti sirf aaj tak
    const isHod = req.session.role === 'hod';
    const uid = req.session.userId;

    // HOD ka department (sirf visibility ke liye)
    let hodDept = '';
    if (isHod) {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      hodDept = me[0]?.department || '';
    }

    // Score formula — bilkul wahi jo MIS me use hota hai (consistency)
    const calcScore = (total, pending, overdue, revised, completed) => misScore(total, completed, overdue, revised, pending);

    // Dept filter sirf visibility ke liye (numbers par nahi)
    let deptFilter = '';
    let deptParams = [start, endT];
    if (isHod) { deptFilter = 'AND u.department=?'; deptParams = [start, endT, hodDept]; }

    // ── Delegation + Checklist aggregate per user ──
    const [delRows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department,
        COUNT(*) AS total,
        SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN t.status='revised' THEN 1 ELSE 0 END) AS revised,
        SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM delegation_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.due_date BETWEEN ? AND ? ${deptFilter}
       GROUP BY u.id, u.name, u.department`, deptParams);

    const [chlRows] = await db.query(
      `SELECT u.id AS userId, u.name, u.department,
        COUNT(*) AS total,
        SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN t.status NOT IN ('completed','not_applicable') AND t.due_date<CURDATE() THEN 1 ELSE 0 END) AS overdue
       FROM checklist_tasks t JOIN users u ON t.assigned_to=u.id
       WHERE t.due_date BETWEEN ? AND ? ${deptFilter}
       GROUP BY u.id, u.name, u.department`, deptParams);

    const map = {};
    const ensure = (r) => {
      if (!map[r.userId]) map[r.userId] = {
        userId: r.userId, name: r.name, department: r.department || '',
        del: { total:0, pending:0, completed:0, revised:0, overdue:0 },
        chl: { total:0, pending:0, completed:0, overdue:0 },
        fms: { total:0, pending:0, done:0 }
      };
      return map[r.userId];
    };
    for (const r of delRows) {
      const e = ensure(r);
      e.del = { total:+r.total||0, pending:+r.pending||0, completed:+r.completed||0, revised:+r.revised||0, overdue:+r.overdue||0 };
    }
    for (const r of chlRows) {
      const e = ensure(r);
      e.chl = { total:+r.total||0, pending:+r.pending||0, completed:+r.completed||0, overdue:+r.overdue||0 };
    }

    // ── FMS (ROLE-INDEPENDENT: hamesha all-doers crediting) + pending detail ──
    let fmsPerUser = {}, fmsPerUserPending = {}, fmsErrors = [];
    try {
      // Range zaroori hai. Bina range ke FMS ke SAARE purane task aate the,
      // jabki delegation/checklist sirf chuni hui dates ke. Ek hi bande ka
      // minus MIS Report me kuch aur aur Employee Records me kuch aur dikhta
      // tha. /api/mis/all bhi yahi range bhejta hai — ab dono ek jaise.
      const fmsStats = await computeFmsStats('', true, { range: { start, end: endT } });
      fmsPerUser = fmsStats.perUser || {};
      fmsPerUserPending = fmsStats.perUserPending || {};
      fmsErrors = fmsStats.errors || [];
    } catch (e) { fmsErrors = ['FMS data unavailable']; }

    // Sirf-FMS-walon ko bhi list me daalo (dept visibility ke saath)
    const fmsOnlyIds = Object.keys(fmsPerUser).map(x => parseInt(x)).filter(x => !map[x]);
    if (fmsOnlyIds.length) {
      let q = `SELECT id, name, department FROM users WHERE id IN (${fmsOnlyIds.map(()=>'?').join(',')})`;
      const qp = [...fmsOnlyIds];
      if (isHod) { q += ' AND department=?'; qp.push(hodDept); }
      const [extra] = await db.query(q, qp);
      for (const u of extra) ensure({ userId: u.id, name: u.name, department: u.department });
    }
    for (const e of Object.values(map)) {
      const f = fmsPerUser[e.userId] || {};
      // …InRange = sirf is date window ka, bilkul jaise /api/mis/all me hai
      const fp = f.pendingInRange || 0, fd = f.doneInRange || 0;
      // isDoer = ye banda FMS me kaam karta hai (chahe is range me 0 ho).
      // Iske bina FMS-only log range chhoti hone par list se gayab ho jaate
      // the, jabki MIS Report me dikhte rehte hain.
      e.fms = { pending: fp, done: fd, total: fp + fd, isDoer: !!fmsPerUser[e.userId] };
    }

    // Jiska is range me saara kaam aage ki date ka hai wo yahan se gayab ho
    // jaata tha (cap ke baad wo kisi bhi query me nahi aata). /api/mis/all me
    // iska safety net hai, yahan bhi wahi — warna ek hi hafte par do report
    // me alag-alag log dikhte.
    const upcomingMap = {};
    if (endT < end) {
      const upParams = isHod ? [start, end, endT, hodDept] : [start, end, endT];
      for (const tbl of ['delegation_tasks', 'checklist_tasks']) {
        const [ur] = await db.query(
          `SELECT u.id AS userId, u.name, u.department, COUNT(*) AS n
           FROM ${tbl} t JOIN users u ON t.assigned_to=u.id
           WHERE t.due_date BETWEEN ? AND ? AND t.due_date > ?
             AND t.status NOT IN ('completed','not_applicable') ${deptFilter}
           GROUP BY u.id, u.name, u.department`, upParams);
        for (const r of ur) {
          const e = upcomingMap[r.userId] || (upcomingMap[r.userId] = { n: 0 });
          e.n += parseInt(r.n) || 0;
          ensure({ userId: r.userId, name: r.name, department: r.department });
        }
      }
    }

    // ── Committed plans (week_plans) for range ──
    let planMap = {};
    try {
      const [plans] = await db.query(
        `SELECT employee_id, target_count, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, improvement_pct
         FROM week_plans WHERE start_date BETWEEN ? AND ? ORDER BY start_date DESC`, [start, end]);
      for (const p of plans) if (!planMap[p.employee_id]) planMap[p.employee_id] = p;
    } catch (e) { /* table may not exist */ }

    // Jis employee ka plan committed hai par koi task/FMS nahi — usse bhi list me laao
    // (taaki "har employee ke saamne plan" dikhe). HOD ke liye dept visibility respect hoti hai.
    const planOnlyIds = Object.keys(planMap).map(x => parseInt(x)).filter(x => !map[x]);
    if (planOnlyIds.length) {
      let pq = `SELECT id, name, department FROM users WHERE id IN (${planOnlyIds.map(()=>'?').join(',')})`;
      const pqp = [...planOnlyIds];
      if (isHod) { pq += ' AND department=?'; pqp.push(hodDept); }
      const [pu] = await db.query(pq, pqp);
      for (const u of pu) ensure({ userId: u.id, name: u.name, department: u.department });
    }

    // ── Pending task lists (delegation + checklist) for visible users ──
    const visibleIds = Object.keys(map).map(x => parseInt(x));
    let delPending = {}, chlPending = {};
    if (visibleIds.length) {
      const ph = visibleIds.map(()=>'?').join(',');
      const [dp] = await db.query(
        `SELECT t.assigned_to AS uid, t.description, t.status,
                DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date
         FROM delegation_tasks t
         WHERE t.assigned_to IN (${ph}) AND t.due_date BETWEEN ? AND ?
           AND t.status IN ('pending','revised')
         ORDER BY t.due_date ASC`, [...visibleIds, start, endT]);
      for (const r of dp) { (delPending[r.uid] = delPending[r.uid] || []).push(r); }
      const [cp] = await db.query(
        `SELECT t.assigned_to AS uid, t.description, t.status,
                DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date
         FROM checklist_tasks t
         WHERE t.assigned_to IN (${ph}) AND t.due_date BETWEEN ? AND ?
           AND t.status='pending'
         ORDER BY t.due_date ASC`, [...visibleIds, start, endT]);
      for (const r of cp) { (chlPending[r.uid] = chlPending[r.uid] || []).push(r); }
    }

    // ── Assemble canonical rows ──
    const rows = Object.values(map).map(e => {
      const total   = e.del.total + e.chl.total + e.fms.total;
      const pending = e.del.pending + e.chl.pending + e.fms.pending;
      const done    = e.del.completed + e.chl.completed + e.fms.done;
      const overdue = e.del.overdue + e.chl.overdue;
      const revised = e.del.revised;
      const score   = calcScore(total, pending, overdue, revised, done);
      const plan    = planMap[e.userId] || null;
      return {
        userId: e.userId, name: e.name, department: e.department,
        upcoming: (upcomingMap[e.userId] || {}).n || 0,
        isFmsDoer: !!(e.fms && e.fms.isDoer),
        committed: plan ? {
          start_date: plan.start_date,
          target_count: plan.target_count,
          improvement_pct: (plan.improvement_pct === null || plan.improvement_pct === undefined) ? null : plan.improvement_pct
        } : null,
        total, done, pending, overdue, revised, score,
        breakdown: {
          delegation: { total: e.del.total, done: e.del.completed, pending: e.del.pending },
          checklist:  { total: e.chl.total, done: e.chl.completed, pending: e.chl.pending },
          fms:        { total: e.fms.total, done: e.fms.done,       pending: e.fms.pending }
        },
        pendingTasks: {
          delegation: delPending[e.userId] || [],
          checklist:  chlPending[e.userId] || [],
          fms:        fmsPerUserPending[e.userId] || []
        }
      };
    // Wahi shart jo /api/mis/all me hai, taaki dono report me ek hi log dikhein:
    // kaam hai, ya plan hai, ya aage ka kaam hai, ya FMS doer hai.
    }).filter(r => r.total > 0 || r.committed || r.upcoming > 0 || r.isFmsDoer)
      .sort((a,b) => a.name.localeCompare(b.name));

    res.json({ rows, fmsErrors });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PC: Users with pending tasks (for smart dropdown) ──
app.get('/api/users/with-pending-tasks', requireAuth, async (req, res) => {
  try {
    const df = safeDate(req.query.dateFrom), dt = safeDate(req.query.dateTo);
    let dateFilter = 'AND t.due_date <= CURDATE()';
    if (df && dt) dateFilter = `AND t.due_date BETWEEN '${df}' AND '${dt}'`;
    const [rows] = await db.query(`
      SELECT DISTINCT u.id, u.name, u.title FROM users u
      WHERE u.id IN (
        SELECT DISTINCT assigned_to FROM delegation_tasks t WHERE status='pending' ${dateFilter}
        UNION
        SELECT DISTINCT assigned_to FROM checklist_tasks t WHERE status='pending' ${dateFilter}
      ) AND u.role NOT IN ('admin','pc')
      ORDER BY u.name ASC`);
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// USERS
// ══════════════════════════════════════════════════════
app.get('/api/users', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id,name,title,email,notification_email,role,phone,department,week_off,extra_off,birth_date FROM users ORDER BY role DESC,name ASC');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Email format check — pehle kuch bhi save ho jaata tha. Ab sahi format hi chalega.
// name@domain.tld — beech me space nahi, ek hi @, domain me dot aur kam se kam 2 akshar.
function isValidEmail(v) {
  const s = String(v || '').trim();
  if (!s || s.length > 254) return false;
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(s);
}

// Birth date — YYYY-MM-DD ya khaali (Harsh, 19 Oct 2026)
const cleanBirth = v => { const s = String(v || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(s) && +s.slice(0, 4) >= 1900 && +s.slice(0, 4) <= 2100 ? s : ''; };

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, title, email, notification_email, password, role, phone, department, week_off, extra_off } = req.body;
    const birth_date = cleanBirth(req.body.birth_date);
    if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email — e.g. name@company.com' });
    if (notification_email && !isValidEmail(notification_email))
      return res.status(400).json({ error: 'Enter a valid notification email — e.g. name@company.com' });
    const [ex] = await db.query('SELECT id FROM users WHERE email=?', [email]);
    if (ex[0]) return res.status(400).json({ error: 'Email already exists' });
    await db.query('INSERT INTO users (name,title,email,notification_email,password,role,phone,department,week_off,extra_off,birth_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [name, title||'', email, notification_email||'', password, role||'user', phone||null, department||'', week_off||'', extra_off||'', birth_date]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, title, email, notification_email, role, password, phone, department, week_off, extra_off } = req.body;
    const birth_date = cleanBirth(req.body.birth_date);
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email — e.g. name@company.com' });
    if (notification_email && !isValidEmail(notification_email))
      return res.status(400).json({ error: 'Enter a valid notification email — e.g. name@company.com' });
    if (password) await db.query('UPDATE users SET name=?,title=?,email=?,notification_email=?,role=?,password=?,phone=?,department=?,week_off=?,extra_off=?,birth_date=? WHERE id=?',
      [name,title||'',email,notification_email||'',role,password,phone||null,department||'',week_off||'',extra_off||'',birth_date,req.params.id]);
    else await db.query('UPDATE users SET name=?,title=?,email=?,notification_email=?,role=?,phone=?,department=?,week_off=?,extra_off=?,birth_date=? WHERE id=?',
      [name,title||'',email,notification_email||'',role,phone||null,department||'',week_off||'',extra_off||'',birth_date,req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Aaj jiska birthday hai — sabko (sirf naam, janm ka saal nahi). India ki tareekh.
app.get('/api/birthdays/today', requireAuth, async (req, res) => {
  try {
    const ist = new Date(Date.now() + 330 * 60000).toISOString();
    const md = ist.slice(5, 10);
    const [rows] = await db.query('SELECT id,name,title,birth_date FROM users');
    const list = rows.filter(u => /^\d{4}-\d{2}-\d{2}$/.test(String(u.birth_date || '')) && String(u.birth_date).slice(5, 10) === md)
      .map(u => ({ id: u.id, name: u.name, title: u.title || '' }));
    res.json({ date: ist.slice(0, 10), people: list, me: req.session.userId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (parseInt(req.params.id) === req.session.userId) return res.status(400).json({ error: 'Cannot delete yourself' });
    const uid = req.params.id;
    // User ke saath uske saare task bhi delete — checklist, delegation aur FMS doer links
    await db.query('DELETE FROM checklist_tasks WHERE assigned_to=?', [uid]);
    await db.query('DELETE FROM delegation_tasks WHERE assigned_to=?', [uid]);
    await db.query('DELETE FROM fms_step_doers WHERE user_id=?', [uid]);
    await db.query('DELETE FROM users WHERE id=?', [uid]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bulk add users via CSV
app.post('/api/users/bulk', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { users } = req.body;
    if (!users || !users.length) return res.status(400).json({ error: 'No users provided' });
    let added = 0, skipped = 0, errors = [];
    for (const u of users) {
      if (!u.name || !u.email || !u.password) { errors.push(`${u.email||'?'}: missing fields`); continue; }
      if (!isValidEmail(u.email)) { errors.push(`${u.email}: email format galat hai`); continue; }
      const [ex] = await db.query('SELECT id FROM users WHERE email=?', [u.email]);
      if (ex[0]) { skipped++; continue; }
      await db.query('INSERT INTO users (name,email,password,role,phone,department,week_off,extra_off) VALUES (?,?,?,?,?,?,?,?)',
        [u.name, u.email, u.password, u.role||'user', u.phone||null, u.department||'', u.week_off||'', u.extra_off||'']);
      added++;
    }
    res.json({ success: true, added, skipped, errors });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// PROFILE
// ══════════════════════════════════════════════════════
app.put('/api/profile', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const { name, email, notification_email, phone, currentPassword, newPassword, profileImage } = req.body;
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email — e.g. name@company.com' });
    if (notification_email && !isValidEmail(notification_email))
      return res.status(400).json({ error: 'Enter a valid notification email — e.g. name@company.com' });
    if (currentPassword) {
      const [rows] = await db.query('SELECT password FROM users WHERE id=?', [uid]);
      const check = rows[0] ? checkPassword(currentPassword, rows[0].password) : { ok: false };
      if (!check.ok) return res.status(400).json({ error: 'Current password is incorrect' });
      if (newPassword) await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=?,password=? WHERE id=?', [name,email,notification_email||'',phone||null,newPassword,uid]);
      else await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=? WHERE id=?', [name,email,notification_email||'',phone||null,uid]);
    } else {
      await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=? WHERE id=?', [name,email,notification_email||'',phone||null,uid]);
    }
    if (profileImage !== undefined) await db.query('UPDATE users SET profile_image=? WHERE id=?', [profileImage||null, uid]);
    req.session.name = name;
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/profile/image', requireAuth, async (req, res) => {
  try {
    // 45,000 akshar se lambi photo database server ki disk par file bana deta
    // hai, jo Vercel par tik nahi paati — photo save hi nahi hoti thi. Naya page
    // photo ko pehle hi chhota karke bhejta hai; purana (cache wala) page badi
    // bheje to yahin saaf mana kar do.
    const img = req.body.image || null;
    if (img && String(img).length > 45000) {
      return res.status(413).json({ error: 'Photo bahut badi hai — page refresh (Ctrl+F5) karke dobara lagao' });
    }
    if (img && !/^data:image\/(jpeg|png|webp|gif);base64,/i.test(String(img))) {
      return res.status(400).json({ error: 'Ye photo nahi lag sakti — JPG ya PNG chuno' });
    }
    await db.query('UPDATE users SET profile_image=? WHERE id=?', [img, req.session.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// COMMENTS
// ══════════════════════════════════════════════════════
app.get('/api/comments/:type/:taskId', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(`SELECT tc.id,tc.comment,tc.created_at,u.name AS userName FROM task_comments tc JOIN users u ON tc.user_id=u.id WHERE tc.task_id=? AND tc.task_type=? ORDER BY tc.created_at ASC`, [req.params.taskId, req.params.type]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/comments', requireAuth, async (req, res) => {
  try {
    const { taskId, taskType, comment } = req.body;
    if (!comment || !taskId || !taskType) return res.status(400).json({ error: 'All fields required' });
    await db.query('INSERT INTO task_comments (task_id,task_type,user_id,comment) VALUES (?,?,?,?)', [taskId, taskType, req.session.userId, comment]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/comments/:id', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM task_comments WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    if (rows[0].user_id !== req.session.userId && req.session.role !== 'admin') return res.status(403).json({ error: 'Not allowed' });
    await db.query('DELETE FROM task_comments WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// FMS ADMIN APIs
// ══════════════════════════════════════════════════════

app.get('/api/fms', requireAuth, requireAdmin, async (req, res) => {
  try {
    // LEFT JOIN hi hona chahiye. Pehle seedha JOIN tha, to jis FMS ko banane
    // wala user baad me delete ho gaya wo FMS Admin ki list se hi GAYAB ho
    // jaata tha — 16 me se sirf 6 dikh rahe the (baaki 10 ka created_by=1 tha
    // aur wo user ab hai hi nahi). FMS ka data poora salamat tha, sirf yahan
    // nahi aa raha tha. Banane wale ka naam na mile to bhi FMS to dikhna hi
    // chahiye. — Harsh (24 Sep 2026): "baki ke FMS kaha chale gaye bhai"
    const [sheets] = await db.query(`SELECT f.*,u.name AS createdByName FROM fms_sheets f LEFT JOIN users u ON f.created_by=u.id ORDER BY f.created_at DESC`);
    res.json(sheets);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/fms/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [sheets] = await db.query('SELECT * FROM fms_sheets WHERE id=?', [req.params.id]);
    if (!sheets[0]) return res.status(404).json({ error: 'FMS not found' });
    const [steps] = await db.query('SELECT * FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [req.params.id]);
    for (const step of steps) {
      const [doers] = await db.query(`SELECT fsd.user_id,u.name FROM fms_step_doers fsd JOIN users u ON fsd.user_id=u.id WHERE fsd.step_id=?`, [step.id]);
      step.doers = doers;
      const [extraRows] = await db.query('SELECT * FROM fms_extra_rows WHERE step_id=? ORDER BY id ASC', [step.id]);
      step.extraRows = extraRows;
      try { step.show_cols_parsed = JSON.parse(step.show_cols || '[]'); } catch(e) { step.show_cols_parsed = []; }
    }
    res.json({ sheet: sheets[0], steps });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/fms', requireAuth, requireAdmin, async (req, res) => {
  const conn = await db.getConnection();
  try {
    const { fmsName, sheetId, headerRow, totalSteps, steps } = req.body;
    // Tab ka asli naam save ho (aakhri space waghera) — warna aage har padhai "not found"
    let sheetName = req.body.sheetName;
    try {
      const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
      sheetName = await resolveTabName(api, extractSpreadsheetId(sheetId), sheetName);
    } catch (e) { /* sheet na khule to jaisa likha waisa */ }
    await conn.beginTransaction();
    // Double-click / double-submit se pehle 3-3 copy ban jaati thi. Same sheet +
    // same tab wali FMS dobara nahi banegi.
    const [dup] = await conn.query('SELECT id,fms_name FROM fms_sheets WHERE sheet_id=? AND sheet_name=?',
      [sheetId, sheetName]);
    if (dup[0]) {
      await conn.rollback();
      return res.status(400).json({ error: `Ye sheet pehle se "${dup[0].fms_name}" ke naam se add hai — dobara add nahi hogi` });
    }
    const [result] = await conn.query(
      `INSERT INTO fms_sheets (fms_name,sheet_name,sheet_id,header_row,total_steps,created_by) VALUES (?,?,?,?,?,?)`,
      [fmsName||sheetName, sheetName, sheetId, headerRow||1, totalSteps||1, req.session.userId]
    );
    const fmsId = result.insertId;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const [sr] = await conn.query(
        `INSERT INTO fms_steps (fms_id,step_order,step_name,plan_col,actual_col,extra_input,extra_col,show_cols,delay_reason_col,doer_name_col,doer_filter_col,doer_filter_map) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [fmsId,i+1,s.stepName,s.planCol||'',s.actualCol||'',s.extraInput||'no',s.extraCol||'',JSON.stringify(s.showCols||[]),s.delayReasonCol||'',s.doerNameCol||'',s.doerFilterCol||'',JSON.stringify(s.doerFilterMap||{})]
      );
      const stepId = sr.insertId;
      if (s.doers?.length) for (const uid of s.doers) await conn.query('INSERT INTO fms_step_doers (step_id,user_id) VALUES (?,?)', [stepId, uid]);
      if (s.extraInput==='yes' && s.extraRows?.length) for (const row of s.extraRows) await conn.query('INSERT INTO fms_extra_rows (step_id,row_label,col_letter,field_type,dropdown_options) VALUES (?,?,?,?,?)', [stepId, row.label||row.col_letter||'', row.col_letter||'', row.field_type||'text', row.dropdown_options||'']);
    }
    await conn.commit();
    res.json({ success: true, id: fmsId });
  } catch (err) { await conn.rollback(); res.status(500).json({ error: err.message }); } finally { conn.release(); }
});

app.put('/api/fms/:id', requireAuth, requireAdmin, async (req, res) => {
  const conn = await db.getConnection();
  try {
    const { fmsName, sheetId, headerRow, steps } = req.body;
    // Tab ka asli naam save ho (aakhri space waghera) — warna aage har padhai "not found"
    let sheetName = req.body.sheetName;
    try {
      const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
      sheetName = await resolveTabName(api, extractSpreadsheetId(sheetId), sheetName);
    } catch (e) { /* sheet na khule to jaisa likha waisa */ }
    await conn.beginTransaction();
    await conn.query(`UPDATE fms_sheets SET fms_name=?,sheet_name=?,sheet_id=?,header_row=?,total_steps=? WHERE id=?`, [fmsName||sheetName, sheetName, sheetId, headerRow||1, steps.length, req.params.id]);
    const [oldSteps] = await conn.query('SELECT id FROM fms_steps WHERE fms_id=?', [req.params.id]);
    for (const os of oldSteps) {
      await conn.query('DELETE FROM fms_step_doers WHERE step_id=?', [os.id]);
      await conn.query('DELETE FROM fms_extra_rows WHERE step_id=?', [os.id]);
    }
    await conn.query('DELETE FROM fms_steps WHERE fms_id=?', [req.params.id]);
    for (let i=0; i<steps.length; i++) {
      const s = steps[i];
      const [sr] = await conn.query(
        `INSERT INTO fms_steps (fms_id,step_order,step_name,plan_col,actual_col,extra_input,extra_col,show_cols,delay_reason_col,doer_name_col,doer_filter_col,doer_filter_map) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [req.params.id,i+1,s.stepName,s.planCol||'',s.actualCol||'',s.extraInput||'no',s.extraCol||'',JSON.stringify(s.showCols||[]),s.delayReasonCol||'',s.doerNameCol||'',s.doerFilterCol||'',JSON.stringify(s.doerFilterMap||{})]
      );
      const stepId = sr.insertId;
      if (s.doers?.length) for (const uid of s.doers) await conn.query('INSERT INTO fms_step_doers (step_id,user_id) VALUES (?,?)', [stepId, uid]);
      if (s.extraInput==='yes' && s.extraRows?.length) for (const row of s.extraRows) await conn.query('INSERT INTO fms_extra_rows (step_id,row_label,col_letter,field_type,dropdown_options) VALUES (?,?,?,?,?)', [stepId, row.label||row.col_letter||'', row.col_letter||'', row.field_type||'text', row.dropdown_options||'']);
    }
    await conn.commit();
    res.json({ success: true });
  } catch (err) { await conn.rollback(); res.status(500).json({ error: err.message }); } finally { conn.release(); }
});

app.delete('/api/fms/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    // Cascade: steps + doers + extra rows bhi delete — warna orphan rows sheet me reh jaati hain
    // aur FMS id reuse hone par purane steps naye FMS me ghus jaate hain
    const [steps] = await db.query('SELECT id FROM fms_steps WHERE fms_id=?', [req.params.id]);
    for (const st of steps) {
      await db.query('DELETE FROM fms_step_doers WHERE step_id=?', [st.id]);
      await db.query('DELETE FROM fms_extra_rows WHERE step_id=?', [st.id]);
    }
    await db.query('DELETE FROM fms_steps WHERE fms_id=?', [req.params.id]);
    await db.query('DELETE FROM fms_sheets WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Fetch headers ONLY (fast — just one row from sheet) ──
// Ek column ke UNIQUE values (naam) — Row Filter mapping UI ke liye
app.post('/api/fms/col-values', requireAuth, async (req, res) => {
  try {
    const { sheetId, headerRow, col } = req.body;
    if (!sheetId || !col) return res.status(400).json({ error: 'sheetId and col required' });
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const spreadsheetId = extractSpreadsheetId(sheetId);
    const sheetName = await resolveTabName(sheetsApi, spreadsheetId, req.body.sheetName);
    const hRow = parseInt(headerRow) || 1;
    const c = String(col).toUpperCase().replace(/[^A-Z]/g, '');
    if (!c) return res.status(400).json({ error: 'Invalid column' });
    const range = sheetName ? `${sheetName}!${c}:${c}` : `${c}:${c}`;
    const response = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range, majorDimension: 'COLUMNS' });
    const colVals = ((response.data.values || [[]])[0] || []).slice(hRow); // header ke baad ke values
    const seen = new Set();
    const values = [];
    for (const v of colVals) {
      const t = String(v ?? '').trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      values.push(t);
      if (values.length >= 100) break; // safety cap
    }
    res.json({ values });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied. Share sheet with service account.' });
    if (err.code === 404) return res.status(400).json({ error: 'Sheet not found. Check Sheet ID.' });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/fms/fetch-headers', requireAuth, async (req, res) => {
  try {
    const { sheetId, headerRow } = req.body;
    if (!sheetId) return res.status(400).json({ error: 'sheetId required' });
    var sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    var spreadsheetId = extractSpreadsheetId(sheetId);
    // likha hua tab naam -> sheet ka asli tab naam (aakhri space waghera)
    var sheetName = await resolveTabName(sheetsApi, spreadsheetId, req.body.sheetName);
    const hRow = parseInt(headerRow) || 1;
    // Header row + uske neeche ki kuch rows — abhi bhi bahut tez (poori sheet nahi).
    // Harsh (6 Oct 2026): "DG ke baad jo col add karne hain wo dikh hi nahi rahe".
    // Google Sheets row ke aakhri bhare cell ke baad ke khaali cells bhejta hi nahi —
    // pehle sirf header row padhte the, to jahan header row khatam (O to D me row 6
    // DG par), list wahin ruk jaati thi, chahe DH, DI, DJ... me data ho. Ab sheet
    // jitni chaudi asal me bhari hai, list utni lambi (khaali heading = COL_XX).
    const lastRow = hRow + 60;
    const range = sheetName ? `${sheetName}!1:${lastRow}` : `1:${lastRow}`;
    const response = await sheetsApi.spreadsheets.values.get({
      spreadsheetId, range,
      majorDimension: 'ROWS',
      valueRenderOption: 'UNFORMATTED_VALUE'
    });
    const rows = response.data.values || [];
    const rawHeaders = (rows[hRow - 1] || []).slice();
    const width = rows.reduce((m, r) => Math.max(m, (r || []).length), rawHeaders.length);
    while (rawHeaders.length < width) rawHeaders.push('');
    const headers = rawHeaders
      .map((h, i) => ({
        name: String(h ?? '').trim() || `COL_${idxToCol(i)}`,
        col: idxToCol(i),
        index: i
      }))
      .filter(h => String(h.name).trim().length > 0);
    // sheetName = sheet ka asli tab naam — screen ise box me bhar deti hai taaki wahi save ho
    res.json({ headers, sheetName });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied. Share sheet with service account.' });
    if (err.code === 404) return res.status(400).json({ error: 'Sheet not found. Check Sheet ID.' });
    if (err.code === 400 && /Unable to parse range/i.test(err.message || '') && sheetsApi && sheetName)
      return res.status(400).json({ error: await tabNotFoundMsg(sheetsApi, spreadsheetId, sheetName) });
    res.status(500).json({ error: err.message });
  }
});

// ── Sync data (full) — FIX: now uses sheet.sheet_name as tab name ──
app.get('/api/fms/:id/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [sheets] = await db.query('SELECT * FROM fms_sheets WHERE id=?', [req.params.id]);
    if (!sheets[0]) return res.status(404).json({ error: 'FMS not found' });
    const sheet = sheets[0];
    const headerRowIdx = (sheet.header_row || 1) - 1;
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
    // ✅ FIXED: use sheet.sheet_name (actual tab name) instead of hardcoded 'Sheet1'
    const tabName = sheet.sheet_name || 'Sheet1';
    const response = await sheetsApi.spreadsheets.values.get({ spreadsheetId, range: tabName });
    const allRows = response.data.values || [];
    if (allRows.length <= headerRowIdx) {
      return res.status(400).json({ error: `Sheet has only ${allRows.length} rows but header row is set to ${sheet.header_row}` });
    }
    const headers = allRows[headerRowIdx].filter(h => h && h.trim());
    const dataRows = allRows.slice(headerRowIdx + 1);
    // Return ALL data rows
    res.json({ success: true, headers, totalRows: dataRows.length, headerRow: sheet.header_row, sample: dataRows });
  } catch (err) {
    if (err.message?.includes('ENOENT') || err.message?.includes('credentials')) return res.status(500).json({ error: 'credentials.json not found.' });
    if (err.code === 403) return res.status(400).json({ error: 'Access denied. Share sheet with service account.' });
    if (err.code === 404) return res.status(400).json({ error: 'Sheet not found. Check Sheet ID.' });
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// FMS TASKS APIs (all users)
// ══════════════════════════════════════════════════════

// List FMS visible to user
// FMS FULL VIEW — ye users in FMS ke SAARE steps + rows admin jaisa dekh sakte hain,
// bina step-doer hue (user request; sirf display access, aur kuch nahi badalta).
// ID se match (rename-proof) + naam fallback (purane aur naye dono naam).
const FULL_VIEW_FMS = {
  ids: [8, 5],   // Invincible Offline O2D FMS, Invincible CRM FMS
  names: ['invincible offline o2d fms', 'invincible crm fms',
          'order to dispatch fms offline domestic dashboard', 'crm fms domestic offline']
};
// Ms. Kiran ko ye teen poore dikhne chahiye (saare steps + saari rows)
const FULL_VIEW_PMS = {
  ids: [2, 1, 11],   // Garments PMS, Boxing PMS, Sampling FMS
  names: ['garments pms', 'boxing pms', 'sampling fms']
};
// Mr. Edwin (Production GM) — ye chhah FMS poori dikhni chahiye
const FULL_VIEW_GM = {
  ids: [4, 2, 1, 16, 15, 11],
  names: ['merchant o2d fms', 'garments pms', 'boxing pms',
          'inhouse quality fms boxing', 'inhouse quality fms garments', 'sampling fms']
};
// Ms. Kajal (marketing@) — upar wale do + dono Invincible Sales NBD (Incoming /
// Outgoing, domestic offline). Harsh (1 Oct 2026). Amit ki list alag hai, usme NBD nahi.
const FULL_VIEW_KAJAL = {
  ids: [...FULL_VIEW_FMS.ids, 13, 14],
  names: [...FULL_VIEW_FMS.names,
          'invincible sales nbd fms- incoming(domestic offline)',
          'invincible sales nbd fms- outgoing(domestic offline)']
};
// Mr. Tribhuvan Tyagi (Production Manager) — Merchant O2D FMS sirf DEKHNE ke liye:
// saare steps + saari rows, par Done nahi (viewOnly). Harsh (28 Oct 2026).
// All PMS Level 2 KLM bhi, waise hi sirf dekhne ke liye (Harsh, 16 Nov 2026).
const FULL_VIEW_TYAGI = {
  ids: [4, 18],
  names: ['merchant o2d fms', 'all  pms level 2 klm', 'all pms level 2 klm'],
  viewOnly: true
};
const FMS_FULL_VIEW = {
  'amit@invincible.in': FULL_VIEW_FMS,
  'marketing@klmahajan.com': FULL_VIEW_KAJAL,
  'kiran@klmahajan.com': FULL_VIEW_PMS,
  'gm@klmahajan.com': FULL_VIEW_GM,
  'ttyagi@klmahajan.com': FULL_VIEW_TYAGI,
};
// Ye user full-view rakhta hai? -> config object ya null
async function fmsFullViewCfg(userId) {
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [userId]);
    const email = (rows[0]?.email || '').trim().toLowerCase();
    return FMS_FULL_VIEW[email] || null;
  } catch (e) { return null; }
}
function fmsInFullView(cfg, sheet) {
  if (!cfg || !sheet) return false;
  return cfg.ids.includes(Number(sheet.id)) ||
         cfg.names.includes(String(sheet.fms_name || '').trim().toLowerCase());
}

app.get('/api/fms-tasks', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const isAdmin = req.session.role === 'admin';
    let list;
    if (isAdmin) {
      [list] = await db.query('SELECT * FROM fms_sheets ORDER BY created_at DESC');
    } else {
      [list] = await db.query(`SELECT DISTINCT fs.* FROM fms_sheets fs JOIN fms_steps fst ON fst.fms_id=fs.id JOIN fms_step_doers fsd ON fsd.step_id=fst.id WHERE fsd.user_id=? ORDER BY fs.created_at DESC`, [uid]);
      // Full-view FMS bhi list me daalo (chahe user doer na ho)
      const fvCfg = await fmsFullViewCfg(uid);
      if (fvCfg) {
        const have = new Set(list.map(f => f.id));
        const [allFms] = await db.query('SELECT * FROM fms_sheets ORDER BY created_at DESC');
        for (const f of allFms) {
          if (!have.has(f.id) && fmsInFullView(fvCfg, f)) list.push(f);
        }
      }
    }
    res.json(list);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Get FMS steps for tasks view
app.get('/api/fms-tasks/:id', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const isAdmin = req.session.role === 'admin';
    const [sheets] = await db.query('SELECT * FROM fms_sheets WHERE id=?', [req.params.id]);
    if (!sheets[0]) return res.status(404).json({ error: 'FMS not found' });
    // Full-view user is FMS ke saare steps admin jaisa dekhega
    const fvCfg = isAdmin ? null : await fmsFullViewCfg(uid);
    const fullView = isAdmin || fmsInFullView(fvCfg, sheets[0]);
    const [steps] = await db.query('SELECT * FROM fms_steps WHERE fms_id=? ORDER BY step_order ASC', [req.params.id]);
    for (const step of steps) {
      const [doers] = await db.query(`SELECT fsd.user_id,u.name FROM fms_step_doers fsd JOIN users u ON fsd.user_id=u.id WHERE fsd.step_id=?`, [step.id]);
      step.doers = doers;
      step.isMyStep = fullView || doers.some(d => d.user_id === uid);
      // View-only full view: jis step ka doer nahi, wahan sirf dekhna (Done nahi)
      step.viewOnly = !!(fvCfg && fvCfg.viewOnly && fullView) && !doers.some(d => String(d.user_id) === String(uid));
      try { step.show_cols_parsed = JSON.parse(step.show_cols||'[]'); } catch(e) { step.show_cols_parsed = []; }
      const [extraRows] = await db.query('SELECT * FROM fms_extra_rows WHERE step_id=? ORDER BY id ASC', [step.id]);
      step.extraRows = extraRows;
      step.driveLink = await stepDriveLink(step.id);
    }
    res.json({ sheet: sheets[0], steps });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Step ka Google Drive reference link ──
// Ek step ka ek hi link. Sabhi dekh sakte hain, badal sirf admin sakta hai.
async function stepDriveLink(stepId) {
  try {
    const [r] = await db.query('SELECT link FROM step_drive_links WHERE step_id=? LIMIT 1', [String(stepId)]);
    return String(r[0]?.link || '');
  } catch (e) { return ''; }
}

app.post('/api/fms-tasks/:fmsId/steps/:stepId/drive-link', requireAuth, requireAdmin, async (req, res) => {
  try {
    const link = String(req.body?.link || '').trim();
    if (link && !/^https?:\/\//i.test(link)) {
      return res.status(400).json({ error: 'Please paste a full link starting with https://' });
    }
    if (link.length > 1000) return res.status(400).json({ error: 'Link is too long' });
    const [steps] = await db.query('SELECT id FROM fms_steps WHERE id=? AND fms_id=?', [req.params.stepId, req.params.fmsId]);
    if (!steps[0]) return res.status(404).json({ error: 'Step not found' });
    const stepStr = String(req.params.stepId);
    const [ex] = await db.query('SELECT id FROM step_drive_links WHERE step_id=? LIMIT 1', [stepStr]);
    if (ex[0]) {
      await db.query('UPDATE step_drive_links SET link=?, updated_by=?, updated_at=? WHERE id=?',
        [link, String(req.session.userId), new Date().toISOString(), ex[0].id]);
    } else {
      await db.query('INSERT INTO step_drive_links (fms_id, step_id, link, updated_by) VALUES (?,?,?,?)',
        [String(req.params.fmsId), stepStr, link, String(req.session.userId)]);
    }
    res.json({ success: true, link });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Get pending rows for a step (plan filled, actual empty)
app.get('/api/fms-tasks/:fmsId/steps/:stepId/rows', requireAuth, async (req, res) => {
  try {
    const [sheets] = await db.query('SELECT * FROM fms_sheets WHERE id=?', [req.params.fmsId]);
    if (!sheets[0]) return res.status(404).json({ error: 'FMS not found' });
    const sheet = sheets[0];
    const [steps] = await db.query('SELECT * FROM fms_steps WHERE id=? AND fms_id=?', [req.params.stepId, req.params.fmsId]);
    if (!steps[0]) return res.status(404).json({ error: 'Step not found' });
    const step = steps[0];

    const planIdx = colToIdx(step.plan_col);
    const actualIdx = colToIdx(step.actual_col);
    // Planned/Actual column set hi nahi hai -> pending kabhi match nahi hoti aur UI
    // "All done" dikha deta tha (jhooth). Saaf batao ki step configure nahi hua.
    if (planIdx < 0 || actualIdx < 0) {
      const missing = [];
      if (planIdx < 0) missing.push('Planned Date');
      if (actualIdx < 0) missing.push('Actual');
      return res.json({
        rows: [], headers: [], total: 0,
        notConfigured: true, missingCols: missing,
        stepName: step.step_name || ''
      });
    }
    let showCols = [];
    try { showCols = JSON.parse(step.show_cols||'[]'); } catch(e) {}

    // Row filter column + mapping: admin ne column ke har naam pe doer map kiya hai
    // (e.g. "Kiran" -> Aaradhna). Jis naam pe jo doer mapped, us naam wali rows sirf usi ko.
    // Unmapped naam ya khaali cell = sab doers ko dikhe. Admin/PC ko sab rows dikhti hain.
    // doer_filter_col me ek se zyada column ho sakte hain ("E|J") — pehla
    // jisme kuch likha ho wahi chalta hai.
    const doerFilterIdxs = String(step.doer_filter_col || '').split('|')
      .map(c => colToIdx(c.trim())).filter(i => i >= 0);
    // Full-view user ko bhi admin jaisa — is FMS ki saari rows (row-filter na lage)
    const _fvCfg = await fmsFullViewCfg(req.session.userId);
    const isAdminView = req.session.role === 'admin' || req.session.role === 'pc'
      || fmsInFullView(_fvCfg, sheet);
    const holdIdx = await holdColIdx(step.id);   // Hold wala status column
    let filterMap = {};
    try { filterMap = JSON.parse(step.doer_filter_map || '{}') || {}; } catch (e) { filterMap = {}; }
    // Normalized map: lowercase-name -> [userIds as strings] (ek naam pe multiple doers ho sakte hain;
    // purane single-value maps bhi support — backward compatible)
    const nameToUids = {};
    for (const [nm, u2] of Object.entries(filterMap)) {
      const arr = Array.isArray(u2) ? u2 : ((u2 !== '' && u2 !== null && u2 !== undefined) ? [u2] : []);
      if (arr.length) nameToUids[String(nm).trim().toLowerCase()] = arr.map(String);
    }
    const myUid = String(req.session.userId);
    // Is step ke apne doers. Row filter ka matlab tabhi hai jab row is step ke
    // KISI DUSRE doer ko mapped ho. Agar mapping me likhe log is step ke doer hain
    // hi nahi (mapping purani reh gayi), to row kisi ko na dikhna galat hai —
    // aise me filter nahi lagta. (Create PI ka doer Isha tha par mapping me
    // Aaradhna/Riya likhe the, isliye pending rows hote hue bhi "All done" dikhta tha.)
    let stepDoerIds = new Set();
    try {
      const [dr] = await db.query('SELECT user_id FROM fms_step_doers WHERE step_id=?', [step.id]);
      stepDoerIds = new Set((dr || []).map(r => String(r.user_id)));
    } catch (e) { stepDoerIds = new Set(); }
    // Mapping me se sirf wahi log jo is step ke doer hain
    const mappedHere = list => (list || []).filter(u => stepDoerIds.has(String(u)));

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
    const tabName = sheet.sheet_name || 'Sheet1';

    // Optimized: fetch only up to the furthest needed column
    // holdIdx bhi jodo — warna status column range se bahar reh jaata aur Hold pakda hi na jaata
    const maxIdx = Math.max(planIdx, actualIdx, ...doerFilterIdxs, holdIdx, ...(showCols.length ? showCols : [0]));
    const lastIdx = maxIdx >= 0 ? maxIdx : colToIdx('Z');
    // Sheet ek hi baar padho — is FMS ke sab steps jitni chaudi, taaki agla step cache se turant aaye (23 Nov 2026)
    let wideIdx = lastIdx;
    try {
      const [allSt] = await db.query('SELECT plan_col, actual_col, show_cols, doer_filter_col FROM fms_steps WHERE fms_id=?', [sheet.id]);
      const [allEx] = await db.query('SELECT col_letter FROM fms_extra_rows WHERE step_id IN (SELECT id FROM fms_steps WHERE fms_id=?)', [sheet.id]);
      const idxs = (allEx || []).map(r => colToIdx(r.col_letter));
      for (const s of allSt || []) {
        let sc = []; try { sc = JSON.parse(s.show_cols || '[]'); } catch (e) {}
        idxs.push(colToIdx(s.plan_col), colToIdx(s.actual_col), ...String(s.doer_filter_col || '').split('|').map(c => colToIdx(c.trim())),
          ...(Array.isArray(sc) ? sc.map(Number) : []));
      }
      for (const i of idxs) if (Number.isInteger(i) && i > wideIdx && i < 702) wideIdx = i;
    } catch (e) { wideIdx = lastIdx; }
    const range = `${tabName}!A:${idxToCol(wideIdx)}`;

    const allRows = await fmsRowsSheetRead(sheetsApi, spreadsheetId, range, req.query.fresh === '1');
    const headerRowIdx = (sheet.header_row || 1) - 1;
    // Is step ki apni chaudai tak hi heading (chaudi read se baaki columns list me na aa jaayein)
    const headers = (allRows[headerRowIdx] || []).slice(0, lastIdx + 1);
    const dataRows = allRows.slice(headerRowIdx + 1);

    const matchedRows = [];
    const skipRow = fmsSkipRowFn(sheet);           // PMS Level 2: Cancel / Outsource row Done ke liye nahi aati
    dataRows.forEach((row, i) => {
      if (isBlankFmsRow(row)) return;              // bina order wali kachra row
      if (skipRow && skipRow(row)) return;
      const planVal = planIdx >= 0 ? (row[planIdx]||'').trim() : '';
      const actualVal = actualIdx >= 0 ? (row[actualIdx]||'').trim() : '';
      // Doer row filter (mapping): cell ke naam jin doers ko ticked hain unme main nahi hoon to skip.
      if (doerFilterIdxs.length && !isAdminView && Object.keys(nameToUids).length) {
        let rawCell = '';
        for (const ix of doerFilterIdxs) {
          const v = String(row[ix] || '').trim().toLowerCase();
          if (v) { rawCell = v; break; }
        }
        if (rawCell) {
          // 1) POORE cell value ka exact match — admin ne is poore naam pe jo ticks kiye wahi authoritative
          //    (e.g. "Arti+Riya" ko admin ne alag map kiya ho to wahi chale, split se nahi)
          if (nameToUids[rawCell] !== undefined) {
            const here = mappedHere(nameToUids[rawCell]);
            if (here.length && !here.includes(myUid)) return;
          } else {
            // 2) Fallback: cell me multiple naam ho (e.g. "Kiran, Isha") aur poora value map na ho —
            //    tab delimiters (comma/slash/&/+) se tod ke har naam alag match karo
            const cellNames = rawCell.split(/[,/&+]/).map(x => x.trim()).filter(Boolean);
            //    Yahan bhi sirf wahi naam maayne rakhte hain jinke log is step ke doer hain
            const mappedNames = cellNames.filter(n => nameToUids[n] !== undefined && mappedHere(nameToUids[n]).length);
            const isMine = mappedNames.some(n => mappedHere(nameToUids[n]).includes(myUid));
            if (mappedNames.length && !isMine) return; // is step ke kisi aur doer ko mapped — mujhe nahi dikhna
          }
        }
      }
      // Hold hai to actual date bhari hone par bhi pending hi maanenge
      const heldRow = holdIdx >= 0 && isHold(row[holdIdx]);
      if (planVal && (!actualVal || heldRow)) {
        const rowData = {};
        let colsToShow = showCols.length ? showCols : headers.map((_,hi) => hi);
        // Plan column always show karo — mandatory
        if (planIdx >= 0 && !colsToShow.includes(planIdx)) colsToShow = [planIdx, ...colsToShow];
        colsToShow.forEach(ci => {
          const h = headers[ci] || `COL ${idxToCol(ci)}`;
          rowData[h] = row[ci] || '';
        });
        matchedRows.push({
          sheetRowNumber: headerRowIdx + 1 + i + 1,
          rowKey: fmsRowKey(row),          // Done ke waqt isi se row pakki karte hain
          planValue: planVal,
          actualValue: actualVal,
          data: rowData
        });
      }
    });

    res.json({ rows: matchedRows, headers, total: matchedRows.length });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied.' });
    if (err.code === 404) return res.status(400).json({ error: 'Sheet not found.' });
    res.status(500).json({ error: err.message });
  }
});

// Upload image/PDF to Drive folder — link return karta hai (extra input 'file' type ke liye)
app.post('/api/fms-tasks/upload-file', requireAuth, async (req, res) => {
  try {
    const { filename, mimeType, dataBase64 } = req.body;
    if (!filename || !dataBase64) return res.status(400).json({ error: 'filename and dataBase64 required' });
    const mt = (mimeType || '').toLowerCase();
    if (!mt.startsWith('image/') && mt !== 'application/pdf') return res.status(400).json({ error: 'Sirf image ya PDF allowed hai' });
    const buffer = Buffer.from(dataBase64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'File data empty hai' });
    if (buffer.length > 3.5 * 1024 * 1024) return res.status(400).json({ error: 'File is larger than 3MB — please upload a smaller file' });

    const safeName = `${Date.now()}_${filename.replace(/[^\w.\- ]+/g, '_')}`;

    // ── 1) Apps Script web app (Drive folder, user ke account se) — agar configured hai ──
    if (APPS_SCRIPT_UPLOAD_URL) {
      try {
        const resp = await fetch(APPS_SCRIPT_UPLOAD_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ filename: safeName, mimeType: mt, dataBase64 })
        });
        let out;
        try { out = await resp.json(); } catch (e) { out = null; }
        if (out && out.link) {
          console.log('Drive upload OK (Apps Script) →', safeName, out.link);
          return res.json({ success: true, link: out.link, fileId: out.fileId || '', storage: 'drive' });
        }
        console.error('Apps Script upload failed, DB fallback:', resp.status, out && out.error);
      } catch (e) {
        console.error('Apps Script upload error, DB fallback:', e.message);
      }
    }

    // ── 2) Postgres — file DB me save, public /f/:id link sheet me jaata hai ──
    const pool = await fmsFilesPool();
    const fileId = require('crypto').randomBytes(18).toString('base64url');
    await pool.query('INSERT INTO fms_files (id, filename, mime, data) VALUES ($1,$2,$3,$4)', [fileId, safeName, mt, buffer]);
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const link = `${proto}://${req.get('host')}/f/${fileId}`;
    console.log('File upload OK (DB) →', safeName, link);
    res.json({ success: true, link, fileId, storage: 'db' });
  } catch (err) {
    console.error('File upload FAILED:', err.code, err.message);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// OPEN CHALLENGES — party challenge form + tracking
// ══════════════════════════════════════════════════════
// Do hi state: form submit -> pending, Mark Done ke baad -> completed
const CHALLENGE_STATUSES = ['pending', 'completed'];

// Ye form sirf in doers ko dikhta hai (+ admin ko hamesha). Baaki kisi doer ko
// na FMS dropdown me option aayega, na API se data milega.
const CHALLENGE_EMAILS = new Set([
  'amit@invincible.in',        // Mr. Amit
  'marketing@klmahajan.com',   // Ms. Kajal
  'billing@klmahajan.com',     // Mr. Mohit
  'nbd@klmahajan.com',         // Ms. Kashvi
  'crm@klmahajan.com',         // Ms. Sanjana
]);
async function canUseChallenges(req) {
  if (req.session.role === 'admin') return true;
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return CHALLENGE_EMAILS.has((rows[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requireChallengeAccess(req, res, next) {
  if (await canUseChallenges(req)) return next();
  res.status(403).json({ error: 'Not allowed' });
}

// File upload (challenges) — image / PDF / Excel / Word / CSV. Storage wahi
// fms_files table + public /f/:id link (FMS wala flow chhua nahi gaya).
app.post('/api/challenges/upload-file', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    const { filename, mimeType, dataBase64 } = req.body;
    if (!filename || !dataBase64) return res.status(400).json({ error: 'filename and dataBase64 required' });
    // Browser kabhi-kabhi mime type khaali (ya generic octet-stream) bhejta hai —
    // Windows/mobile me ye aam hai. Aise me extension se mime nikaal lete hain,
    // warna sahi file bhi "not allowed" me reject ho jaati thi.
    const EXT_MIME = {
      pdf:'application/pdf', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif',
      webp:'image/webp', heic:'image/heic', bmp:'image/bmp',
      xls:'application/vnd.ms-excel', xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      csv:'text/csv', doc:'application/msword',
      docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt:'text/plain'
    };
    let mt = String(mimeType || '').toLowerCase();
    if (!mt || mt === 'application/octet-stream') {
      const ext = String(filename).split('.').pop().toLowerCase();
      mt = EXT_MIME[ext] || '';
    }
    const okType = mt.startsWith('image/') || mt === 'application/pdf' ||
      mt.includes('spreadsheet') || mt.includes('excel') || mt === 'text/csv' ||
      mt.includes('word') || mt === 'application/msword' || mt === 'text/plain';
    if (!okType) return res.status(400).json({ error: 'Only image, PDF, Excel, Word or CSV files are allowed' });
    const buffer = Buffer.from(dataBase64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'File data empty hai' });
    if (buffer.length > 3.5 * 1024 * 1024) return res.status(400).json({ error: 'File is larger than 3MB — please upload a smaller file' });

    const safeName = `${Date.now()}_${filename.replace(/[^\w.\- ]+/g, '_')}`;
    const pool = await fmsFilesPool();
    const fileId = require('crypto').randomBytes(18).toString('base64url');
    await pool.query('INSERT INTO fms_files (id, filename, mime, data) VALUES ($1,$2,$3,$4)', [fileId, safeName, mt, buffer]);
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    res.json({ success: true, link: `${proto}://${req.get('host')}/f/${fileId}`, name: filename });
  } catch (err) {
    console.error('Challenge file upload FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// List — sab challenges (naye pehle), responsible person ka naam ke saath
app.get('/api/challenges', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT c.*, u.name AS responsibleName, u2.name AS createdByName, u3.name AS doneByName
       FROM challenges c
       LEFT JOIN users u ON c.responsible_to = u.id
       LEFT JOIN users u2 ON c.created_by = u2.id
       LEFT JOIN users u3 ON c.done_by = u3.id
       ORDER BY c.id DESC`);
    // 💬 Remarks — har challenge ke saare remarks (purane pehle)
    const byChal = new Map();
    try {
      const [rms] = await db.query('SELECT * FROM challenge_remarks ORDER BY id ASC');
      for (const m of rms) {
        const k = String(m.challenge_id);
        if (!byChal.has(k)) byChal.set(k, []);
        byChal.get(k).push({ id: m.id, remark: m.remark, by: m.entered_by_name || '', byId: String(m.entered_by ?? ''), at: m.created_at || '' });
      }
    } catch (e) { console.error('challenge_remarks read:', e.message); }
    for (const r of rows) {
      try { r.filesList = JSON.parse(r.files || '[]') || []; } catch (e) { r.filesList = []; }
      try { r.doneFilesList = JSON.parse(r.done_files || '[]') || []; } catch (e) { r.doneFilesList = []; }
      r.remarksList = byChal.get(String(r.id)) || [];
    }
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Create — form submit
app.post('/api/challenges', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    // rightPerson = "Right Person" dropdown (responsible_to me store hota hai).
    // crm = "CRM" dropdown (form me chuninda logon ke naam ki list).
    const { partyName, receivedDate, knownDate, description, rightPerson, priority, proposedResolution, files, crm } = req.body;
    if (!partyName || !description) return res.status(400).json({ error: 'Party Name and Challenge description are required' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');   // auto timestamp
    const filesJson = JSON.stringify(Array.isArray(files) ? files : []);
    await db.query(
      `INSERT INTO challenges (party_name,received_date,known_date,description,crm,responsible_to,priority,proposed_resolution,status,files,done_remarks,done_files,done_at,done_by,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [partyName, receivedDate || '', knownDate || '', description, String(crm || '').trim(), rightPerson || '', priority || 'medium',
       proposedResolution || '', 'pending', filesJson, '', '[]', '', '', req.session.userId, now, now]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Mark Done — remarks + supporting files ke saath challenge complete
app.post('/api/challenges/:id/done', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM challenges WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Challenge not found' });
    const { remarks, files } = req.body || {};
    if (!String(remarks || '').trim()) return res.status(400).json({ error: 'Remarks are required to mark done' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.query(
      `UPDATE challenges SET status='completed', done_remarks=?, done_files=?, done_at=?, done_by=?, updated_at=? WHERE id=?`,
      [String(remarks).trim(), JSON.stringify(Array.isArray(files) ? files : []), now, req.session.userId, now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 💬 Remarks — card ke Remarks button se, kabhi bhi (Pending ya Completed), jitni baar chaho.
// Har remark alag row; challenge ki apni row nahi badalti.
app.post('/api/challenges/:id/remarks', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id FROM challenges WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Challenge not found' });
    const remark = String((req.body || {}).remark || '').trim();
    if (!remark) return res.status(400).json({ error: 'Please write a remark' });
    if (remark.length > 3000) return res.status(400).json({ error: 'Remark is too long (max 3000 characters)' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const [me] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    await db.query(
      `INSERT INTO challenge_remarks (challenge_id,remark,entered_by,entered_by_name,created_at) VALUES (?,?,?,?,?)`,
      [String(rows[0].id), remark, req.session.userId, me[0]?.name || '', now]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 🗑 Remark delete — sirf wo ek remark (challenge nahi). Apna remark likhne wala hi; admin kisi ka bhi.
app.delete('/api/challenges/:id/remarks/:rid', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM challenge_remarks WHERE id=?', [req.params.rid]);
    const m = rows[0];
    if (!m || String(m.challenge_id) !== String(req.params.id)) return res.status(404).json({ error: 'Remark not found' });
    if (req.session.role !== 'admin' && String(m.entered_by) !== String(req.session.userId)) {
      return res.status(403).json({ error: 'You can delete only your own remarks' });
    }
    await db.query('DELETE FROM challenge_remarks WHERE id=?', [m.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Update — status/resolution/details/files
app.put('/api/challenges/:id', requireAuth, requireChallengeAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM challenges WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Challenge not found' });
    const c = rows[0];
    const b = req.body || {};
    if (b.status && !CHALLENGE_STATUSES.includes(b.status)) return res.status(400).json({ error: 'Invalid status' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const filesJson = b.files !== undefined ? JSON.stringify(Array.isArray(b.files) ? b.files : []) : (c.files || '[]');
    await db.query(
      `UPDATE challenges SET party_name=?,received_date=?,known_date=?,description=?,responsible_to=?,priority=?,proposed_resolution=?,status=?,files=?,updated_at=? WHERE id=?`,
      [b.partyName ?? c.party_name, b.receivedDate ?? c.received_date, b.knownDate ?? c.known_date,
       b.description ?? c.description, b.rightPerson ?? b.responsibleTo ?? c.responsible_to, b.priority ?? c.priority,
       b.proposedResolution ?? c.proposed_resolution, b.status ?? c.status, filesJson, now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete — admin only
app.delete('/api/challenges/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('DELETE FROM challenge_remarks WHERE challenge_id=?', [String(req.params.id)]);   // uske remarks bhi
    await db.query('DELETE FROM challenges WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// O TO D REPORT — On Time Delivery (MIS ka tab)
// ══════════════════════════════════════════════════════
// Wahi O-to-D Merchant FMS sheet (FMS3). Columns:
//   C = Order date, D = Lead time, E = Merchant name (khaali ho to J),
//   G = PI number, CS = Order value, CT = Planned, CU = Actual.
// CT bhara + CU bhara  -> Dispatched
// CT bhara + CU khaali -> Pending
// Rows Planned date ke mahine se group hoti hain aur har mahine ka
// TOTAL AMOUNT MONTHLY nikalta hai.

// Sheet ek hi baar padhte hain aur SAARI rows bhej dete hain (Pending +
// Dispatched dono). Tab switch, date/month filter aur grouping sab UI par
// hoti hai — isliye baar-baar API nahi chalti.
//
// Do source:
//   merchant   = O to D Merchant FMS (FMS3)  -> Planned CT, Actual CU
//   invincible = Invincible O to D Offline (FMS tab) -> Step 6 "Invoice
//                generate to dispatch": Planned AE, Actual AF, Dispatch
//                Status AT. Baaki headings B/C/D/E/F aur order date J.
// PROD_SHEET_ID neeche define hota hai, isliye config handler ke andar banate hain
function otodSources() {
  return {
    merchant: {
      label: 'O to D Report',
      // autoHead: heading row sheet se khud dhoondho (1 Dec 2026 — upar nayi row judi to heading 6 se 7 ho gayi thi)
      sheetId: PROD_SHEET_ID, tab: PROD_TAB, headerRow: PROD_HEADER_ROW, range: 'A:DZ', autoHead: true
    },
    invincible: {
      label: 'Invincible O to D Offline',
      sheetId: '1u0aO1WR6BgcSOGNlTxH8p73J9w5r6U2FGepqmZu1Pfw',
      tab: 'FMS', headerRow: 6, range: 'A:DZ'
    },
    // Sampling FMS — dispatch STEP 6 "Dispatch AWB": BB=Planned, BC=Actual,
    // BD=Status, BF=Doer. Is sheet me koi amount nahi hai.
    sampling: {
      label: 'Sampling Report',
      sheetId: '1Rqp2S6MqVqMhskj8CUcwipVoa601DwPNtzFhRrMkvvk',
      tab: 'FMS', headerRow: 6, range: 'A:BF'
    }
  };
}

// Harsh (29 Oct 2026): "Quota exceeded ... Read requests per minute" — app ki saari
// reports ek hi Google account se padhti hain; ek minute me hadd paar ho to Google
// mana kar deta hai. Ab thoda ruk kar dobara koshish hoti hai, aur phir bhi na mile
// to is report ka pichhla sahi jawab dikhate hain (error ki jagah).
const _otodLastGood = new Map();   // src -> pichhla sahi jawab
// Harsh (1 Dec 2026): "reports me data proper nahi aa rha" — O to D Merchant sheet (FMS3) me sabse upar
// nayi row (STEP 1, STEP 2 …) judi, to heading row 6 se 7 aur step ke naam row 2 se 3 par khisak gaye.
// Report row 6 ko heading maan rahi thi: heading wali row khud ek order ban kar aa rahi thi aur
// naam se column dhoondhna fail ho raha tha. Ab heading row khud dhoondhte hain — pehli 15 rows me
// jahan "Planned" aur "Actual" heading kam se kam 2-2 baar hon. Na mile to config wali row.
function otodHeadRow(raw, fallback) {
  for (let r = 0; r < Math.min(raw.length, 15); r++) {
    let p = 0, a = 0;
    for (const v of raw[r] || []) {
      const s = String(v || '').trim();
      if (/^planned$/i.test(s)) p++; else if (/^actual$/i.test(s)) a++;
    }
    if (p >= 2 && a >= 2) return r + 1;
  }
  return fallback;
}
// Step ke naam wali row — heading ke upar, column A me "What". Na mile to row 2 (pehle jaisa).
function otodNameRow(raw, headerRow) {
  for (let r = 0; r < headerRow - 1; r++) {
    if (/^what$/i.test(String((raw[r] || [])[0] || '').trim())) return raw[r] || [];
  }
  return raw[1] || [];
}
app.get('/api/otod', requireAuth, requireOtodView, async (req, res) => {
  const SRC = otodSources();
  const src = SRC[String(req.query.src || 'merchant')] ? String(req.query.src || 'merchant') : 'merchant';
  try {
    const cfg = SRC[src];
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const r = await sheetsValuesGetRetry(sheetsApi, cfg.sheetId, `${cfg.tab}!${cfg.range}`);
    const raw = r.data.values || [];
    const headerRow = cfg.autoHead ? otodHeadRow(raw, cfg.headerRow) : cfg.headerRow;
    const all = raw.slice(headerRow);

    // Invincible sheet me column ginti se nahi, NAAM se dhoondhte hain.
    // Harsh (24 Sep 2026): "sheets wali proper data nahi aa rahi". Sheet me
    // beech me naye column jud gaye the, isliye purane AE/AF par ab Step 4 ka
    // "Status" / "Time Delay" aa raha tha aur AT par "Packing slip" — report
    // me galat Planned/Actual/Dispatch dikh rahe the.
    // Ab: row 2 me jis step ke naam me "dispatch" hai (Step 6 "Invoice
    // generate to dispatch") uske block ka "Planned" aur "Actual", aur
    // "Dispatch Status" naam wala column. Aage column jude-hatein to bhi
    // sahi jagah milegi. Na mile to aaj ki jagah (AK / AL / L).
    // Harsh (29 Oct 2026): "AM col me cancel likha ho to wo nahi aana chahiye" —
    // dispatch step ka "Status" (aaj AM). Na mile to AM.
    let invPlan = 36, invAct = 37, invDisp = 11, invStat = 38;
    if (src === 'invincible') {
      const nameRow = raw[1] || [], head = raw[cfg.headerRow - 1] || [];
      const H = c => String(head[c] || '').trim().toLowerCase();
      const N = c => String(nameRow[c] || '').trim();
      const width = Math.max(nameRow.length, head.length);
      const start = [...Array(width).keys()].find(c => /dispatch/i.test(N(c)));
      if (start !== undefined) {
        let end = start + 1;
        while (end < width && !N(end)) end++;
        for (let c = start; c < end; c++) {
          if (H(c) === 'planned') invPlan = c;
          else if (/^actual/.test(H(c))) invAct = c;
        }
      }
      // Dispatch ke Actual ke theek baad wala "Status" (aaj AM)
      const st = [invAct + 1, invAct + 2].find(c => H(c) === 'status');
      if (st !== undefined) invStat = st;
      const d = [...Array(head.length).keys()].find(c => H(c) === 'dispatch status');
      if (d !== undefined) invDisp = d;
    }
    // Pending ke liye saare steps (All PC Report jaisa hi padhte hain)
    const invSteps = src === 'invincible' ? pcrSteps(raw, cfg.headerRow, true) : [];

    // Export (Merchant O2D) sheet — wahi tareeka.
    // Harsh (25 Sep 2026): "dispatch wale ke pehle 5 col add kiye google sheet
    // me, report theek kar do". Naya step "Packing list handover to anij ji"
    // (CT-CX) jud gaya, to "Dispatch the goods" CT/CU se khisak kar CY/CZ par
    // aa gaya. Purani ginti se report CT ("TAT", khaali) ko Planned aur CU
    // (Packing list ka Planned) ko Actual samajh rahi thi — Planned khaali aur
    // dispatch galat dikh raha tha.
    // Ab: row 2 me "Dispatch" naam wale step ka "Planned" / "Actual", aur
    // "Order value" naam wala column. Na mile to aaj ki jagah (CY / CZ / CS).
    // Harsh (29 Sep 2026): report me DC ("Planned Date as per production
    // team") bhi chahiye, Order value se pehle. Ye bhi naam se dhoondhte hain;
    // na mile to aaj ki jagah (DC).
    let merPlan = 102, merAct = 103, merVal = 96, merProd = 106;
    if (src === 'merchant') {
      const nameRow = otodNameRow(raw, headerRow), head = raw[headerRow - 1] || [];
      const H = c => String(head[c] || '').trim().toLowerCase();
      const N = c => String(nameRow[c] || '').trim();
      const width = Math.max(nameRow.length, head.length);
      const start = [...Array(width).keys()].find(c => /dispatch/i.test(N(c)));
      if (start !== undefined) {
        let end = start + 1;
        while (end < width && !N(end)) end++;
        for (let c = start; c < end; c++) {
          if (H(c) === 'planned') merPlan = c;
          else if (/^actual/.test(H(c))) merAct = c;
        }
      }
      const v = [...Array(head.length).keys()].find(c => H(c) === 'order value');
      if (v !== undefined) merVal = v;
      const pp = [...Array(head.length).keys()].find(c => /planned date as per production/.test(H(c).replace(/\s+/g, ' ')));
      if (pp !== undefined) merProd = pp;
    }

    // Harsh (30 Sep 2026): merchant report ki Quantity O to D sheet ke N se
    // nahi, PMS Garments + PMS Boxing se — dono me PI number (J) match karke
    // Quantity (F) ka total. PI number me "/" "-" ya space ka farak ho
    // ("U2/975-25-26", "u2/973/25-26") to bhi milta hai. Kisi PMS me PI na
    // mile to Quantity khaali.
    const pmsQty = new Map();
    const piKey = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (src === 'merchant') {
      const pms = [PCR_SOURCES.pmsgarments, PCR_SOURCES.pmsboxing];
      // NEW PMS (All PMS Level 2 KLM) bhi saath me — naye orders sirf wahin hain (1 Dec 2026). Wo na padh
      // paaye to report fir bhi chale (bas un orders ki Quantity khaali).
      const [got, np] = await Promise.all([
        Promise.all(pms.map(p => sheetsValuesGetRetry(sheetsApi, p.id, `${p.tab}!A:J`))),
        sheetsValuesGetRetry(sheetsApi, PPC_SHEETS.newpms.id, `${PPC_TAB}!A:L`).catch(e => { console.error('O to D NEW PMS qty:', e.message); return null; })
      ]);
      got.forEach((g, i) => {
        const vals = g.data.values || [];
        const head = vals[pms[i].headerRow - 1] || [];
        const H = c => String(head[c] || '').trim().toLowerCase().replace(/\s+/g, ' ');
        let qc = [...Array(head.length).keys()].find(c => H(c) === 'quantity');
        let pc = [...Array(head.length).keys()].find(c => H(c) === 'pi number');
        if (qc === undefined) qc = 5;    // F
        if (pc === undefined) pc = 9;    // J
        for (const row of vals.slice(pms[i].headerRow)) {
          const k = piKey(row[pc]);
          const q = Number(String(row[qc] || '').replace(/,/g, '').trim());
          if (!k || !Number.isFinite(q)) continue;
          pmsQty.set(k, (pmsQty.get(k) || 0) + q);
        }
      });
      // Purani PMS me jo PI nahi mila, uski Quantity NEW PMS se (heading row 7: F Quantity, K PI NUMBER).
      // Jo PI purani PMS me hai uski Quantity pehle jaisi hi rehti hai.
      if (np) {
        const vals = np.data.values || [];
        const head = vals[PPC_HEADER_ROW - 1] || [];
        const H = c => String(head[c] || '').trim().toLowerCase().replace(/\s+/g, ' ');
        let qc = [...Array(head.length).keys()].find(c => H(c) === 'quantity');
        let pc = [...Array(head.length).keys()].find(c => H(c) === 'pi number');
        if (qc === undefined) qc = 5;    // F
        if (pc === undefined) pc = 10;   // K
        const npQty = new Map();
        for (const row of vals.slice(PPC_HEADER_ROW)) {
          const k = piKey(row[pc]);
          const q = Number(String(row[qc] || '').replace(/,/g, '').trim());
          if (!k || !Number.isFinite(q)) continue;
          npQty.set(k, (npQty.get(k) || 0) + q);
        }
        for (const [k, q] of npQty) if (!pmsQty.has(k)) pmsQty.set(k, q);
      }
    }

    const rows = [];
    let sheetRow = headerRow;              // sheet ki asli row number (detail popup ke liye)
    for (const row of all) {
      sheetRow++;
      if (src === 'invincible') {
        const party = String(row[1] || '').trim();          // B
        const planned = prodIsoDate(row[invPlan]);          // dispatch step ka Planned
        const actual = String(row[invAct] || '').trim();    // dispatch step ka Actual
        if (!party) continue;
        if (/cancel/i.test(String(row[invStat] || ''))) continue;   // cancel order report me nahi
        // Harsh (29 Oct 2026): Pending = All PC Report wali condition — kisi bhi
        // step ki Planned date bani hai aur Actual khaali. Dispatched = dispatch
        // step ka Actual hai aur Status "Done". Baaki row report me nahi.
        const done = !!actual && /^done$/i.test(String(row[invStat] || '').trim());
        const stuck = invSteps.some(st => st.plannedCol >= 0 &&
          String(row[st.plannedCol] || '').trim() && !String(row[st.actualCol] || '').trim());
        if (!done && !stuck) continue;
        rows.push({
          sheetRow,
          rowKey: party + '|' + (row[12] || '') + '|' + planned,
          party,
          qty: String(row[2] || '').trim(),                 // C
          creditDays: String(row[3] || '').trim(),          // D
          paymentTerms: String(row[4] || '').trim(),        // E
          mrp: String(row[5] || '').trim(),                 // F
          orderDate: prodIsoDate(row[9]),                   // J
          planned,
          actualDate: prodIsoDate(row[invAct]),
          dispatchStatus: String(row[invDisp] || '').trim(),
          dispatched: done
        });
      } else if (src === 'sampling') {
        const buyer = String(row[1] || '').trim();          // B
        const planned = prodIsoDate(row[53]);               // BB — STEP 6 Planned
        const actual = String(row[54] || '').trim();        // BC — STEP 6 Actual
        // Jab tak Actual date nahi aati, row pending hai — chahe Planned date
        // abhi bhari na ho. Isliye yahan sirf buyer dekhte hain.
        if (!buyer) continue;
        const orderDate = prodIsoDate(row[6]);              // G — Enquiry Date
        rows.push({
          sheetRow,
          rowKey: buyer + '|' + (row[2] || '') + '|' + planned,
          buyer,
          style: String(row[2] || '').trim(),               // C
          size: String(row[3] || '').trim(),                // D
          colour: String(row[4] || '').trim(),              // E
          merchant: String(row[5] || '').trim(),            // F
          orderDate,                                        // G — Enquiry Date
          leadTime: String(row[7] || '').trim(),            // H
          category: String(row[8] || '').trim(),            // I
          planned,
          actualDate: prodIsoDate(row[54]),                 // BC
          dispatchStatus: String(row[55] || '').trim(),     // BD
          doer: String(row[57] || '').trim(),               // BF
          dispatched: !!actual,
          // STEP 3 "pattern making" — Daily Report ke liye
          // AE=TAT, AF=Planned, AG=Actual, AH=Status, AI=Time Delay, AJ=Doer
          pmPlanned: prodIsoDate(row[31]),                  // AF
          pmActual: prodIsoDate(row[32]),                   // AG
          pmStatus: String(row[33] || '').trim(),           // AH
          pmDelay: String(row[34] || '').trim(),            // AI
          pmDoer: String(row[35] || '').trim()              // AJ
        });
      } else {
        const piNo = String(row[6] || '').trim();
        const planned = prodIsoDate(row[merPlan]);         // Dispatch ka Planned
        const actual = String(row[merAct] || '').trim();   // Dispatch ka Actual
        // Actual aane tak row pending — Planned date bhari ho ya na ho
        if (!piNo) continue;
        const orderDate = prodIsoDate(row[2]);             // C
        rows.push({
          sheetRow,
          rowKey: piNo + '|' + orderDate, piNo, orderDate,
          buyer: String(row[1] || '').trim(),               // B
          leadTime: String(row[3] || '').trim(),            // D
          merchant: String(row[4] || '').trim() || String(row[9] || '').trim(),   // E, warna J
          qty: pmsQty.has(piKey(piNo)) ? String(pmsQty.get(piKey(piNo))) : '',   // PMS Garments + Boxing
          prodPlanned: prodIsoDate(row[merProd]),           // DC — Planned Date as per production team
          orderValue: String(row[merVal] || '').trim(),     // "Order value"
          planned,
          actualDate: prodIsoDate(row[merAct]),
          dispatched: !!actual
        });
      }
    }
    // Planned ke hisaab se — jinki Planned date abhi hai hi nahi, wo sabse aakhir me
    rows.sort((x, y) => {
      if (!x.planned && !y.planned) return 0;
      if (!x.planned) return 1;
      if (!y.planned) return -1;
      return x.planned < y.planned ? -1 : x.planned > y.planned ? 1 : 0;
    });
    const out = { src, label: cfg.label, rows, total: rows.length };
    _otodLastGood.set(src, { at: Date.now(), out });
    res.json(out);
  } catch (err) {
    console.error('O to D report FAILED:', err.message);
    // Pichhla jawab sirf 3 min tak — usse purana dikhaya to Done ho chuka order bhi "pending" dikhta
    const last = _otodLastGood.get(src);
    if (last && Date.now() - last.at < 3 * 60000) return res.json({ ...last.out, stale: true });
    const busy = (err.code || err.status) === 429 || /quota/i.test(String(err.message));
    res.status(500).json({ error: busy
      ? 'Google Sheets is busy right now (too many reads this minute). Please wait a few seconds and click Refresh.'
      : err.message });
  }
});

// O to D report me kisi row par click — us order ki POORI sheet row, step-wise.
// Harsh (29 Sep 2026): "koi bhi data par click karo to uski details popup ho".
// Step ke naam aur block FMS Admin ki config se (Planned column kis step ka hai),
// taaki sheet me row 2 ke idhar-udhar pade label se galat naam na aaye.
app.get('/api/otod/detail', requireAuth, requireOtodView, async (req, res) => {
  try {
    const SRC = otodSources();
    const src = SRC[String(req.query.src || '')] ? String(req.query.src) : 'merchant';
    const cfg = SRC[src];
    const rowNo = parseInt(req.query.row, 10);
    if (!(rowNo > (cfg.autoHead ? 1 : cfg.headerRow))) return res.status(400).json({ error: 'Row number galat hai' });
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const [top, one] = await Promise.all([
      sheetsValuesGetRetry(sheetsApi, cfg.sheetId, `${cfg.tab}!A1:DZ${cfg.autoHead ? 15 : cfg.headerRow}`),
      sheetsValuesGetRetry(sheetsApi, cfg.sheetId, `${cfg.tab}!A${rowNo}:DZ${rowNo}`)
    ]);
    // Merchant: heading row list jaisi hi khud dhoondho (1 Dec 2026)
    const headerRow = cfg.autoHead ? otodHeadRow(top.data.values || [], cfg.headerRow) : cfg.headerRow;
    if (rowNo <= headerRow) return res.status(400).json({ error: 'Row number galat hai' });
    const head = (top.data.values || [])[headerRow - 1] || [];
    const row = (one.data.values || [])[0] || [];
    // List aur click ke beech kisi ne sheet badal di ho to galat order na dikhe
    const keyCol = src === 'merchant' ? 6 : 1;
    const want = String(req.query.key || '').trim();
    if (want && String(row[keyCol] || '').trim() !== want) {
      return res.status(409).json({ error: 'Sheet me ye row badal gayi hai — Refresh dabakar dobara kholo' });
    }
    // FMS Admin se steps (isi sheet + tab wale FMS ke)
    let steps = [];
    try {
      const [fl] = await db.query('SELECT * FROM fms_sheets');
      const f = (fl || []).find(x => extractSpreadsheetId(x.sheet_id) === cfg.sheetId && String(x.sheet_name || '').trim() === cfg.tab);
      if (f) [steps] = await db.query('SELECT step_order, step_name, plan_col FROM fms_steps WHERE fms_id=? ORDER BY step_order', [f.id]);
    } catch (e) { steps = []; }
    const H = c => String(head[c] || '').trim().replace(/\s+/g, ' ');
    // Step ka block wahan se shuru jahan "Planned" ke theek baad "Actual" ho (uske
    // pehle "TAT" ho to wahan se). Sirf "Planned" se shuru hona kaafi nahi —
    // Dispatch ke andar "Planned Date as per production team" bhi hai, wo naya
    // step nahi.
    const starts = [];
    for (let c = 0; c < head.length; c++) {
      if (!/^planned/i.test(H(c)) || !/^actual/i.test(H(c + 1))) continue;
      let st = c;
      while (st > 0 && /^tat$/i.test(H(st - 1))) st--;
      if (starts.length && starts[starts.length - 1].plan >= st) continue;
      const cfgStep = steps.find(x => colToIdx(x.plan_col) === c);
      starts.push({ start: st, plan: c, title: cfgStep ? cfgStep.step_name : '' });
    }
    const width = Math.max(head.length, row.length);
    const sections = [];
    const add = (title, from, to) => {
      const fields = [];
      for (let c = from; c < to; c++) {
        const v = String(row[c] == null ? '' : row[c]).trim();
        if (!v) continue;
        fields.push({ col: idxToCol(c), h: H(c) || ('Column ' + idxToCol(c)), v });
      }
      if (fields.length) sections.push({ title, fields });
    };
    add('Order details', 0, starts.length ? starts[0].start : width);
    starts.forEach((b, i) => add(b.title || ('Step ' + (i + 1)), b.start, i + 1 < starts.length ? starts[i + 1].start : width));
    res.json({ src, label: cfg.label, row: rowNo, sections });
  } catch (err) {
    console.error('O to D detail FAILED:', err.message);
    const busy = (err.code || err.status) === 429 || /quota/i.test(String(err.message));
    res.status(500).json({ error: busy
      ? 'Google Sheets is busy right now (too many reads this minute). Please wait a few seconds and try again.'
      : err.message });
  }
});

// ══════════════════════════════════════════════════════
// PPC — PMS Garments / PMS Boxing se production planning
// ══════════════════════════════════════════════════════
// Dono sheet ka "PMS" tab ek jaisa hai: header row 6, data row 7 se.
// B=Buyer name, C=Code, D=Size, E=Colour, F=Quantity, J=PI number,
// K=PI approval date, Q=unique id.
// Steps "Steps Directory" tab se aate hain, aur kaun sa step kis order par
// poora hua ye "Data" tab (Unique Key + Step Code + status) se.
// Harsh (14 Oct 2026): PPC ki saari reports ab sirf "All PMS Level 2 KLM" sheet ke
// "NEW PMS " tab se — PMS Garments / PMS Boxing nahi. Header row 7, data row 8 se.
// A=Timestamp B=Buyer C=Code D=Size E=Colour F=Quantity G=Product H=Merchant
// K=PI number L=PI approval date P=Unique ID. Is sheet me "Steps Directory" tab nahi
// hai, isliye steps neeche tay hain (Planned / Actual date aur quantity ke column).
const PPC_SHEETS = {
  newpms: { key: 'newpms', label: 'NEW PMS', id: '1jlknTV4aSBMHSkMbVH9OXgI5FiQH01_cxzxR6OG0ztU' }
};
const PPC_TAB = "'NEW PMS '";
const PPC_HEADER_ROW = 7;
// ppcIdx = us step ki "PPC Date" ka column (sheet me), qtyIdx = uski Actual Qty ka column
const PPC_NEW_STEPS = [
  { code: 'S2', name: 'Full Kitting For Cutting',        planIdx: 20, actIdx: 21, ppcIdx: -1, qtyIdx: -1 },
  { code: 'S3', name: 'Cutting + Bundling',              planIdx: 25, actIdx: 26, ppcIdx: 30, qtyIdx: 32 },
  { code: 'S4', name: 'Job Work',                        planIdx: 36, actIdx: 37, ppcIdx: -1, qtyIdx: 39 },
  { code: 'S5', name: 'Sticker / Printing',              planIdx: 41, actIdx: 42, ppcIdx: 47, qtyIdx: 49 },
  { code: 'S6', name: 'Full Kitting Stitching',          planIdx: 53, actIdx: 54, ppcIdx: -1, qtyIdx: -1 },
  { code: 'S7', name: 'Issue For Stitching',             planIdx: 59, actIdx: 60, ppcIdx: 64, qtyIdx: 66 },
  { code: 'S8', name: 'QC',                              planIdx: 77, actIdx: 78, ppcIdx: 82, qtyIdx: 85 },
  { code: 'S9', name: 'Final Packed Ready For Dispatch', planIdx: 92, actIdx: 93, ppcIdx: 96, qtyIdx: 98 }
].map(x => ({ ...x }));
const ppcNewSteps = () => PPC_NEW_STEPS.map(x => ({ ...x, planCol: idxToCol(x.planIdx), actCol: idxToCol(x.actIdx) }));

// Sheet me date DD-MM-YYYY ya DD/MM/YYYY dono me aati hai -> YYYY-MM-DD
function ppcIsoDate(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  const m2 = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m2 ? m2[0] : '';
}

// ══════════════════════════════════════════════════════
// PPC VS ACTUAL — DEPARTMENT WISE (Total / Daily / Weekly / Monthly)
// Har step hi ek department hai. Steps Directory ki "Planned/Actual Range"
// se pata chalta hai ki us step ka Planned aur Actual date kis column me hai
// (jaise garments cutting = PMS!AG7:AH → AG Planned, AH Actual). Har order
// row ki quantity column F me hoti hai.
//    Plan   = un orders ki qty ka jod jinki us step ki PLANNED date period me hai
//    Actual = un orders ki qty ka jod jinki us step ki ACTUAL date period me hai
// TOTAL = poora time · DAILY = As-of date · WEEKLY = us hafte ka Mon-Sun
// MONTHLY = us mahine ka. Status: plan 0 → NO PLAN, 100%+ → GREEN, warna RED.
// ══════════════════════════════════════════════════════
function ppcColIdx(c) {
  c = String(c || '').trim().toUpperCase();
  if (!/^[A-Z]+$/.test(c)) return -1;
  let n = 0; for (const ch of c) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function ppcWeekRange(iso) {
  const d = new Date(iso + 'T12:00:00');
  const dow = (d.getDay() + 6) % 7;              // Monday = 0
  const mon = new Date(d); mon.setDate(d.getDate() - dow);
  const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
  const f = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  // ISO week number
  const t = new Date(d); t.setDate(d.getDate() + 3 - dow);
  const jan4 = new Date(t.getFullYear(), 0, 4);
  const wk = 1 + Math.round(((t - jan4) / 86400000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
  return { from: f(mon), to: f(sun), label: 'W' + wk };
}
const PPC_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
app.get('/api/ppc/dashboard', requireAuth, requireAdmin, async (req, res) => {
  try {
    const key = 'newpms';
    const cfg = PPC_SHEETS[key];
    if (!cfg) return res.status(400).json({ error: 'Unknown sheet' });
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    // basis=manual -> plan date Orders tab ki Manual Date se (sheet ki planned nahi)
    const basis = String(req.query.basis || '').trim().toLowerCase() === 'manual' ? 'manual' : 'sheet';
    const asOf = ppcIsoDate(req.query.date) || (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : today);

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const grab = async (range) => {
      try { const r = await sheetsApi.spreadsheets.values.get({ spreadsheetId: cfg.id, range }); return r.data.values || []; }
      catch (e) { return []; }
    };
    const pms = await grab(`${PPC_TAB}!A${PPC_HEADER_ROW}:CZ`);
    // Steps = departments (NEW PMS ke steps, sheet ke kram me)
    const steps = ppcNewSteps();

    const wk = ppcWeekRange(asOf);
    const moFrom = asOf.slice(0, 8) + '01';
    const moTo = (() => { const d = new Date(Number(asOf.slice(0, 4)), Number(asOf.slice(5, 7)), 0);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();

    // Haath se daali gayi date — { "rowKey|stepIndex": "YYYY-MM-DD" }
    const manual = {};
    if (basis === 'manual') {
      try {
        const [md] = await db.query('SELECT row_key, step_no, manual_date FROM ppc_manual_dates WHERE sheet=?', [cfg.key]);
        for (const m of (md || [])) {
          if (String(m.manual_date || '').trim()) manual[m.row_key + '|' + m.step_no] = String(m.manual_date).trim();
        }
      } catch (e) {}
    }
    const orders = [];
    let rowNo = PPC_HEADER_ROW;
    for (const row of pms.slice(1)) {
      rowNo++;
      const uid = String(row[15] || '').trim();     // P
      const buyer = String(row[1] || '').trim();    // B
      const piNo = String(row[10] || '').trim();    // K
      if (!uid && !buyer && !piNo) continue;
      const qty = parseInt(String(row[5] || '').replace(/[^\d-]/g, ''), 10) || 0;   // F
      const rowKey = uid || ('r' + rowNo);
      // Manual basis: plan date = sheet ki "PPC Date" (jis step me hai), warna app me bhari manual date
      const st = steps.map((s, i) => [
        basis === 'manual' ? ((s.ppcIdx >= 0 ? ppcIsoDate(row[s.ppcIdx]) : '') || manual[rowKey + '|' + i] || '')
                           : (s.planIdx >= 0 ? ppcIsoDate(row[s.planIdx]) : ''),
        s.actIdx >= 0 ? ppcIsoDate(row[s.actIdx]) : ''
      ]);
      orders.push({ uid, buyer, piNo, code: String(row[2] || '').trim(),
        size: String(row[3] || '').trim(), colour: String(row[4] || '').trim(),
        qty, piApprovalDate: ppcIsoDate(row[11]), s: st,
        // TAT vs Actual dashboard ke filter + line item ki details (sheet row se) — Harsh, 18 Nov 2026
        row: rowNo, merchant: String(row[7] || '').trim(), product: String(row[6] || '').trim(),
        type: String(row[12] || '').trim(), ostatus: String(row[16] || '').trim(),
        // AD = Cutting ka LINE/MASTER, AT = Sticker/Printing ka LINE/MASTER, BL = Issue For Stitching ki Line
        // ("Line items — all departments" table me) — Harsh, 19 Nov 2026
        cutLine: String(row[29] || '').trim(), stkLine: String(row[45] || '').trim(), stLine: String(row[63] || '').trim() });
    }

    const inRange = (d, a, b) => !!d && (!a || d >= a) && (!b || d <= b);
    const block = (from, to) => steps.map((s, i) => {
      let plan = 0, actual = 0;
      for (const o of orders) {
        const [p, a] = o.s[i];
        if (from === null ? !!p : inRange(p, from, to)) plan += o.qty;
        // Manual Date report me actual sirf unhi orders ka jinki PPC (plan) date bhari hai
        if ((basis !== 'manual' || p) && (from === null ? !!a : inRange(a, from, to))) actual += o.qty;
      }
      const balance = plan - actual;
      const ach = plan > 0 ? Math.round((actual / plan) * 1000) / 10 : 0;
      const status = plan <= 0 ? 'NO PLAN' : (ach >= 100 ? 'GREEN' : 'RED');
      return { code: s.code, dept: s.name, plan, actual, balance, achievement: ach,
        status, remarks: status === 'RED' ? 'Immediate action' : 'On Track' };
    });

    const total = block(null, null);
    const tPlan = total.reduce((a, x) => a + x.plan, 0);
    const tActual = total.reduce((a, x) => a + x.actual, 0);

    res.json({
      sheet: cfg.key, label: cfg.label, sheetId: cfg.id, basis,
      sheets: Object.values(PPC_SHEETS).map(s => ({ key: s.key, label: s.label })),
      asOf, week: wk.label, weekFrom: wk.from, weekTo: wk.to,
      month: PPC_MON[Number(asOf.slice(5, 7)) - 1] + '-' + asOf.slice(0, 4),
      monthFrom: moFrom, monthTo: moTo,
      steps: steps.map(s => ({ code: s.code, name: s.name, planCol: s.planCol, actCol: s.actCol })),
      summary: { plan: tPlan, actual: tActual, balance: tPlan - tActual,
        achievement: tPlan > 0 ? Math.round((tActual / tPlan) * 1000) / 10 : 0,
        redDepts: total.filter(x => x.status === 'RED').length, orders: orders.length },
      blocks: { total, daily: block(asOf, asOf), weekly: block(wk.from, wk.to), monthly: block(moFrom, moTo) },
      orders
    });
  } catch (err) {
    console.error('PPC dashboard FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── TAT vs Actual: har step ki sheet wali details (Harsh, 18 Nov 2026) ──
// Dashboard me step chuno to uske line items ke saath sheet ke us step ke saare column
// (TAT, Time delay, Status, Line, PPC Date, Qty…) dikhte hain; line item par click = uski poori
// row (saare step). ?step=S3 -> us step ke column har row ke · ?row=123 -> ek row. Sirf padhna.
// Step ke column = sheet me "STEP-n" wale column se agle step se pehle tak (header row 7).
const PPC_STEP_BLOCK = { S2: [18, 23], S3: [24, 34], S4: [35, 39], S5: [40, 51], S6: [52, 57], S7: [58, 75], S8: [76, 90], S9: [91, 100] };
const PPC_LAST_IDX = 100;   // CW
async function ppcBatchGet(api, ranges, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await api.spreadsheets.values.batchGet({ spreadsheetId: PPC_SHEETS.newpms.id, ranges }); }
    catch (e) {
      lastErr = e;
      if (!SHEETS_RETRY_CODES.has(e.code || e.status) || i === tries - 1) break;
      await new Promise(r => setTimeout(r, 400 * Math.pow(2, i) + Math.floor(Math.random() * 250)));
    }
  }
  throw lastErr;
}
app.get('/api/ppc/detail', requireAuth, requireAdmin, async (req, res) => {
  try {
    const step = String(req.query.step || '').trim().toUpperCase();
    const rowNo = parseInt(req.query.row, 10) || 0;
    const blk = PPC_STEP_BLOCK[step];
    if (!blk && rowNo <= PPC_HEADER_ROW) return res.status(400).json({ error: 'Choose a step or a line item' });
    const last = idxToCol(PPC_LAST_IDX);
    const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    // ek hi request: sheet ki row 2-7 (What/Who/How/When + headings) aur data
    // step wale me B / K / P bhi (Buyer, PI, Unique ID) — dashboard ki tarah khaali formula wali row chhodne ke liye
    const d0 = PPC_HEADER_ROW + 1;
    const r = await ppcBatchGet(api, [`${PPC_TAB}!A2:${last}${PPC_HEADER_ROW}`,
      blk ? `${PPC_TAB}!${idxToCol(blk[0])}${d0}:${idxToCol(blk[1])}` : `${PPC_TAB}!A${rowNo}:${last}${rowNo}`]
      .concat(blk ? [`${PPC_TAB}!B${d0}:B`, `${PPC_TAB}!K${d0}:K`, `${PPC_TAB}!P${d0}:P`] : []));
    const vr = r.data.valueRanges || [];
    const head = (vr[0] && vr[0].values) || [];            // index 0 = sheet row 2
    const cell = (n, c) => String(((head[n] || [])[c]) == null ? '' : head[n][c]).replace(/\s+/g, ' ').trim();
    const lbl = PPC_HEADER_ROW - 2;                         // row 7 = headings
    const info = [];                                        // order ke column (A..R)
    for (let c = 0; c < 18; c++) info.push({ i: c, col: idxToCol(c), label: cell(lbl, c) || idxToCol(c) });
    const steps = PPC_NEW_STEPS.map(s => {
      const [a, b] = PPC_STEP_BLOCK[s.code];
      const cols = [];
      for (let c = a; c <= b; c++) cols.push({ i: c, col: idxToCol(c), label: cell(lbl, c) || idxToCol(c) });
      // What / Who / How / When = sheet ki row 2-5 — step ke column me pehla bhara hua ("What" jaisa label chhod kar)
      const meta = {};
      ['what', 'who', 'how', 'when'].forEach((k, n) => {
        for (let c = a; c <= b; c++) { const v = cell(n, c); if (v && v.toLowerCase() !== k) { meta[k] = v; break; } }
      });
      return { code: s.code, name: s.name, from: a, to: b, planIdx: s.planIdx, actIdx: s.actIdx, cols, meta };
    });
    const vals = (vr[1] && vr[1].values) || [];
    const str = v => String(v == null ? '' : v).trim();
    if (blk) {
      const rows = {}, has = n => [2, 3, 4].some(k => str(((((vr[k] || {}).values || [])[n]) || [])[0]));
      vals.forEach((row, n) => {
        if (!has(n)) return;
        const a = row.map(str); while (a.length && !a[a.length - 1]) a.pop();
        if (a.length) rows[PPC_HEADER_ROW + 1 + n] = a;
      });
      return res.json({ step, steps, info, rows });
    }
    res.json({ row: rowNo, steps, info, values: (vals[0] || []).map(str) });
  } catch (err) {
    console.error('PPC detail FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// PPC — ORDER MASTER (department wise Plan / Actual / Balance / Efficiency)
// Har order ki ek row, aur har department (step) ka apna block:
//     Date | Plan Qty | Actual Qty | Balance | Efficiency %
//   Plan Qty     = order ki quantity (PMS column F)
//   Actual Qty   = us step ka apna quantity column, agar sheet me hai
//                  (garments: cutting+bundling AK, Issue for stitching BE,
//                   Q.C BM · boxing: AZ BI BP BW CF). Jis step ka quantity
//                  column nahi hai, uska Actual = poori order qty jab wo step
//                  Done ho, warna 0.
//   Balance      = Plan - Actual
//   Efficiency % = Actual / Plan (Plan 0 ho to khaali)
//   Date         = us step ki Actual date (jis din hua)
// Quantity column apne aap dhoonda jaata hai: step ke Actual column ke aage,
// agle step ke column se pehle, jiska header me "quantity/qty" ho.
// ══════════════════════════════════════════════════════
// Actual Qty ke liye tay kiye gaye columns (yahi ginte hain, aur koi nahi)
//   garments: AK cutting+bundling · BE issue for stitching · BM Q.C
//   boxing:   AZ issue for stitching · BI padding · BP final stitching ·
//             BW Q.C alteration · CF tags+barcode+packing
const PPC_QTY_COLS = {
  garments: ['AK', 'BE', 'BM'],
  boxing:   ['AZ', 'BI', 'BP', 'BW', 'CF']
};
app.get('/api/ppc/order-master', requireAuth, requireAdmin, async (req, res) => {
  try {
    const key = 'newpms';
    const cfg = PPC_SHEETS[key];
    if (!cfg) return res.status(400).json({ error: 'Unknown sheet' });
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const grab = async (range) => {
      try { const r = await sheetsApi.spreadsheets.values.get({ spreadsheetId: cfg.id, range }); return r.data.values || []; }
      catch (e) { return []; }
    };
    const pms = await grab(`${PPC_TAB}!A${PPC_HEADER_ROW}:CZ`);
    const steps = ppcNewSteps();      // quantity column har step ka pehle se tay (qtyIdx)

    const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
    const rows = [];
    const pmsRowByKey = new Map();
    let rowNo = PPC_HEADER_ROW;
    for (const row of pms.slice(1)) {
      rowNo++;
      const uid = String(row[15] || '').trim();     // P
      const buyer = String(row[1] || '').trim();    // B
      const orderNo = String(row[10] || '').trim(); // K — PI number
      if (!uid && !buyer && !orderNo) continue;
      const orderQty = num(row[5]);                 // F — Plan Qty
      const d = steps.map(s => {
        const act = s.actIdx >= 0 ? ppcIsoDate(row[s.actIdx]) : '';
        const done = s.actIdx >= 0 && String(row[s.actIdx] || '').trim() !== '';
        const raw = s.qtyIdx >= 0 ? String(row[s.qtyIdx] || '').trim() : '';
        const actual = s.qtyIdx >= 0 ? (raw === '' ? 0 : num(raw)) : (done ? orderQty : 0);
        // Sheet ke formula jaisa hi:
        //   Balance     = Plan Qty - Actual Qty
        //   Efficiency  = IF(Plan=0, "", Actual/Plan)   → yahan % me, poori precision
        // (round nahi karte — dikhate waqt 2 decimal par aata hai, jaise 33.33%)
        return { date: act, plan: orderQty, actual,
          balance: orderQty - actual,
          eff: orderQty > 0 ? (actual / orderQty) * 100 : null };
      });
      pmsRowByKey.set(uid || ('r' + rowNo), row);
      rows.push({ uid, rowKey: uid || ('r' + rowNo), buyer, orderNo,
        style: String(row[6] || '').trim(),        // G — Product Name
        code: String(row[2] || '').trim(),         // C
        color: String(row[4] || '').trim(),        // E
        size: String(row[3] || '').trim(),         // D
        line: String(row[14] || '').trim(),        // O — Line
        merchant: String(row[7] || '').trim(),     // H
        piApprovalDate: ppcIsoDate(row[11]),       // L
        orderQty, d });
    }
    // Haath se daali gayi date — { "rowKey|stepNo": "YYYY-MM-DD" }
    const manual = {};
    try {
      const [md] = await db.query('SELECT row_key, step_no, manual_date FROM ppc_manual_dates WHERE sheet=?', [cfg.key]);
      for (const m of (md || [])) {
        if (String(m.manual_date || '').trim()) manual[m.row_key + '|' + m.step_no] = String(m.manual_date).trim();
      }
    } catch (e) {}
    // Jis step ki PPC Date sheet me hai, wahi manual date hai (sheet wali jeetti hai)
    for (const r of rows) {
      const raw = pmsRowByKey.get(r.rowKey);
      steps.forEach((st, i) => {
        if (st.ppcIdx < 0 || !raw) return;
        const d = ppcIsoDate(raw[st.ppcIdx]);
        if (d) manual[r.rowKey + '|' + i] = d; else if (!String(raw[st.ppcIdx] || '').trim()) delete manual[r.rowKey + '|' + i];
      });
    }
    res.json({ sheet: cfg.key, label: cfg.label, sheetId: cfg.id, manual,
      sheets: Object.values(PPC_SHEETS).map(s => ({ key: s.key, label: s.label })),
      steps: steps.map(s => ({ code: s.code, name: s.name, ppcCol: s.ppcIdx >= 0 ? idxToCol(s.ppcIdx) : '',
        qtyCol: s.qtyIdx >= 0 ? idxToCol(s.qtyIdx) : '', hasQty: s.qtyIdx >= 0 })),
      rows, total: rows.length });
  } catch (err) {
    console.error('PPC order-master FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PPC Orders tab ki Manual Date — save/clear (khaali bhejo to hat jaati hai)
app.post('/api/ppc/manual-date', requireAuth, requireAdmin, async (req, res) => {
  try {
    const sheet = String(req.body?.sheet || '').trim().toLowerCase();
    const rowKey = String(req.body?.rowKey || '').trim();
    const stepNo = String(req.body?.stepNo ?? '').trim();
    const date = String(req.body?.date || '').trim();
    if (!PPC_SHEETS[sheet]) return res.status(400).json({ error: 'Unknown sheet' });
    if (!rowKey || stepNo === '') return res.status(400).json({ error: 'rowKey and stepNo required' });
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });
    // Sheet ki "PPC Date" wale steps: seedha NEW PMS sheet me likho (Production page jaisa)
    const stDef = PPC_NEW_STEPS[parseInt(stepNo, 10)];
    if (stDef && stDef.ppcIdx >= 0) {
      const wapi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
      const tab = await resolveTabName(wapi, PPC_SHEETS[sheet].id, PPC_TAB.replace(/^'|'$/g, ''));
      const rd = await wapi.spreadsheets.values.get({ spreadsheetId: PPC_SHEETS[sheet].id, range: `'${tab}'!P${PPC_HEADER_ROW + 1}:P` });
      const uids = (rd.data.values || []).map(x => String((x && x[0]) || '').trim());
      let rowN = -1;
      const mr = /^r(\d+)$/.exec(rowKey);
      if (mr && !uids.includes(rowKey)) rowN = parseInt(mr[1], 10);
      else { const ix = uids.indexOf(rowKey); if (ix >= 0) rowN = PPC_HEADER_ROW + 1 + ix; }
      if (rowN < PPC_HEADER_ROW + 1) return res.status(409).json({ error: 'Row not found in the sheet — refresh and try again (nothing was saved).' });
      const out = date ? `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}` : '';
      await wapi.spreadsheets.values.update({ spreadsheetId: PPC_SHEETS[sheet].id, range: `'${tab}'!${idxToCol(stDef.ppcIdx)}${rowN}`,
        valueInputOption: 'USER_ENTERED', requestBody: { values: [[out]] } });
      _pms2Cache = null; fmsSheetWritten(PPC_SHEETS[sheet].id);
      return res.json({ success: true, date, sheet: true });
    }
    // step_no par SQL me barabari nahi lagate — '0' jaisi value match nahi hoti.
    // Isliye sheet+row ki rows lekar step JS me milaate hain.
    const [same] = await db.query('SELECT id, step_no FROM ppc_manual_dates WHERE sheet=? AND row_key=?',
      [sheet, rowKey]);
    const hit = (same || []).find(r => String(r.step_no) === stepNo);
    if (hit) {
      await db.query('UPDATE ppc_manual_dates SET manual_date=?, updated_by=?, updated_at=? WHERE id=?',
        [date, String(req.session.userId), new Date().toISOString(), hit.id]);
    } else if (date) {
      await db.query('INSERT INTO ppc_manual_dates (sheet, row_key, step_no, manual_date, updated_by) VALUES (?,?,?,?,?)',
        [sheet, rowKey, stepNo, date, String(req.session.userId)]);
    }
    res.json({ success: true, date });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/ppc', requireAuth, requireAdmin, async (req, res) => {
  try {
    const key = 'newpms';
    const cfg = PPC_SHEETS[key];
    if (!cfg) return res.status(400).json({ error: 'Unknown sheet' });
    const from = ppcIsoDate(req.query.from) || String(req.query.from || '').trim();
    const to   = ppcIsoDate(req.query.to)   || String(req.query.to   || '').trim();

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const grab = async (range) => {
      try {
        const r = await sheetsApi.spreadsheets.values.get({ spreadsheetId: cfg.id, range });
        return r.data.values || [];
      } catch (e) { return []; }
    };
    const pms = await grab(`${PPC_TAB}!A:CZ`);
    // Steps — NEW PMS ke steps; step "Done" = uska Actual date bhara ho
    const steps = ppcNewSteps().map(x => ({ code: x.code, name: x.name, actIdx: x.actIdx }));

    // App me bhare hue manual column
    const [saved] = await db.query('SELECT * FROM ppc_rows');
    const byKey = {};
    for (const s of saved) byKey[String(s.row_key)] = s;

    const rows = [];
    for (const row of pms.slice(PPC_HEADER_ROW)) {   // row 8 se
      const buyer   = String(row[1]  || '').trim();   // B
      const code    = String(row[2]  || '').trim();   // C
      const size    = String(row[3]  || '').trim();   // D
      const colour  = String(row[4]  || '').trim();   // E
      const qty     = String(row[5]  || '').trim();   // F
      const piNo    = String(row[10] || '').trim();   // K
      const piAppr  = ppcIsoDate(row[11]);            // L
      const uniqueId= String(row[15] || '').trim();   // P
      if (!buyer && !piNo && !uniqueId) continue;
      if (from && (!piAppr || piAppr < from)) continue;
      if (to   && (!piAppr || piAppr > to))   continue;

      const rowKey = key + '|' + (uniqueId || (piNo + '|' + code + '|' + size + '|' + colour));
      const s = byKey[rowKey] || {};
      const done = new Set(steps.filter(st => String(row[st.actIdx] || '').trim() !== '').map(st => st.code));
      rows.push({
        rowKey, uniqueId, buyer, piNo, code, colour, size, orderQty: qty, piApprovalDate: piAppr,
        deliveryDate: s.delivery_date || '',
        priority:     s.priority || '',
        statusText:   s.status_text || '',
        doneSteps: steps.filter(st => done.has(st.code)).map(st => st.code)
      });
    }

    res.json({ sheet: cfg.key, label: cfg.label, sheetId: cfg.id, steps, rows, total: rows.length,
      sheets: Object.values(PPC_SHEETS).map(s => ({ key: s.key, label: s.label })) });
  } catch (err) {
    console.error('PPC sheet read FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Manual column — delivery date, priority, status
const PPC_EDITABLE = { deliveryDate: 'delivery_date', priority: 'priority', statusText: 'status_text' };
app.put('/api/ppc/cell', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rowKey, uniqueId, sheetKey, field, value } = req.body || {};
    const col = PPC_EDITABLE[field];
    if (!rowKey || !col) return res.status(400).json({ error: 'rowKey aur sahi field zaroori hai' });
    const val = String(value ?? '').trim();
    if (field === 'priority' && val && !['High', 'Low'].includes(val)) {
      return res.status(400).json({ error: 'Priority High ya Low hi ho sakti hai' });
    }
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const [ex] = await db.query('SELECT id FROM ppc_rows WHERE row_key=?', [rowKey]);
    if (ex[0]) {
      await db.query(`UPDATE ppc_rows SET ${col}=?, updated_by=?, updated_at=? WHERE row_key=?`,
        [val, req.session.userId, now, rowKey]);
    } else {
      await db.query(
        `INSERT INTO ppc_rows (row_key,sheet_key,unique_id,delivery_date,priority,status_text,updated_by,updated_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [rowKey, String(sheetKey || ''), String(uniqueId || ''),
         col === 'delivery_date' ? val : '', col === 'priority' ? val : '',
         col === 'status_text' ? val : '', req.session.userId, now]);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// DAILY PC REPORT — har FMS (system) ka daily review
// ══════════════════════════════════════════════════════
// Form bharte hi status "pending". Pending me jitni baar chaho remark add karo
// (har remark pc_report_updates me alag row). Done par "completed".
const PCR_STATUSES = ['pending', 'completed'];
const PCR_NAMES = ['Ekta', 'Sachin'];

// Ye form sirf in dono ko dikhta hai (+ admin ko hamesha). Baaki kisi ko
// na Forms dropdown me option aayega, na API se data milega.
const PCR_EMAILS = new Set([
  'pc@klmahajan.com',    // Ms. Ekta
  'mis@klmahajan.com',   // Mr. Sachin Kumar
]);
async function canUsePcReports(req) {
  if (req.session.role === 'admin') return true;
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return PCR_EMAILS.has((rows[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requirePcReportAccess(req, res, next) {
  if (await canUsePcReports(req)) return next();
  res.status(403).json({ error: 'Not allowed' });
}

// Ek FMS ke saare doers (har step ke doers milakar, ek baar hi)
app.get('/api/pc-reports/doers/:fmsId', requireAuth, requirePcReportAccess, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT DISTINCT u.id AS userId, u.name
       FROM fms_steps fst
       JOIN fms_step_doers fsd ON fsd.step_id = fst.id
       JOIN users u ON u.id = fsd.user_id
       WHERE fst.fms_id = ?`, [req.params.fmsId]);
    const seen = new Set(); const out = [];
    for (const r of rows) {
      const k = String(r.userId);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ userId: r.userId, name: r.name });
    }
    out.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// "System Name" dropdown — saare FMS, chahe user kisi ka doer ho ya na ho.
// (/api/fms-tasks sirf apne FMS deta hai, isliye alag endpoint.)
app.get('/api/pc-reports/systems', requireAuth, requirePcReportAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id, fms_name, sheet_name FROM fms_sheets');
    rows.sort((a, b) => String(a.fms_name || a.sheet_name || '').localeCompare(String(b.fms_name || b.sheet_name || '')));
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// List — naye pehle, har review ke saath uske saare remarks
app.get('/api/pc-reports', requireAuth, requirePcReportAccess, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT r.*, u.name AS createdByName, u2.name AS doneByName
       FROM pc_reports r
       LEFT JOIN users u ON r.created_by = u.id
       LEFT JOIN users u2 ON r.done_by = u2.id
       ORDER BY r.id DESC`);
    const [ups] = await db.query('SELECT * FROM pc_report_updates ORDER BY id ASC');
    const byCase = new Map();
    for (const u of ups) {
      const k = String(u.report_id);
      if (!byCase.has(k)) byCase.set(k, []);
      byCase.get(k).push(u);
    }
    for (const r of rows) {
      try { r.doerList = JSON.parse(r.doer_remarks || '[]') || []; } catch (e) { r.doerList = []; }
      r.updates = byCase.get(String(r.id)) || [];
    }
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Create — form submit, seedha Pending me
app.post('/api/pc-reports', requireAuth, requirePcReportAccess, async (req, res) => {
  try {
    const { fmsId, fmsName, pcName, doerRemarks, ownerRemarks, pcRemarks, priority } = req.body || {};
    if (!fmsName || !String(fmsName).trim()) return res.status(400).json({ error: 'System Name is required' });
    if (!pcName || !PCR_NAMES.includes(String(pcName).trim())) return res.status(400).json({ error: 'PC Name is required' });
    const doers = Array.isArray(doerRemarks) ? doerRemarks.map(d => ({
      userId: String(d.userId ?? ''), name: String(d.name || ''), remark: String(d.remark || '').trim()
    })) : [];
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.query(
      `INSERT INTO pc_reports (fms_id,fms_name,pc_name,doer_remarks,owner_remarks,pc_remarks,priority,status,created_by,created_at,updated_at,done_remarks,done_at,done_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [fmsId || '', String(fmsName).trim(), String(pcName).trim(), JSON.stringify(doers),
       String(ownerRemarks || '').trim(), String(pcRemarks || '').trim(),
       ['low', 'medium', 'high'].includes(priority) ? priority : 'medium',
       'pending', req.session.userId, now, now, '', '', '']);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Remark add — jitni baar chaho, kaam poora hone tak
app.post('/api/pc-reports/:id/updates', requireAuth, requirePcReportAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM pc_reports WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Report not found' });
    const remark = String((req.body || {}).remark || '').trim();
    if (!remark) return res.status(400).json({ error: 'Remark is required' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const [me] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    await db.query(
      `INSERT INTO pc_report_updates (report_id,remark,entered_by,entered_by_name,created_at) VALUES (?,?,?,?,?)`,
      [req.params.id, remark, req.session.userId, me[0]?.name || '', now]);
    await db.query('UPDATE pc_reports SET updated_at=? WHERE id=?', [now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Done — Pending se Completed me
app.post('/api/pc-reports/:id/done', requireAuth, requirePcReportAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM pc_reports WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Report not found' });
    const remarks = String((req.body || {}).remarks || '').trim();
    if (!remarks) return res.status(400).json({ error: 'Closing remarks are required to mark done' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.query(
      `UPDATE pc_reports SET status='completed', done_remarks=?, done_at=?, done_by=?, updated_at=? WHERE id=?`,
      [remarks, now, req.session.userId, now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete — admin only (remarks bhi saath me)
app.delete('/api/pc-reports/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('DELETE FROM pc_report_updates WHERE report_id=?', [req.params.id]);
    await db.query('DELETE FROM pc_reports WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// PRODUCTION MANAGEMENT
// ══════════════════════════════════════════════════════
// O to D — Merchant FMS sheet (FMS3 tab) se Buyer name, PI number aur
// order amount uthate hain. Order date par filter lagta hai.
// Sheet me header row 6 par hai: B=Buyer name, C=Order date,
// G=PI number, O=order amount.
const PROD_SHEET_ID = '1ZMZg07n062X4FErgQ4uxAo2mW17P2X8VWBCco7Ti8jY';
const PROD_TAB = 'FMS3';
const PROD_HEADER_ROW = 6;

// Sheet me date "DD/MM/YYYY" ya "DD/MM/YYYY HH:mm:ss" hoti hai -> YYYY-MM-DD
function prodIsoDate(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) return `${m[3]}-${String(m[2]).padStart(2,'0')}-${String(m[1]).padStart(2,'0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : '';
}

app.get('/api/production', requireAuth, requireAdmin, async (req, res) => {
  try {
    const wantDate = String(req.query.date || '').trim();
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const r = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: PROD_SHEET_ID, range: `${PROD_TAB}!A:CU`
    });
    const all = r.data.values || [];
    const dataRows = all.slice(PROD_HEADER_ROW);   // header row 6 ke baad se
    const rows = [];
    for (const row of dataRows) {
      const buyer = String(row[1] || '').trim();      // B
      const orderDate = prodIsoDate(row[2]);          // C
      const leadTime = String(row[3] || '').trim();   // D  — Lead time
      const piNo = String(row[6] || '').trim();       // G
      const amount = String(row[14] || '').trim();    // O
      // CT = "Dispatch the goods" section ka Planned, CU = uska Actual.
      // Sirf wahi order dikhte hain jinka dispatch abhi baaki hai, yaani CU
      // khaali ho. Actual bhar gaya (dispatch ho gaya) to row list me nahi aati.
      const dispatchActual = String(row[98] || '').trim();   // CU
      if (dispatchActual) continue;
      const plannedOtd = prodIsoDate(row[97]);               // CT
      if (!buyer && !piNo) continue;                  // khali row chhodo
      rows.push({ buyer, orderDate, leadTime, piNo, amount, plannedOtd, rowKey: piNo + '|' + orderDate });
    }
    // App me bhare hue column jod do
    const [saved] = await db.query('SELECT * FROM production_rows');
    const byKey = {};
    for (const s of saved) byKey[String(s.row_key)] = s;
    for (const x of rows) {
      const s = byKey[x.rowKey] || {};
      x.description = s.description || '';
      x.inrWorking = s.inr_working || '';
      x.plannedProduction = s.planned_production || '';
      x.dispatchDate = s.dispatch_date || '';
      x.dispatchedDates = s.dispatched_dates || '';
      x.dispatchRemarks = s.dispatch_remarks || '';
      // Amount sheet se aata hai, par app me badla ho to app wala hi dikhega
      if (String(s.amount ?? '').trim() !== '') x.amount = String(s.amount).trim();
    }
    // Filter ke liye kaunsi dates maujood hain
    const dates = [...new Set(rows.map(x => x.orderDate).filter(Boolean))].sort().reverse();
    const list = wantDate ? rows.filter(x => x.orderDate === wantDate) : rows;
    res.json({ rows: list, total: rows.length, dates });
  } catch (err) {
    console.error('Production sheet read FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Ek cell save — jo column app me bharte hain
// plannedOtd ab sheet (CT) se aata hai, isliye editable nahi
const PROD_EDITABLE = { description: 'description', amount: 'amount', inrWorking: 'inr_working',
  plannedProduction: 'planned_production', dispatchDate: 'dispatch_date',
  dispatchedDates: 'dispatched_dates', dispatchRemarks: 'dispatch_remarks' };

app.put('/api/production/cell', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rowKey, piNo, field, value } = req.body || {};
    const col = PROD_EDITABLE[field];
    if (!rowKey || !col) return res.status(400).json({ error: 'rowKey aur sahi field zaroori hai' });
    const val = String(value ?? '').trim();
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const [ex] = await db.query('SELECT id FROM production_rows WHERE row_key=?', [rowKey]);
    if (ex[0]) {
      await db.query(`UPDATE production_rows SET ${col}=?, updated_by=?, updated_at=? WHERE row_key=?`,
        [val, req.session.userId, now, rowKey]);
    } else {
      await db.query(
        'INSERT INTO production_rows (row_key,pi_no,updated_by,updated_at) VALUES (?,?,?,?)',
        [rowKey, String(piNo || '').trim(), req.session.userId, now]);
      await db.query(`UPDATE production_rows SET ${col}=? WHERE row_key=?`, [val, rowKey]);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Drag-fill — ek hi value kai rows me (Excel jaisa neeche kheenchna)
app.put('/api/production/fill', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows, field, value } = req.body || {};
    const col = PROD_EDITABLE[field];
    if (!col || !Array.isArray(rows) || !rows.length)
      return res.status(400).json({ error: 'rows aur sahi field zaroori hai' });
    if (rows.length > 500) return res.status(400).json({ error: 'Ek baar me 500 se zyada rows nahi' });
    const val = String(value ?? '').trim();
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const [existing] = await db.query('SELECT row_key FROM production_rows');
    const have = new Set(existing.map(x => String(x.row_key)));
    let done = 0;
    for (const r of rows) {
      const key = String(r.rowKey || '').trim();
      if (!key) continue;
      if (have.has(key)) {
        await db.query(`UPDATE production_rows SET ${col}=?, updated_by=?, updated_at=? WHERE row_key=?`,
          [val, req.session.userId, now, key]);
      } else {
        await db.query(
          'INSERT INTO production_rows (row_key,pi_no,updated_by,updated_at) VALUES (?,?,?,?)',
          [key, String(r.piNo || '').trim(), req.session.userId, now]);
        await db.query(`UPDATE production_rows SET ${col}=? WHERE row_key=?`, [val, key]);
        have.add(key);
      }
      done++;
    }
    res.json({ success: true, count: done });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── NEW PMS — Production Management ka data (Harsh, 14 Oct 2026) ──
// "All PMS Level 2 KLM" sheet ka "NEW PMS " tab: header row 7, data row 8 se, har row
// ek colour/size. PI NUMBER ke hisaab se jodkar dikhate hain. 5 jagah "PPC Date" hai
// (Cutting, Sticker, Issue For Stitching, QC, Final Packed) — wo yahin se bhari jaati
// hain aur seedha sheet me likhi jaati hain.
const PMS2_SHEET_ID = '1jlknTV4aSBMHSkMbVH9OXgI5FiQH01_cxzxR6OG0ztU';
const PMS2_TAB = 'NEW PMS ';
const PMS2_FIRST_ROW = 8;
// column index (A=0)
const PMS2_COL = { ts: 0, buyer: 1, code: 2, size: 3, colour: 4, qty: 5, product: 6, merchant: 7, hod: 8,
  lead: 9, pi: 10, piAppr: 11, type: 12, fabric: 13, job: 14, uid: 15, status: 16, dept: 17 };
const PMS2_PPC = { cut: { idx: 30, col: 'AE', label: 'Cutting + Bundling' },
  sticker: { idx: 47, col: 'AV', label: 'Sticker / Printing' },
  stitch: { idx: 64, col: 'BM', label: 'Issue For Stitching' },
  qc: { idx: 82, col: 'CE', label: 'QC' },
  pack: { idx: 96, col: 'CS', label: 'Final Packed' } };
const PMS2_LAST_COL = 'CW';
// Sheet ke NEELE (haath se bharne wale) columns — Production page me bhi bharte hain, sheet me seedha likhte hain.
// type: date | num | select. group = kis step ke neeche dikhe.
const PMS2_LINES = ['SANTOSH LINE ', 'JONY LINE ', 'H/W LINE ', 'B/B LINE', 'SHAHZAD LINE ', 'SHADAB LINE ', 'VAHID LINE '];
const PMS2_CHECKERS = ['SACHIN SHARMA ', 'PARSURAM ', 'ANJU ', 'BHAWNA', 'RAHI', 'SALONI '];
const PMS2_FIELDS = [
  { k: 'cut',     idx: 30, col: 'AE', type: 'date',   group: 'Cutting + Bundling',  label: 'PPC Date' },
  { k: 'cutQty',  idx: 31, col: 'AF', type: 'num',    group: 'Cutting + Bundling',  label: 'Plan Qty' },
  { k: 'stkNo',   idx: 46, col: 'AU', type: 'num',    group: 'Sticker / Printing',  label: 'No. Of Sticker / Print' },
  { k: 'sticker', idx: 47, col: 'AV', type: 'date',   group: 'Sticker / Printing',  label: 'PPC Date' },
  { k: 'stkQty',  idx: 48, col: 'AW', type: 'num',    group: 'Sticker / Printing',  label: 'Plan Qty' },
  { k: 'line',    idx: 63, col: 'BL', type: 'text',   group: 'Issue For Stitching', label: 'Line' },
  { k: 'stitch',  idx: 64, col: 'BM', type: 'date',   group: 'Issue For Stitching', label: 'PPC Date' },
  { k: 'loadQty', idx: 65, col: 'BN', type: 'num',    group: 'Issue For Stitching', label: 'PPC Loading Plan Qty' },
  { k: 'outDate', idx: 69, col: 'BR', type: 'date',   group: 'Issue For Stitching', label: 'Date of OUT' },
  { k: 'outPlan', idx: 70, col: 'BS', type: 'num',    group: 'Issue For Stitching', label: 'Line Out Plan' },
  { k: 'checker', idx: 81, col: 'CD', type: 'text',   group: 'QC',                  label: 'Checker' },
  { k: 'qc',      idx: 82, col: 'CE', type: 'date',   group: 'QC',                  label: 'PPC Date' },
  { k: 'pack',    idx: 96, col: 'CS', type: 'date',   group: 'Final Packed',        label: 'PPC Date' },
  { k: 'packQty', idx: 97, col: 'CT', type: 'num',    group: 'Final Packed',        label: 'Plan Qty' }
];
const PMS2_FIELD = Object.fromEntries(PMS2_FIELDS.map(x => [x.k, x]));
let _pms2Cache = null;                      // { at, data } — 15 sec, Sheets quota bachane ke liye
const PMS2_TTL = 15000;

// Sheet me DD/MM/YYYY (ya serial number) -> YYYY-MM-DD
function pms2Iso(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : '';
}
async function pms2Load(force) {
  if (!force && _pms2Cache && Date.now() - _pms2Cache.at < PMS2_TTL) return _pms2Cache.data;
  const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const tab = await resolveTabName(api, PMS2_SHEET_ID, PMS2_TAB);
  let r;
  try {
    r = await api.spreadsheets.values.get({ spreadsheetId: PMS2_SHEET_ID, range: `'${tab}'!A${PMS2_FIRST_ROW}:${PMS2_LAST_COL}` });
  } catch (e) {
    if (/Unable to parse range/i.test(String(e.message))) throw new Error(await tabNotFoundMsg(api, PMS2_SHEET_ID, PMS2_TAB));
    throw e;
  }
  const raw = r.data.values || [];
  // Kin cells me formula hai (jaise Plan Qty =F8) — wahan likhna formula hata deta hai, isliye UI confirm poochta hai
  const fxCols = PMS2_FIELDS.filter(x => x.type === 'num');
  const fxRes = await api.spreadsheets.values.batchGet({ spreadsheetId: PMS2_SHEET_ID, valueRenderOption: 'FORMULA',
    ranges: fxCols.map(x => `'${tab}'!${x.col}${PMS2_FIRST_ROW}:${x.col}`) });
  const fxMap = fxCols.map((x, n) => ({ k: x.k, vals: (fxRes.data.valueRanges[n] || {}).values || [] }));
  const g = (row, i) => String(row[i] == null ? '' : row[i]).trim();
  const groups = new Map();
  raw.forEach((row, n) => {
    if (!row.some(c => String(c || '').trim())) return;
    const sheetRow = PMS2_FIRST_ROW + n;
    const buyer = g(row, PMS2_COL.buyer), pi = g(row, PMS2_COL.pi);
    if (!buyer && !pi && !g(row, PMS2_COL.uid)) return;
    const key = pi || ('(No PI) ' + buyer);
    let o = groups.get(key);
    if (!o) {
      o = { key, pi, buyer, merchant: g(row, PMS2_COL.merchant), hod: g(row, PMS2_COL.hod), leadTime: g(row, PMS2_COL.lead),
        piApproval: pms2Iso(row[PMS2_COL.piAppr]), type: g(row, PMS2_COL.type), qty: 0, items: [] };
      groups.set(key, o);
    }
    const qty = parseFloat(String(row[PMS2_COL.qty] || '').replace(/,/g, '')) || 0;
    o.qty += qty;
    const ppc = {}, v = {}, fx = [];
    for (const k of Object.keys(PMS2_PPC)) ppc[k] = pms2Iso(row[PMS2_PPC[k].idx]);
    for (const fd of PMS2_FIELDS) v[fd.k] = fd.type === 'date' ? pms2Iso(row[fd.idx]) : g(row, fd.idx);
    for (const m of fxMap) { const c = (m.vals[n] || [])[0]; if (typeof c === 'string' && c.startsWith('=')) fx.push(m.k); }
    o.items.push({ row: sheetRow, uid: g(row, PMS2_COL.uid), code: g(row, PMS2_COL.code), size: g(row, PMS2_COL.size),
      colour: g(row, PMS2_COL.colour), qty, product: g(row, PMS2_COL.product), status: g(row, PMS2_COL.status), ppc, v, fx });
  });
  const orders = [...groups.values()];
  orders.forEach(o => {
    o.ppc = {};
    for (const k of Object.keys(PMS2_PPC)) {
      const set = new Set(o.items.map(it => it.ppc[k] || ''));
      o.ppc[k] = set.size === 1 ? [...set][0] : (set.size ? 'mixed' : '');      // sab row me ek hi date ho tabhi
    }
    o.v = {};
    for (const fd of PMS2_FIELDS) {
      const set = new Set(o.items.map(it => it.v[fd.k] || ''));
      o.v[fd.k] = set.size === 1 ? [...set][0] : (set.size ? 'mixed' : '');
    }
    o.ppcFilled = o.items.filter(it => Object.values(it.ppc).some(Boolean)).length;

  });
  // Naye order (PI approval date) upar
  orders.sort((a, b) => String(b.piApproval || '').localeCompare(String(a.piApproval || '')));
  const data = { orders, rows: raw.length,
    fields: PMS2_FIELDS.map(x => ({ k: x.k, col: x.col, type: x.type, group: x.group, label: x.label, options: null })),
    steps: Object.fromEntries(Object.entries(PMS2_PPC).map(([k, v]) => [k, v.label])) };
  _pms2Cache = { at: Date.now(), data };
  return data;
}

app.get('/api/production/pms', requireAuth, requireAdmin, async (req, res) => {
  try {
    const d = await pms2Load(req.query.force === '1');
    res.json({ ...d, sheetUrl: `https://docs.google.com/spreadsheets/d/${PMS2_SHEET_ID}/edit?gid=432659505#gid=432659505` });
  } catch (err) {
    console.error('NEW PMS read FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── NEW PMS — step complete hone ki NOTIFICATION (bell) (Harsh, 29 Oct 2026) ──
// "Style-wise aur PI-wise: Full Kitting, Cutting, Stitching complete ho to notification".
// Kisi PI ki (ya PI ke andar ek Style ki) SAARI rows me us step ki Actual Date bhar
// jaaye to wo step complete. Cancel wali rows ginti me nahi. Bell me 3 din (aaj +
// pichhle 2) tak dikhta hai. Sirf is PMS FMS ke doers ko (admin ko nahi).
const PMS2_DONE_STEPS = [
  { k: 'kitcut',    act: 'V',  st: 'X',  label: 'Full Kitting for Cutting' },
  { k: 'cut',       act: 'AA', st: 'AC', label: 'Cutting + Bundling' },
  { k: 'kitstitch', act: 'BC', st: 'BE', label: 'Full Kitting for Stitching' },
  { k: 'stitch',    act: 'BI', st: 'BK', label: 'Issue For Stitching' }
];
const PMS2_DONE_DAYS = 3;
const PMS2_DONE_TTL = 120000;               // 2 min — har user har minute bell poochta hai
let _pms2DoneCache = null, _pms2DoneBusy = null;

// Actual Date "14/10/2026 10:34:18" -> "2026-10-14 10:34:18" (sort ke liye)
function pms2Stamp(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')} ${(m[4] || '0').padStart(2, '0')}:${m[5] || '00'}:${m[6] || '00'}`;
  const d = pms2Iso(s);
  return d ? d + ' 00:00:00' : '';
}

// Sheet se saare "complete" (PI-wise + Style-wise) — sirf zaroori columns padhte hain
async function pms2DoneLoad() {
  if (_pms2DoneCache && Date.now() - _pms2DoneCache.at < PMS2_DONE_TTL) return _pms2DoneCache.list;
  if (_pms2DoneBusy) return _pms2DoneBusy;
  _pms2DoneBusy = (async () => {
    try {
      const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
      const tab = await resolveTabName(api, PMS2_SHEET_ID, PMS2_TAB);
      const cols = ['B', 'C', 'K', 'Q', ...PMS2_DONE_STEPS.flatMap(s => [s.act, s.st])];
      const r = await api.spreadsheets.values.batchGet({ spreadsheetId: PMS2_SHEET_ID,
        ranges: cols.map(c => `'${tab}'!${c}${PMS2_FIRST_ROW}:${c}`) });
      const vals = {};
      cols.forEach((c, n) => { vals[c] = ((r.data.valueRanges[n] || {}).values || []).map(x => String(x[0] == null ? '' : x[0]).trim()); });
      const len = Math.max(0, ...Object.values(vals).map(a => a.length));
      const groups = new Map();      // key -> { kind, pi, style, buyer, rows }
      const add = (key, o, row) => { let g = groups.get(key); if (!g) groups.set(key, g = { ...o, rows: [] }); g.rows.push(row); };
      for (let n = 0; n < len; n++) {
        const v = c => vals[c][n] || '';
        const pi = v('K');
        if (!pi || /cancel/i.test(v('Q'))) continue;
        const row = { style: v('C'), st: {} };
        for (const s of PMS2_DONE_STEPS) row.st[s.k] = { filled: !!v(s.act), at: pms2Stamp(v(s.act)), skip: /cancel/i.test(v(s.st)) };
        add('pi|' + pi, { kind: 'pi', pi, style: '', buyer: v('B') }, row);
        if (row.style) add('style|' + pi + '|' + row.style, { kind: 'style', pi, style: row.style, buyer: v('B') }, row);
      }
      // Ek hi style wale PI me Style aur PI dono same baat — wahan sirf PI wala (style ke naam ke saath)
      const styleCount = {};
      for (const g of groups.values()) if (g.kind === 'style') styleCount[g.pi] = (styleCount[g.pi] || 0) + 1;
      const list = [];
      for (const g of groups.values()) {
        if (g.kind === 'style' && styleCount[g.pi] === 1) continue;
        const styles = g.kind === 'pi' ? [...new Set(g.rows.map(x => x.style).filter(Boolean))] : [g.style];
        for (const s of PMS2_DONE_STEPS) {
          const live = g.rows.filter(x => !x.st[s.k].skip);
          if (!live.length || !live.every(x => x.st[s.k].filled)) continue;
          const at = live.map(x => x.st[s.k].at).sort().pop();
          if (!at) continue;
          list.push({ key: [g.kind, s.k, g.pi, g.style].join('|'), kind: g.kind, step: s.k, label: s.label,
            pi: g.pi, style: g.kind === 'pi' && styles.length === 1 ? styles[0] : g.style,
            styles: styles.length, buyer: g.buyer, at });
        }
      }
      list.sort((a, b) => b.at.localeCompare(a.at) || (a.kind === 'pi' ? -1 : 1));
      _pms2DoneCache = { at: Date.now(), list };
      return list;
    } catch (e) {
      // Sheet na padh paaye to purani list (ho to) — warna bell me production updates gayab ho kar wapas aate hi dobara bajte
      if (_pms2DoneCache) return _pms2DoneCache.list;
      throw e;
    } finally { _pms2DoneBusy = null; }
  })();
  return _pms2DoneBusy;
}

// Ye notification kise milein: SIRF is PMS sheet wali FMS ke kisi step ka doer.
// Admin ko sirf admin hone se nahi milti (Harsh, 15 Dec 2026) — admin khud us FMS
// ke kisi step ka doer ho tabhi.
async function pms2NotifyAllowed(uid) {
  const [sheets] = await db.query('SELECT id, sheet_id FROM fms_sheets');
  // FMS list abhi load hi nahi hui (Google busy) — "nahi" mat bolo, warna browser
  // purane update bhool kar list wapas aane par dobara ghanti bajata
  if (!sheets.length) throw new Error('FMS list not loaded yet');
  const fmsIds = new Set(sheets.filter(s => extractSpreadsheetId(s.sheet_id) === PMS2_SHEET_ID).map(s => String(s.id)));
  if (!fmsIds.size) return false;
  const [steps] = await db.query('SELECT id, fms_id FROM fms_steps');
  const stepIds = new Set(steps.filter(s => fmsIds.has(String(s.fms_id))).map(s => String(s.id)));
  const [mine] = await db.query('SELECT step_id FROM fms_step_doers WHERE user_id=?', [uid]);
  return mine.some(d => stepIds.has(String(d.step_id)));
}

// PPC Date likho — {key:'cut'|..., value:'YYYY-MM-DD' ya '' (hatane ke liye), rows:[{row, uid}]}
// Har row ka Unique ID (P) sheet se dobara milaya jaata hai — beech me sheet badal gayi ho
// (row khisak gayi) to galat row me nahi likhte.
app.put('/api/production/ppc-date', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { key, value, rows } = req.body || {};
    const def = PMS2_FIELD[key];
    if (!def) return res.status(400).json({ error: 'Unknown column' });
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows are required' });
    if (rows.length > 600) return res.status(400).json({ error: 'Max 600 rows at a time' });
    const iso = String(value == null ? '' : value).trim();
    let out = '';
    if (def.type === 'date') {
      if (iso && !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return res.status(400).json({ error: 'Invalid date' });
      if (iso && (+iso.slice(0, 4) < 2020 || +iso.slice(0, 4) > 2100)) return res.status(400).json({ error: 'Check the year — ' + iso.slice(0, 4) + ' looks wrong' });
      out = iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '';
    } else if (def.type === 'num') {
      if (iso && !/^-?\d+(\.\d+)?$/.test(iso)) return res.status(400).json({ error: 'Enter a number' });
      out = iso;
    } else {
      out = iso.slice(0, 200);      // seedha likha hua text (dropdown nahi)
    }
    const wapi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const tab = await resolveTabName(wapi, PMS2_SHEET_ID, PMS2_TAB);
    const rd = await wapi.spreadsheets.values.get({ spreadsheetId: PMS2_SHEET_ID, range: `'${tab}'!P${PMS2_FIRST_ROW}:P` });
    const uids = (rd.data.values || []).map(x => String((x && x[0]) || '').trim());
    const data = [], bad = [];
    for (const r of rows) {
      const n = parseInt(r.row, 10);
      if (!(n >= PMS2_FIRST_ROW) || uids[n - PMS2_FIRST_ROW] !== String(r.uid || '').trim() || !String(r.uid || '').trim()) { bad.push(r.row); continue; }
      data.push({ range: `'${tab}'!${def.col}${n}`, values: [[out]] });
    }
    if (bad.length) return res.status(409).json({ error: 'The sheet has changed — refresh and try again (nothing was saved).', rows: bad.slice(0, 10) });
    await wapi.spreadsheets.values.batchUpdate({ spreadsheetId: PMS2_SHEET_ID,
      requestBody: { valueInputOption: 'USER_ENTERED', data } });
    _pms2Cache = null; fmsSheetWritten(PMS2_SHEET_ID);
    res.json({ success: true, count: data.length });
  } catch (err) {
    console.error('NEW PMS PPC date save FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── MECA Offline — Sales NBD FMS (Outgoing / Incoming, domestic offline) ke customer-wise connect ──
// Harsh (16 Oct 2026). Dono sheet ka "FMS" tab: header row 6, data row 7 se. Har step 4 column ka
// block hai: Planned / Actual / Status / Time Delay. "Connect" = us customer ka wo step jiska Actual
// bhara ho aur Status Cancel na ho. Sirf padhna.
const MECA_SHEETS = {
  out: { key: 'out', label: 'Sales NBD FMS — Outgoing (domestic offline)', short: 'Outgoing', id: '1ucJzw1vrFGZ40hZKpMar0EioMb9-TA3SL2WIN8YMlMQ',
    gid: 663292535, tab: 'FMS', connectRe: /./, orderRe: /confirm\s*order/i },
  in:  { key: 'in',  label: 'Sales NBD FMS — Incoming (domestic offline)', short: 'Incoming', id: '1dTOORmrhgQxZlOxFDADkrGO6RT3I-Ml7fG7z4pf81co',
    gid: 663292535, tab: 'FMS', connectRe: /acknowledge|follow/i, orderRe: /hand\s*over/i }
};
const MECA_HEADER_ROW = 6;
const mecaCache = {};
const mecaDT = v => {                       // "dd/mm/yyyy hh:mm:ss" -> "YYYY-MM-DD HH:mm"
  const m = String(v || '').trim().match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return '';
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` + (m[4] ? ` ${m[4].padStart(2, '0')}:${m[5]}` : '');
};
// Meca Offline admin ke alawa in emails ko bhi dikhta hai
const MECA_VIEW_EMAILS = new Set([
  'nbd@klmahajan.com',          // Ms. Kashvi
]);
async function requireMecaView(req, res, next) {
  if (req.session.role === 'admin') return next();
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    if (MECA_VIEW_EMAILS.has((rows[0]?.email || '').trim().toLowerCase())) return next();
  } catch (e) { /* neeche mana */ }
  res.status(403).json({ error: 'Admin only' });
}
app.get('/api/meca', requireAuth, requireMecaView, async (req, res) => {
  try {
    const cfg = MECA_SHEETS[String(req.query.src || 'out')];
    if (!cfg) return res.status(400).json({ error: 'Unknown sheet' });
    const c = mecaCache[cfg.key];
    if (c && req.query.force !== '1' && Date.now() - c.at < 30000) return res.json(c.data);
    const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const tab = await resolveTabName(api, cfg.id, cfg.tab);
    let r;
    try { r = await api.spreadsheets.values.get({ spreadsheetId: cfg.id, range: `'${tab}'!A1:CZ` }); }
    catch (e) {
      if (/Unable to parse range/i.test(String(e.message))) throw new Error(await tabNotFoundMsg(api, cfg.id, cfg.tab));
      throw e;
    }
    const v = r.data.values || [];
    const hdr = v[MECA_HEADER_ROW - 1] || [], names = v[1] || [];
    const g = (row, i) => String((row && row[i]) == null ? '' : row[i]).trim();
    const find = re => hdr.findIndex(h => re.test(String(h || '')));
    const iName = find(/^name/i), iCo = find(/company/i), iPh = find(/phone/i), iAddr = find(/^(address|city)$/i),
      iDate = find(/^(date|date of inquiry)$/i), iOv = find(/order value/i), iCity = find(/^city$/i), iTs = 0;
    // Step blocks: har "Planned" column ek step
    const steps = [];
    hdr.forEach((h, i) => {
      if (!/^planned/i.test(String(h || '').trim())) return;
      let nm = '';
      for (let k = i; k < i + 4 && !nm; k++) nm = String(names[k] || '').trim();
      steps.push({ name: nm || ('Step ' + (steps.length + 1)), p: i, a: i + 1, s: i + 2, d: i + 3 });
    });
    steps.forEach(s => { s.isConnect = cfg.connectRe.test(s.name); s.isOrder = cfg.orderRe.test(s.name); });
    const rows = [];
    for (let n = MECA_HEADER_ROW; n < v.length; n++) {
      const row = v[n] || [];
      if (!row.some(x => String(x || '').trim())) continue;
      const name = g(row, iName), co = g(row, iCo);
      if (!name && !co && !g(row, iPh)) continue;
      const ov = parseFloat(g(row, iOv).replace(/[^0-9.\-]/g, ''));
      rows.push({ row: n + 1, ts: mecaDT(row[iTs]), name, company: co, phone: g(row, iPh),
        city: g(row, iCity >= 0 ? iCity : iAddr), enquiry: mecaDT(row[iDate]).slice(0, 10) || mecaDT(row[iTs]).slice(0, 10),
        orderValue: Number.isFinite(ov) ? ov : 0,
        st: steps.map(s => ({ p: mecaDT(row[s.p]), a: mecaDT(row[s.a]), s: g(row, s.s), d: g(row, s.d) })) });
    }
    const data = { src: cfg.key, label: cfg.label, short: cfg.short,
      sheets: Object.values(MECA_SHEETS).map(x => ({ key: x.key, label: x.short })),
      sheetUrl: `https://docs.google.com/spreadsheets/d/${cfg.id}/edit?gid=${cfg.gid}#gid=${cfg.gid}`,
      steps: steps.map(s => ({ name: s.name, isConnect: s.isConnect, isOrder: s.isOrder })), rows, generatedAt: new Date().toISOString() };
    mecaCache[cfg.key] = { at: Date.now(), data };
    res.json(data);
  } catch (err) {
    console.error('MECA sheet read FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Master Rate List → Google Sheet ("KARIGER PAYMENT VOUCHER" ka "ALL LINE DATA ENTRY" tab) ──
// Harsh (19 Oct 2026). Cost sheet ki operation rows + issue date ke hisaab se pcs/amount is tab me
// nayi rows ki tarah jodte hain. Columns heading ke NAAM se match hote hain (jo sheet me nahi hain
// wo heading apne aap jud jaati hai). Sheet ek native Google Sheet honi chahiye (.xlsx file par
// Google Sheets API chalti hi nahi) aur service account ko Editor access chahiye.
// Harsh (30 Oct 2026): voucher ab asli Google Sheet me hai (pehle .xlsx file 15KDhl… thi) —
// ab sirf isi me likhte hain. File ka type dekh kar neeche apne aap Sheets API wala raasta chalta hai.
const KP_SHEET_ID = '18wGrwva1lLbAoezw48Jbe8XaAPfrUyACqGbbVAOddSc';
const KP_TAB = 'ALL LINE DATA ENTRY';
const KP_GID = process.env.KARIGER_SHEET_GID || '264530258';
// Sheet ke apne columns (jis kram me hain) + jo hum jodte hain
const KP_COLS = ['KARIGER NAME', 'BUYER NAME', 'STYLE', 'COLOR', 'SIZE', 'PRODUCT NAME', 'ISSUE DATE', 'LINE MAN', 'OPERATION',
  'OPERATION NO', 'KARIGER RATE', 'NO OF PCS', 'TOTAL AMOUNT', 'TOTAL RATE', 'RECEIVED QNTY'];
const KP_EXTRA = ['CARD NO', 'RATE APPROVED DATE', 'ENTERED BY', 'SAVED ON'];
const kpNorm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toUpperCase();
const kpDMY = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const kpNum = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : 0; };

// ── Voucher Dashboard (Owner Dashboard ka button) — Harsh, 14 Nov 2026 ──
// "ALL LINE DATA ENTRY" ki har row = ek kariger ne ek din ek operation ke itne pcs kiye (amount = pcs x rate).
// Skilled / Semi-Skilled usi sheet ke "KARIGER CATEGORY" tab se aata hai (Kariger Name | Category) —
// tab na ho to sab "Not set". Sirf padhna: dono tab ek hi batchGet me, 2 min cache.
const KP_CAT_TAB = 'KARIGER CATEGORY';
const VD_COLS = ['r', 'k', 'card', 'buyer', 'style', 'color', 'size', 'product', 'date', 'line', 'op', 'opNo', 'rate', 'pcs', 'amt', 'cat'];
let _vdCache = null, _vdBusy = null;
const vdCat = v => /semi/i.test(v) ? 'Semi-Skilled' : (/skill/i.test(v) && !/un\s*-?\s*skill/i.test(v)) ? 'Skilled' : '';
const vdCard = name => { const m = /-\s*(\d+)\s*$/.exec(String(name || '')); return m ? m[1] : ''; };
const vdISO = v => {
  const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/.exec(String(v == null ? '' : v).trim());
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
};
async function vdLoad(force) {
  if (!force && _vdCache && Date.now() - _vdCache.at < 120000) return _vdCache;
  if (_vdBusy) return _vdBusy;
  _vdBusy = (async () => {
    const api = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    const get = async ranges => {
      for (let i = 0; ; i++) {
        try { return await api.spreadsheets.values.batchGet({ spreadsheetId: KP_SHEET_ID, ranges }); }
        catch (e) {
          if (!SHEETS_RETRY_CODES.has(e.code || e.status) || i >= 2) throw e;
          await new Promise(r => setTimeout(r, 400 * Math.pow(2, i) + Math.floor(Math.random() * 250)));
        }
      }
    };
    const main = `'${KP_TAB}'!A1:Z`, catR = `'${KP_CAT_TAB}'!A1:D`;
    let r, catTab = true;
    try { r = await get([main, catR]); }
    catch (e) {
      if (!/Unable to parse range/i.test(String(e.message))) throw e;
      catTab = false; r = await get([main]);           // category tab abhi bana nahi
    }
    const vr = r.data.valueRanges || [];
    const v = (vr[0] && vr[0].values) || [];
    // heading wali row (row 2) naam se dhoondo — column aage-peeche ho jaayein to bhi chale
    let hi = v.findIndex((row, i) => i < 6 && (row || []).some(c => kpNorm(c) === 'KARIGER NAME'));
    if (hi < 0) throw new Error(`"KARIGER NAME" heading not found in the ${KP_TAB} tab`);
    const H = (v[hi] || []).map(kpNorm), col = n => H.indexOf(n);
    const c = { k: col('KARIGER NAME'), buyer: col('BUYER NAME'), style: col('STYLE'), color: col('COLOR'), size: col('SIZE'),
      product: col('PRODUCT NAME'), date: col('ISSUE DATE'), line: col('LINE MAN'), op: col('OPERATION'), opNo: col('OPERATION NO'),
      rate: col('KARIGER RATE'), pcs: col('NO OF PCS'), amt: col('TOTAL AMOUNT'), card: col('CARD NO') };
    // category: naam se, aur naam me card no ho (AASHU-885) to card se bhi
    const byName = new Map(), byCard = new Map();
    let catCount = 0;
    if (catTab) {
      const cv = (vr[1] && vr[1].values) || [];
      const hdr = row => {
        const h = (row || []).map(x => String(x || '')), iC = h.findIndex(x => /categ/i.test(x));
        const iN = h.findIndex((x, j) => j !== iC && /kariger|karigar|name/i.test(x));
        return iC >= 0 && iN >= 0 ? { iC, iN, iCard: h.findIndex((x, j) => j !== iC && j !== iN && /card/i.test(x)) } : null;
      };
      const chi = cv.findIndex((row, i) => i < 6 && hdr(row));
      const { iN, iC, iCard } = chi >= 0 ? hdr(cv[chi]) : { iN: 0, iC: 1, iCard: -1 };   // heading na ho: A = naam, B = category
      for (const row of cv.slice(chi >= 0 ? chi + 1 : 0)) {
        const name = String((row || [])[iN] || '').trim(), cat = vdCat(String((row || [])[iC] || ''));
        if (!name || !cat) continue;
        catCount++;
        byName.set(kpNorm(name), cat);
        const cd = String((iCard >= 0 && row[iCard]) || vdCard(name)).trim();
        if (cd) byCard.set(cd, cat);
      }
    }
    const s = (row, i) => i < 0 ? '' : String((row || [])[i] == null ? '' : row[i]).trim();
    const rows = [];
    for (let n = hi + 1; n < v.length; n++) {
      const row = v[n], k = s(row, c.k);
      if (!k) continue;
      const date = vdISO(s(row, c.date)), pcs = kpNum(s(row, c.pcs)), rate = kpNum(s(row, c.rate));
      const amtTxt = s(row, c.amt), amt = amtTxt ? kpNum(amtTxt) : Math.round(pcs * rate * 100) / 100;
      if (!date || (!pcs && !amt)) continue;           // sirf "received" wali ya adhoori row
      const card = s(row, c.card) || vdCard(k);
      rows.push([n + 1, k, card, s(row, c.buyer), s(row, c.style), s(row, c.color), s(row, c.size), s(row, c.product), date,
        s(row, c.line), s(row, c.op), s(row, c.opNo), rate, pcs, amt, byName.get(kpNorm(k)) || (card && byCard.get(card)) || '']);
    }
    _vdCache = { at: Date.now(), cols: VD_COLS, rows, catTab, catCount, catTabName: KP_CAT_TAB,
      url: `https://docs.google.com/spreadsheets/d/${KP_SHEET_ID}/edit?gid=${KP_GID}#gid=${KP_GID}` };
    return _vdCache;
  })();
  try { return await _vdBusy; } finally { _vdBusy = null; }
}
// Voucher Dashboard sirf DEKHNE ke liye (Harsh, 19 Nov 2026) — inhe Google Sheet ka link nahi jaata,
// taaki dashboard se sheet khol kar kuch edit / delete na ho. (Dashboard khud kuch likhta nahi.)
const VD_VIEW_EMAILS = new Set([
  'deo@klmahajan.com',          // Mr. Deepak Pal
  'hrd@klmahajan.com',          // Mr. Dipanshu
  'rohit@klmahajan.com',        // Mr. Rohit
  'hr@klmahajan.com',           // Mr. Satyen Kumar
  'operations@klmahajan.com',   // Mr. Shubham
  'ttyagi@klmahajan.com',       // Mr. Tribhuvan Tyagi
  'accounthelp@klmahajan.com'   // Mr. Vipul
]);
async function isVdViewer(req) {
  try {
    const [u] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return VD_VIEW_EMAILS.has(String(u[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
app.get('/api/voucher-dash', requireAuth, async (req, res) => {
  let full = false;
  try {
    // saare admin + Owner Dashboard wale (Harsh, 14 Nov 2026) poora; VD_VIEW_EMAILS sirf dekhna (bina sheet link)
    full = req.session.role === 'admin' || (await isOwnerUser(req));
    if (!full && !(await isVdViewer(req))) return res.status(403).json({ error: 'Only admins can open the Voucher Dashboard' });
    const d = await vdLoad(req.query.force === '1');
    res.json(full ? d : { ...d, url: '' });
  } catch (err) {
    const busy = SHEETS_RETRY_CODES.has(err.code || err.status) || /quota/i.test(String(err.message));
    if (busy && _vdCache) return res.json({ ..._vdCache, stale: true, ...(full ? {} : { url: '' }) });   // purana data, upar "old data" likha aata hai
    console.error('Voucher dashboard FAILED:', err.message);
    res.status(busy ? 503 : 500).json({ error: busy
      ? 'Google Sheets is busy right now (too many reads this minute). Please wait a few seconds and click Refresh.'
      : err.message });
  }
});

// Payload -> sheet rows ({ HEADING: value }). Ek operation x ek issue date = ek row.
// Har issue date ke upar apna Kariger (Harsh, 17 Dec 2026): us date ki rows us kariger (aur uske card no) ke naam;
// date ka kariger khaali = upar wala Kariger Name (pehle jaisa). Har kariger ki rows ek saath — jaise alag-alag
// save kiya ho (pehle jis date column me wo aaya us kram me; andar wahi purana kram: operation, phir date).
function kpBuildRows(p, who, savedOn) {
  const h = p.head || {}, out = [];
  const totalRate = kpNum(p.totalRate);
  for (const op of (p.ops || [])) {
    if (!String(op.op || '').trim()) continue;
    const base = { 'KARIGER NAME': h.kariger || '', 'BUYER NAME': h.buyer || '', 'STYLE': h.style || '', 'COLOR': h.color || '',
      'SIZE': h.size || '', 'PRODUCT NAME': h.product || '', 'LINE MAN': h.lineman || '', 'OPERATION': op.op,
      'OPERATION NO': op.no, 'KARIGER RATE': op.rate === '' || op.rate == null ? '' : kpNum(op.rate), 'TOTAL RATE': totalRate || '',
      'RECEIVED QNTY': op.recv === '' || op.recv == null ? '' : kpNum(op.recv),
      'CARD NO': h.card || '', 'RATE APPROVED DATE': kpDMY(h.rateDate), 'ENTERED BY': who, 'SAVED ON': savedOn };
    const cells = (op.cells || []).map((c, j) => ({ c: c || {}, j })).filter(x => String(x.c.pcs || '').trim());
    if (!cells.length) {
      if (base['RECEIVED QNTY'] !== '') out.push({ j: Infinity, row: { ...base, 'ISSUE DATE': '', 'NO OF PCS': '', 'TOTAL AMOUNT': '' } });
      continue;
    }
    cells.forEach(({ c, j }, i) => {
      const pcs = kpNum(c.pcs), amt = pcs && base['KARIGER RATE'] !== '' ? Math.round(pcs * kpNum(op.rate) * 100) / 100 : '';   // AMOUNT = PCS x RATE (auto)
      const own = String(c.kariger || '').trim();
      out.push({ j, row: { ...base, 'KARIGER NAME': own || base['KARIGER NAME'], 'CARD NO': own ? String(c.card || '').trim() : base['CARD NO'],
        'ISSUE DATE': kpDMY(c.date), 'NO OF PCS': String(c.pcs || '').trim() ? pcs : '', 'TOTAL AMOUNT': amt,
        'RECEIVED QNTY': i === 0 ? base['RECEIVED QNTY'] : '' } });   // received sirf pehli row par — jod na double ho
    });
  }
  const key = r => r['KARIGER NAME'] + '|' + r['CARD NO'], first = new Map();
  out.forEach(x => { const k = key(x.row); if (!first.has(k) || x.j < first.get(k)) first.set(k, x.j); });
  return out.map((x, i) => ({ ...x, i, f: first.get(key(x.row)) }))
    .sort((a, b) => (a.f === b.f ? 0 : a.f < b.f ? -1 : 1) || a.i - b.i).map(x => x.row);
}

// ── Qty check — "OPREATION CHECK SHEET" tab (Harsh, 11 Dec 2026; pehle "system check" tab + FINAL ISSUE balance) ──
// App se voucher bhejne se PEHLE, har operation: ACTUAL ISSUE QTY − (SUM) NO OF PCS (jo ALL LINE DATA ENTRY me pehle
// bhare, sab dates) se zyada pcs nahi — jaise issue 300, pehle 277 = ab 23 tak chalega, 24 par error aur sheet me KUCH
// NAHI jaata. ACTUAL ISSUE QTY = OPREATION CHECK SHEET ka khaana (us Buyer + Style + Product Name + Line Man ka; sheet
// ka formula FINAL ISSUE tab se laata hai). Operation ki row tab me abhi na ho (pehli entry) to usi style ki ACTUAL ISSUE
// QTY; style ki koi row hi na ho to wahi jo us khaane ka formula karta hai — FINAL ISSUE tab ke is mahine wale (CURRENT
// MONTH) ACTUAL ISSUE QTY ka jod. Khaali / 0 = check nahi (success message me "Qty not checked"). Naam me space / & / .
// / chhote-bade akshar ka farak nahi. FINAL ISSUE ka received-qty BALANCE check hata diya (11 Dec 2026) — wo per-operation
// sahi entry (300 − 277 = 23) ko bhi rok deta tha.
const KP_CHK_TAB = 'OPREATION CHECK SHEET';
const KP_FIN_TAB = 'FINAL ISSUE & RECEIVED DEMO';
const kpKey = s => kpNorm(s).replace(/[^A-Z0-9]/g, '');
const KP_CHK_F = ['buyer', 'style', 'product', 'line'];
// Operation ka milaan OPERATION NO se (Harsh, 23 Dec 2026). Pehle naam se hota tha aur kpKey Hindi akshar hata deta tha —
// "U फोम + नीटलोन पैडिंग करना" (20) aur "बैक U फोम चिपकाना" (4) dono "U" ban jaate the, isliye 20 ki entry par 4 ka
// error aata tha; poore Hindi naam wale operation ("पाम बनाना") khaali ban kar check hi nahi hote the. Ab: dono taraf
// OPERATION NO ho to wahi milta hai; kisi ek me na ho tabhi naam se (Hindi akshar + matra rakh kar, space/chinh hata kar).
const kpOpNo = v => { const t = String(v == null ? '' : v).trim(); if (!t) return ''; const n = parseFloat(t.replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? String(n) : kpKey(t); };
const kpOpName = s => kpNorm(s).normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const kpSameOp = (a, b) => (a.no && b.no) ? a.no === b.no : (a.nk !== '' && a.nk === b.nk);
async function kpQtyCheck(api, sid, props, rows) {
  const none = { checked: 0, over: [], unmatched: [] };
  const chkP = props.find(p => kpNorm(p.title) === KP_CHK_TAB) || props.find(p => /^OP(E|RE)RATIONCHECK/.test(kpKey(p.title)));
  const dataP = props.find(p => kpNorm(p.title) === kpNorm(KP_TAB));
  const finP = props.find(p => kpNorm(p.title) === KP_FIN_TAB) || props.find(p => kpNorm(p.title).startsWith('FINAL ISSUE'));
  if (!chkP || !dataP) return none;
  // ek hi read me teeno tab (ALL LINE DATA ENTRY, OPREATION CHECK SHEET, FINAL ISSUE) — Sheets reads kam
  const want = [dataP, chkP, finP];
  const r = await api.spreadsheets.values.batchGet({ spreadsheetId: sid,
    ranges: want.filter(Boolean).map(p => `'${p.title}'!A1:AZ`), valueRenderOption: 'UNFORMATTED_VALUE' });
  const vr = r.data.valueRanges || []; let at = 0;
  const [dv, cv, fv] = want.map(p => p ? (((vr[at++] || {}).values) || []) : []);
  const s = (row, i) => i < 0 ? '' : String((row || [])[i] == null ? '' : row[i]).trim();
  const head = (v, must) => v.findIndex((row, i) => i < 10 && (row || []).some(c => kpNorm(c) === must));
  const ch = head(cv, 'ACTUAL ISSUE QTY'), dh = head(dv, 'KARIGER NAME');
  if (ch < 0 || dh < 0) return none;
  const CH = cv[ch].map(kpNorm), DH = dv[dh].map(kpNorm);
  const ci = (...n) => CH.findIndex(h => n.includes(h)), di = (...n) => DH.findIndex(h => n.includes(h));
  const C = { pi: CH.findIndex(h => /^PI\W*NO/.test(h)), issue: ci('ACTUAL ISSUE QTY'), buyer: ci('BUYER', 'BUYER NAME'), style: ci('STYLE'),
    product: ci('PRODUCT NAME', 'PRODUCT'), line: ci('LINE MAN', 'LINEMAN'), op: ci('OPERATION'), opNo: ci('OPERATION NO', 'OP NO') };
  const skey = g => KP_CHK_F.map(f => kpKey(g(f))).join('|');
  const full = g => KP_CHK_F.every(f => g(f) !== '');          // sheet ka formula bhi chaaron bhare hon tabhi qty deta hai
  // tab ki rows: style -> { ACTUAL ISSUE QTY, PI# NO, har operation ki row }
  const sty = new Map();
  cv.slice(ch + 1).forEach((row, i) => {
    const g = k => s(row, C[k]); if (!full(g)) return;
    const k = skey(g), q = kpNum(g('issue')), n = ch + 2 + i;
    const x = sty.get(k) || { issue: 0, pi: '', row: n, ops: [] };
    if (!x.issue && q > 0) { x.issue = q; x.row = n; }
    if (!x.pi && g('pi')) x.pi = g('pi');
    const o = { no: kpOpNo(g('opNo')), nk: kpOpName(g('op')), issue: q > 0 ? q : 0, pi: g('pi'), row: n, op: g('op'), opNo: g('opNo') };
    if ((o.no || o.nk) && !x.ops.some(p => kpSameOp(p, o))) x.ops.push(o);
    sty.set(k, x);
  });
  // style ki row hi na ho: OPREATION CHECK SHEET ke ACTUAL ISSUE QTY formula jaisa — FINAL ISSUE ke is mahine wale
  // ACTUAL ISSUE QTY ka jod (Buyer + Style + Product Name + Line Man)
  const fin = new Map();
  const fh = head(fv, 'ACTUAL ISSUE QTY');
  if (fh >= 0) {
    const H = fv[fh].map(kpNorm), hi = (...n) => H.findIndex(h => n.includes(h));
    let cur = -1;
    for (let rr = 0; rr < fh && cur < 0; rr++) (fv[rr] || []).forEach((c, jj) => { if (cur < 0 && /CURRENT MONTH/.test(kpNorm(c))) cur = jj; });
    const iq = cur >= 0 ? H.findIndex((h, ii) => ii >= cur && h === 'ACTUAL ISSUE QTY') : H.lastIndexOf('ACTUAL ISSUE QTY');
    const F = { buyer: hi('BUYER NAME', 'BUYER'), style: hi('STYLE'), product: hi('PRODUCT NAME', 'PRODUCT'), line: hi('LINE MAN', 'LINEMAN') };
    if (iq >= 0) fv.slice(fh + 1).forEach(row => { const g = k => s(row, F[k]), q = kpNum(s(row, iq)); if (q && full(g)) fin.set(skey(g), (fin.get(skey(g)) || 0) + q); });
  }
  const D = { buyer: di('BUYER NAME', 'BUYER'), style: di('STYLE'), product: di('PRODUCT NAME'), line: di('LINE MAN'), op: di('OPERATION'), opNo: di('OPERATION NO'), pcs: di('NO OF PCS') };
  const rec = g => ({ k: skey(g), full: full(g), no: kpOpNo(g('opNo')), nk: kpOpName(g('op')), name: g('op'), opNo: g('opNo'), pcs: kpNum(g('pcs')),
    buyer: g('buyer'), style: g('style'), product: g('product'), line: g('line') });
  const before = dv.slice(dh + 1).map(row => rec(k => s(row, D[k]))).filter(d => (d.no || d.nk) && d.pcs);
  const NK = { buyer: 'BUYER NAME', style: 'STYLE', product: 'PRODUCT NAME', line: 'LINE MAN', op: 'OPERATION', opNo: 'OPERATION NO', pcs: 'NO OF PCS' };
  const now = rows.map(x => rec(k => String(x[NK[k]] == null ? '' : x[NK[k]]).trim())).filter(d => (d.no || d.nk) && d.pcs);
  // ek entry me ek operation kai dates par = jod kar (OPERATION NO se; na ho to naam se)
  const groups = new Map();
  now.forEach(d => { const id = d.k + '#' + (d.no ? 'N' + d.no : 'T' + d.nk), g = groups.get(id); if (g) g.pcs += d.pcs; else groups.set(id, { ...d }); });
  const over = [], unmatched = new Set(); let checked = 0;
  for (const d of groups.values()) {
    const st = sty.get(d.k), o = st && st.ops.find(p => kpSameOp(p, d));
    const issue = (o && o.issue) || (st && st.issue) || (d.full && fin.get(d.k)) || 0;
    if (!(issue > 0)) { unmatched.add(d.style || d.name); continue; }
    checked++;
    const done = before.reduce((a, b) => a + (b.k === d.k && kpSameOp(b, d) ? b.pcs : 0), 0), total = done + d.pcs;
    if (total > issue + 1e-9) over.push({ row: o ? o.row : st ? st.row : 0, pi: (o && o.pi) || (st && st.pi) || '', issue, buyer: d.buyer, style: d.style,
      product: d.product, line: d.line, op: (o && o.op) || d.name, opNo: (o && o.opNo) || d.opNo, already: done, now: d.pcs, total, check: issue - total });
  }
  return { checked, over, unmatched: [...unmatched] };
}

// Sheet me likho. api = Google Sheets client (alag parameter taaki bina internet ke bhi test ho sake)
async function kpWrite(api, rows, sheetId) {
  const sid = sheetId || KP_SHEET_ID;
  let meta;
  try { meta = await api.spreadsheets.get({ spreadsheetId: sid, fields: 'sheets.properties' }); }
  catch (e) {
    if (/not supported for this document|Office file/i.test(String(e.message)))
      throw new Error('This file is an Excel (.xlsx) upload, not a native Google Sheet, so it cannot be written to. Open it → File → "Save as Google Sheets", share the new sheet with harsh-286@klmtaskmanager.iam.gserviceaccount.com as Editor, and give the new link.');
    if (/permission|403|404|not found/i.test(String(e.message)))
      throw new Error('No access to the sheet — share it with harsh-286@klmtaskmanager.iam.gserviceaccount.com as Editor.');
    throw e;
  }
  const tabProp = (meta.data.sheets || []).map(s => s.properties).find(p => kpNorm(p.title) === kpNorm(KP_TAB));
  if (!tabProp) throw new Error(`Tab "${KP_TAB}" not found in the sheet. Tabs: ${(meta.data.sheets || []).map(s => '"' + s.properties.title + '"').join(', ')}`);
  const tab = tabProp.title;
  // Pehle qty check (OPREATION CHECK SHEET tab) — zyada ho to yahin ruk jaao, sheet me kuch nahi likha jaata
  const qc = await kpQtyCheck(api, sid, (meta.data.sheets || []).map(s => s.properties), rows);
  if (qc.over.length) {
    const e = new Error(`NO OF PCS is more than the ACTUAL ISSUE QTY (OPREATION CHECK SHEET tab) for ${qc.over.length} operation(s) — nothing was sent`);
    e.qtyOver = qc.over; throw e;
  }
  const top = (await api.spreadsheets.values.get({ spreadsheetId: sid, range: `'${tab}'!A1:AZ8` })).data.values || [];
  let hr = top.findIndex(r => (r || []).some(c => kpNorm(c) === 'KARIGER NAME'));
  if (hr < 0) throw new Error('Heading row (KARIGER NAME …) not found in the first 8 rows of the tab.');
  const hdr = (top[hr] || []).map(kpNorm);
  const colOf = {}; hdr.forEach((c, i) => { if (c && colOf[c] === undefined) colOf[c] = i; });
  // Jo heading sheet me nahi hai — aage jod do (format bhi O jaisa)
  const need = [...KP_COLS, ...KP_EXTRA].filter(c => colOf[c] === undefined);
  let width = Math.max(hdr.length, ...Object.values(colOf).map(i => i + 1), 0);
  const colLetter = i => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  if (need.length) {
    const startCol = width;
    await api.spreadsheets.values.update({ spreadsheetId: sid, range: `'${tab}'!${colLetter(startCol)}${hr + 1}`, valueInputOption: 'RAW',
      requestBody: { values: [need] } });
    need.forEach((c, i) => { colOf[c] = startCol + i; });
    width = startCol + need.length;
    try {   // heading ka rang/font pichhle heading jaisa
      await api.spreadsheets.batchUpdate({ spreadsheetId: sid, requestBody: { requests: [{ copyPaste: {
        source: { sheetId: tabProp.sheetId, startRowIndex: hr, endRowIndex: hr + 1, startColumnIndex: startCol - 1, endColumnIndex: startCol },
        destination: { sheetId: tabProp.sheetId, startRowIndex: hr, endRowIndex: hr + 1, startColumnIndex: startCol, endColumnIndex: startCol + need.length },
        pasteType: 'PASTE_FORMAT' } }] } });
    } catch (e) { /* sirf rang — na ho to koi baat nahi */ }
  }
  // Harsh (30 Oct 2026): .xlsx wale raaste jaisa hi — sirf apne columns (null = cell ko chhoona hi
  // nahi, jaise O ka formula), values jaisi hain waisi (RAW: date/card text hi rehte hain, number
  // number), aur AAKHRI bhari row ke theek neeche (beech ki kisi khaali row me nahi, bhari row kabhi nahi).
  const values = rows.map(r => { const line = new Array(width).fill(null); for (const [k, v] of Object.entries(r)) if (colOf[k] !== undefined) line[colOf[k]] = v; return line; });
  const lastL = colLetter(width - 1);
  // Formula wale khaane (jaise RECEIVED QTY =M3/N3, jo khaali row me #DIV/0! dikhata hai) row ko bhari nahi banate —
  // warna nayi entry upar ki khaali rows chhod kar aakhri formula row ke neeche chali jaati thi (10 Dec 2026)
  const body = (await api.spreadsheets.values.get({ spreadsheetId: sid, range: `'${tab}'!A${hr + 2}:${lastL}`, valueRenderOption: 'FORMULA' })).data.values || [];
  let lastFilled = hr + 1;                          // heading row (1-based)
  body.forEach((r, i) => { if ((r || []).some(c => { const t = String(c == null ? '' : c).trim(); return t !== '' && !t.startsWith('='); })) lastFilled = hr + 2 + i; });
  const first = lastFilled + 1, last = first + values.length - 1;
  const rowCount = (tabProp.gridProperties || {}).rowCount || 0;
  if (last > rowCount) await api.spreadsheets.batchUpdate({ spreadsheetId: sid, requestBody: { requests: [
    { appendDimension: { sheetId: tabProp.sheetId, dimension: 'ROWS', length: last - rowCount } }] } });
  const range = `'${tab}'!A${first}:${lastL}${last}`;
  await api.spreadsheets.values.update({ spreadsheetId: sid, range, valueInputOption: 'RAW', requestBody: { values } });
  return { added: rows.length, newColumns: need, updatedRange: range, qtyChecked: qc.checked, qtyUnmatched: qc.unmatched };
}

// ── KARIGER PAYMENT VOUCHER .xlsx file me seedha likhna (Harsh, 21 Oct 2026) ──
// File Google Drive par Excel (.xlsx) hai — Google Sheets API usme likh hi nahi sakti. Isliye Drive se
// file laate hain, uske andar (zip) sirf "ALL LINE DATA ENTRY" tab ki XML me khaali rows bharte hain
// (cell ka style wahi rehta hai), baaki saari file — doosre tabs, formatting — byte-for-byte waisi hi,
// aur wahi file (wahi link) Drive par update karte hain. Drive purani version bhi rakhta hai.
const KP_CRC_T = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const kpCrc32 = buf => { let c = -1; for (let i = 0; i < buf.length; i++) c = KP_CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function kpUnzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('The voucher file is not a valid .xlsx');
  const n = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16), out = [];
  let p = cdOff;
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The voucher file is not a valid .xlsx');
    const e = { verMade: buf.readUInt16LE(p + 4), verNeed: buf.readUInt16LE(p + 6), flags: buf.readUInt16LE(p + 8) & ~0x0008,
      method: buf.readUInt16LE(p + 10), time: buf.readUInt16LE(p + 12), date: buf.readUInt16LE(p + 14), crc: buf.readUInt32LE(p + 16),
      csize: buf.readUInt32LE(p + 20), usize: buf.readUInt32LE(p + 24), extAttr: buf.readUInt32LE(p + 38) };
    const fnl = buf.readUInt16LE(p + 28), exl = buf.readUInt16LE(p + 30), cml = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    e.nameBuf = buf.slice(p + 46, p + 46 + fnl); e.name = e.nameBuf.toString('utf8');
    const ds = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    e.raw = buf.slice(ds, ds + e.csize);
    out.push(e); p += 46 + fnl + exl + cml;
  }
  return out;
}
const kpEntryText = e => (e.method === 8 ? require('zlib').inflateRawSync(e.raw) : e.raw).toString('utf8');
function kpSetEntryText(e, text) {
  const data = Buffer.from(text, 'utf8');
  e.raw = require('zlib').deflateRawSync(data, { level: 6 }); e.method = 8; e.crc = kpCrc32(data); e.csize = e.raw.length; e.usize = data.length;
}
function kpZip(ents) {
  const parts = [], cds = []; let off = 0;
  for (const e of ents) {
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(e.verNeed, 4); lh.writeUInt16LE(e.flags, 6); lh.writeUInt16LE(e.method, 8);
    lh.writeUInt16LE(e.time, 10); lh.writeUInt16LE(e.date, 12); lh.writeUInt32LE(e.crc, 14); lh.writeUInt32LE(e.csize, 18);
    lh.writeUInt32LE(e.usize, 22); lh.writeUInt16LE(e.nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, e.nameBuf, e.raw);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(e.verMade, 4); cd.writeUInt16LE(e.verNeed, 6); cd.writeUInt16LE(e.flags, 8);
    cd.writeUInt16LE(e.method, 10); cd.writeUInt16LE(e.time, 12); cd.writeUInt16LE(e.date, 14); cd.writeUInt32LE(e.crc, 16);
    cd.writeUInt32LE(e.csize, 20); cd.writeUInt32LE(e.usize, 24); cd.writeUInt16LE(e.nameBuf.length, 28);
    cd.writeUInt32LE(e.extAttr, 38); cd.writeUInt32LE(off, 42);
    cds.push(cd, e.nameBuf);
    off += 30 + e.nameBuf.length + e.raw.length;
  }
  const cdBuf = Buffer.concat(cds), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(ents.length, 8); end.writeUInt16LE(ents.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
const kpXmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const kpXmlUnesc = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const kpColL = i => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const kpColI = l => { let n = 0; for (const ch of l) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

// xlsx buffer + rows -> naya xlsx buffer (sirf ALL LINE DATA ENTRY tab badalta hai)
function kpXlsxAppend(buf, rows) {
  const ents = kpUnzip(buf), get = n => ents.find(e => e.name === n);
  const wb = kpEntryText(get('xl/workbook.xml'));
  const sh = (wb.match(/<sheet [^>]*>/g) || []).find(t => kpNorm(kpXmlUnesc((t.match(/name="([^"]*)"/) || [])[1] || '')) === kpNorm(KP_TAB));
  if (!sh) throw new Error(`Tab "${KP_TAB}" not found in the voucher file`);
  const rid = (sh.match(/r:id="([^"]+)"/) || [])[1];
  const rels = kpEntryText(get('xl/_rels/workbook.xml.rels'));
  const rel = (rels.match(/<Relationship [^>]*>/g) || []).find(t => t.includes(`Id="${rid}"`));
  let target = (rel.match(/Target="([^"]+)"/) || [])[1].replace(/^\/?xl\//, '').replace(/^\//, '');
  const sheetEnt = get('xl/' + target);
  if (!sheetEnt) throw new Error('Tab file not found inside the voucher .xlsx');
  // shared strings — heading padhne ke liye
  const ssEnt = get('xl/sharedStrings.xml');
  const ss = ssEnt ? (kpEntryText(ssEnt).match(/<si>[\s\S]*?<\/si>/g) || []).map(si => kpXmlUnesc((si.match(/<t[^>]*>[\s\S]*?<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join(''))) : [];
  let xml = kpEntryText(sheetEnt);
  const sdS = xml.indexOf('<sheetData'), sdE = xml.indexOf('</sheetData>');
  if (sdS < 0 || sdE < 0) throw new Error('Unexpected tab format in the voucher .xlsx');
  const sdOpenEnd = xml.indexOf('>', sdS) + 1;
  const rowRe = /<row\b[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g;
  const rowsXml = xml.slice(sdOpenEnd, sdE).match(rowRe) || [];
  const rowNo = r => parseInt((r.match(/<row\b[^>]*?\br="(\d+)"/) || [])[1], 10);
  const cellsOf = r => (r.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []);
  const cellRef = c => (c.match(/\br="([A-Z]+)(\d+)"/) || []);
  const cellVal = c => {
    if (/t="s"/.test(c)) { const v = (c.match(/<v>([^<]*)<\/v>/) || [])[1]; return v === undefined ? '' : (ss[+v] || ''); }
    const is = c.match(/<is>([\s\S]*?)<\/is>/); if (is) return kpXmlUnesc(is[1].replace(/<[^>]+>/g, ''));
    const v = c.match(/<v>([^<]*)<\/v>/); return v ? kpXmlUnesc(v[1]) : '';
  };
  const hasValue = r => cellsOf(r).some(c => /<v>|<is>|<f[ >]/.test(c));
  // heading row
  const hIdx = rowsXml.findIndex(r => cellsOf(r).some(c => kpNorm(cellVal(c)) === 'KARIGER NAME'));
  if (hIdx < 0) throw new Error('Heading row (KARIGER NAME …) not found in the tab');
  const hRow = rowsXml[hIdx], hNo = rowNo(hRow);
  const colOf = {}; let lastHdr = -1; const hs = {};
  for (const c of cellsOf(hRow)) {
    const [, L] = cellRef(c); const v = kpNorm(cellVal(c));
    if (v) { if (colOf[v] === undefined) colOf[v] = kpColI(L); lastHdr = Math.max(lastHdr, kpColI(L)); const st = (c.match(/\bs="(\d+)"/) || [])[1]; if (st) hs[st] = (hs[st] || 0) + 1; }
  }
  // naye heading ka style = baaki headings me sabse zyada wala (yellow heading)
  const hdrStyle = Object.keys(hs).sort((x, y) => hs[y] - hs[x])[0] || '';
  const need = [...KP_COLS, ...KP_EXTRA].filter(c => colOf[c] === undefined);
  const setCells = (rowXml, rNo, vals, styleFallback, forceStyle) => {   // vals: { colIndex: value }
    const cells = cellsOf(rowXml), byCol = {};
    cells.forEach(c => { byCol[kpColI(cellRef(c)[1])] = c; });
    for (const [ci, v] of Object.entries(vals)) {
      const old = byCol[ci], s = forceStyle || (old ? (old.match(/\bs="(\d+)"/) || [])[1] : styleFallback), ref = kpColL(+ci) + rNo, sa = s ? ` s="${s}"` : '';
      if (v === '' || v === null || v === undefined) { byCol[ci] = `<c r="${ref}"${sa}/>`; continue; }
      byCol[ci] = typeof v === 'number' && isFinite(v) ? `<c r="${ref}"${sa}><v>${v}</v></c>`
        : `<c r="${ref}"${sa} t="inlineStr"><is><t xml:space="preserve">${kpXmlEsc(v)}</t></is></c>`;
    }
    const open = (rowXml.match(/^<row\b[^>]*?(?=\/?>)/) || [`<row r="${rNo}"`])[0];
    const body = Object.keys(byCol).map(Number).sort((a, b) => a - b).map(k => byCol[k]).join('');
    return `${open}>${body}</row>`;
  };
  let newRows = rowsXml.slice();
  if (need.length) {
    const hv = {}; need.forEach((c, i) => { colOf[c] = lastHdr + 1 + i; hv[colOf[c]] = c; });
    newRows[hIdx] = setCells(hRow, hNo, hv, hdrStyle, hdrStyle);
  }
  // pehli khaali row (heading ke baad, aakhri bhari row ke neeche)
  let lastFilled = hNo;
  for (const r of rowsXml) { const n = rowNo(r); if (n > hNo && hasValue(r)) lastFilled = Math.max(lastFilled, n); }
  const byNo = new Map(newRows.map((r, i) => [rowNo(r), i]));
  const dataStyle = (() => { const r = rowsXml.find(x => rowNo(x) === hNo + 1); const c = r && cellsOf(r)[0]; return c ? ((c.match(/\bs="(\d+)"/) || [])[1] || '') : ''; })();
  const added = [];
  rows.forEach((row, i) => {
    const n = lastFilled + 1 + i, vals = {};
    for (const [k, v] of Object.entries(row)) if (colOf[k] !== undefined) vals[colOf[k]] = v;
    if (byNo.has(n)) newRows[byNo.get(n)] = setCells(newRows[byNo.get(n)], n, vals, dataStyle);
    else { newRows.push(setCells(`<row r="${n}"`, n, vals, dataStyle)); byNo.set(n, newRows.length - 1); }
    added.push(n);
  });
  newRows.sort((a, b) => rowNo(a) - rowNo(b));
  xml = xml.slice(0, sdOpenEnd) + newRows.join('') + xml.slice(sdE);
  // dimension (ho to) aage badhao
  xml = xml.replace(/<dimension ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\/>/, (m, a, b, c, d) =>
    `<dimension ref="${a}${b}:${kpColI(c) >= lastHdr + need.length ? c : kpColL(lastHdr + need.length)}${Math.max(+d, added[added.length - 1] || 0)}"/>`);
  kpSetEntryText(sheetEnt, xml);
  return { buf: kpZip(ents), newColumns: need, firstRow: added[0], lastRow: added[added.length - 1] };
}
let _kpLock = Promise.resolve();
async function kpWriteXlsx(rows, fileId) {
  const fid = fileId || KP_SHEET_ID;
  const run = async () => {
    const { google } = require('googleapis');
    const creds = process.env.GOOGLE_CREDENTIALS ? JSON.parse(process.env.GOOGLE_CREDENTIALS) : require('./credentials.json');
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/drive'] });
    const drive = google.drive({ version: 'v3', auth });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const m1 = await drive.files.get({ fileId: fid, fields: 'modifiedTime,capabilities(canEdit)', supportsAllDrives: true });
      if (!m1.data.capabilities || !m1.data.capabilities.canEdit) throw new Error('No edit access to the voucher file — share it with harsh-286@klmtaskmanager.iam.gserviceaccount.com as Editor.');
      const dl = await drive.files.get({ fileId: fid, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
      const out = kpXlsxAppend(Buffer.from(dl.data), rows);
      // Beech me kisi ne file badli? to dobara (unka kaam na mite)
      const m2 = await drive.files.get({ fileId: fid, fields: 'modifiedTime', supportsAllDrives: true });
      if (m2.data.modifiedTime !== m1.data.modifiedTime) { if (attempt === 3) throw new Error('The voucher file is being edited right now — try again in a minute.'); continue; }
      const { Readable } = require('stream');
      await drive.files.update({ fileId: fid, supportsAllDrives: true,
        media: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: Readable.from(out.buf) } });
      return { added: rows.length, newColumns: out.newColumns, updatedRange: `'${KP_TAB}'!A${out.firstRow}:${out.lastRow}` };
    }
  };
  const p = _kpLock.then(run, run); _kpLock = p.catch(() => {});   // ek waqt me ek hi likhai
  return p;
}
async function kpFileMime(fileId) {
  const { google } = require('googleapis');
  const creds = process.env.GOOGLE_CREDENTIALS ? JSON.parse(process.env.GOOGLE_CREDENTIALS) : require('./credentials.json');
  const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'] });
  const r = await google.drive({ version: 'v3', auth }).files.get({ fileId: fileId || KP_SHEET_ID, fields: 'mimeType', supportsAllDrives: true });
  return r.data.mimeType;
}

// ══════════════════════════════════════════════════════
// OWNER PRESENTATION — Drive ki PDF app ke raaste (Harsh, 26 Oct 2026)
// App khud PDF dikhati hai (har page poori chaudai me, Drive viewer ke kaale
// kinare nahi), isliye file yahan se jaati hai. Sirf in file ki ijazat —
// server koi khula Drive proxy nahi banta. Range (1 MB ke tukde) hi deta hai:
// Vercel ki 4.5 MB response hadd kabhi nahi lagti aur browser saare tukde ek
// saath mangwa leta hai. Nayi file jodni ho to yahan bhi aur app.html ki
// OWNER_DECKS list me bhi id daalo.
// ══════════════════════════════════════════════════════
const OWNER_DECK_IDS = ['1JUAFbzWi96JEszZCHX23YS2UN7710LLh', '1yrW0aN2g3pzdYHmhBpzet22vud_Des27', '1kDCS-9LGUf1yLnBFA8YRMyCGi-zaILkg',
  // KLM Export ki 9 aur (Harsh, 28 Oct 2026)
  '1JBe8ngVUkQnLQygBa1mB27UarJBVMNpr', '1cj7V6dUM3PlYZCCA34hzRCPlDZJsRxxC', '1pB1AV46f8BqdZZ9wRAwuzfh9br3kZgRZ', '1ArxmxZ8EUkJfeg4diiKQ-vBA1r9FID8B', '1zGxfUTqKHhhU8emFiSBWzc0Gtg7SSW82', '1q4_V-gJazWb1cHCwZmGswRvljtCSjrQf', '1UB2-LzdY2cWKYWvcA9rCnC5cn12_hDfu', '1Te2zYWoUPo1TAViDZreezsfi_yu2pV1Z', '1EIIbLpR4731bOAg8kpJKplKEGHGOg2Tp'];
const DECK_CHUNK = 1048576;
let _deckAuth = null;
async function deckToken() {
  if (!_deckAuth) {
    const { google } = require('googleapis');
    const creds = process.env.GOOGLE_CREDENTIALS ? JSON.parse(process.env.GOOGLE_CREDENTIALS) : require('./credentials.json');
    _deckAuth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/drive.readonly'] });
  }
  return _deckAuth.getAccessToken();
}
// size + modifiedTime — browser isi se tay karta hai ki save ki hui copy abhi bhi taaza hai
app.get('/api/owner-deck/:id/meta', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!OWNER_DECK_IDS.includes(id)) return res.status(404).json({ error: 'File not found' });
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=name,size,modifiedTime&supportsAllDrives=true`,
      { headers: { Authorization: 'Bearer ' + await deckToken() } });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'Drive did not answer' });
    res.json({ name: j.name, size: +j.size || 0, modifiedTime: j.modifiedTime || '' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/owner-deck/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!OWNER_DECK_IDS.includes(id)) return res.status(404).json({ error: 'File not found' });
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
    const a = m ? +m[1] : 0;
    let b = m && m[2] !== '' ? +m[2] : a + DECK_CHUNK - 1;
    if (b - a + 1 > 2 * DECK_CHUNK) b = a + 2 * DECK_CHUNK - 1;     // ek jawab me 2 MB se zyada nahi
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`,
      { headers: { Authorization: 'Bearer ' + await deckToken(), Range: `bytes=${a}-${b}` } });
    if (!r.ok) return res.status(r.status === 416 ? 416 : 502).json({ error: 'Drive download failed (' + r.status + ')' });
    const buf = Buffer.from(await r.arrayBuffer());
    res.status(r.status);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Accept-Ranges', 'bytes');
    if (r.headers.get('content-range')) res.setHeader('Content-Range', r.headers.get('content-range'));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.end(buf);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Voucher Data Entry Form: Kariger / Product Name / Line Man list me naya jodo / hatao ──
// (Kariger: Harsh 19 Nov 2026 · Product Name + Line Man: 20 Nov 2026)
// Asli list (kariger: KARIGER NAME LIST.pdf ke 113 naam; product / line man) app.html me hai; yahan sirf badlav.
// base = naam asli list ka hai ya nahi (browser batata hai). Naya naam hatao to uski entry hi mit jaati hai;
// asli naam hatao to 'remove' entry, wapas jodo to wo mit jaati hai. Sheet ka purana data waisa hi rehta hai.
// list_type: khaali / null = kariger (19 Nov ki rows), 'product', 'lineman'. Milaan JS me (SQL me null ka jhanjhat nahi).
const KL_TYPES = ['kariger', 'product', 'lineman'];
const klType = v => KL_TYPES.includes(String(v || '').trim()) ? String(v).trim() : 'kariger';
const klRowType = r => (r.list_type === 'product' || r.list_type === 'lineman') ? r.list_type : 'kariger';
const KL_WHAT = { kariger: 'kariger', product: 'product', lineman: 'line man' };
app.get('/api/ratelist/karigers', requireAuth, requireRateListEdit, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id, label, kar_name, card_no, kind, list_type FROM kariger_list');
    const pack = t => {
      const rs = rows.filter(r => klRowType(r) === t);
      return { added: rs.filter(r => r.kind === 'add').map(r => ({ label: r.label, name: r.kar_name || '', card: r.card_no || '' })),
        removed: [...new Set(rs.filter(r => r.kind === 'remove').map(r => r.label))] };
    };
    res.json({ ...pack('kariger'), product: pack('product'), lineman: pack('lineman') });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/ratelist/karigers', requireAuth, requireKarListEdit, async (req, res) => {
  try {
    const type = klType(req.body.type);
    const name = String(req.body.name || '').trim().replace(/\s+/g, ' ').toUpperCase();
    const card = type === 'kariger' ? String(req.body.card || '').trim() : '';
    if (!name) return res.status(400).json({ error: `Enter the ${KL_WHAT[type]} name` });
    if (card && !/^\d{1,6}$/.test(card)) return res.status(400).json({ error: 'Card No should be a number' });
    const label = card ? `${name}-${card}` : name;
    const [rows] = await db.query('SELECT id, label, kind, list_type FROM kariger_list');
    const mine = rows.filter(r => klRowType(r) === type && r.label === label);
    for (const r of mine.filter(r => r.kind === 'remove')) await db.query('DELETE FROM kariger_list WHERE id=?', [r.id]);
    if (!req.body.base && !mine.some(r => r.kind === 'add'))
      await db.query('INSERT INTO kariger_list (label, kar_name, card_no, kind, list_type, created_by) VALUES (?,?,?,?,?,?)',
        [label, name, card, 'add', type === 'kariger' ? '' : type, req.session.userId]);
    res.json({ success: true, label });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/ratelist/karigers/remove', requireAuth, requireKarListEdit, async (req, res) => {
  try {
    const type = klType(req.body.type);
    const label = String(req.body.label || '').trim();
    if (!label) return res.status(400).json({ error: `Select the ${KL_WHAT[type]} to remove` });
    const [rows] = await db.query('SELECT id, label, kind, list_type FROM kariger_list');
    const mine = rows.filter(r => klRowType(r) === type && r.label === label);
    for (const r of mine.filter(r => r.kind === 'add')) await db.query('DELETE FROM kariger_list WHERE id=?', [r.id]);
    if (req.body.base && !mine.some(r => r.kind === 'remove'))
      await db.query('INSERT INTO kariger_list (label, kar_name, card_no, kind, list_type, created_by) VALUES (?,?,?,?,?,?)',
        [label, '', '', 'remove', type === 'kariger' ? '' : type, req.session.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/ratelist/gsheet', requireAuth, requireRateListEdit, async (req, res) => {
  try {
    const p = req.body || {};
    // Kariger: upar wala, ya har date ke upar apna (17 Dec 2026) — dono me se kuch to ho
    const colKar = Array.isArray(p.ops) && p.ops.some(o => ((o && o.cells) || []).some(c => c && String(c.kariger || '').trim()));
    if (!String((p.head || {}).kariger || '').trim() && !colKar) return res.status(400).json({ error: 'Kariger Name is required' });
    // Product Name aur Line Man bhi zaroori (30 Nov 2026)
    if (!String((p.head || {}).product || '').trim()) return res.status(400).json({ error: 'Product Name is required' });
    if (!String((p.head || {}).lineman || '').trim()) return res.status(400).json({ error: 'Line Man is required' });
    if (!Array.isArray(p.ops) || p.ops.length > 300) return res.status(400).json({ error: 'Invalid operations' });
    const [me] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    const savedOn = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 16).replace('T', ' ');
    const rows = kpBuildRows(p, (me[0] && me[0].name) || '', savedOn);
    if (!rows.length) return res.status(400).json({ error: 'Nothing to send — fill NO OF PCS for at least one operation' });
    if (rows.some(r => !String(r['KARIGER NAME'] || '').trim()))
      return res.status(400).json({ error: 'Kariger Name is required — select it at the top, or above every date that has NO OF PCS' });
    // kariger-wise kitni rows (Send ke baad message me)
    const karigers = [];
    rows.forEach(r => { const k = karigers.find(x => x.name === r['KARIGER NAME']); if (k) k.rows++; else karigers.push({ name: r['KARIGER NAME'], rows: 1 }); });
    // File Excel (.xlsx) hai to seedha usme; native Google Sheet ho to Sheets API se
    const mime = await kpFileMime();
    const r = /spreadsheetml|ms-excel/.test(String(mime))
      ? await kpWriteXlsx(rows)
      : await kpWrite(await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']), rows);
    res.json({ success: true, ...r, karigers, url: `https://docs.google.com/spreadsheets/d/${KP_SHEET_ID}/edit?gid=${KP_GID}#gid=${KP_GID}` });
  } catch (err) {
    if (err.qtyOver) return res.status(409).json({ error: err.message, qtyOver: err.qtyOver });   // qty check (OPREATION CHECK SHEET) — kuch nahi likha
    console.error('Kariger sheet write FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});
app.get('/api/ratelist/gsheet-info', requireAuth, requireRateListEdit, (req, res) =>
  res.json({ url: `https://docs.google.com/spreadsheets/d/${KP_SHEET_ID}/edit?gid=${KP_GID}#gid=${KP_GID}`, tab: KP_TAB, columns: [...KP_COLS, ...KP_EXTRA] }));

// ── Master Rate List -> "📦 Final Issue & Received" tab (Harsh, 29 Dec 2026) ──
// KARIGER PAYMENT VOUCHER ke "FINAL ISSUE & RECEIVED DEMO" tab ki SIRF wo rows jinme C (PI# NO), P (PMS ACTUAL
// CUTTING QTY) ya Q (ACTUAL ISSUE QTY) abhi khaali hai — jo row poori bhar chuki wo nahi dikhti. App se sirf wahi
// khaali khaane bharte hain: bhara hua khaana kabhi nahi badalta (Save par sheet dobara padh kar dekhte hain; beech me
// kisi ne bhar diya ho to chhod dete hain), baaki columns / formulas (N, T, U ...) ko haath nahi lagate, naya row nahi.
// Row pehchaan = S.NO + Issue Date + Buyer + Style — sheet me row upar-neeche hui ho to us row me kuch nahi likhte.
const FIN_GID = 498156297;
function finLayout(v) {
  const hr = v.findIndex((row, i) => i < 10 && (row || []).some(c => kpNorm(c) === 'PI# NO') && (row || []).some(c => /CUTTING QTY/.test(kpNorm(c))));
  if (hr < 0) return null;
  const H = v[hr].map(kpNorm), at = (n, from) => H.findIndex((h, i) => i >= (from || 0) && h === n);
  const cut = H.findIndex(h => /^PMS ?ACTUAL CUTTING QTY$/.test(h));
  const issue = cut >= 0 ? at('ACTUAL ISSUE QTY', cut + 1) : -1;   // J wala ACTUAL ISSUE QTY pichhle mahine ka — Q chahiye
  const C = { sno: at('S.NO'), date: at('ISSUE DATE'), pi: at('PI# NO'), buyer: at('BUYER NAME'), style: at('STYLE'),
    product: at('PRODUCT NAME'), line: at('LINE MAN'), cut, issue, recv: issue >= 0 ? at('RECEIVED QTY', issue + 1) : -1,
    bal: issue >= 0 ? at('BALANCE QTY', issue + 1) : -1 };
  if (C.pi < 0 || C.cut < 0 || C.issue < 0 || C.style < 0) return null;
  return { hr, C };
}
const finCell = (row, i) => i < 0 ? '' : String((row || [])[i] == null ? '' : row[i]).trim();
const finKey = (row, C) => ['sno', 'date', 'buyer', 'style'].map(k => kpKey(finCell(row, C[k]))).join('|');
const FIN_FIELDS = ['pi', 'cut', 'issue'];
// row list me tab tak jab tak PI# NO ya ACTUAL ISSUE QTY khaali hai; PMS ACTUAL CUTTING QTY optional (sirf wo khaali ho to row nahi dikhti)
const FIN_NEED = ['pi', 'issue'];
async function finReadTab(api) {
  const r = await api.spreadsheets.values.get({ spreadsheetId: KP_SHEET_ID, range: `'${KP_FIN_TAB}'!A1:Z`, valueRenderOption: 'FORMATTED_VALUE' });
  const v = r.data.values || [], L = finLayout(v);
  if (!L) throw new Error(`Heading row (PI# NO … PMS ACTUAL CUTTING QTY) not found in the "${KP_FIN_TAB}" tab`);
  return { v, ...L };
}
// koi bhi pehchaan wala khaana bhara ho tabhi data ki row (khaali / faltu rows nahi)
const finIsData = (row, C) => ['date', 'buyer', 'style'].some(k => finCell(row, C[k]) !== '');
function finPending(t) {
  const { v, hr, C } = t, rows = [], pis = new Set();
  v.slice(hr + 1).forEach((row, i) => {
    if (!finIsData(row, C)) return;
    const pi = finCell(row, C.pi); if (pi) pis.add(pi);
    if (FIN_NEED.every(f => finCell(row, C[f]) !== '')) return;            // PI# NO + Issue Qty dono bhare — nahi dikhani
    const g = k => finCell(row, C[k]);
    rows.push({ row: hr + 2 + i, key: finKey(row, C), sno: g('sno'), date: g('date'), pi: g('pi'), buyer: g('buyer'), style: g('style'),
      product: g('product'), line: g('line'), cut: g('cut'), issue: g('issue'), recv: g('recv'), bal: g('bal') });
  });
  return { rows, pis: [...pis].sort() };
}
app.get('/api/ratelist/final-issue', requireAuth, requireRateListEdit, async (req, res) => {
  try {
    const t = await finReadTab(await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']));
    res.json({ ...finPending(t), title: finCell(t.v[0], 0), tab: KP_FIN_TAB,
      url: `https://docs.google.com/spreadsheets/d/${KP_SHEET_ID}/edit?gid=${FIN_GID}#gid=${FIN_GID}` });
  } catch (err) { console.error('Final issue read FAILED:', err.message); res.status(500).json({ error: err.message }); }
});
// items: [{ row, key, pi?, cut?, issue? }] — sirf bhare hue (non-empty) field likhe jaate hain, aur wo bhi tabhi jab sheet
// me wo khaana abhi bhi khaali ho
async function finSave(api, items) {
  const t = await finReadTab(api), { v, C } = t, colL = i => String.fromCharCode(65 + i);
  const data = [], skipped = [], rowsDone = new Set();
  const NAME = { pi: 'PI# NO', cut: 'PMS ACTUAL CUTTING QTY', issue: 'ACTUAL ISSUE QTY' };
  for (const it of items) {
    const cur = v[it.row - 1];
    if (!cur || !finIsData(cur, C) || finKey(cur, C) !== it.key) { skipped.push({ row: it.row, style: it.style || '', reason: 'This row moved or changed in the sheet — refresh and fill it again' }); continue; }
    for (const f of FIN_FIELDS) {
      if (it[f] === undefined) continue;
      if (finCell(cur, C[f]) !== '') { skipped.push({ row: it.row, style: finCell(cur, C.style), field: NAME[f], reason: `${NAME[f]} was already filled in the sheet (${finCell(cur, C[f])}) — not changed` }); continue; }
      data.push({ range: `'${KP_FIN_TAB}'!${colL(C[f])}${it.row}`, values: [[it[f]]] });
      rowsDone.add(it.row);
    }
  }
  if (data.length) await api.spreadsheets.values.batchUpdate({ spreadsheetId: KP_SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  return { cells: data.length, rows: rowsDone.size, skipped };
}
app.post('/api/ratelist/final-issue', requireAuth, requireRateListEdit, async (req, res) => {
  try {
    const raw = Array.isArray((req.body || {}).items) ? req.body.items : null;
    if (!raw || !raw.length) return res.status(400).json({ error: 'Nothing to save — fill at least one empty box' });
    if (raw.length > 300) return res.status(400).json({ error: 'Too many rows in one save' });
    const items = [], bad = [];
    for (const x of raw) {
      const row = parseInt(x && x.row, 10);
      if (!(row > 1) || typeof x.key !== 'string') return res.status(400).json({ error: 'Invalid row' });
      const it = { row, key: x.key, style: String(x.style || '').slice(0, 200) };
      const pi = String(x.pi == null ? '' : x.pi).trim().replace(/\s+/g, ' ').toUpperCase();
      if (pi) { if (pi.length > 60) bad.push(`${it.style}: PI# NO is too long`); else it.pi = pi; }
      for (const f of ['cut', 'issue']) {
        const s = String(x[f] == null ? '' : x[f]).trim().replace(/,/g, '');
        if (!s) continue;
        const n = Number(s);
        if (!Number.isFinite(n) || n < 0 || !/^\d*\.?\d+$/.test(s)) bad.push(`${it.style}: ${f === 'cut' ? 'PMS Actual Cutting Qty' : 'Actual Issue Qty'} must be a number`);
        else it[f] = n;
      }
      if (FIN_FIELDS.some(f => it[f] !== undefined)) items.push(it);
    }
    if (bad.length) return res.status(400).json({ error: bad.slice(0, 5).join(' · ') + (bad.length > 5 ? ` · +${bad.length - 5} more` : '') });
    if (!items.length) return res.status(400).json({ error: 'Nothing to save — fill at least one empty box' });
    const r = await finSave(await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']), items);
    res.json({ success: true, ...r });
  } catch (err) { console.error('Final issue save FAILED:', err.message); res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// NOTEBOOK — har user ki apni notebook (Harsh, 15 Dec 2026)
// ══════════════════════════════════════════════════════
// Sidebar me Department ke upar (sabko). Do tarah ki cheez: Task aur Note (kuch bhi likha hua + date),
// dono par ✓ tick box / Complete. Har item ke saath likhne wale ka email (users table se).
// User ko SIRF apni cheezein dikhti hain; admin ko SABKI dikhti hain (sirf dekhna — badalna / tick /
// delete har koi sirf apni cheez ka kar sakta hai, har UPDATE / DELETE me user_id = login wala).
// Postgres ki alag table — alasql memory-engine ke bahar (fms_files jaisa), taaki baaki tables ke
// load / save par koi asar nahi. Table pehli baar khulne par apne aap banti hai.
const NB_TABLE = 'notebook_items';
const NB_COLS = `n.id, n.user_id, n.kind, n.text, to_char(n.due_date, 'YYYY-MM-DD') AS due_date, n.done, n.pinned, n.done_at,
  n.created_at, n.updated_at, u.email AS owner_email, u.name AS owner_name`;
const NB_JOIN = 'LEFT JOIN users u ON u.id = n.user_id';   // likhne wale ka email / naam
const NB_MAX_TEXT = 5000;
let _nbReady = null;
function nbPool() {
  const pool = require('./pg-db')._getPool();
  if (!_nbReady) _nbReady = (async () => {
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${NB_TABLE} (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'task',
        text TEXT NOT NULL DEFAULT '',
        due_date DATE,
        done BOOLEAN NOT NULL DEFAULT false,
        pinned BOOLEAN NOT NULL DEFAULT false,
        done_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS ${NB_TABLE}_user_idx ON ${NB_TABLE} (user_id)`);
    } catch (e) {
      // do request ek saath table banayein to ek ko "already exists" milta hai — table to ban hi gayi
      if (!/already exists|duplicate key/i.test(String(e.message))) { _nbReady = null; throw e; }
    }
  })();
  return _nbReady.then(() => pool);
}
// Body ki jaanch — sirf jaane-pehchaane khaane (SQL me column naam yahin se aate hain, bahar se nahi)
function nbClean(b, partial) {
  const out = {}, bad = m => { const e = new Error(m); e.status = 400; return e; };
  if (!partial || b.kind !== undefined) {
    const k = String(b.kind == null ? 'task' : b.kind);
    if (k !== 'task' && k !== 'note') throw bad('Invalid type');
    out.kind = k;
  }
  if (!partial || b.text !== undefined) {
    const t = String(b.text == null ? '' : b.text).replace(/\r\n?/g, '\n').trim();
    if (!t) throw bad('Write something first');
    if (t.length > NB_MAX_TEXT) throw bad(`Too long — keep it under ${NB_MAX_TEXT} characters`);
    out.text = t;
  }
  if (b.due_date !== undefined) {
    if (b.due_date === null || b.due_date === '') out.due_date = null;
    else {
      const d = safeDate(b.due_date);
      if (!d || new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) !== d) throw bad('Invalid date');
      out.due_date = d;
    }
  }
  if (b.done !== undefined) out.done = !!b.done;
  if (b.pinned !== undefined) out.pinned = !!b.pinned;
  return out;
}
app.get('/api/notebook', requireAuth, async (req, res) => {
  try {
    const pool = await nbPool();
    const all = req.session.role === 'admin';                 // admin = sabki, baaki = sirf apni
    const r = all
      ? await pool.query(`SELECT ${NB_COLS} FROM ${NB_TABLE} n ${NB_JOIN} ORDER BY n.id LIMIT 20000`)
      : await pool.query(`SELECT ${NB_COLS} FROM ${NB_TABLE} n ${NB_JOIN} WHERE n.user_id = $1 ORDER BY n.id LIMIT 5000`, [req.session.userId]);
    res.json({ items: r.rows, all });
  } catch (e) {
    console.error('Notebook load FAILED:', e.message);
    res.status(500).json({ error: 'Could not load the notebook — please try again' });
  }
});
app.post('/api/notebook', requireAuth, async (req, res) => {
  let v;
  try { v = nbClean(req.body || {}, false); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  try {
    const pool = await nbPool();
    const r = await pool.query(
      `WITH n AS (INSERT INTO ${NB_TABLE} (user_id, kind, text, due_date, pinned) VALUES ($1, $2, $3, $4, $5) RETURNING *)
       SELECT ${NB_COLS} FROM n ${NB_JOIN}`,
      [req.session.userId, v.kind, v.text, v.due_date === undefined ? null : v.due_date, !!v.pinned]);
    res.json({ item: r.rows[0] });
  } catch (e) {
    console.error('Notebook add FAILED:', e.message);
    res.status(500).json({ error: 'Could not save — please try again' });
  }
});
app.put('/api/notebook/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(id > 0)) return res.status(400).json({ error: 'Invalid item' });
  let v;
  try { v = nbClean(req.body || {}, true); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const keys = Object.keys(v);
  if (!keys.length) return res.status(400).json({ error: 'Nothing to change' });
  const sets = keys.map((k, i) => `${k} = $${i + 3}`);
  if (v.done === true) sets.push('done_at = COALESCE(done_at, now())');
  if (v.done === false) sets.push('done_at = NULL');
  sets.push('updated_at = now()');
  try {
    const pool = await nbPool();
    const r = await pool.query(`WITH n AS (UPDATE ${NB_TABLE} SET ${sets.join(', ')} WHERE id = $1 AND user_id = $2 RETURNING *)
      SELECT ${NB_COLS} FROM n ${NB_JOIN}`,
      [id, req.session.userId, ...keys.map(k => v[k])]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found — it may have been deleted' });
    res.json({ item: r.rows[0] });
  } catch (e) {
    console.error('Notebook update FAILED:', e.message);
    res.status(500).json({ error: 'Could not save — please try again' });
  }
});
app.delete('/api/notebook/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(id > 0)) return res.status(400).json({ error: 'Invalid item' });
  try {
    const pool = await nbPool();
    const r = await pool.query(`DELETE FROM ${NB_TABLE} WHERE id = $1 AND user_id = $2`, [id, req.session.userId]);
    if (!r.rowCount) return res.status(404).json({ error: 'Not found — it may have been deleted' });
    res.json({ success: true });
  } catch (e) {
    console.error('Notebook delete FAILED:', e.message);
    res.status(500).json({ error: 'Could not delete — please try again' });
  }
});

// ══════════════════════════════════════════════════════
// EMPLOYEE TO EMPLOYEE FEEDBACK FORM
// ══════════════════════════════════════════════════════
// Bharna sab kar sakte hain. Bhare hue feedback (Completed tab) SIRF admin
// dekh sakta hai — wahan submit karne wale ka naam aur email dikhta hai.
const FB_FIELDS = ['your_name','department','feedback_for','employee_department',
  'employee_is','suggestions','rating'];

// List — sirf admin
app.get('/api/feedback', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM feedback_forms ORDER BY id DESC');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Submit — koi bhi logged-in user
app.post('/api/feedback', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!String(b.feedback_for || '').trim()) return res.status(400).json({ error: 'Please select the employee you are giving feedback for' });
    const [me] = await db.query('SELECT name,email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const vals = FB_FIELDS.map(f => String(b[f] ?? '').trim());
    await db.query(
      `INSERT INTO feedback_forms (${FB_FIELDS.join(',')},submitted_by,submitted_by_name,submitted_by_email,created_at)
       VALUES (${FB_FIELDS.map(() => '?').join(',')},?,?,?,?)`,
      [...vals, req.session.userId, me[0]?.name || '', me[0]?.email || '', now]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete — sirf admin
app.delete('/api/feedback/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('DELETE FROM feedback_forms WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// LEGAL CASE FORM — "Legal Case Versus Parties" case tracking
// ══════════════════════════════════════════════════════
// Only this doer (+ admin) can fill this form. A case stays "pending" until
// Done is pressed — hearing remarks + next date can be added any number of
// times in between. On Done the case moves to "completed".
const LEGAL_EMAILS = new Set([
  'ankit@invincible.in',       // Mr. Arjun
]);
async function canUseLegal(req) {
  if (req.session.role === 'admin') return true;
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return LEGAL_EMAILS.has((rows[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requireLegalAccess(req, res, next) {
  if (await canUseLegal(req)) return next();
  res.status(403).json({ error: 'Not allowed' });
}

const LEGAL_FIELDS = ['case_ref','initiated_on','court_forum','case_type','case_status','priority',
  'complainant','defendant','party_address','contact_no','email_id','gst_no',
  'purpose','purpose_other','handled_by','department','handler_contact','handler_email','reporting_to',
  'background','claim_amount','cheque_no','cheque_date','bank_name','due_date',
  'overall_status','strength','risk','remarks','documents','documents_other','files',
  'closed_on','final_outcome','amount_recovered','closure_remarks','decl_name','decl_date'];

// Document upload — image / PDF / Excel / Word / CSV. Wahi fms_files table +
// public /f/:id link (challenges wala hi flow, alag route taaki access alag rahe).
app.post('/api/legal-cases/upload-file', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const { filename, mimeType, dataBase64 } = req.body;
    if (!filename || !dataBase64) return res.status(400).json({ error: 'filename and dataBase64 required' });
    const EXT_MIME = {
      pdf:'application/pdf', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif',
      webp:'image/webp', heic:'image/heic', bmp:'image/bmp',
      xls:'application/vnd.ms-excel', xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      csv:'text/csv', doc:'application/msword',
      docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt:'text/plain'
    };
    let mt = String(mimeType || '').toLowerCase();
    if (!mt || mt === 'application/octet-stream') {
      const ext = String(filename).split('.').pop().toLowerCase();
      mt = EXT_MIME[ext] || '';
    }
    const okType = mt.startsWith('image/') || mt === 'application/pdf' ||
      mt.includes('spreadsheet') || mt.includes('excel') || mt === 'text/csv' ||
      mt.includes('word') || mt === 'application/msword' || mt === 'text/plain';
    if (!okType) return res.status(400).json({ error: 'Only image, PDF, Excel, Word or CSV files are allowed' });
    const buffer = Buffer.from(dataBase64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'File data is empty' });
    if (buffer.length > 3.5 * 1024 * 1024) return res.status(400).json({ error: 'File is larger than 3MB — please upload a smaller file' });

    const safeName = `${Date.now()}_${filename.replace(/[^\w.\- ]+/g, '_')}`;
    const pool = await fmsFilesPool();
    const fileId = require('crypto').randomBytes(18).toString('base64url');
    await pool.query('INSERT INTO fms_files (id, filename, mime, data) VALUES ($1,$2,$3,$4)', [fileId, safeName, mt, buffer]);
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    res.json({ success: true, link: `${proto}://${req.get('host')}/f/${fileId}`, name: filename });
  } catch (err) {
    console.error('Legal file upload FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// List — ?status=pending|completed (default dono)
app.get('/api/legal-cases', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const want = String(req.query.status || '').trim();
    const [rows] = await db.query(
      `SELECT c.*, u.name AS createdByName, u2.name AS doneByName
       FROM legal_cases c
       LEFT JOIN users u ON c.created_by = u.id
       LEFT JOIN users u2 ON c.done_by = u2.id
       ORDER BY c.id DESC`);
    const list = want ? rows.filter(r => String(r.status || 'pending') === want) : rows;
    // Attach each case's latest update + how many updates it has
    for (const r of list) {
      try { r.filesList = JSON.parse(r.files || '[]') || []; } catch (e) { r.filesList = []; }
      const [ups] = await db.query('SELECT * FROM legal_case_updates WHERE case_id=? ORDER BY id DESC', [r.id]);
      r.updateCount = ups.length;
      r.lastUpdate = ups[0] || null;
      r.nextHearingDate = (ups.find(u => u.next_hearing_date) || {}).next_hearing_date || '';
    }
    res.json(list);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Full detail of one case + all its hearing updates
app.get('/api/legal-cases/:id', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT c.*, u.name AS createdByName, u2.name AS doneByName
       FROM legal_cases c
       LEFT JOIN users u ON c.created_by = u.id
       LEFT JOIN users u2 ON c.done_by = u2.id
       WHERE c.id=?`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Case not found' });
    try { rows[0].filesList = JSON.parse(rows[0].files || '[]') || []; } catch (e) { rows[0].filesList = []; }
    const [ups] = await db.query(
      `SELECT lu.*, u.name AS enteredByName FROM legal_case_updates lu
       LEFT JOIN users u ON lu.entered_by = u.id
       WHERE lu.case_id=? ORDER BY lu.id ASC`, [req.params.id]);
    for (const u of ups) { try { u.filesList = JSON.parse(u.files || '[]') || []; } catch (e) { u.filesList = []; } }
    res.json({ legalCase: rows[0], updates: ups });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// New case — form submit
app.post('/api/legal-cases', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const b = req.body || {};
    if (!String(b.case_ref || '').trim()) return res.status(400).json({ error: 'Case ID / Reference No. is required' });
    if (!String(b.complainant || '').trim() && !String(b.defendant || '').trim())
      return res.status(400).json({ error: 'Please fill at least one of Complainant or Defendant' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    // files ek JSON array hai — trim mat karo, jaisa aaya waisa store
    const vals = LEGAL_FIELDS.map(f => f === 'files'
      ? JSON.stringify(Array.isArray(b.files) ? b.files : [])
      : String(b[f] ?? '').trim());
    await db.query(
      `INSERT INTO legal_cases (${LEGAL_FIELDS.join(',')},status,created_by,created_at,updated_at,done_at,done_by)
       VALUES (${LEGAL_FIELDS.map(() => '?').join(',')},?,?,?,?,?,?)`,
      [...vals, 'pending', req.session.userId, now, now, '', '']);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Edit case details (admin can still correct them after Done)
app.put('/api/legal-cases/:id', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM legal_cases WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Case not found' });
    const c = rows[0], b = req.body || {};
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const vals = LEGAL_FIELDS.map(f => {
      if (f === 'files') return b.files !== undefined ? JSON.stringify(Array.isArray(b.files) ? b.files : []) : (c.files || '[]');
      return b[f] !== undefined ? String(b[f] ?? '').trim() : (c[f] ?? '');
    });
    await db.query(
      `UPDATE legal_cases SET ${LEGAL_FIELDS.map(f => f + '=?').join(',')},updated_at=? WHERE id=?`,
      [...vals, now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Add a hearing / update — any number of times, the case stays pending
app.post('/api/legal-cases/:id/updates', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM legal_cases WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Case not found' });
    if (String(rows[0].status || 'pending') === 'completed')
      return res.status(400).json({ error: 'This case is already closed — no more updates can be added' });
    const b = req.body || {};
    const proceedings = String(b.proceedings || '').trim();
    const nextDate = String(b.next_hearing_date || '').trim();
    if (!proceedings && !nextDate)
      return res.status(400).json({ error: 'Please fill at least one of Remarks or Next Hearing Date' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.query(
      `INSERT INTO legal_case_updates (case_id,hearing_date,proceedings,documents_filed,court_order,next_hearing_date,follow_up,files,entered_by,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [req.params.id, String(b.hearing_date || '').trim(), proceedings,
       String(b.documents_filed || '').trim(), String(b.court_order || '').trim(),
       nextDate, String(b.follow_up || '').trim(),
       JSON.stringify(Array.isArray(b.files) ? b.files : []), req.session.userId, now]);
    await db.query('UPDATE legal_cases SET updated_at=? WHERE id=?', [now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Done — close the case; it now shows in the Completed tab
app.post('/api/legal-cases/:id/done', requireAuth, requireLegalAccess, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM legal_cases WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Case not found' });
    if (String(rows[0].status || 'pending') === 'completed')
      return res.status(400).json({ error: 'This case is already closed' });
    const b = req.body || {};
    const outcome = String(b.final_outcome || '').trim();
    if (!outcome) return res.status(400).json({ error: 'Final Outcome is required' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    // Case Status is derived from the outcome, so it stays correct even if the client omits it
    const derived = outcome === 'Settled' ? 'Settled' : outcome === 'Withdrawn' ? 'Withdrawn' : 'Closed';
    await db.query(
      `UPDATE legal_cases SET status='completed', case_status=?, closed_on=?, final_outcome=?,
       amount_recovered=?, closure_remarks=?, done_at=?, done_by=?, updated_at=? WHERE id=?`,
      [String(b.case_status || derived).trim(), String(b.closed_on || now.slice(0, 10)).trim(), outcome,
       String(b.amount_recovered || '').trim(), String(b.closure_remarks || '').trim(),
       now, req.session.userId, now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete — admin only
app.delete('/api/legal-cases/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('DELETE FROM legal_case_updates WHERE case_id=?', [req.params.id]);
    await db.query('DELETE FROM legal_cases WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// MASTER SHEET — "Master Sheet of (K L Mahajan & Sons)" ka in-app mirror
// ══════════════════════════════════════════════════════
// Sirf admin — dekhna bhi, edit/add/delete bhi. Har row me FMS/PMS/Checklist
// ke saath ek-ek link rakh sakte hain (Google Sheet ke chips ki tarah).
const MS_FIELDS = ['process_name','measurable_result','pc','problem_solver','executive',
                   'fms','fms_link','pms','pms_link','checklist','checklist_link','row_color'];

app.get('/api/master-sheet', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM master_sheet ORDER BY sort_order, id');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Nayi row — list ke aakhir me
app.post('/api/master-sheet', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const [mx] = await db.query('SELECT MAX(sort_order) AS m FROM master_sheet');
    const next = (parseInt(mx[0]?.m, 10) || 0) + 1;
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const vals = MS_FIELDS.map(f => String(b[f] == null ? '' : b[f]).trim());
    await db.query(
      `INSERT INTO master_sheet (${MS_FIELDS.join(',')},sort_order,created_at,updated_at)
       VALUES (${MS_FIELDS.map(() => '?').join(',')},?,?,?)`,
      [...vals, next, now, now]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Cell/row update — sirf wahi fields chhuo jo bheje gaye hain
app.put('/api/master-sheet/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const sets = [], vals = [];
    for (const f of MS_FIELDS) {
      if (b[f] === undefined) continue;
      sets.push(`${f}=?`); vals.push(String(b[f] == null ? '' : b[f]).trim());
    }
    if (b.sort_order !== undefined) { sets.push('sort_order=?'); vals.push(parseInt(b.sort_order, 10) || 0); }
    if (!sets.length) return res.json({ success: true });
    sets.push('updated_at=?'); vals.push(new Date().toISOString().slice(0, 19).replace('T', ' '));
    vals.push(req.params.id);
    await db.query(`UPDATE master_sheet SET ${sets.join(',')} WHERE id=?`, vals);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/master-sheet/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('DELETE FROM master_sheet WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Row upar/neeche — do rows ka sort_order aapas me badal dete hain
app.post('/api/master-sheet/:id/move', requireAuth, requireAdmin, async (req, res) => {
  try {
    const dir = String(req.body?.dir || '') === 'up' ? -1 : 1;
    const [rows] = await db.query('SELECT id, sort_order FROM master_sheet ORDER BY sort_order, id');
    const i = rows.findIndex(r => String(r.id) === String(req.params.id));
    const j = i + dir;
    if (i < 0 || j < 0 || j >= rows.length) return res.json({ success: true });
    // sort_order purane/duplicate ho sakte hain — poori list ko dobara number kar dete hain
    const order = rows.map(r => r.id);
    [order[i], order[j]] = [order[j], order[i]];
    for (let k = 0; k < order.length; k++) {
      await db.query('UPDATE master_sheet SET sort_order=? WHERE id=?', [k + 1, order[k]]);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// INVINCIBLE CATALOGUES — naam + PDF
// ══════════════════════════════════════════════════════
// Sab dekh/khol sakte hain; upload aur delete sirf admin.
// PDF wahi fms_files table me jaati hai aur public /f/:id link se khulti hai.

// Badi PDF ke liye CHUNKED upload.
// Vercel ek request me sirf ~4.5MB leta hai, isliye browser file ko tukdo me
// bhejta hai. Pehla tukda row banata hai, baaki tukde Postgres me `data = data || …`
// se peeche jud jaate hain — is tarah har tukda alag lambda par jaaye tab bhi
// kaam karta hai (koi in-memory state nahi rakhni padti).
const CAT_MAX_BYTES = 50 * 1024 * 1024;   // 50MB tak ki PDF

// Catalogue upload/delete admin ke alawa in doers ko bhi allowed hai.
// Dekhna sab ko allowed hai (GET par koi rok nahi).
const CAT_UPLOAD_EMAILS = new Set([
  'designer@klmahajan.com',    // Mr. Nishant
]);
async function canUploadCatalogues(req) {
  if (req.session.role === 'admin') return true;
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return CAT_UPLOAD_EMAILS.has((rows[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requireCatalogueUpload(req, res, next) {
  if (await canUploadCatalogues(req)) return next();
  res.status(403).json({ error: 'Not allowed' });
}

app.post('/api/catalogues/upload-file', requireAuth, requireCatalogueUpload, async (req, res) => {
  try {
    const { fileId, filename, dataBase64, last } = req.body;
    if (!dataBase64) return res.status(400).json({ error: 'dataBase64 required' });
    const chunk = Buffer.from(dataBase64, 'base64');
    if (!chunk.length) return res.status(400).json({ error: 'File data empty hai' });
    const pool = await fmsFilesPool();
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    let id = String(fileId || '').trim();

    if (!id) {
      // ── pehla tukda: file check + nayi row ──
      if (!filename) return res.status(400).json({ error: 'filename required' });
      const ext = String(filename).split('.').pop().toLowerCase();
      let mt = String(req.body.mimeType || '').toLowerCase();
      if (!mt || mt === 'application/octet-stream') mt = ext === 'pdf' ? 'application/pdf' : '';
      if (mt !== 'application/pdf' || ext !== 'pdf') {
        return res.status(400).json({ error: 'Sirf PDF file upload kar sakte hain' });
      }
      const safeName = `${Date.now()}_${filename.replace(/[^\w.\- ]+/g, '_')}`;
      id = require('crypto').randomBytes(18).toString('base64url');
      await pool.query('INSERT INTO fms_files (id, filename, mime, data) VALUES ($1,$2,$3,$4)', [id, safeName, mt, chunk]);
    } else {
      // ── agla tukda: peeche jod do (id sirf isi upload ka, guess nahi ho sakta) ──
      const { rows } = await pool.query('SELECT octet_length(data) AS len, mime FROM fms_files WHERE id=$1', [id]);
      if (!rows[0]) return res.status(404).json({ error: 'Upload session nahi mila — dobara try karo' });
      if (rows[0].mime !== 'application/pdf') return res.status(400).json({ error: 'Sirf PDF file upload kar sakte hain' });
      if (Number(rows[0].len) + chunk.length > CAT_MAX_BYTES) {
        await pool.query('DELETE FROM fms_files WHERE id=$1', [id]);
        return res.status(400).json({ error: `PDF ${Math.round(CAT_MAX_BYTES / 1024 / 1024)}MB se badi hai` });
      }
      await pool.query('UPDATE fms_files SET data = data || $1 WHERE id=$2', [chunk, id]);
    }

    if (!last) return res.json({ success: true, fileId: id });   // aur tukde aane hain

    // ── aakhri tukda: PDF sach me PDF hai? ──
    const { rows: fin } = await pool.query('SELECT octet_length(data) AS len, substring(data from 1 for 4) AS head FROM fms_files WHERE id=$1', [id]);
    if (String(fin[0]?.head) !== '%PDF' && Buffer.from(fin[0]?.head || '').toString() !== '%PDF') {
      await pool.query('DELETE FROM fms_files WHERE id=$1', [id]);
      return res.status(400).json({ error: 'Ye valid PDF file nahi hai' });
    }
    res.json({ success: true, fileId: id, size: Number(fin[0].len), link: `${proto}://${req.get('host')}/f/${id}`, name: filename });
  } catch (err) {
    console.error('Catalogue upload FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/catalogues', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT c.*, u.name AS createdByName FROM catalogues c
       LEFT JOIN users u ON c.created_by = u.id
       ORDER BY c.sort_order, c.id`);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/catalogues', requireAuth, requireCatalogueUpload, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const fileLink = String(req.body?.fileLink || '').trim();
    const fileName = String(req.body?.fileName || '').trim();
    if (!name) return res.status(400).json({ error: 'Catalogue ka naam zaroori hai' });
    if (!fileLink) return res.status(400).json({ error: 'PDF upload karna zaroori hai' });
    const [mx] = await db.query('SELECT MAX(sort_order) AS m FROM catalogues');
    const next = (parseInt(mx[0]?.m, 10) || 0) + 1;
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.query(
      `INSERT INTO catalogues (name,file_name,file_link,sort_order,created_by,created_at) VALUES (?,?,?,?,?,?)`,
      [name, fileName, fileLink, next, req.session.userId, now]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/catalogues/:id', requireAuth, requireCatalogueUpload, async (req, res) => {
  try {
    const sets = [], vals = [];
    for (const f of ['name', 'file_name', 'file_link']) {
      if (req.body?.[f] === undefined) continue;
      sets.push(`${f}=?`); vals.push(String(req.body[f] || '').trim());
    }
    if (!sets.length) return res.json({ success: true });
    vals.push(req.params.id);
    await db.query(`UPDATE catalogues SET ${sets.join(',')} WHERE id=?`, vals);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/catalogues/:id', requireAuth, requireCatalogueUpload, async (req, res) => {
  try {
    await db.query('DELETE FROM catalogues WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Public file serve — sheet ke link se photo/PDF khulta hai (random unguessable id, isliye no auth)
app.get('/f/:id', async (req, res) => {
  try {
    const pool = await fmsFilesPool();
    const { rows } = await pool.query('SELECT filename, mime, data FROM fms_files WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).send('File not found');
    res.set('Content-Type', rows[0].mime);
    res.set('Content-Disposition', `inline; filename="${(rows[0].filename || 'file').replace(/"/g, '')}"`);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(rows[0].data);
  } catch (err) {
    res.status(500).send('Error: ' + err.message);
  }
});

// Mark row as done — writes actual (date only) + delay reason to sheet
// ── BULK DONE — har FMS me (23 Nov 2026; pehle sirf Garments / Boxing PMS) ──
// Screen par rows tick karo -> side popup me us step ke field (Status, Remarks …) ek baar
// bharo -> har chuni hui row par actual date, doer name aur wahi field values likh dete hain.
// Single Done jaisa hi: view-only wala nahi kar sakta, row aage-peeche / pehle se Done ho to kuch nahi likhte.
const BULK_DONE_MAX = 500;

app.post('/api/fms-tasks/:fmsId/steps/:stepId/bulk-done', requireAuth, async (req, res) => {
  try {
    const { rowNumbers, actualValue } = req.body || {};
    const rows = Array.isArray(rowNumbers)
      ? [...new Set(rowNumbers.map(n => parseInt(n, 10)).filter(n => n > 0))] : [];
    if (!rows.length) return res.status(400).json({ error: 'No rows selected' });
    if (rows.length > BULK_DONE_MAX) return res.status(400).json({ error: `Up to ${BULK_DONE_MAX} rows at a time` });
    if (!actualValue) return res.status(400).json({ error: 'actualValue required' });

    const [sheets] = await db.query('SELECT * FROM fms_sheets WHERE id=?', [req.params.fmsId]);
    if (!sheets[0]) return res.status(404).json({ error: 'FMS not found' });
    const sheet = sheets[0];
    const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);

    const [steps] = await db.query('SELECT * FROM fms_steps WHERE id=? AND fms_id=?', [req.params.stepId, req.params.fmsId]);
    if (!steps[0]) return res.status(404).json({ error: 'Step not found' });
    const step = steps[0];
    // View-only user (sirf dekhne wala) — is step ka doer nahi to Done nahi (single Done jaisa)
    if (req.session.role !== 'admin') {
      const voCfg = await fmsFullViewCfg(req.session.userId);
      if (voCfg && voCfg.viewOnly && fmsInFullView(voCfg, sheet)) {
        const [ds] = await db.query('SELECT user_id FROM fms_step_doers WHERE step_id=?', [step.id]);
        if (!ds.some(d => String(d.user_id) === String(req.session.userId))) {
          return res.status(403).json({ error: 'You have view-only access to this FMS' });
        }
      }
    }
    const actualCol = (step.actual_col || '').toUpperCase();
    if (!actualCol) return res.status(400).json({ error: 'Actual column not configured for this step' });

    // Popup ke field (Status, Remarks, file link …) — sirf isi step ke column me, har row par wahi value
    const [extras] = await db.query('SELECT * FROM fms_extra_rows WHERE step_id=?', [step.id]);
    const stepCols = new Set(extras.filter(r => r.col_letter).map(r => String(r.col_letter).trim().toUpperCase()));
    let extraCells = [];
    if (Array.isArray(req.body.extraInputs)) {
      for (const ei of req.body.extraInputs) {
        const c = String((ei && ei.colLetter) || '').trim().toUpperCase();
        const v = ei && ei.value != null ? String(ei.value).trim() : '';
        if (!c || !v) continue;
        if (!stepCols.has(c)) return res.status(400).json({ error: `Column ${c} is not a field of this step` });
        extraCells.push([c, v]);
      }
    } else {
      // purana (cache wala) page fields nahi bhejta — pehle jaisa: "Done" wale Status dropdown me Done
      extraCells = extras
        .filter(r => String(r.field_type || '') === 'dropdown' && r.col_letter &&
          String(r.dropdown_options || '').split(',').map(o => o.trim().toLowerCase()).includes('done'))
        .map(r => [String(r.col_letter).trim().toUpperCase(), 'Done']);
    }

    let doerName = '';
    if (step.doer_name_col) {
      const [u] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [req.session.userId]);
      doerName = u[0]?.name || '';
    }

    const tabName = sheet.sheet_name || 'Sheet1';
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);

    // Likhne se pehle har row pakki karo (rowKeys screen ne bheje hon to) — ek bhi
    // row aage-peeche ya pehle se Done mili to is batch me kuch nahi likhte.
    const rowKeys = req.body.rowKeys && typeof req.body.rowKeys === 'object' ? req.body.rowKeys : null;
    if (rowKeys) {
      const aIdx = colToIdx(actualCol);
      const hIdx = await holdColIdx(step.id);
      const lastC = idxToCol(Math.max(1, aIdx, hIdx));
      const grid = (await sheetsApi.spreadsheets.values.get({ spreadsheetId, range: `${tabName}!A:${lastC}` })).data.values || [];
      const moved = [], already = [];
      for (const rn of rows) {
        const cur = grid[rn - 1] || [];
        if (rowKeys[rn] !== undefined && fmsRowKey(cur) !== String(rowKeys[rn])) { moved.push(rn); continue; }
        if (String(cur[aIdx] || '').trim() && !(hIdx >= 0 && isHold(cur[hIdx]))) already.push(rn);
      }
      if (moved.length || already.length) {
        const bits = [];
        if (moved.length) bits.push(`${moved.length} row aage-peeche ho gayi (sheet row ${moved.slice(0, 5).join(', ')})`);
        if (already.length) bits.push(`${already.length} row pehle hi Done (sheet row ${already.slice(0, 5).join(', ')})`);
        return res.status(409).json({ error: `Sheet badal gayi hai — ${bits.join('; ')}. Is batch me kuch nahi likha. Refresh karke dobara chuno.` });
      }
    }

    const batchData = [];
    for (const rowNumber of rows) {
      batchData.push({ range: `${tabName}!${actualCol}${rowNumber}`, values: [[actualValue]] });
      for (const [c, v] of extraCells) batchData.push({ range: `${tabName}!${c}${rowNumber}`, values: [[v]] });
      if (doerName && step.doer_name_col) {
        batchData.push({ range: `${tabName}!${String(step.doer_name_col).toUpperCase()}${rowNumber}`, values: [[doerName]] });
      }
    }

    // Google busy (429/5xx) ho to thoda ruk kar dobara — wahi cells, wahi value, isliye dobara likhna safe
    let writeResp;
    for (let i = 0; ; i++) {
      try {
        writeResp = await sheetsApi.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: { valueInputOption: 'USER_ENTERED', data: batchData }
        });
        break;
      } catch (e) {
        if (!SHEETS_RETRY_CODES.has(e.code || e.status) || i === 2) throw e;
        await new Promise(r => setTimeout(r, 500 * Math.pow(2, i) + Math.floor(Math.random() * 250)));
      }
    }

    // Cache saaf — warna 60s tak wahi rows dobara pending me dikhengi
    fmsSheetWritten(spreadsheetId);
    for (const key of _fmsSheetCache.keys()) {
      if (key.startsWith(spreadsheetId + '|')) _fmsSheetCache.delete(key);
    }

    res.json({ success: true, count: rows.length, cols: extraCells.map(x => x[0]),
      updatedCells: writeResp.data?.totalUpdatedCells || 0 });
  } catch (err) {
    console.error('FMS bulk done FAILED:', err.message);
    if ((err.code || err.status) === 429 || /quota/i.test(String(err.message)))
      return res.status(503).json({ error: 'Google Sheets is busy right now — nothing was saved. Please press Done again in a few seconds.' });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/fms-tasks/:fmsId/steps/:stepId/done', requireAuth, async (req, res) => {
  try {
    const { rowNumber, actualValue, delayReason, extraInputs } = req.body;
    if (!rowNumber || !actualValue) return res.status(400).json({ error: 'rowNumber and actualValue required' });
    // Full timestamp (date + time) save karte hain — user ne explicitly maanga hai
    const dateOnlyValue = actualValue;

    const [sheets] = await db.query('SELECT * FROM fms_sheets WHERE id=?', [req.params.fmsId]);
    if (!sheets[0]) return res.status(404).json({ error: 'FMS not found' });
    const sheet = sheets[0];
    const [steps] = await db.query('SELECT * FROM fms_steps WHERE id=? AND fms_id=?', [req.params.stepId, req.params.fmsId]);
    if (!steps[0]) return res.status(404).json({ error: 'Step not found' });
    const step = steps[0];
    // View-only user (sirf dekhne wala) — is step ka doer nahi to Done nahi
    if (req.session.role !== 'admin') {
      const voCfg = await fmsFullViewCfg(req.session.userId);
      if (voCfg && voCfg.viewOnly && fmsInFullView(voCfg, sheet)) {
        const [ds] = await db.query('SELECT user_id FROM fms_step_doers WHERE step_id=?', [step.id]);
        if (!ds.some(d => String(d.user_id) === String(req.session.userId))) {
          return res.status(403).json({ error: 'You have view-only access to this FMS' });
        }
      }
    }

    const actualCol = (step.actual_col||'').toUpperCase();
    if (!actualCol) return res.status(400).json({ error: 'Actual column not configured for this step' });

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const spreadsheetId = extractSpreadsheetId(sheet.sheet_id);
    const tabName = sheet.sheet_name || 'Sheet1';

    // ── Likhne se pehle row pakki karo (rowKey screen ne bheja ho to) ──
    // Purana (cache wala) page rowKey nahi bhejta — uske liye pehle jaisa hi chalta hai.
    if (req.body.rowKey !== undefined && req.body.rowKey !== null) {
      const aIdx = colToIdx(actualCol);
      const hIdx = await holdColIdx(step.id);
      const lastC = idxToCol(Math.max(1, aIdx, hIdx));
      const chk = await sheetsValuesGetRetry(sheetsApi, spreadsheetId, `${tabName}!A${rowNumber}:${lastC}${rowNumber}`);
      const cur = (chk.data.values || [[]])[0] || [];
      if (fmsRowKey(cur) !== String(req.body.rowKey)) {
        return res.status(409).json({ error: 'Sheet me rows aage-peeche ho gayi hain — is row par ab koi aur order hai. Kuch nahi likha. Refresh karke dobara Done karo.' });
      }
      const curActual = String(cur[aIdx] || '').trim();
      if (curActual && !(hIdx >= 0 && isHold(cur[hIdx]))) {
        return res.status(409).json({ error: `Ye row pehle hi Done ho chuki hai (Actual: ${curActual}). Kuch nahi likha. Refresh karo.` });
      }
    }

    // ── BATCH WRITE: sab columns ek hi API call mein likhte hain ──
    // Pehle doer name fetch karo (DB call) taaki sheet call sirf ek ho
    let doerName = '';
    if (step.doer_name_col) {
      const [userRows] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [req.session.userId]);
      doerName = userRows[0]?.name || '';
    }

    // Sabhi ranges build karo
    const batchData = [];

    // 1. Actual date column (mandatory)
    batchData.push({ range: `${tabName}!${actualCol}${rowNumber}`, values: [[dateOnlyValue]] });

    // 2. Delay reason column (optional)
    if (delayReason && step.delay_reason_col) {
      batchData.push({ range: `${tabName}!${step.delay_reason_col.toUpperCase()}${rowNumber}`, values: [[delayReason]] });
    }

    // 3. Extra input columns (optional)
    if (extraInputs && extraInputs.length) {
      for (const ei of extraInputs) {
        if (ei.colLetter && ei.value !== undefined && ei.value !== '') {
          batchData.push({ range: `${tabName}!${ei.colLetter.toUpperCase()}${rowNumber}`, values: [[ei.value]] });
        }
      }
    }

    // 4. Doer name column (optional)
    if (doerName && step.doer_name_col) {
      batchData.push({ range: `${tabName}!${step.doer_name_col.toUpperCase()}${rowNumber}`, values: [[doerName]] });
    }

    // Single batchUpdate API call — replaces N sequential calls.
    // Google busy (429/5xx) ho to thoda ruk kar dobara — wahi cells, wahi value, isliye dobara likhna safe.
    let writeResp;
    for (let i = 0; ; i++) {
      try {
        writeResp = await sheetsApi.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: {
            valueInputOption: 'USER_ENTERED',
            data: batchData
          }
        });
        break;
      } catch (e) {
        if (!SHEETS_RETRY_CODES.has(e.code || e.status) || i === 2) throw e;
        await new Promise(r => setTimeout(r, 500 * Math.pow(2, i) + Math.floor(Math.random() * 250)));
      }
    }

    const updated = writeResp.data || {};

    // Cache invalidate — is spreadsheet ki cached rows (60s TTL) me abhi purani
    // "pending" wali row hai. Isse na hataya to done ke 60s tak refresh/dobre-load pe
    // wo row wapas pending me dikhti hai (doer ki row list badal jaati hai). Ab is
    // spreadsheet ke saare cache entries clear — agli load fresh (done reflected).
    fmsSheetWritten(spreadsheetId);
    for (const key of _fmsSheetCache.keys()) {
      if (key.startsWith(spreadsheetId + '|')) _fmsSheetCache.delete(key);
    }

    console.log('FMS done write →', JSON.stringify({
      spreadsheetId,
      tabName,
      actualCol,
      rowNumber,
      ranges: batchData.map(d => d.range),
      totalUpdatedCells: updated.totalUpdatedCells || 0,
      responses: (updated.responses || []).map(r => r.updatedRange)
    }));

    res.json({
      success: true,
      updatedCells: updated.totalUpdatedCells || 0,
      wroteTo: batchData.map(d => d.range),
      spreadsheetId,
      tabName
    });
  } catch (err) {
    console.error('FMS done write FAILED:', err.code, err.message);
    if (err.code === 403) return res.status(400).json({ error: 'Access denied. Sheet write permission needed.' });
    if ((err.code || err.status) === 429 || /quota/i.test(String(err.message)))
      return res.status(503).json({ error: 'Google Sheets is busy right now — nothing was saved. Please press Save again in a few seconds.' });
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════
// TASK TRANSFERS
// ══════════════════════════════════════════════════════

// POST — Create transfer request (user/hod/admin)
app.post('/api/transfers', requireAuth, async (req, res) => {
  try {
    const { tasks, toUserId } = req.body;
    // tasks = [{taskId, taskType}]
    if (!tasks || !tasks.length || !toUserId)
      return res.status(400).json({ error: 'Tasks and target user required' });

    const uid = req.session.userId;
    const role = req.session.role;

    // Validate each task — user can only transfer their own, HOD dept, admin any
    for (const t of tasks) {
      const table = getTable(t.taskType);
      const [rows] = await db.query(`SELECT * FROM ${table} WHERE id=?`, [t.taskId]);
      if (!rows[0]) return res.status(404).json({ error: `Task ${t.taskId} not found` });
      const task = rows[0];

      if (role === 'user' && task.assigned_to !== uid)
        return res.status(403).json({ error: 'You can only transfer your own tasks' });

      if (role === 'hod') {
        const [taskUser] = await db.query('SELECT department FROM users WHERE id=?', [task.assigned_to]);
        const [hodUser] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
        if (taskUser[0]?.department !== hodUser[0]?.department)
          return res.status(403).json({ error: 'HOD can only transfer tasks of their department' });
      }
    }

    // Insert transfer requests — skip if already pending
    let inserted = 0, skipped = 0, instant = 0;
    for (const t of tasks) {
      const table = getTable(t.taskType);
      const [rows] = await db.query(`SELECT assigned_to FROM ${table} WHERE id=?`, [t.taskId]);
      const fromUser = rows[0].assigned_to;
      const [existing] = await db.query(
        `SELECT id FROM task_transfers WHERE task_id=? AND task_type=? AND status='pending'`,
        [t.taskId, t.taskType]
      );
      if (existing[0]) { skipped++; continue; }

      // APPROVAL KAB CHAHIYE:
      //  • Task ADMIN/PC ne diya ho  -> approval chahiye (status 'pending', wo decide karega)
      //  • Task kisi DOER ne diya ho -> approval NAHI, transfer turant ho jaata hai
      // (Checklist ke bhi apne assigner hote hain, wahi rule lagta hai.)
      let needsApproval = true;
      try {
        const [asg] = await db.query(`SELECT assigned_by FROM ${table} WHERE id=?`, [t.taskId]);
        const [ar] = await db.query('SELECT role FROM users WHERE id=? LIMIT 1', [asg[0]?.assigned_by]);
        const assignerRole = String(ar[0]?.role || '').trim().toLowerCase();
        needsApproval = (assignerRole === 'admin' || assignerRole === 'pc');
      } catch (e) { needsApproval = true; }   // pata na chale to safe side: approval

      const noteTxt = String(req.body.note || '').trim();
      await db.query(
        `INSERT INTO task_transfers (task_id, task_type, from_user, to_user, requested_by, status, note) VALUES (?,?,?,?,?,?,?)`,
        [t.taskId, t.taskType, fromUser, toUserId, uid, needsApproval ? 'pending' : 'approved', noteTxt]
      );
      // Approval nahi chahiye -> task abhi ke abhi naye doer ko de do
      if (!needsApproval) {
        await db.query(`UPDATE ${table} SET assigned_to=? WHERE id=?`, [toUserId, t.taskId]);
        instant++;
      }
      inserted++;
    }

    // instant = bina approval ke turant transfer ho gaye (doer ke diye task)
    res.json({ success: true, count: inserted, skipped, instant });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — Task IDs that already have a pending transfer (for current user's tasks)
app.get('/api/transfers/pending-tasks', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT task_id, task_type FROM task_transfers WHERE status='pending' AND requested_by=?`,
      [req.session.userId]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — Pending transfers for approval (admin sees all, HOD sees dept)
app.get('/api/transfers', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    let deptFilter = '';
    let params = [];

    if (role === 'hod') {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      // HOD sees transfers of users in their department
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (!deptUsers.length) return res.json([]);
      const ids = deptUsers.map(u=>u.id);
      deptFilter = `AND (tt.from_user IN (${ids.map(()=>'?').join(',')}) OR tt.to_user IN (${ids.map(()=>'?').join(',')}))`;
      params = [...ids, ...ids];
    }

    const [rows] = await db.query(`
      SELECT tt.*,
        uf.name AS fromUserName, ut.name AS toUserName,
        ur.name AS requestedByName,
        u_from.department AS fromDept
      FROM task_transfers tt
      JOIN users uf ON tt.from_user = uf.id
      JOIN users ut ON tt.to_user = ut.id
      JOIN users ur ON tt.requested_by = ur.id
      JOIN users u_from ON tt.from_user = u_from.id
      WHERE tt.status = 'pending' ${deptFilter}
      ORDER BY tt.created_at DESC`, params);

    // Attach task description
    for (const r of rows) {
      const table = getTable(r.task_type);
      const [t] = await db.query(`SELECT description, DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date FROM ${table} WHERE id=?`, [r.task_id]);
      r.description = t[0]?.description || '—';
      r.due_date = t[0]?.due_date || '—';
    }

    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — Transfer count for badge
app.get('/api/transfers/count', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    let count = 0;
    if (role === 'admin') {
      const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending'`);
      count = r[0].c;
    } else {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (deptUsers.length) {
        const ids = deptUsers.map(u=>u.id);
        const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending' AND (from_user IN (${ids.map(()=>'?').join(',')}) OR to_user IN (${ids.map(()=>'?').join(',')}))`, [...ids,...ids]);
        count = r[0].c;
      }
    }
    res.json({ count });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT — Approve or reject transfer
app.put('/api/transfers/:id', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const { action, note } = req.body; // action: 'approved' | 'rejected'
    const [rows] = await db.query('SELECT * FROM task_transfers WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Transfer not found' });
    const tr = rows[0];

    await db.query('UPDATE task_transfers SET status=?, note=? WHERE id=?', [action, note||'', req.params.id]);

    if (action === 'approved') {
      const table = getTable(tr.task_type);
      await db.query(`UPDATE ${table} SET assigned_to=? WHERE id=?`, [tr.to_user, tr.task_id]);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET — My sent transfer requests (for users to track)
app.get('/api/transfers/my', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT tt.*, uf.name AS fromUserName, ut.name AS toUserName
      FROM task_transfers tt
      JOIN users uf ON tt.from_user = uf.id
      JOIN users ut ON tt.to_user = ut.id
      WHERE tt.requested_by=?
      ORDER BY tt.created_at DESC LIMIT 20`, [req.session.userId]);
    for (const r of rows) {
      const table = getTable(r.task_type);
      const [t] = await db.query(`SELECT description FROM ${table} WHERE id=?`, [r.task_id]);
      r.description = t[0]?.description || '—';
    }
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// WEEK PLAN
// ══════════════════════════════════════════════════════
app.post('/api/week-plan', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const { employeeId, startDate, targetCount, hodId, improvementPct } = req.body;
    if (!employeeId || !startDate) {
      return res.status(400).json({ error: 'employeeId and startDate required' });
    }
    const impPct = (improvementPct !== undefined && improvementPct !== null && improvementPct !== '') ? parseInt(improvementPct) : null;
    const tCount = (targetCount !== undefined && targetCount !== null && targetCount !== '') ? parseInt(targetCount) : 0;
    const finalHodId = hodId || req.session.userId;
    // Upsert: insert ya update if same employee+startDate exists.
    // IMPORTANT: created_at sirf insert pe set hota hai (DEFAULT CURRENT_TIMESTAMP); update pe preserve rehta hai.
    // updated_at auto-update hota hai schema ki vajah se (ON UPDATE CURRENT_TIMESTAMP).
    const [result] = await db.execute(
      `INSERT INTO week_plans (employee_id, hod_id, start_date, target_count, improvement_pct)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE target_count = VALUES(target_count), hod_id = VALUES(hod_id), improvement_pct = VALUES(improvement_pct)`,
      [employeeId, finalHodId, startDate, tCount, impPct]
    );
    // affectedRows: 1 = inserted, 2 = updated existing row
    const action = result.affectedRows === 1 ? 'INSERTED' : 'UPDATED';
    console.log(`  📅 Week Plan ${action}: employee=${employeeId}, week=${startDate}, improvement_pct=${impPct}, by_hod=${finalHodId}`);
    res.json({ success: true, action: action.toLowerCase() });
  } catch (e) {
    // If table doesn't exist (shouldn't happen post-migration, but safety net), create it + retry
    if (e.code === 'ER_NO_SUCH_TABLE') {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS week_plans (
          id INT AUTO_INCREMENT PRIMARY KEY,
          employee_id INT NOT NULL,
          hod_id INT NOT NULL,
          start_date DATE NOT NULL,
          target_count INT DEFAULT 0,
          improvement_pct INT DEFAULT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_emp_week (employee_id, start_date),
          INDEX idx_start_date (start_date),
          INDEX idx_employee (employee_id)
        )
      `);
      const { employeeId, startDate, targetCount, hodId, improvementPct } = req.body;
      const impPct = (improvementPct !== undefined && improvementPct !== null && improvementPct !== '') ? parseInt(improvementPct) : null;
      const tCount = (targetCount !== undefined && targetCount !== null && targetCount !== '') ? parseInt(targetCount) : 0;
      await db.execute(
        `INSERT INTO week_plans (employee_id, hod_id, start_date, target_count, improvement_pct)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE target_count = VALUES(target_count), hod_id = VALUES(hod_id), improvement_pct = VALUES(improvement_pct)`,
        [employeeId, hodId || req.session.userId, startDate, tCount, impPct]
      );
      console.log(`  📅 Week Plan saved (after table create): employee=${employeeId}, week=${startDate}`);
      return res.json({ success: true });
    }
    // If improvement_pct column missing (old table), add it then retry
    if (e.code === 'ER_BAD_FIELD_ERROR') {
      try {
        await db.execute(`ALTER TABLE week_plans ADD COLUMN improvement_pct INT DEFAULT NULL`);
      } catch(ae) { /* already exists */ }
      try {
        await db.execute(`ALTER TABLE week_plans ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER created_at`);
      } catch(ae) { /* already exists */ }
      const { employeeId, startDate, targetCount, hodId, improvementPct } = req.body;
      const impPct = (improvementPct !== undefined && improvementPct !== null && improvementPct !== '') ? parseInt(improvementPct) : null;
      const tCount = (targetCount !== undefined && targetCount !== null && targetCount !== '') ? parseInt(targetCount) : 0;
      await db.execute(
        `INSERT INTO week_plans (employee_id, hod_id, start_date, target_count, improvement_pct)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE target_count = VALUES(target_count), hod_id = VALUES(hod_id), improvement_pct = VALUES(improvement_pct)`,
        [employeeId, hodId || req.session.userId, startDate, tCount, impPct]
      );
      console.log(`  📅 Week Plan saved (after column add): employee=${employeeId}, week=${startDate}`);
      return res.json({ success: true });
    }
    console.error('  ❌ Week Plan save failed:', e);
    res.status(500).json({ error: 'Failed to save plan' });
  }
});

// GET week-plan list — supports filters for Reports tab (next update)
// Query params (all optional):
//   ?employeeId=123      → specific employee ka history
//   ?from=YYYY-MM-DD     → start_date >= from
//   ?to=YYYY-MM-DD       → start_date <= to
//   ?limit=N             → default 500 (Reports tab ke liye sufficient; pagination future)
app.get('/api/week-plan', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const { employeeId, from, to } = req.query;
    const limit = Math.min(parseInt(req.query.limit) || 500, 2000);
    const where = [];
    const params = [];
    if (employeeId) { where.push('wp.employee_id = ?'); params.push(parseInt(employeeId)); }
    if (from) { where.push('wp.start_date >= ?'); params.push(from); }
    if (to)   { where.push('wp.start_date <= ?'); params.push(to); }
    // HOD ko apne dept ke users hi dikhne chahiye (admin sab dekh sakta hai)
    // JWT me department nahi hai, isliye fresh DB se fetch karna padta hai
    if (req.session.role === 'hod') {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      where.push('u.department = ?');
      params.push((me[0] && me[0].department) || '');
    }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const [rows] = await db.execute(
      `SELECT wp.id, wp.employee_id, wp.hod_id, 
              DATE_FORMAT(wp.start_date,'%Y-%m-%d') AS start_date,
              wp.target_count, wp.improvement_pct,
              wp.created_at, wp.updated_at,
              u.name AS employee_name, u.department AS employee_department,
              h.name AS hod_name
       FROM week_plans wp
       JOIN users u ON u.id = wp.employee_id
       LEFT JOIN users h ON h.id = wp.hod_id
       ${whereSql}
       ORDER BY wp.start_date DESC, wp.employee_id ASC
       LIMIT ${limit}`,
      params
    );
    res.json(rows);
  } catch (e) {
    console.error('  ❌ Week Plan fetch failed:', e.message);
    res.status(500).json([]);
  }
});

// GET history endpoint — Reports tab ke liye dedicated:
//   /api/week-plan/history/:employeeId
// Returns sare weeks (newest first) for a single employee, with HOD name aur timestamps.
app.get('/api/week-plan/history/:employeeId', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const empId = parseInt(req.params.employeeId);
    if (!empId) return res.status(400).json({ error: 'Invalid employeeId' });
    // HOD sirf apne dept ke user ka history dekh sake
    if (req.session.role === 'hod') {
      const [me]  = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      const [chk] = await db.execute('SELECT department FROM users WHERE id=?', [empId]);
      const myDept = (me[0] && me[0].department) || '';
      if (!chk.length || chk[0].department !== myDept) {
        return res.status(403).json({ error: 'Not allowed' });
      }
    }
    const [rows] = await db.execute(
      `SELECT wp.id,
              DATE_FORMAT(wp.start_date,'%Y-%m-%d') AS start_date,
              wp.target_count, wp.improvement_pct,
              wp.created_at, wp.updated_at,
              h.name AS hod_name
       FROM week_plans wp
       LEFT JOIN users h ON h.id = wp.hod_id
       WHERE wp.employee_id = ?
       ORDER BY wp.start_date DESC`,
      [empId]
    );
    const [emp] = await db.execute('SELECT id, name, department FROM users WHERE id=?', [empId]);
    res.json({
      employee: emp[0] || null,
      plans: rows,
      total: rows.length
    });
  } catch (e) {
    console.error('  ❌ Week Plan history fetch failed:', e.message);
    res.status(500).json({ error: 'Failed to fetch history', plans: [] });
  }
});

// ══════════════════════════════════════════════════════
// LEAVE TRACKER  (apply / approve / list / delete)
// Data Google Sheet ke "leave_tracker" tab me store hota hai.
// type: full_day | half_day | wfh | extra_working
// status: pending | approved | rejected
// ──────────────────────────────────────────────────────

// List leaves. Admin: sabki (filter ?employee= & ?status=). Baaki: sirf apni.
// Leave approve/reject admin ke alawa ye bhi kar sakte hain (HR).
// Inhe sabki leave dikhti hai, bilkul admin ki tarah.
const LEAVE_APPROVER_EMAILS = new Set([
  'hr@klmahajan.com',        // Mr. Satyen Kumar
]);
async function canApproveLeaves(req) {
  if (req.session.role === 'admin') return true;
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return LEAVE_APPROVER_EMAILS.has((rows[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requireLeaveApprover(req, res, next) {
  if (await canApproveLeaves(req)) return next();
  res.status(403).json({ error: 'Not allowed' });
}

app.get('/api/leaves', requireAuth, async (req, res) => {
  try {
    const isAdmin = await canApproveLeaves(req);
    const uid = req.session.userId;
    const { employee, status } = req.query;
    const where = [];
    const params = [];
    if (!isAdmin) { where.push('l.user_id = ?'); params.push(uid); }
    else if (employee && employee !== 'all') { where.push('l.user_id = ?'); params.push(parseInt(employee)); }
    if (status && status !== 'all') { where.push('l.status = ?'); params.push(status); }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const [rows] = await db.query(`
      SELECT l.id, l.user_id, l.type, l.reason,
             DATE_FORMAT(l.start_date,'%Y-%m-%d') AS start_date,
             DATE_FORMAT(l.end_date,'%Y-%m-%d') AS end_date,
             l.hours, l.status, l.applied_at, l.decided_by, l.decided_at, l.decision_note,
             u.name AS user_name, u.department AS department,
             d.name AS decided_by_name
      FROM leave_tracker l
      JOIN users u ON l.user_id = u.id
      LEFT JOIN users d ON l.decided_by = d.id
      ${whereSql}
      ORDER BY l.applied_at DESC, l.id DESC`, params);
    // "Your approver" — kisi ka naam nahi, sirf "Admin" (Harsh, 30 Oct 2026)
    res.json({ leaves: rows, approverName: 'Admin', isAdmin });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Apply for leave (koi bhi logged-in user apne liye)
app.post('/api/leaves', requireAuth, async (req, res) => {
  try {
    const { type, reason, startDate, endDate, hours } = req.body;
    const validTypes = ['full_day','half_day','wfh','extra_working'];
    if (!validTypes.includes(type)) return res.status(400).json({ error: 'Invalid leave type' });
    if (!startDate) return res.status(400).json({ error: 'Start date required' });
    // half_day aur extra_working single-date hote hain; baaki me end_date optional (default start).
    const end = (type === 'half_day' || type === 'extra_working') ? startDate : (endDate || startDate);
    const hrs = type === 'extra_working' ? (parseInt(hours) || 0) : '';
    if (type === 'extra_working' && !hrs) return res.status(400).json({ error: 'Hours required for extra working' });
    await db.query(
      `INSERT INTO leave_tracker (user_id,type,reason,start_date,end_date,hours,status) VALUES (?,?,?,?,?,?,?)`,
      [req.session.userId, type, reason||'', startDate, end, String(hrs), 'pending']
    );
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Approve / Reject — Admin ya HR
app.put('/api/leaves/:id/decision', requireAuth, requireLeaveApprover, async (req, res) => {
  try {
    const { decision, note } = req.body;
    if (!['approved','rejected'].includes(decision)) return res.status(400).json({ error: 'Invalid decision' });
    const [r] = await db.query(`SELECT id FROM leave_tracker WHERE id=?`, [req.params.id]);
    if (!r[0]) return res.status(404).json({ error: 'Leave not found' });
    const nowTs = new Date().toISOString().slice(0,19).replace('T',' ');
    await db.query(
      `UPDATE leave_tracker SET status=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?`,
      [decision, req.session.userId, nowTs, note||'', req.params.id]
    );
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete — owner apni ya admin koi bhi
app.delete('/api/leaves/:id', requireAuth, async (req, res) => {
  try {
    const isAdmin = await canApproveLeaves(req);
    const [r] = await db.query(`SELECT user_id FROM leave_tracker WHERE id=?`, [req.params.id]);
    if (!r[0]) return res.status(404).json({ error: 'Leave not found' });
    if (!isAdmin && r[0].user_id !== req.session.userId) return res.status(403).json({ error: 'Not allowed' });
    await db.query(`DELETE FROM leave_tracker WHERE id=?`, [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// MASTER RATE LIST — ek style ka operation-wise rate chart
// ──────────────────────────────────────────────────────
// Ek record = ek style. Uske andar operations ki grid (operation, rate, aur
// har DATE column ke liye pcs + amount) hoti hai, plus image/PDF attachments.
// Grid aur attachments JSON me rehte hain — wahi tareeka jo legal_cases.files
// me use hota hai, taaki har row ke liye alag table na banani pade.
// Naya record "pending" me banta hai; Complete dabane par "completed" ho jaata
// hai aur Completed tab me chala jaata hai, jahan se dobara edit ho sakta hai.

// Master Rate List me kaam (Voucher form, Print out, Cost Sheet banana/edit,
// Complete, Revise) admin ke alawa in emails ko bhi. Baaki app me ye admin nahi.
const RL_EDIT_EMAILS = new Set([
  'qc@klmahajan.com',
  'deo@klmahajan.com',          // Mr. Deepak Pal
  'rohit@klmahajan.com',
]);
async function canEditRateList(req) {
  if (req.session.role === 'admin') return true;
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    return RL_EDIT_EMAILS.has((rows[0]?.email || '').trim().toLowerCase());
  } catch (e) { return false; }
}
async function requireRateListEdit(req, res, next) {
  if (await canEditRateList(req)) return next();
  res.status(403).json({ error: 'Admin only' });
}
// In logon ko sirf Voucher Data Entry Form + Final Issue & Received me entry; Cost Sheet Print out, Revised, Completed
// sirf dekhna (Harsh, 30 Dec 2026: Mr. Deepak Pal) — rate list / cost sheet banana, badalna, complete, revise, delete,
// file upload nahi. Cost Sheet tab nahi.
const RL_ENTRY_ONLY_EMAILS = new Set(['deo@klmahajan.com']);
async function requireRateListSheetEdit(req, res, next) {
  if (req.session.role === 'admin') return next();
  try {
    const [rows] = await db.query('SELECT email FROM users WHERE id=? LIMIT 1', [req.session.userId]);
    const em = (rows[0]?.email || '').trim().toLowerCase();
    if (RL_EDIT_EMAILS.has(em) && !RL_ENTRY_ONLY_EMAILS.has(em)) return next();
    if (RL_ENTRY_ONLY_EMAILS.has(em)) return res.status(403).json({ error: 'You can only view rate lists and cost sheets' });
  } catch (e) { /* neeche 403 */ }
  res.status(403).json({ error: 'Admin only' });
}
// Voucher form ki Kariger / Product Name / Line Man list me naya jodna / hatana (＋ / 🗑) — sirf admin (21 Dec 2026;
// pehle rate list wale sab, rohit@ ko chhod kar). Baaki rate list wale form bhar sakte hain, list se sirf chun sakte hain.
async function requireKarListEdit(req, res, next) {
  if (req.session.role === 'admin') return next();
  res.status(403).json({ error: 'You can pick from this list, but adding or removing names is not allowed' });
}

const RL_MAX_ROWS = 300;     // ek list me itni se zyada operation rows nahi
const RL_MAX_DATES = 24;     // itne se zyada DATE column nahi
// pg-db 45,000 akshar se badi cell ko local disk par bhej deta hai
// (MAX_CELL_CHARS -> blobStore), jo Vercel par likhi nahi ja sakti. Utna bada
// data kabhi DB tak pahunchne hi nahi dena — warna save chup-chaap fail hota
// hai aur usi flush me baaki tables ke writes bhi roll back ho jaate hain.
const RL_MAX_JSON = 40000;
function rlTooBig(res, ...jsons) {
  for (const j of jsons) {
    if (String(j || '').length > RL_MAX_JSON) {
      res.status(400).json({ error: 'This sheet is too large to save — please remove some rows, date columns or attachments.' });
      return true;
    }
  }
  return false;
}

function rlJson(v, fallback) {
  try { const p = JSON.parse(v || ''); return Array.isArray(p) ? p : fallback; }
  catch (e) { return fallback; }
}
// DB row -> client ko bhejne wala roop
function rlShape(r) {
  return {
    id: r.id,
    kind: r.kind === 'cost' ? 'cost' : 'rate',   // 'rate' = Rate List, 'cost' = Cost Sheet
    list_name: r.list_name || '',
    buyer: r.buyer || '',
    style: r.style || '',
    sheet_date: r.sheet_date || '',
    fabric: r.fabric || '',
    gsm: r.gsm || '',
    status: r.status || 'pending',
    dates: rlJson(r.date_cols, []),
    rows: rlJson(r.rows_json, []),
    files: rlJson(r.files_json, []),
    created_by: r.created_by || '',
    createdByName: r.createdByName || '',
    completedByName: r.completedByName || '',
    created_at: r.created_at || '',
    updated_at: r.updated_at || '',
    completed_at: r.completed_at || '',
    revision: parseInt(r.revision) || 0,          // Revise button se bani copy: kaun si baar (0 = asli sheet)
    revised_at: r.revised_at || '',
    revisedByName: r.revisedByName || '',
    revised_from: r.revised_from || ''            // kis sheet ki copy hai
  };
}
// Client se aayi grid ko saaf karo — sirf wahi fields jo hum jaante hain.
// Cost Sheet ki grid alag hai: Kariger Rate / Add Cost / New Kariger Rate,
// aur beech me "TOTAL" ki rows bhi ho sakti hain (type: 'total').
function rlCleanRows(v, kind) {
  if (!Array.isArray(v)) return [];
  const cut = (x, n) => String(x ?? '').slice(0, n);
  if (kind === 'cost') {
    return v.slice(0, RL_MAX_ROWS).map(r => ({
      type: (r && r.type) === 'total' ? 'total' : 'item',
      op: cut(r && r.op, 300),
      rate: cut(r && r.rate, 40),
      add: cut(r && r.add, 40),
      newRate: cut(r && r.newRate, 40)
    }));
  }
  return v.slice(0, RL_MAX_ROWS).map(r => ({
    op: cut(r && r.op, 300),
    rate: cut(r && r.rate, 40),
    cells: (Array.isArray(r && r.cells) ? r.cells : []).slice(0, RL_MAX_DATES).map(c => ({
      pcs: cut(c && c.pcs, 40),
      amount: cut(c && c.amount, 40)
    }))
  }));
}
function rlCleanDates(v) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, RL_MAX_DATES).map(d => String(d ?? '').slice(0, 40));
}
function rlCleanFiles(v) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 40).map(f => ({
    name: String((f && f.name) ?? '').slice(0, 200),
    // sirf saaf http(s) link — warna "javascript:..." jaisa link chip ke
    // href me pahunch kar click par chal sakta hai
    link: /^https?:\/\//i.test(String((f && f.link) ?? '')) ? String(f.link).slice(0, 500) : '',
    kind: String((f && f.kind) ?? '').slice(0, 20) === 'image' ? 'image' : 'file'
  })).filter(f => f.link);
}
const rlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// ── Attachment upload — image ya PDF. fms_files me jaati hai, public /f/:id link ──
app.post('/api/rate-lists/upload-file', requireAuth, requireRateListSheetEdit, async (req, res) => {
  try {
    const { filename, mimeType, dataBase64 } = req.body || {};
    if (!filename || !dataBase64) return res.status(400).json({ error: 'filename and dataBase64 required' });
    const EXT_MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp' };
    let mt = String(mimeType || '').toLowerCase().split(';')[0].trim();
    if (!mt || mt === 'application/octet-stream') {
      mt = EXT_MIME[String(filename).split('.').pop().toLowerCase()] || '';
    }
    // Poori ginti — "image/*" maan lene par image/svg+xml bhi guzar jaata hai,
    // aur SVG ke andar ki script /f/:id par isi origin me chal jaati hai.
    const OK_IMAGE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic', 'image/bmp'];
    const isImage = OK_IMAGE.includes(mt);
    if (!isImage && mt !== 'application/pdf') {
      return res.status(400).json({ error: 'Only PNG, JPG, GIF, WEBP, HEIC, BMP images or PDF files are allowed' });
    }
    const buffer = Buffer.from(dataBase64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'File data is empty' });
    if (buffer.length > 3.5 * 1024 * 1024) return res.status(400).json({ error: 'File is larger than 3MB — please upload a smaller file' });

    const safeName = `${Date.now()}_${filename.replace(/[^\w.\- ]+/g, '_')}`;
    const pool = await fmsFilesPool();
    const fileId = require('crypto').randomBytes(18).toString('base64url');
    await pool.query('INSERT INTO fms_files (id, filename, mime, data) VALUES ($1,$2,$3,$4)', [fileId, safeName, mt, buffer]);
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    res.json({ success: true, link: `${proto}://${req.get('host')}/f/${fileId}`, name: filename, kind: isImage ? 'image' : 'file' });
  } catch (err) {
    console.error('Rate list upload FAILED:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── List — ?status=pending|completed (default dono) ──
app.get('/api/rate-lists', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT r.*, u.name AS createdByName, u2.name AS completedByName, u3.name AS revisedByName
       FROM rate_lists r
       LEFT JOIN users u ON r.created_by = u.id
       LEFT JOIN users u2 ON r.completed_by = u2.id
       LEFT JOIN users u3 ON r.revised_by = u3.id`);
    let list = (rows || []).map(rlShape);
    const want = String(req.query.status || '').trim();
    if (want === 'pending' || want === 'completed') list = list.filter(x => x.status === want);
    list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    res.json(list);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Ek record ──
app.get('/api/rate-lists/:id', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT r.*, u.name AS createdByName, u2.name AS completedByName, u3.name AS revisedByName
       FROM rate_lists r
       LEFT JOIN users u ON r.created_by = u.id
       LEFT JOIN users u2 ON r.completed_by = u2.id
       LEFT JOIN users u3 ON r.revised_by = u3.id
       WHERE r.id=?`, [req.params.id]);
    if (!rows || !rows[0]) return res.status(404).json({ error: 'Rate list not found' });
    res.json(rlShape(rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Naya record — id wapas jaata hai taaki client turant editor khol sake ──
// Cost sheet / rate list BADALNA sirf admin ka kaam. Dekhna sabke liye khula
// hai (GET par rok nahi), par likhne wale raaste admin-only.
app.post('/api/rate-lists', requireAuth, requireRateListSheetEdit, async (req, res) => {
  try {
    const b = req.body || {};
    if (!String(b.style || '').trim()) return res.status(400).json({ error: 'Style is required' });
    const kind = b.kind === 'cost' ? 'cost' : 'rate';
    const jRows = JSON.stringify(rlCleanRows(b.rows, kind));
    const jDates = JSON.stringify(rlCleanDates(b.dates));
    const jFiles = JSON.stringify(rlCleanFiles(b.files));
    if (rlTooBig(res, jRows, jDates, jFiles)) return;
    const now = rlNow();
    const [result] = await db.query(
      `INSERT INTO rate_lists (list_name,buyer,style,status,date_cols,rows_json,files_json,
         created_by,created_at,updated_at,completed_at,completed_by,kind,sheet_date,fabric,gsm)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [String(b.list_name || '').trim(), String(b.buyer || '').trim(), String(b.style || '').trim(),
       'pending', jDates, jRows, jFiles, req.session.userId, now, now, '', '',
       kind, String(b.sheet_date || '').trim(), String(b.fabric || '').trim(), String(b.gsm || '').trim()]);
    res.json({ success: true, id: result && result.insertId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Edit — Completed hone ke baad bhi chalta hai (Completed tab ka Edit button) ──
app.put('/api/rate-lists/:id', requireAuth, requireRateListSheetEdit, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM rate_lists WHERE id=?', [req.params.id]);
    if (!rows || !rows[0]) return res.status(404).json({ error: 'Rate list not found' });
    const cur = rows[0], b = req.body || {};
    const pick = (k, col) => b[k] !== undefined ? String(b[k] ?? '').trim() : (cur[col] ?? '');
    // kind kabhi badalta nahi — jo record bana tha wahi rehta hai
    const kind = cur.kind === 'cost' ? 'cost' : 'rate';
    const jRows = b.rows !== undefined ? JSON.stringify(rlCleanRows(b.rows, kind)) : (cur.rows_json || '[]');
    const jDates = b.dates !== undefined ? JSON.stringify(rlCleanDates(b.dates)) : (cur.date_cols || '[]');
    const jFiles = b.files !== undefined ? JSON.stringify(rlCleanFiles(b.files)) : (cur.files_json || '[]');
    if (rlTooBig(res, jRows, jDates, jFiles)) return;
    // status yahin bhi badal sakta hai — Complete dabane par Save aur status
    // do alag call na jaayein (har write app se saari tables dobara padhwata hai)
    const st = String(b.status || '').trim();
    const newStatus = (st === 'pending' || st === 'completed') ? st : (cur.status || 'pending');
    const now = rlNow();
    await db.query(
      `UPDATE rate_lists SET list_name=?,buyer=?,style=?,date_cols=?,rows_json=?,files_json=?,
         sheet_date=?,fabric=?,gsm=?,status=?,completed_at=?,completed_by=?,updated_at=? WHERE id=?`,
      [pick('list_name', 'list_name'), pick('buyer', 'buyer'), pick('style', 'style'),
       jDates, jRows, jFiles,
       pick('sheet_date', 'sheet_date'), pick('fabric', 'fabric'), pick('gsm', 'gsm'),
       newStatus,
       newStatus === 'completed' ? (cur.completed_at || now) : '',
       newStatus === 'completed' ? (cur.completed_by || String(req.session.userId)) : '',
       now, req.params.id]);
    res.json({ success: true, status: newStatus });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Delete — sirf admin, ya jisne khud banayi thi ──
// Attachment (image/PDF) fms_files me padi rehti hain; unhe chhedte nahi,
// kyunki wo wapas nahi aayengi aur kisi aur jagah bhi lagi ho sakti hain.
app.delete('/api/rate-lists/:id', requireAuth, requireRateListSheetEdit, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM rate_lists WHERE id=?', [req.params.id]);
    if (!rows || !rows[0]) return res.status(404).json({ error: 'Sheet not found' });
    const mine = String(rows[0].created_by || '') === String(req.session.userId);
    if (req.session.role !== 'admin' && !mine) {
      return res.status(403).json({ error: 'Only an admin or the person who created this sheet can delete it' });
    }
    await db.query('DELETE FROM rate_lists WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Complete / wapas Pending ──
app.post('/api/rate-lists/:id/status', requireAuth, requireRateListSheetEdit, async (req, res) => {
  try {
    const want = String((req.body || {}).status || '').trim();
    if (want !== 'pending' && want !== 'completed') return res.status(400).json({ error: 'status must be pending or completed' });
    const [rows] = await db.query('SELECT * FROM rate_lists WHERE id=?', [req.params.id]);
    if (!rows || !rows[0]) return res.status(404).json({ error: 'Rate list not found' });
    const now = rlNow();
    await db.query('UPDATE rate_lists SET status=?,completed_at=?,completed_by=?,updated_at=? WHERE id=?',
      [want, want === 'completed' ? now : '', want === 'completed' ? String(req.session.userId) : '', now, req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Revise — Completed sheet ki nayi copy, aaj ki date par (Harsh, 27 Oct 2026) ──
// Purani sheet bilkul waisi hi rehti hai. Copy Completed me aati hai, upar "Revised"
// likha hota hai, aur Revised tab me bhi dikhti hai. Naye rate copy ko Edit karke.
app.post('/api/rate-lists/:id/revise', requireAuth, requireRateListSheetEdit, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM rate_lists WHERE id=?', [req.params.id]);
    if (!rows || !rows[0]) return res.status(404).json({ error: 'Sheet not found' });
    const src = rows[0], now = rlNow(), uid = String(req.session.userId || '');
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);   // India ki aaj ki date
    const [result] = await db.query(
      `INSERT INTO rate_lists (list_name,buyer,style,status,date_cols,rows_json,files_json,
         created_by,created_at,updated_at,completed_at,completed_by,kind,sheet_date,fabric,gsm,
         revision,revised_at,revised_by,revised_from)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [src.list_name || '', src.buyer || '', src.style || '', 'completed',
       src.date_cols || '[]', src.rows_json || '[]', src.files_json || '[]',
       uid, now, now, now, uid, src.kind === 'cost' ? 'cost' : 'rate', today, src.fabric || '', src.gsm || '',
       String((parseInt(src.revision) || 0) + 1), now, uid, String(src.id)]);
    res.json({ success: true, id: result && result.insertId, sheet_date: today });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// ADMIN: Clear ALL delegation + checklist tasks (data wipe)
// ──────────────────────────────────────────────────────
// IMPORTANT: Manual Google-Sheet editing se data wapas aa jaata hai (app apni
// in-memory copy ko sheet me overwrite kar deta hai). Isliye clearing app ke
// through hi karni chahiye — tab serving instance ki memory bhi clear hoti hai
// aur flush khaali sheet likhta hai. Admin-only + typed confirmation zaroori.
app.post('/api/admin/clear-tasks', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { confirm, scope } = req.body || {};
    if (confirm !== 'DELETE ALL') return res.status(400).json({ error: 'Type "DELETE ALL" to confirm' });
    const result = {};
    if (!scope || scope === 'both' || scope === 'delegation') {
      const [d] = await db.query('SELECT COUNT(*) AS c FROM delegation_tasks');
      await db.query('DELETE FROM delegation_tasks');
      result.delegationDeleted = d[0].c;
    }
    if (!scope || scope === 'both' || scope === 'checklist') {
      const [c] = await db.query('SELECT COUNT(*) AS c FROM checklist_tasks');
      await db.query('DELETE FROM checklist_tasks');
      result.checklistDeleted = c[0].c;
    }
    res.json({ success: true, ...result });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════
// DEBUG ENDPOINT (remove after fixing)
// ══════════════════════════════════════════════════════
app.get('/api/debug', requireAuth, requireAdmin, async (req, res) => {
  const result = { time: new Date().toISOString(), env: {}, db: {}, tables: {} };
  result.env = {
    NODE_ENV: process.env.NODE_ENV || '(not set)',
    DB_HOST: process.env.DB_HOST || 'localhost (default)',
    DB_USER: process.env.DB_USER || 'root (default)',
    DB_NAME: process.env.DB_NAME || 'task_manager (default)',
    PORT: process.env.PORT || '3000 (default)',
  };
  try {
    await db.query('SELECT 1');
    result.db.connected = true;
    const counts = ['users','delegation_tasks','checklist_tasks','fms_sheets'];
    for (const t of counts) {
      try {
        const [[row]] = await db.query(`SELECT COUNT(*) AS c FROM ${t}`);
        result.tables[t] = row.c;
      } catch(e) { result.tables[t] = 'ERROR: ' + e.message; }
    }
    // Show users with their roles and departments
    try {
      const [users] = await db.query('SELECT id, name, role, department FROM users ORDER BY role, name');
      result.users = users;
    } catch(e) { result.users = 'ERROR: ' + e.message; }
  } catch(e) {
    result.db.connected = false;
    result.db.error = e.message;
  }
  res.json(result);
});

// ══════════════════════════════════════════════════════
// PAGES
// ══════════════════════════════════════════════════════
// User asal me /app kholta hai (index.html turant /app par bhej deta hai),
// aur ye route express.static se NAHI jaata — isliye cache ki rok yahan bhi
// alag se lagani padti hai. Warna Vercel par purana app.html chipka reh jaata
// hai aur naya deploy user tak pahunchta hi nahi.
function sendHtmlNoCache(res, file) {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.sendFile(path.join(__dirname, 'public', file), { etag: false, lastModified: false });
}
app.get('/', (req, res) => sendHtmlNoCache(res, 'index.html'));
// Auth check is handled client-side via /api/me in init() — removing server-side
// requireAuth here prevents app.html from loading if cookie has any timing/domain issue
// /app/users, /app/mis … — URL me page ka naam (Harsh, 30 Oct 2026). Sab par wahi app.html,
// page browser khud URL dekh kar kholta hai (refresh par bhi wahi page).
app.get(/^\/app(?:\/[a-z0-9-]+)?\/?$/i, (req, res) => sendHtmlNoCache(res, 'app.html'));

// On Vercel/serverless we export the app and let the platform invoke it
// as a request handler — calling app.listen() there would crash the function.
if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
  module.exports = app;
} else {
  _dbReady.finally(() => app.listen(PORT, () => {
    console.log(`\n  ✦ Task Manager: http://localhost:${PORT}`);
    console.log(`  Login: admin@admin.com / admin\n`);
  }));
  module.exports = app;
}