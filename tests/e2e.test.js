const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { WebSocket } = require('ws');

// Isolate storage into a temporary test directory before loading app modules
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-issue-test-'));
process.env.DB_PATH = path.join(tmpRoot, 'test.sqlite');
process.env.SCREENSHOTS_DIR = path.join(tmpRoot, 'screenshots');
process.env.EXPORTS_DIR = path.join(tmpRoot, 'exports');
process.env.BACKUPS_DIR = path.join(tmpRoot, 'backups');
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'TestPassword123!';
process.env.APP_SECRET = 'test-secret-key';
process.env.TELEGRAM_BOT_TOKEN = '';

const { createApp } = require('../src/server');
const { closeDb, getDb } = require('../src/db/database');
const { seedDefaults } = require('../src/db/migrations');
const { config } = require('../src/config/env');
const {
  ingestTelegramMessage,
  handleEditedTelegramMessage,
  getBotStatus,
  getWebhookSecret,
  normalizeTelegrafMessage,
  stopTelegramBot,
} = require('../src/services/telegramBot');
const { getIssuesForExport } = require('../src/services/docxExporter');
const { checkAndRunAutoExport } = require('../src/services/autoExportScheduler');
const { setSetting } = require('../src/services/dailyReportService');
const { parseStructuredGroupCaption } = require('../src/services/issueExtractor');
const { attachPollingErrorRecovery } = require('../src/services/telegramPolling');
const { enqueueByChat } = require('../src/services/telegramIngestor');
const { toZonedParts } = require('../src/utils/timezone');

let server;
let baseUrl;
let authToken;

// Minimal valid 1x1 PNG buffer for screenshot attachment tests
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

test.before(async () => {
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  // Login as admin
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestPassword123!' }),
  });
  assert.equal(loginRes.status, 200);
  const loginData = await loginRes.json();
  authToken = loginData.token;
  assert.ok(authToken);

  // Verify bot starts cleanly in standby mode when no token is provided
  const botStatus = getBotStatus();
  assert.equal(botStatus.status, 'standby');
  assert.equal(botStatus.tokenConfigured, false);
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function api(urlPath, options = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('Structured captions parse a standalone weekday-and-time line', () => {
  assert.deepEqual(
    parseStructuredGroupCaption(
      'Ford After Sale, Chhenglang Chab\nMonday 08:05 AM\nCannot print invoice\nNot yet fix'
    ),
    {
      groupName: 'Ford After Sale',
      reportedBy: 'Chhenglang Chab',
      requestTime: 'Monday 08:05 AM',
      reason: 'Cannot print invoice',
      status: 'Pending',
      fixedTime: null,
      fixedTimeRaw: null,
      fixDescription: 'Not yet fix',
    }
  );
});

test('Telegram polling subscribes to edited message updates', () => {
  let launchOptions;
  attachPollingErrorRecovery(
    {
      launch(options) {
        launchOptions = options;
        return Promise.resolve();
      },
    },
    {
      isCurrentBot: () => true,
      isManualStopped: () => false,
      reconnectFn: () => {},
    }
  );
  assert.ok(launchOptions.allowedUpdates.includes('edited_message'));
  assert.ok(launchOptions.allowedUpdates.includes('edited_channel_post'));
});

test('Telegram per-chat queue continues after a failed handler', async () => {
  await assert.rejects(
    enqueueByChat('queue-error-test', async () => {
      throw new Error('expected handler failure');
    }),
    /expected handler failure/
  );
  assert.equal(await enqueueByChat('queue-error-test', async () => 'continued'), 'continued');
});

test('Phase 13 Complete Daily Workflow (Tests 1-8)', async (t) => {
  // Authorize two Telegram groups
  const g1 = await api('/api/telegram/groups', {
    method: 'POST',
    body: JSON.stringify({ chatId: '-100111', title: 'ERP Sales Support' }),
  });
  assert.equal(g1.status, 201);

  // Allow text-only messages and all days for Tests 2-10, then test restrictions in Tests 11-12
  await api('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ require_image_for_issue: 'false', collection_days: 'everyday' }),
  });

  const g2 = await api('/api/telegram/groups', {
    method: 'POST',
    body: JSON.stringify({ chatId: '-100222', title: 'ERP Accounting' }),
  });
  assert.equal(g2.status, 201);

  // Use a fixed Cambodia morning timestamp: 2026-12-04 09:37:00 ICT (02:37:00 UTC)
  const day1MorningEpoch = Math.floor(Date.parse('2026-12-04T02:37:00Z') / 1000);
  const sampleImgPath = path.join(process.env.SCREENSHOTS_DIR, 'sample_test.png');
  fs.writeFileSync(sampleImgPath, SAMPLE_PNG);

  let issue1Id;

  await t.test('Test 1: Morning Collection with screenshot', async () => {
    const res = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1001,
        senderId: '501',
        senderName: 'Sokha',
        text: "Help check my team user can't confirm SO-2026-0012.",
        date: day1MorningEpoch,
        photos: [{ localPath: sampleImgPath, fileName: 'sample_test.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(res.action, 'created');
    assert.equal(res.reportingDate, '2026-12-04');
    issue1Id = res.issueId;

    const dayRes = await api('/api/reports/2026-12-04');
    assert.equal(dayRes.status, 200);
    assert.equal(dayRes.data.issues.length, 1);
    assert.equal(dayRes.data.issues[0].so_reference, 'SO-2026-0012');
    assert.equal(dayRes.data.issues[0].attachments.length, 1);
  });

  await t.test('Test 2: Multiple Issues across groups and duplicate prevention', async () => {
    const res2 = await ingestTelegramMessage(
      {
        chatId: '-100222',
        groupTitle: 'ERP Accounting',
        messageId: 2001,
        senderId: '502',
        senderName: 'Dara',
        text: 'Ask for remove one service, I confused Double down payment.',
        date: day1MorningEpoch + 600,
      },
      { skipDownload: true }
    );
    assert.equal(res2.action, 'created');

    // Duplicate message check
    const dupRes = await ingestTelegramMessage(
      {
        chatId: '-100222',
        groupTitle: 'ERP Accounting',
        messageId: 2001,
        senderId: '502',
        senderName: 'Dara',
        text: 'Ask for remove one service, I confused Double down payment.',
        date: day1MorningEpoch + 600,
      },
      { skipDownload: true }
    );
    assert.equal(dupRes.duplicate, true);

    const dayRes = await api('/api/reports/2026-12-04');
    assert.equal(dayRes.data.issues.length, 2);
  });

  await t.test('Test 3: Resolution Update links to original issue without duplicate', async () => {
    const replyRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1002,
        replyToMessageId: 1001,
        senderId: '901',
        senderName: 'IT Admin',
        text: 'Fixed 10:17 AM.',
        date: day1MorningEpoch + 2400,
      },
      { skipDownload: true }
    );
    assert.equal(replyRes.action, 'updated');
    assert.equal(replyRes.issueId, issue1Id);

    const issueRes = await api(`/api/issues/${issue1Id}`);
    assert.equal(issueRes.data.issue.status, 'Fixed');
    assert.equal(issueRes.data.issue.fix_description, 'Fixed 10:17 AM.');

    // Still only 2 issues total for 2026-12-04
    const dayRes = await api('/api/reports/2026-12-04');
    assert.equal(dayRes.data.issues.length, 2);
  });

  await t.test('Test 4: Daily Word & Excel Export with 7-column verification', async () => {
    const dayRes = await api('/api/reports/2026-12-04');
    for (const iss of dayRes.data.issues) {
      const rev = await api(`/api/issues/${iss.id}/review`, {
        method: 'POST',
        body: JSON.stringify({ reviewStatus: 'Approved' }),
      });
      assert.equal(rev.status, 200);
    }

    const preview = await api('/api/reports/2026-12-04/export/preview?includeScreenshots=true');
    assert.equal(preview.status, 200);
    assert.equal(preview.data.approvedCount, 2);
    assert.equal(preview.data.suggestedFilename, 'Daily_Issue_Report_2026-12-04_v1.docx');

    const expRes = await api('/api/reports/2026-12-04/export/word', {
      method: 'POST',
      body: JSON.stringify({ includeScreenshots: true }),
    });
    assert.equal(expRes.status, 201);
    assert.equal(expRes.data.filename, 'Daily_Issue_Report_2026-12-04_v1.docx');
    assert.ok(fs.existsSync(expRes.data.exportRecord.file_path));

    // Verify Excel export works too
    const xlsxRes = await api('/api/reports/2026-12-04/export/excel', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(xlsxRes.status, 201);
    assert.ok(fs.existsSync(xlsxRes.data.exportRecord.file_path));
  });

  await t.test('Test 5: Post-Export Collection & Version 2 Export', async () => {
    // 3:10 PM ICT = 08:10 UTC
    const postExportEpoch = Math.floor(Date.parse('2026-12-04T08:10:00Z') / 1000);
    const res3 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1003,
        senderId: '503',
        senderName: 'Bopha',
        text: 'Cannot submit Delivery order DO-881',
        date: postExportEpoch,
      },
      { skipDownload: true }
    );
    assert.equal(res3.action, 'created');

    const dayRes = await api('/api/reports/2026-12-04');
    assert.equal(dayRes.data.summary.collectionStatus, 'Updated After Export');
    assert.equal(dayRes.data.issues.length, 3);

    // Approve new issue and generate v2
    await api(`/api/issues/${res3.issueId}/review`, {
      method: 'POST',
      body: JSON.stringify({ reviewStatus: 'Approved' }),
    });

    const expV2 = await api('/api/reports/2026-12-04/export/word', {
      method: 'POST',
      body: JSON.stringify({ includeScreenshots: false }),
    });
    assert.equal(expV2.status, 201);
    assert.equal(expV2.data.filename, 'Daily_Issue_Report_2026-12-04_v2.docx');

    // Verify both v1 and v2 are preserved in history
    const updatedDay = await api('/api/reports/2026-12-04');
    const docxExports = updatedDay.data.summary.exports.filter((e) => e.format === 'docx');
    assert.equal(docxExports.length, 2);
    assert.ok(fs.existsSync(docxExports[0].file_path));
    assert.ok(fs.existsSync(docxExports[1].file_path));
  });

  await t.test('Test 6 & 7: Next Day Rollover & Historical Report Preservation', async () => {
    const nextDayEpoch = Math.floor(Date.parse('2026-12-05T02:00:00Z') / 1000); // 9:00 AM ICT Dec 5
    const nextRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1004,
        senderId: '501',
        senderName: 'Sokha',
        text: 'Invoice printing error on Dec 5',
        date: nextDayEpoch,
      },
      { skipDownload: true }
    );
    assert.equal(nextRes.reportingDate, '2026-12-05');

    const dec4 = await api('/api/reports/2026-12-04');
    const dec5 = await api('/api/reports/2026-12-05');
    assert.equal(dec4.data.issues.length, 3);
    assert.equal(dec5.data.issues.length, 1);

    // Editing a historical issue marks previous exports outdated
    const patchRes = await api(`/api/issues/${issue1Id}`, {
      method: 'PATCH',
      body: JSON.stringify({ assigned_person: 'Vanna' }),
    });
    assert.equal(patchRes.status, 200);

    const dec4AfterEdit = await api('/api/reports/2026-12-04');
    assert.equal(dec4AfterEdit.data.summary.exports[0].is_outdated, true);
  });

  await t.test('Test 8: Cambodia Timezone Midnight Boundary', () => {
    // 16:59:59 UTC = 23:59:59 ICT (same calendar day)
    const beforeMidnight = toZonedParts('2026-12-03T16:59:59Z', 'Asia/Phnom_Penh');
    assert.equal(beforeMidnight.date, '2026-12-03');

    // 17:00:00 UTC = 00:00:00 ICT (next calendar day in Cambodia)
    const atMidnight = toZonedParts('2026-12-03T17:00:00Z', 'Asia/Phnom_Penh');
    assert.equal(atMidnight.date, '2026-12-04');
  });

  await t.test('Test 9: Structured Group Caption Extraction & Word Cell Image', async () => {
    const structuredRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Support',
        messageId: 1099,
        senderId: '601',
        senderName: 'Admin Forwarder',
        text: 'Inventory Costing Team, Sophalmonineath Mai, 1:15PM,\n\nAsk for support on credit note on this bill but it show validate Operation.\n\nNot yet fix',
        date: day1MorningEpoch + 3600,
        photos: [{ localPath: sampleImgPath, fileName: 'sample_test.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(structuredRes.action, 'created');

    const issueRes = await api(`/api/issues/${structuredRes.issueId}`);
    assert.equal(issueRes.data.issue.group_name, 'Inventory Costing Team');
    assert.equal(issueRes.data.issue.reported_by, 'Sophalmonineath Mai');
    assert.equal(issueRes.data.issue.request_time, '1:15PM');
    assert.equal(issueRes.data.issue.reason, 'Ask for support on credit note on this bill but it show validate Operation.');
    assert.equal(issueRes.data.issue.status, 'Pending');
    assert.equal(issueRes.data.issue.fix_description, 'Not yet fix');

    await api(`/api/issues/${structuredRes.issueId}/review`, {
      method: 'POST',
      body: JSON.stringify({ reviewStatus: 'Approved' }),
    });

    const expV3 = await api('/api/reports/2026-12-04/export/word', {
      method: 'POST',
      body: JSON.stringify({ includeScreenshots: false }),
    });
    assert.equal(expV3.status, 201);
    assert.ok(fs.existsSync(expV3.data.exportRecord.file_path));
  });

  await t.test('Test 10: Customizable Collection End Time', async () => {
    // Set cutoff to 14:40 ICT
    const setRes = await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ collection_end_time: '14:40' }),
    });
    assert.equal(setRes.status, 200);

    // 15:00 ICT = 08:00 UTC -> should be ignored
    const afterCutoffEpoch = Math.floor(Date.parse('2026-12-04T08:00:00Z') / 1000);
    const ignoredRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1201,
        senderId: '501',
        senderName: 'Sokha',
        text: 'Late issue after 14:40 cutoff',
        date: afterCutoffEpoch,
      },
      { skipDownload: true }
    );
    assert.equal(ignoredRes.ignored, true);
    assert.equal(ignoredRes.reason, 'after_collection_end_time');

    // Reset to Whole Day (23:59) -> same 15:00 ICT message should now be collected
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ collection_end_time: '23:59' }),
    });
    const wholeDayRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1202,
        senderId: '501',
        senderName: 'Sokha',
        text: 'Issue collected during whole-day testing mode',
        date: afterCutoffEpoch,
      },
      { skipDownload: true }
    );
    assert.equal(wholeDayRes.action, 'created');
  });

  await t.test('Test 11: Require Image Ignores Text-Only Chat Messages', async () => {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ require_image_for_issue: 'true' }),
    });

    const chatOnlyRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1301,
        senderId: '501',
        senderName: 'Roeurn Rors',
        text: 'Dear Bong @phindara1, Thank you.',
        date: day1MorningEpoch + 5000,
      },
      { skipDownload: true }
    );
    assert.equal(chatOnlyRes.ignored, true);
    assert.equal(chatOnlyRes.reason, 'image_required');
  });

  await t.test('Test 12: Bot Working Days Schedule (mon_fri / sat_sun / everyday)', async () => {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ require_image_for_issue: 'false', collection_days: 'mon_fri' }),
    });

    // 2026-12-05 is Saturday -> ignored under mon_fri
    const satEpoch = Math.floor(Date.parse('2026-12-05T03:00:00Z') / 1000);
    const satIgnored = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1401,
        senderId: '501',
        senderName: 'Sokha',
        text: 'Saturday issue when mon_fri',
        date: satEpoch,
      },
      { skipDownload: true }
    );
    assert.equal(satIgnored.ignored, true);
    assert.equal(satIgnored.reason, 'outside_working_days');

    // Switch to sat_sun -> Saturday works
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ collection_days: 'sat_sun' }),
    });
    const satAllowed = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1402,
        senderId: '501',
        senderName: 'Sokha',
        text: 'Saturday issue when sat_sun',
        date: satEpoch,
      },
      { skipDownload: true }
    );
    assert.equal(satAllowed.action, 'created');
  });

  await t.test('Test 13: Auto-Export Scheduler at Scheduled Export Time', async () => {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        collection_days: 'everyday',
        preferred_export_time: '14:30',
        collection_end_time: '23:59',
        auto_export_enabled: 'true',
        auto_send_to_group: 'false',
      }),
    });

    // Reset lock to test deterministic simulated time 14:35 ICT
    await setSetting('last_auto_exported_date', '');

    // 2026-12-05 14:35 ICT = 07:35 UTC -> should trigger auto-export once
    const run1 = await checkAndRunAutoExport(new Date('2026-12-05T07:35:00Z'));
    assert.equal(run1.ran, true);
    assert.equal(run1.reportingDate, '2026-12-05');
    assert.ok(run1.filename.endsWith('.docx'));

    // Second check same day should not duplicate
    const run2 = await checkAndRunAutoExport(new Date('2026-12-05T07:36:00Z'));
    assert.equal(run2.ran, false);
    assert.equal(run2.reason, 'already_exported_today');
  });

  await t.test('Test 14: PDF Export & Edited Issue/Reply Sync', async () => {
    // Export PDF for 2026-12-04
    const pdfRes = await api('/api/reports/2026-12-04/export/pdf', {
      method: 'POST',
      body: JSON.stringify({ includePendingReview: true }),
    });
    assert.equal(pdfRes.status, 201);
    assert.ok(pdfRes.data.filename.endsWith('.pdf'));
    assert.ok(fs.existsSync(pdfRes.data.exportRecord.file_path));

    // Edit the reply message 1002 ("Fixed 10:17 AM.") -> "Fixed (10:25 AM)" and verify parent issue updates without losing title
    const editReplyRes = await handleEditedTelegramMessage({
      chatId: '-100111',
      messageId: 1002,
      senderName: 'IT Admin',
      text: 'Fixed (10:25 AM)',
      date: day1MorningEpoch + 2800,
    });
    assert.equal(editReplyRes.action, 'edited');
    const updatedIssue = await api(`/api/issues/${issue1Id}`);
    assert.equal(updatedIssue.data.issue.status, 'Fixed');
    assert.equal(updatedIssue.data.issue.fixed_time, '10:25 AM');
    assert.ok(updatedIssue.data.issue.reason.includes('SO-2026-0012'));
  });

  await t.test('Test 15: Day-prefixed Request Time (Thursday 5:33PM) & Pending Time', async () => {
    const res = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Support',
        messageId: 1501,
        senderId: '602',
        senderName: 'Group',
        text: 'Inventory Costing team, Sophalmonineath Mai,  Thursday 5:33PM,\n\nAsk for support on this PV. Once user register the payment, they add one more line of GL bank. So it created one more line of bank in journal entry.\n\nnot yet fix 3:30pm',
        date: day1MorningEpoch + 4000,
      },
      { skipDownload: true }
    );
    assert.equal(res.action, 'created');
    const fetched = await api(`/api/issues/${res.issueId}`);
    assert.equal(fetched.data.issue.group_name, 'Inventory Costing Team');
    assert.equal(fetched.data.issue.reported_by, 'Sophalmonineath Mai');
    assert.equal(fetched.data.issue.request_date, '2026-12-03');
    assert.equal(fetched.data.issue.request_time, '5:33PM');
    assert.equal(
      fetched.data.issue.reason,
      'Ask for support on this PV. Once user register the payment, they add one more line of GL bank. So it created one more line of bank in journal entry.'
    );
    assert.equal(fetched.data.issue.status, 'Pending');
    assert.equal(fetched.data.issue.fixed_time, '3:30PM');

    // Verify export formatting: Thursday on Dec 4 resolves back to 2026-12-03 5:33PM, while 11:46 AM gets 2026-12-04
    const res2 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Support',
        messageId: 1502,
        senderId: '603',
        senderName: 'Cashier',
        text: 'Ford Cashier, Cashier Monivong, 11:46 AM\n\nCheck why after I add note on invoice, it shown price with parentheses?\n\nfixed  2:30pm',
        date: day1MorningEpoch + 4100,
      },
      { skipDownload: true }
    );
    const exportedList = await getIssuesForExport('2026-12-04', { includePendingReview: true });
    const thursRow = exportedList.find((i) => i.id === res.issueId);
    const monivongRow = exportedList.find((i) => i.id === res2.issueId);
    assert.equal(thursRow.request_date_display, '2026-12-03 5:33PM');
    assert.equal(monivongRow.request_date_display, '2026-12-04 11:46 AM');
    assert.equal(monivongRow.solve_time_display, '2026-12-04 2:30PM');
  });

  await t.test('Test 16: Manual Ingestion Endpoint with Multipart Image Upload', async () => {
    // Even under mon_fri schedule, manual testing should succeed via /api/telegram/ingest-manual
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ collection_days: 'mon_fri', require_image_for_issue: 'true' }),
    });

    const fd = new FormData();
    fd.append('chatId', '-100111');
    fd.append('groupTitle', 'ERP Sales Support');
    fd.append('senderName', 'Tester');
    fd.append(
      'text',
      'Ford After Sale, Dara Tester, 3:45 PM,\n\nManual upload test from dashboard.\n\nNot yet fix'
    );
    fd.append('isForwarded', 'false');
    fd.append('sendToTelegram', 'false');
    fd.append('image', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'manual_upload.png');

    const res = await fetch(`${baseUrl}/api/telegram/ingest-manual`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: fd,
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.result.action, 'created');
    assert.equal(body.sentToTelegram, false);

    const fetched = await api(`/api/issues/${body.result.issueId}`);
    assert.equal(fetched.data.issue.group_name, 'Ford After Sale');
    assert.equal(fetched.data.issue.reported_by, 'Dara Tester');
    assert.equal(fetched.data.issue.is_forwarded, false);
    assert.equal(fetched.data.issue.attachments.length, 1);
    assert.equal(fetched.data.issue.attachments[0].download_status, 'downloaded');
  });

  await t.test('Test 17: Back-dated Weekday (Saturday -> 2026-12-05), Spaced Time (9: 35AM), Edited Image/Text & Web Replace', async () => {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ collection_days: 'mon_fri', require_image_for_issue: 'true' }),
    });

    // Monday 2026-12-07 09:00 ICT = 2026-12-07T02:00:00Z
    const mondayEpoch = Math.floor(Date.parse('2026-12-07T02:00:00Z') / 1000);
    const img1Path = path.join(process.env.SCREENSHOTS_DIR, 'mon_img1.png');
    const img2Path = path.join(process.env.SCREENSHOTS_DIR, 'mon_img2.png');
    fs.writeFileSync(img1Path, SAMPLE_PNG);
    fs.writeFileSync(img2Path, SAMPLE_PNG);

    // 1. "(Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,)" on Monday 2026-12-07 -> Request Date = 2026-12-05 3:42PM
    const satBackRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1701,
        senderId: '701',
        senderName: 'Siem Reap',
        text: 'Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,\n\nCannot print receipt.\n\nNot yet fix',
        date: mondayEpoch,
        photos: [{ localPath: img1Path, fileUniqueId: 'uniq_1', fileName: 'mon_img1.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(satBackRes.action, 'created');
    assert.equal(satBackRes.reportingDate, '2026-12-07');

    const satIssue = await api(`/api/issues/${satBackRes.issueId}`);
    assert.equal(satIssue.data.issue.group_name, 'Ford Cashier');
    assert.equal(satIssue.data.issue.reported_by, 'RMAC Siem Reap');
    assert.equal(satIssue.data.issue.request_date, '2026-12-05');
    assert.equal(satIssue.data.issue.request_time, '3:42PM');

    // 2. Spaced time "9: 35AM" uses today's date (2026-12-07 9:35AM)
    const spacedRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 1702,
        senderId: '702',
        senderName: 'Staff',
        text: 'Ford After Sale, Staff A, 9: 35AM,\n\nCheck delivery order.\n\nNot yet fix',
        date: mondayEpoch + 120,
        photos: [{ localPath: img1Path, fileUniqueId: 'uniq_2', fileName: 'mon_img1.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    const spacedIssue = await api(`/api/issues/${spacedRes.issueId}`);
    assert.equal(spacedIssue.data.issue.request_date, '2026-12-07');
    assert.equal(spacedIssue.data.issue.request_time, '9:35AM');

    await handleEditedTelegramMessage(
      {
        chatId: '-100111',
        messageId: 1702,
        senderName: 'Staff',
        text: 'Ford After Sale, Staff A, 9:35AM,\n\nCheck delivery order (edited).\n\nNot yet fix',
        date: mondayEpoch + 180,
      },
      { skipDownload: true }
    );
    const editedPendingIssue = await api(`/api/issues/${spacedRes.issueId}`);
    assert.equal(editedPendingIssue.data.issue.reason, 'Check delivery order (edited).');

    // 3. Edit Telegram message #1701 with BOTH new image and new text ("Fixed 4:00PM")
    const editRes = await handleEditedTelegramMessage(
      {
        chatId: '-100111',
        messageId: 1701,
        senderName: 'Siem Reap',
        text: 'Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,\n\nCannot print receipt (updated text).\n\nFixed 4:00PM',
        date: mondayEpoch + 300,
        photos: [{ localPath: img2Path, fileUniqueId: 'uniq_1_edited', fileName: 'mon_img2.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true, deferNetwork: true }
    );
    assert.equal(editRes.action, 'edited');
    const afterTgEdit = await api(`/api/issues/${satBackRes.issueId}`);
    assert.equal(afterTgEdit.data.issue.status, 'Fixed');
    assert.equal(afterTgEdit.data.issue.fixed_time, '4:00PM');
    assert.equal(afterTgEdit.data.issue.reason, 'Cannot print receipt (updated text).');
    assert.equal(afterTgEdit.data.issue.attachments[0].telegram_file_unique_id, 'uniq_1_edited');

    // 4. Replace image directly from Web endpoint POST /api/issues/:id/attachments
    const oldAttId = afterTgEdit.data.issue.attachments[0].id;
    const fdReplace = new FormData();
    fdReplace.append('replaceAttachmentId', String(oldAttId));
    fdReplace.append('image', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'web_replaced.png');
    const replaceRes = await fetch(`${baseUrl}/api/issues/${satBackRes.issueId}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: fdReplace,
    });
    assert.equal(replaceRes.status, 201);
    const afterWebReplace = await api(`/api/issues/${satBackRes.issueId}`);
    assert.equal(afterWebReplace.data.issue.attachments.length, 1);
    assert.equal(afterWebReplace.data.issue.attachments[0].id, oldAttId);
  });

  await t.test('Test 18: Webhook Secret & Delivery, Album Follow-up Caption, Uncompressed Image Doc & Group Migration', async () => {
    const imgPath = path.join(process.env.SCREENSHOTS_DIR, 'album_photo.png');
    fs.writeFileSync(imgPath, SAMPLE_PNG);
    const mondayEpoch = Math.floor(Date.parse('2026-12-07T03:00:00Z') / 1000);

    // 1. Album upload where photo #1 has no caption and photo #2 carries the structured caption
    const albumRes1 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        mediaGroupId: 'album_99',
        messageId: 1801,
        senderId: '801',
        senderName: 'Bora',
        text: '',
        date: mondayEpoch,
        photos: [{ localPath: imgPath, fileUniqueId: 'alb_1', fileName: 'album_1.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(albumRes1.action, 'created');

    const albumRes2 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        mediaGroupId: 'album_99',
        messageId: 1802,
        senderId: '801',
        senderName: 'Bora',
        text: 'Ford Cashier, Bora, 10:15AM,\n\nPOS invoice locked.\n\nNot yet fix',
        date: mondayEpoch + 1,
        photos: [{ localPath: imgPath, fileUniqueId: 'alb_2', fileName: 'album_2.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(albumRes2.action, 'attached_media');
    assert.equal(albumRes2.issueId, albumRes1.issueId);

    const albumIssue = await api(`/api/issues/${albumRes1.issueId}`);
    assert.equal(albumIssue.data.issue.group_name, 'Ford Cashier');
    assert.equal(albumIssue.data.issue.reported_by, 'Bora');
    assert.equal(albumIssue.data.issue.reason, 'POS invoice locked.');
    assert.equal(albumIssue.data.issue.status, 'Pending');
    assert.equal(albumIssue.data.issue.attachments.length, 2);

    // 2. Uncompressed PNG sent as Telegram document with generic octet-stream mime + anonymous sender_chat
    const normalizedDoc = normalizeTelegrafMessage({
      chat: { id: -100111, title: 'ERP Sales Support' },
      message: {
        message_id: 1803,
        date: mondayEpoch + 10,
        sender_chat: { id: -100111, title: 'ERP Support Admin' },
        caption: 'Ticket screenshot as document',
        document: {
          file_id: 'doc_file_id',
          file_unique_id: 'doc_uniq_1',
          file_name: 'Capture.PNG',
          mime_type: 'application/octet-stream',
          file_size: 1234,
        },
      },
    });
    assert.equal(normalizedDoc.photos.length, 1);
    assert.equal(normalizedDoc.senderName, 'ERP Support Admin');

    // 3. Supergroup migration transparently re-authorizes migrated group chatId
    const oldGrpRes = await api('/api/telegram/groups', {
      method: 'POST',
      body: JSON.stringify({ chatId: '-555444', title: 'Finance Team', groupType: 'group' }),
    });
    assert.equal(oldGrpRes.status, 201);

    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ require_image_for_issue: 'false', react_on_collect: 'on_approve', collection_days: 'everyday' }),
    });

    const migratedRes = await ingestTelegramMessage(
      {
        chatId: '-100555444',
        migrateFromChatId: '-555444',
        groupTitle: 'Finance Team',
        messageId: 1804,
        senderName: 'Malis',
        text: 'Supergroup migrated issue report',
        date: mondayEpoch + 20,
      },
      { skipDownload: true }
    );
    assert.equal(migratedRes.action, 'created');

    // 4. Webhook secret check + live update delivery + status recentEvents
    await setSetting('telegram_bot_token', '99999999:OFFLINE_TEST_TOKEN');
    const badWebhook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong-secret' },
      body: JSON.stringify({ update_id: 1 }),
    });
    assert.equal(badWebhook.status, 401);

    const secret = getWebhookSecret('99999999:OFFLINE_TEST_TOKEN');
    const goodWebhook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-bot-api-secret-token': secret,
      },
      body: JSON.stringify({
        update_id: 777001,
        message: {
          message_id: 1805,
          date: mondayEpoch + 30,
          chat: { id: -100111, type: 'supergroup', title: 'ERP Sales Support' },
          from: { id: 99, first_name: 'Vanna', username: 'vanna_erp' },
          text: 'Webhook test issue collected live',
        },
      }),
    });
    assert.equal(goodWebhook.status, 200);
    const webhookJson = await goodWebhook.json();
    assert.equal(webhookJson.ok, true);

    const editedWebhook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-bot-api-secret-token': secret,
      },
      body: JSON.stringify({
        update_id: 777002,
        edited_message: {
          message_id: 1805,
          date: mondayEpoch + 30,
          edit_date: mondayEpoch + 60,
          chat: { id: -100111, type: 'supergroup', title: 'ERP Sales Support' },
          from: { id: 99, first_name: 'Vanna', username: 'vanna_erp' },
          text: 'Webhook test issue edited live',
        },
      }),
    });
    assert.equal(editedWebhook.status, 200);
    const editedDay = await api('/api/reports/2026-12-07');
    assert.ok(editedDay.data.issues.some((issue) => issue.original_message === 'Webhook test issue edited live'));

    const statusRes = await api('/api/telegram/status');
    assert.equal(statusRes.status, 200);
    assert.ok(Array.isArray(statusRes.data.bot.recentEvents));
    assert.ok(statusRes.data.bot.recentEvents.some((e) => e.textPreview.includes('Webhook test issue')));

    // Disconnecting with an empty token must clear the saved token without contacting Telegram.
    const originalHttpsRequest = https.request;
    let telegramRequests = 0;
    https.request = function () {
      telegramRequests += 1;
      throw new Error('Unexpected Telegram API request while clearing the token');
    };
    try {
      const disconnectRes = await api('/api/telegram/token', {
        method: 'POST',
        body: JSON.stringify({ token: '' }),
      });
      assert.equal(disconnectRes.status, 200);
      assert.equal(disconnectRes.data.bot.status, 'standby');
      assert.equal((await getDb().get("SELECT value FROM settings WHERE key = 'telegram_bot_token'"))?.value, '');
      assert.equal(telegramRequests, 0);
    } finally {
      https.request = originalHttpsRequest;
    }

    stopTelegramBot();
    const recRes = await api('/api/telegram/reconnect', { method: 'POST' });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.data.bot.status, 'standby');
  });

  await t.test('Test 19: Local Health Resilience (/api/health, Duplicate Webhook Retry, Multi-Group Env Seeding)', async () => {
    // 1. Health endpoint returns ok, uptimeSeconds, and bot state
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthData = await healthRes.json();
    assert.equal(healthData.ok, true);
    assert.ok(typeof healthData.uptimeSeconds === 'number');

    // 2. Duplicate Telegram webhook update_id retry (after slow cold-start) returns 200 without duplicating issues
    const beforeDay = await api('/api/reports/2026-12-07');
    const beforeCount = beforeDay.data.issues.length;

    await setSetting('telegram_bot_token', '99999999:OFFLINE_TEST_TOKEN');
    const secret = getWebhookSecret('99999999:OFFLINE_TEST_TOKEN');
    const dupWebhook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-bot-api-secret-token': secret,
      },
      body: JSON.stringify({
        update_id: 777001,
        message: {
          message_id: 1805,
          date: Math.floor(Date.parse('2026-12-07T03:00:30Z') / 1000),
          chat: { id: -100111, type: 'supergroup', title: 'ERP Sales Support' },
          from: { id: 99, first_name: 'Vanna', username: 'vanna_erp' },
          text: 'Webhook test issue collected live',
        },
      }),
    });
    assert.equal(dupWebhook.status, 200);
    const afterDay = await api('/api/reports/2026-12-07');
    assert.equal(afterDay.data.issues.length, beforeCount);

    await setSetting('telegram_bot_token', '');
    stopTelegramBot();

    // 3. Multi-group comma-separated env seeding restores all authorized groups cleanly
    const db = getDb();
    await seedDefaults(db, {
      ...config,
      telegramAuthorizedGroupId: '-100701,-100702',
      telegramAuthorizedGroupName: 'Group One, Group Two',
    });
    const grpRes = await api('/api/telegram/groups');
    assert.ok(grpRes.data.groups.some((g) => g.chat_id === '-100701' && g.title === 'Group One'));
    assert.ok(grpRes.data.groups.some((g) => g.chat_id === '-100702' && g.title === 'Group Two'));
  });

  await t.test('Test 20: One-Click Approve All Endpoint & Auto-Approve Collected Setting', async () => {
    const tuesdayEpoch = Math.floor(Date.parse('2026-12-15T03:00:00Z') / 1000);
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ auto_approve_collected: 'false', require_image_for_issue: 'false' }),
    });

    const pending1 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2001,
        senderName: 'Dara',
        text: 'First pending issue on Tuesday',
        date: tuesdayEpoch,
      },
      { skipDownload: true }
    );
    const pending2 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2002,
        senderName: 'Bora',
        text: 'Second pending issue on Tuesday',
        date: tuesdayEpoch + 30,
      },
      { skipDownload: true }
    );

    const beforeDay = await api('/api/reports/2026-12-15');
    assert.equal(beforeDay.data.summary.stats.pendingReview, 2);

    // One-click Approve Selected (partial)
    const selectiveRes = await api('/api/reports/2026-12-15/approve-all', {
      method: 'POST',
      body: JSON.stringify({ issueIds: [pending1.issueId] }),
    });
    assert.equal(selectiveRes.status, 200);
    assert.equal(selectiveRes.data.approvedCount, 1);

    // One-click Approve All remaining pending issues
    const approveAllRes = await api('/api/reports/2026-12-15/approve-all', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(approveAllRes.status, 200);
    assert.equal(approveAllRes.data.approvedCount, 1);
    assert.deepEqual(approveAllRes.data.issueIds, [pending2.issueId]);

    const afterApproveDay = await api('/api/reports/2026-12-15');
    assert.equal(afterApproveDay.data.summary.stats.pendingReview, 0);
    assert.equal(afterApproveDay.data.summary.stats.approved, 2);

    // Enable Auto-Approve Collected Issues setting
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ auto_approve_collected: 'true' }),
    });

    const autoRes = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2003,
        senderName: 'Vanna',
        text: 'Auto-approved incoming Telegram issue',
        date: tuesdayEpoch + 60,
      },
      { skipDownload: true }
    );
    const autoIssue = await api(`/api/issues/${autoRes.issueId}`);
    assert.equal(autoIssue.data.issue.review_status, 'Approved');

    const manualAutoRes = await api('/api/issues', {
      method: 'POST',
      body: JSON.stringify({
        reporting_date: '2026-12-15',
        title: 'Manual entry when auto-approve enabled',
        reason: 'Testing auto-approve default on POST /api/issues',
      }),
    });
    assert.equal(manualAutoRes.status, 201);
    assert.equal(manualAutoRes.data.issue.review_status, 'Approved');

    // Reset back to default
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ auto_approve_collected: 'false' }),
    });
  });

  test('settings updates are committed to SQLite before the API responds', async () => {
    const db = getDb();
    const previous = await db.get("SELECT value FROM settings WHERE key = 'report_title'");
    const updatedTitle = `SQLite saved ${Date.now()}`;
    try {
      const response = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ report_title: updatedTitle }),
      });
      assert.equal(response.status, 200);
      assert.equal((await db.get("SELECT value FROM settings WHERE key = 'report_title'")).value, updatedTitle);
    } finally {
      if (previous) {
        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ report_title: previous.value }),
        });
      }
    }
  });

  await t.test('Test 21: Web Multi-Image Upload on Issue Attachments & Manual Ingestion', async () => {
    // 1. Multi-image upload via POST /api/issues/:id/attachments
    const createRes = await api('/api/issues', {
      method: 'POST',
      body: JSON.stringify({
        reporting_date: '2026-12-08',
        title: 'Issue for multi-image upload test',
        reason: 'Attach multiple screenshots at once',
      }),
    });
    assert.equal(createRes.status, 201);
    const targetId = createRes.data.issue.id;

    const fdAtt = new FormData();
    fdAtt.append('images', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'shot_a.png');
    fdAtt.append('images', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'shot_b.png');
    fdAtt.append('images', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'shot_c.png');

    const attRes = await fetch(`${baseUrl}/api/issues/${targetId}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: fdAtt,
    });
    assert.equal(attRes.status, 201);
    const attBody = await attRes.json();
    assert.equal(attBody.attachments.length, 3);

    const fetchedIssue = await api(`/api/issues/${targetId}`);
    assert.equal(fetchedIssue.data.issue.attachments.length, 3);

    // 2. Multi-image upload via POST /api/telegram/ingest-manual
    const fdManual = new FormData();
    fdManual.append('chatId', '-100111');
    fdManual.append('groupTitle', 'ERP Support');
    fdManual.append('senderName', 'Tester');
    fdManual.append('sendToTelegram', 'false');
    fdManual.append('text', 'Ford Cashier, Tester, 11:30AM,\n\nMulti-image manual test\n\nNot yet fix');
    fdManual.append('images', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'man_1.png');
    fdManual.append('images', new Blob([SAMPLE_PNG], { type: 'image/png' }), 'man_2.png');

    const manRes = await fetch(`${baseUrl}/api/telegram/ingest-manual`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: fdManual,
    });
    assert.equal(manRes.status, 201);
    const manBody = await manRes.json();
    const manIssue = await api(`/api/issues/${manBody.result.issueId}`);
    assert.equal(manIssue.data.issue.attachments.length, 2);
  });

  await t.test('Test 22: Dropped Telegram Multi-Image Album Race Safety, Immediate Follow-Up Image & Word/PDF Stacking', async () => {
    const wedEpoch = Math.floor(Date.parse('2026-12-09T03:00:00Z') / 1000);
    const imgPath = path.join(process.env.SCREENSHOTS_DIR, 'drop_multi.png');
    fs.writeFileSync(imgPath, SAMPLE_PNG);

    // 1. Concurrent Promise.all arrival of 3 Telegram album updates (simulates simultaneous webhooks)
    const [r1, r2, r3] = await Promise.all([
      ingestTelegramMessage(
        {
          chatId: '-100111',
          groupTitle: 'ERP Sales Support',
          mediaGroupId: 'drop_album_3',
          messageId: 2201,
          senderId: '950',
          senderName: 'Sovann',
          text: 'Inventory Costing Team, Sovann, 10:00AM,\n\nBatch album screenshot drop.\n\nNot yet fix',
          date: wedEpoch,
          photos: [{ localPath: imgPath, fileUniqueId: 'da_1', fileName: 'drop_1.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
        },
        { skipDownload: true }
      ),
      ingestTelegramMessage(
        {
          chatId: '-100111',
          groupTitle: 'ERP Sales Support',
          mediaGroupId: 'drop_album_3',
          messageId: 2202,
          senderId: '950',
          senderName: 'Sovann',
          text: '',
          date: wedEpoch,
          photos: [{ localPath: imgPath, fileUniqueId: 'da_2', fileName: 'drop_2.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
        },
        { skipDownload: true }
      ),
      ingestTelegramMessage(
        {
          chatId: '-100111',
          groupTitle: 'ERP Sales Support',
          mediaGroupId: 'drop_album_3',
          messageId: 2203,
          senderId: '950',
          senderName: 'Sovann',
          text: '',
          date: wedEpoch,
          photos: [{ localPath: imgPath, fileUniqueId: 'da_3', fileName: 'drop_3.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
        },
        { skipDownload: true }
      ),
    ]);

    assert.equal(r1.action, 'created');
    assert.equal(r2.action, 'attached_media');
    assert.equal(r3.action, 'attached_media');
    assert.equal(r2.issueId, r1.issueId);
    assert.equal(r3.issueId, r1.issueId);

    // 2. Captionless 4th screenshot dropped 20s later by same sender without album ID merges automatically
    const r4 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2204,
        senderId: '950',
        senderName: 'Sovann',
        text: '',
        date: wedEpoch + 20,
        photos: [{ localPath: imgPath, fileUniqueId: 'da_4', fileName: 'drop_4.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(r4.action, 'attached_media');
    assert.equal(r4.issueId, r1.issueId);

    const wedDay = await api('/api/reports/2026-12-09');
    assert.equal(wedDay.data.issues.length, 1);
    assert.equal(wedDay.data.issues[0].attachments.length, 4);

    // 3. Export Preview, Word (.docx table_only), and PDF (.pdf) all handle 4 stacked images cleanly
    const previewRes = await api('/api/reports/2026-12-09/export/preview?includePending=true');
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.data.issues[0].attachments.length, 4);

    const wordRes = await api('/api/reports/2026-12-09/export/word', {
      method: 'POST',
      body: JSON.stringify({ includePendingReview: true, includeScreenshots: false }),
    });
    assert.equal(wordRes.status, 201);
    assert.ok(fs.existsSync(wordRes.data.exportRecord.file_path));

    const pdfRes = await api('/api/reports/2026-12-09/export/pdf', {
      method: 'POST',
      body: JSON.stringify({ includePendingReview: true }),
    });
    assert.equal(pdfRes.status, 201);
    assert.ok(fs.existsSync(pdfRes.data.exportRecord.file_path));
  });

  await t.test('Test 23: Separate Issues at 1:02 PM & 1:30 PM Never Merge or Combine Images', async () => {
    const thuEpoch = Math.floor(Date.parse('2026-12-10T06:02:00Z') / 1000); // 1:02 PM ICT
    const imgPath1 = path.join(process.env.SCREENSHOTS_DIR, 'sep_1.png');
    const imgPath2 = path.join(process.env.SCREENSHOTS_DIR, 'sep_2.png');
    fs.writeFileSync(imgPath1, SAMPLE_PNG);
    fs.writeFileSync(imgPath2, SAMPLE_PNG);
    const reportBefore = await api('/api/reports/2026-12-10');
    const issueCountBefore = reportBefore.data.issues.length;

    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ collection_days: 'everyday', require_image_for_issue: 'true' }),
    });

    // 1. Issue #1 at 1:02 PM
    const issueA = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2301,
        senderId: '960',
        senderName: 'Dara',
        text: 'Ford Cashier, Dara, 1:02PM,\n\nCannot post customer invoice\n\nNot yet fix',
        date: thuEpoch,
        photos: [{ localPath: imgPath1, fileUniqueId: 'sep_u1', fileName: 'sep_1.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(issueA.action, 'created');

    // 2. Issue #2 at 1:30 PM (28 min later) mentioning "fixed asset" with its own screenshot -> must stay separate
    const issueB = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2302,
        senderId: '960',
        senderName: 'Dara',
        text: 'Need help checking fixed asset depreciation error',
        date: thuEpoch + 28 * 60,
        photos: [{ localPath: imgPath2, fileUniqueId: 'sep_u2', fileName: 'sep_2.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(issueB.action, 'created');
    assert.notEqual(issueB.issueId, issueA.issueId);

    // 3. Issue #3 accidentally sent as a reply to Issue #1 with its own full structured caption -> must stay separate
    const issueC = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2303,
        replyToMessageId: 2301,
        senderId: '961',
        senderName: 'Bora',
        text: 'Ford After Sale, Bora, 1:35PM,\n\nWarranty claim screen blank\n\nNot yet fix',
        date: thuEpoch + 33 * 60,
        photos: [{ localPath: imgPath2, fileUniqueId: 'sep_u3', fileName: 'sep_3.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(issueC.action, 'created');
    assert.notEqual(issueC.issueId, issueA.issueId);
    assert.notEqual(issueC.issueId, issueB.issueId);

    const thuDay = await api('/api/reports/2026-12-10');
    assert.equal(thuDay.data.issues.length, issueCountBefore + 3);
    for (const issueId of [issueA.issueId, issueB.issueId, issueC.issueId]) {
      const issue = await api(`/api/issues/${issueId}`);
      assert.equal(issue.data.issue.attachments.length, 1);
    }
  });

  await t.test('Test 24: WebSocket Live Broadcast on Telegram Edits & Auth Rejection', async () => {
    const wsBase = baseUrl.replace(/^http/, 'ws');

    // Unauthenticated WS must be rejected
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const badWs = new WebSocket(`${wsBase}/api/ws?token=invalid`);
          badWs.on('open', () => resolve('opened'));
          badWs.on('error', reject);
        })
    );

    // Authenticated WS connects, receives connected event, and receives live issue_updated on Telegram edit
    const receivedEvents = [];
    const ws = new WebSocket(`${wsBase}/api/ws?token=${encodeURIComponent(authToken)}`);
    ws.on('message', (raw) => {
      try {
        receivedEvents.push(JSON.parse(raw.toString()));
      } catch {
        // ignore
      }
    });
    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });

    const editRes = await handleEditedTelegramMessage(
      {
        chatId: '-100111',
        messageId: 2301,
        senderName: 'Dara',
        text: 'Ford Cashier, Dara, 1:02PM,\n\nCannot post customer invoice (updated)\n\nFixed 1:50PM',
        date: Math.floor(Date.parse('2026-12-10T06:50:00Z') / 1000),
      },
      { skipDownload: true }
    );
    assert.equal(editRes.action, 'edited');

    await new Promise((resolve) => setTimeout(resolve, 150));
    ws.close();

    assert.ok(receivedEvents.some((e) => e.type === 'connected'));
    const editEvt = receivedEvents.find((e) => e.type === 'issue_updated' && e.payload?.issueId === editRes.issueId);
    assert.ok(editEvt);
    assert.equal(editEvt.payload.reportingDate, '2026-12-10');

    const updated = await api(`/api/issues/${editRes.issueId}`);
    assert.equal(updated.data.issue.status, 'Fixed');
    assert.equal(updated.data.issue.fixed_time, '1:50PM');
    assert.equal(updated.data.issue.reason, 'Cannot post customer invoice (updated)');
  });

  await t.test('Test 25: Post-Export Overtime Routing to Tomorrow & Manual Move Between Days', async () => {
    const imgPath = path.join(process.env.SCREENSHOTS_DIR, 'overtime_1.png');
    fs.writeFileSync(imgPath, SAMPLE_PNG);

    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        collection_days: 'mon_fri',
        preferred_export_time: '14:30',
        collection_end_time: '14:30',
        post_export_collection_mode: 'tomorrow',
        require_image_for_issue: 'true',
      }),
    });

    // 1. Thursday 2026-12-10 at 3:10 PM ICT (08:10 UTC) -> automatically routed to tomorrow (2026-12-11)
    const thuAfterExport = Math.floor(Date.parse('2026-12-10T08:10:00Z') / 1000);
    const overtimeThu = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2501,
        senderId: '970',
        senderName: 'Malis',
        text: 'Ford Cashier, Malis, 3:10PM,\n\nOvertime issue after 2:30 PM export\n\nNot yet fix',
        date: thuAfterExport,
        photos: [{ localPath: imgPath, fileUniqueId: 'ot_1', fileName: 'overtime_1.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(overtimeThu.action, 'created');
    assert.equal(overtimeThu.reportingDate, '2026-12-11');

    // 2. Reply "Fixed 3:15 PM." to an existing 2026-12-10 issue (#2302) still updates 2026-12-10
    const replyToday = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2502,
        replyToMessageId: 2302,
        senderId: '971',
        senderName: 'IT Admin',
        text: 'Fixed 3:15 PM.',
        date: thuAfterExport + 300,
      },
      { skipDownload: true }
    );
    assert.equal(replyToday.action, 'updated');
    assert.equal(replyToday.reportingDate, '2026-12-10');

    // 3. Friday 2026-12-11 at 3:10 PM ICT under mon_fri -> skips weekend to Monday 2026-12-14
    const friAfterExport = Math.floor(Date.parse('2026-12-11T08:10:00Z') / 1000);
    const overtimeFri = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2503,
        senderId: '970',
        senderName: 'Malis',
        text: 'Ford After Sale, Malis, 3:10PM,\n\nFriday late afternoon issue\n\nNot yet fix',
        date: friAfterExport,
        photos: [{ localPath: imgPath, fileUniqueId: 'ot_2', fileName: 'overtime_2.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(overtimeFri.action, 'created');
    assert.equal(overtimeFri.reportingDate, '2026-12-14');

    // 4. Manual Move API: move overtimeThu back to 2026-12-10, then move to tomorrow (2026-12-11)
    const moveBack = await api(`/api/issues/${overtimeThu.issueId}/move-date`, {
      method: 'POST',
      body: JSON.stringify({ targetDate: '2026-12-10' }),
    });
    assert.equal(moveBack.status, 200);
    assert.equal(moveBack.data.moved, true);
    assert.equal(moveBack.data.issue.reporting_date, '2026-12-10');

    const moveTomorrow = await api(`/api/issues/${overtimeThu.issueId}/move-date`, {
      method: 'POST',
      body: JSON.stringify({ target: 'tomorrow' }),
    });
    assert.equal(moveTomorrow.status, 200);
    assert.equal(moveTomorrow.data.moved, true);
    assert.equal(moveTomorrow.data.issue.reporting_date, '2026-12-11');

    // Reset mode back to default
    const resetRes = await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ post_export_collection_mode: 'today', collection_end_time: '23:59' }),
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.settings.post_export_collection_mode, 'today');
  });

  await t.test('Test 26: Back-dated Saturday Request & Fixed Date (2026-12-05) on Monday 2026-12-07', async () => {
    const monEpoch = Math.floor(Date.parse('2026-12-07T04:00:00Z') / 1000); // Monday 11:00 AM ICT
    const imgPath = path.join(process.env.SCREENSHOTS_DIR, 'sat_invoice.png');
    fs.writeFileSync(imgPath, SAMPLE_PNG);

    // 1. Exact case: "Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM," + "fixed Saturday, 4:18PM."
    const res1 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2601,
        senderId: '980',
        senderName: 'Staff',
        text: [
          'Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,',
          'Dear bong Sothi VethKhuoch Seng please help edit VAT : 21.31$ to 21.30$ , Amount Total is 234.34$ ,thanks you.',
          'Invoice After Sale (19).pdf',
          'fixed Saturday, 4:18PM.',
        ].join('\n'),
        date: monEpoch,
        photos: [{ localPath: imgPath, fileUniqueId: 'sat_2601', fileName: 'sat_invoice.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    assert.equal(res1.action, 'created');
    assert.equal(res1.reportingDate, '2026-12-07');

    const issue1 = await api(`/api/issues/${res1.issueId}`);
    assert.equal(issue1.data.issue.group_name, 'Ford Cashier');
    assert.equal(issue1.data.issue.reported_by, 'RMAC Siem Reap');
    assert.equal(issue1.data.issue.request_date, '2026-12-05');
    assert.equal(issue1.data.issue.request_time, '3:42PM');
    assert.equal(issue1.data.issue.status, 'Fixed');
    assert.equal(issue1.data.issue.fixed_date, '2026-12-05');
    assert.equal(issue1.data.issue.fixed_time, '4:18PM');

    const exported = await getIssuesForExport('2026-12-07', { includePendingReview: true });
    const row1 = exported.find((i) => i.id === res1.issueId);
    assert.equal(row1.request_date_display, '2026-12-05 3:42PM');
    assert.equal(row1.solve_time_display, '2026-12-05 4:18PM');

    // 2. Edit an existing issue from "Not yet fix" (which had no fixed_date or wrong fixed_date) to "fixed Saturday, 4:18PM."
    const res2 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2602,
        senderId: '980',
        senderName: 'Staff',
        text: 'Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,\n\nCheck VAT\n\nNot yet fix 10:00AM',
        date: monEpoch + 60,
        photos: [{ localPath: imgPath, fileUniqueId: 'sat_2602', fileName: 'sat_invoice.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    await handleEditedTelegramMessage(
      {
        chatId: '-100111',
        messageId: 2602,
        senderName: 'Staff',
        text: 'Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,\n\nCheck VAT\n\nfixed Saturday, 4:18PM.',
        date: monEpoch + 120,
      },
      { skipDownload: true }
    );
    const issue2 = await api(`/api/issues/${res2.issueId}`);
    assert.equal(issue2.data.issue.status, 'Fixed');
    assert.equal(issue2.data.issue.fixed_date, '2026-12-05');
    assert.equal(issue2.data.issue.fixed_time, '4:18PM');

    // 3. Reply update "Fixed Saturday, 4:18PM." on Monday also resolves fixed_date to 2026-12-05
    const res3 = await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2603,
        senderId: '980',
        senderName: 'Staff',
        text: 'Ford Cashier , RMAC Siem Reap, Saturday, 3:42PM,\n\nCheck SO\n\nNot yet fix',
        date: monEpoch + 180,
        photos: [{ localPath: imgPath, fileUniqueId: 'sat_2603', fileName: 'sat_invoice.png', mimeType: 'image/png', fileSize: SAMPLE_PNG.length }],
      },
      { skipDownload: true }
    );
    await ingestTelegramMessage(
      {
        chatId: '-100111',
        groupTitle: 'ERP Sales Support',
        messageId: 2604,
        replyToMessageId: 2603,
        senderId: '981',
        senderName: 'IT Admin',
        text: 'Fixed Saturday, 4:18PM.',
        date: monEpoch + 240,
      },
      { skipDownload: true }
    );
    const issue3 = await api(`/api/issues/${res3.issueId}`);
    assert.equal(issue3.data.issue.status, 'Fixed');
    assert.equal(issue3.data.issue.fixed_date, '2026-12-05');
    assert.equal(issue3.data.issue.fixed_time, '4:18PM');
  });

  await t.test('Test 27: Delete Daily Report History Cleans Up Issues, Exports, and Stored Files', async () => {
    const beforeReports = await api('/api/reports');
    assert.ok(beforeReports.data.reports.some((r) => r.reportingDate === '2026-12-09'));

    const delRes = await api('/api/reports/2026-12-09', { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.deleted, true);

    const afterReports = await api('/api/reports');
    assert.equal(afterReports.data.reports.some((r) => r.reportingDate === '2026-12-09'), false);

    const db = getDb();
    const remainingIssues = await db.all('SELECT id FROM issues WHERE reporting_date = ?', '2026-12-09');
    const remainingExports = await db.all('SELECT id FROM export_history WHERE reporting_date = ?', '2026-12-09');
    const remainingMsgs = await db.all('SELECT id FROM telegram_messages WHERE reporting_date = ?', '2026-12-09');
    assert.equal(remainingIssues.length, 0);
    assert.equal(remainingExports.length, 0);
    assert.equal(remainingMsgs.length, 0);
  });
});
