const OWNER_CHAT_ID = '542053490';
const MAX_BOT_API_BYTES = 20 * 1024 * 1024;
const VALID_STATUSES = new Set(['queued', 'in_progress', 'done', 'needs_info', 'failed', 'cancelled']);

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function nowIso(unixSec = null) {
  const ms = unixSec ? Number(unixSec) * 1000 : Date.now();
  return new Date(ms).toISOString();
}

function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i += 1) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function sanitizeFilename(name, fallback = 'attachment.bin') {
  const cleaned = String(name || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned ? cleaned.slice(0, 140) : fallback;
}

async function getConfigMap(env) {
  try {
    const res = await env.DB.prepare('SELECT k, v FROM config').all();
    const out = {};
    for (const r of res.results || []) out[r.k] = r.v;
    return out;
  } catch {
    return {};
  }
}

async function setConfig(env, k, v) {
  await env.DB.prepare(
    'INSERT INTO config (k, v, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at'
  )
    .bind(k, String(v ?? ''), nowIso())
    .run();
}

async function tgCall(env, method, payload = {}) {
  if (!env.BOCHKA_DEV_BOT_TOKEN) {
    throw new Error('BOCHKA_DEV_BOT_TOKEN is not configured');
  }
  const res = await fetch(`https://api.telegram.org/bot${env.BOCHKA_DEV_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({ ok: false }));
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram API ${method} failed: ${res.status} ${data.description || ''}`);
  }
  return data.result;
}

async function replyInChat(env, chatId, text, { threadId = null, replyToMessageId = null, taskId = null, sender = 'Muse Dev' } = {}) {
  const payload = {
    chat_id: String(chatId),
    text: String(text || '').slice(0, 4000),
    disable_web_page_preview: true,
  };
  if (threadId != null) payload.message_thread_id = Number(threadId);
  if (replyToMessageId != null) payload.reply_to_message_id = Number(replyToMessageId);
  const sent = await tgCall(env, 'sendMessage', payload);
  await env.DB.prepare(
    'INSERT INTO outbox_log (task_id, chat_id, sender_agent, text_body, telegram_msg_id, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
  )
    .bind(taskId, String(chatId), sender, payload.text, Number(sent.message_id || 0), nowIso(sent.date))
    .run();
  return sent;
}

function extractAttachment(msg) {
  if (!msg) return null;
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1];
    return {
      file_id: p.file_id,
      file_unique_id: p.file_unique_id || '',
      media_kind: 'photo',
      file_name: `screenshot_${msg.message_id || Date.now()}.jpg`,
      mime_type: 'image/jpeg',
      file_size: Number(p.file_size || 0),
    };
  }
  if (msg.document) {
    const d = msg.document;
    return {
      file_id: d.file_id,
      file_unique_id: d.file_unique_id || '',
      media_kind: 'document',
      file_name: sanitizeFilename(d.file_name, `doc_${msg.message_id || Date.now()}.bin`),
      mime_type: d.mime_type || 'application/octet-stream',
      file_size: Number(d.file_size || 0),
    };
  }
  if (msg.video) {
    const v = msg.video;
    return {
      file_id: v.file_id,
      file_unique_id: v.file_unique_id || '',
      media_kind: 'video',
      file_name: sanitizeFilename(v.file_name, `video_${msg.message_id || Date.now()}.mp4`),
      mime_type: v.mime_type || 'video/mp4',
      file_size: Number(v.file_size || 0),
    };
  }
  if (msg.voice) {
    const vc = msg.voice;
    return {
      file_id: vc.file_id,
      file_unique_id: vc.file_unique_id || '',
      media_kind: 'voice',
      file_name: `voice_${msg.message_id || Date.now()}.ogg`,
      mime_type: vc.mime_type || 'audio/ogg',
      file_size: Number(vc.file_size || 0),
    };
  }
  if (msg.audio) {
    const a = msg.audio;
    return {
      file_id: a.file_id,
      file_unique_id: a.file_unique_id || '',
      media_kind: 'audio',
      file_name: sanitizeFilename(a.file_name, `audio_${msg.message_id || Date.now()}.mp3`),
      mime_type: a.mime_type || 'audio/mpeg',
      file_size: Number(a.file_size || 0),
    };
  }
  return null;
}

function isServiceMessage(msg) {
  return Boolean(
    msg.new_chat_members ||
      msg.left_chat_member ||
      msg.new_chat_title ||
      msg.new_chat_photo ||
      msg.delete_chat_photo ||
      msg.group_chat_created ||
      msg.supergroup_chat_created ||
      msg.migrate_to_chat_id ||
      msg.migrate_from_chat_id ||
      msg.pinned_message ||
      msg.forum_topic_created ||
      msg.forum_topic_edited ||
      msg.forum_topic_closed ||
      msg.forum_topic_reopened
  );
}

function parseCommand(text) {
  const m = String(text || '').trim().match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+(.*))?$/i);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), arg: String(m[2] || '').trim() };
}

function senderDisplay(msg) {
  const u = msg.from || {};
  const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return full || u.username || `user_${u.id || 'unknown'}`;
}

function statusEmoji(st) {
  return (
    {
      queued: '⏳',
      in_progress: '⚙️',
      done: '✅',
      needs_info: '❓',
      failed: '❌',
      cancelled: '🚫',
    }[st] || '•'
  );
}

function requireMuseAuth(request, env) {
  if (!env.MUSE_API_KEY) return false;
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const xKey = request.headers.get('x-muse-key') || '';
  const provided = bearer || xKey;
  return safeEqual(provided, env.MUSE_API_KEY);
}

async function attachFilesToTasks(env, tasks) {
  if (!tasks.length) return tasks;
  const ids = tasks.map((t) => t.id);
  const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(',');
  const attRes = await env.DB.prepare(`SELECT * FROM attachments WHERE task_id IN (${placeholders}) ORDER BY id ASC`)
    .bind(...ids)
    .all();
  const byTask = {};
  for (const a of attRes.results || []) {
    if (!byTask[a.task_id]) byTask[a.task_id] = [];
    byTask[a.task_id].push({
      ...a,
      download_path: `/api/file/${a.id}?download=1`,
    });
  }
  return tasks.map((t) => {
    let links = [];
    try {
      links = t.result_links_json ? JSON.parse(t.result_links_json) : [];
    } catch {
      links = [];
    }
    return {
      ...t,
      result_links: links,
      attachments: byTask[t.id] || [],
    };
  });
}

async function handleWebhook(request, env) {
  if (!env.BOCHKA_DEV_WEBHOOK_SECRET) {
    return jsonResp({ ok: false, error: 'Webhook secret not configured' }, 503);
  }
  const tgSecret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!safeEqual(tgSecret, env.BOCHKA_DEV_WEBHOOK_SECRET)) {
    return jsonResp({ ok: false, error: 'Forbidden' }, 403);
  }

  const update = await request.json().catch(() => null);
  if (!update) return jsonResp({ ok: false, error: 'Invalid JSON' }, 400);

  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat || msg.from?.is_bot || isServiceMessage(msg)) {
    return jsonResp({ ok: true, ignored: true });
  }

  const chatId = String(msg.chat.id);
  const chatType = String(msg.chat.type || '');
  const senderId = String(msg.from?.id || '');
  const isOwner = senderId === OWNER_CHAT_ID;
  const threadId = msg.message_thread_id != null ? Number(msg.message_thread_id) : null;
  const rawText = String(msg.text || msg.caption || '').trim();
  const cmdInfo = parseCommand(rawText);
  const cfg = await getConfigMap(env);
  const targetGroupId = cfg.target_group_id || '';
  const isBoundGroup = Boolean(targetGroupId && chatId === targetGroupId);

  if (cmdInfo?.cmd === 'bind') {
    if (!isOwner) return jsonResp({ ok: true, ignored: true });
    if (chatType !== 'group' && chatType !== 'supergroup') {
      await replyInChat(env, chatId, 'Добавь меня в рабочую группу команды и отправь там /bind.', {
        threadId,
        replyToMessageId: msg.message_id,
      });
      return jsonResp({ ok: true });
    }
    await setConfig(env, 'target_group_id', chatId);
    await setConfig(env, 'paused', '0');
    await replyInChat(
      env,
      chatId,
      `✅ Рабочая группа БОЧКИ привязана (chat_id: ${chatId}).\nТеперь любое сообщение или скриншот здесь автоматически уходит в очередь разработчика Muse 24/7.\n\n⚠️ Важно: проверь, что в @BotFather выключен Group Privacy (Turn off), чтобы я видел все сообщения без @упоминания.`,
      { threadId, replyToMessageId: msg.message_id }
    );
    return jsonResp({ ok: true, bound_chat_id: chatId });
  }

  if (!isBoundGroup && !(isOwner && chatType === 'private')) {
    return jsonResp({ ok: true, ignored: true });
  }

  if (cmdInfo) {
    if (cmdInfo.cmd === 'start' || cmdInfo.cmd === 'help') {
      const helpText = [
        '🛠 БОЧКА Dev (Muse 24/7)',
        '',
        'Просто напиши сюда текстом, что поправить в игре (или кинь скриншот/видео бага с подписью).',
        'Я передам правку агенту 24/7, он проверит сборку, выкатит на bochka.quest и скинет сюда готовую ссылку.',
        '',
        'Команды:',
        '/status — статус очереди и текущая версия на проде',
        '/queue — последние 10 правок',
        ...(isOwner ? ['/pause / /resume — пауза автоприёма', '/cancel <id> — отменить правку', '/bind — привязать эту группу'] : []),
      ].join('\n');
      await replyInChat(env, chatId, helpText, { threadId, replyToMessageId: msg.message_id });
      return jsonResp({ ok: true });
    }

    if (cmdInfo.cmd === 'pause' || cmdInfo.cmd === 'resume') {
      if (!isOwner) return jsonResp({ ok: true, ignored: true });
      const val = cmdInfo.cmd === 'pause' ? '1' : '0';
      await setConfig(env, 'paused', val);
      await replyInChat(env, chatId, val === '1' ? '⏸ Автоприём правок поставлен на паузу.' : '▶️ Автоприём правок возобновлён.', {
        threadId,
        replyToMessageId: msg.message_id,
      });
      return jsonResp({ ok: true });
    }

    if (cmdInfo.cmd === 'cancel') {
      if (!isOwner) return jsonResp({ ok: true, ignored: true });
      const tid = Number(cmdInfo.arg);
      if (!Number.isInteger(tid) || tid <= 0) {
        await replyInChat(env, chatId, 'Укажи номер задачи: /cancel 12', { threadId, replyToMessageId: msg.message_id });
        return jsonResp({ ok: true });
      }
      await env.DB.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ?1 WHERE id = ?2").bind(nowIso(), tid).run();
      await replyInChat(env, chatId, `🚫 Правка #${tid} отменена.`, { threadId, replyToMessageId: msg.message_id });
      return jsonResp({ ok: true });
    }

    if (cmdInfo.cmd === 'status') {
      const countsRes = await env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status').all();
      const counts = {};
      for (const r of countsRes.results || []) counts[r.status] = Number(r.cnt || 0);
      const txt = [
        `📊 Очередь БОЧКА Dev (${cfg.paused === '1' ? 'НА ПАУЗЕ' : 'АКТИВНА 24/7'})`,
        `⏳ В очереди: ${counts.queued || 0} · ⚙️ В работе: ${counts.in_progress || 0} · ✅ Готово: ${counts.done || 0} · ❌ Ошибки: ${counts.failed || 0}`,
        `🚀 Последний релиз: ${cfg.last_version_tag || 'v20.26-rf'}${cfg.last_commit_sha ? ` (${cfg.last_commit_sha})` : ''}`,
        '🌐 Прод: https://bochka.quest',
      ].join('\n');
      await replyInChat(env, chatId, txt, { threadId, replyToMessageId: msg.message_id });
      return jsonResp({ ok: true });
    }

    if (cmdInfo.cmd === 'queue') {
      const rows = await env.DB.prepare('SELECT id, status, sender_name, text_body FROM tasks ORDER BY id DESC LIMIT 10').all();
      const items = rows.results || [];
      if (!items.length) {
        await replyInChat(env, chatId, 'Очередь правок пока пуста.', { threadId, replyToMessageId: msg.message_id });
        return jsonResp({ ok: true });
      }
      const lines = ['📋 Последние правки:'];
      for (const r of items) {
        const snippet = String(r.text_body || '[медиа]').replace(/\s+/g, ' ').slice(0, 70);
        lines.push(`${statusEmoji(r.status)} #${r.id} (${r.sender_name || 'team'}): ${snippet}`);
      }
      await replyInChat(env, chatId, lines.join('\n'), { threadId, replyToMessageId: msg.message_id });
      return jsonResp({ ok: true });
    }

    return jsonResp({ ok: true });
  }

  if (!isBoundGroup) {
    return jsonResp({ ok: true, ignored: true });
  }

  if (cfg.paused === '1') {
    return jsonResp({ ok: true, paused: true });
  }

  const att = extractAttachment(msg);
  if (!rawText && !att) {
    return jsonResp({ ok: true, ignored: true });
  }

  const existing = await env.DB.prepare('SELECT id FROM tasks WHERE chat_id = ?1 AND message_id = ?2')
    .bind(chatId, Number(msg.message_id))
    .first();
  if (existing && update.edited_message) {
    await env.DB.prepare('UPDATE tasks SET text_body = ?1, updated_at = ?2 WHERE id = ?3')
      .bind(rawText || `[${att?.media_kind || 'media'}]`, nowIso(), existing.id)
      .run();
    return jsonResp({ ok: true, updated_task_id: existing.id });
  }
  if (existing) {
    return jsonResp({ ok: true, duplicate: true, task_id: existing.id });
  }

  const replyMsg = msg.reply_to_message || null;
  const replyText = replyMsg ? String(replyMsg.text || replyMsg.caption || '').trim().slice(0, 500) : '';
  const ts = nowIso(msg.date);
  const bodyText = rawText || `[${att?.media_kind || 'media'}]`;

  const ins = await env.DB.prepare(
    `INSERT INTO tasks (chat_id, thread_id, message_id, reply_to_message_id, reply_to_text, sender_id, sender_name, sender_username, is_owner, text_body, has_media, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'queued', ?12, ?12)`
  )
    .bind(
      chatId,
      threadId,
      Number(msg.message_id),
      replyMsg ? Number(replyMsg.message_id) : null,
      replyText,
      senderId,
      senderDisplay(msg),
      msg.from?.username || '',
      isOwner ? 1 : 0,
      bodyText,
      att ? 1 : 0,
      ts
    )
    .run();

  const taskId = Number(ins.meta?.last_row_id || 0);
  if (att && taskId > 0) {
    await env.DB.prepare(
      'INSERT INTO attachments (task_id, file_id, file_unique_id, media_kind, file_name, mime_type, file_size, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)'
    )
      .bind(taskId, att.file_id, att.file_unique_id, att.media_kind, att.file_name, att.mime_type, att.file_size, ts)
      .run();
  }

  await replyInChat(
    env,
    chatId,
    `🛠 Правка #${taskId} принята в очередь разработчика (Muse 24/7).\nКак проверю сборку и выкачу на bochka.quest — скину сюда отчёт и свежую ссылку.`,
    { threadId, replyToMessageId: msg.message_id, taskId, sender: 'Bot' }
  );

  return jsonResp({ ok: true, queued: true, task_id: taskId });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      const cfg = await getConfigMap(env);
      const countsRes = await env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status').all();
      const counts = {};
      for (const r of countsRes.results || []) counts[r.status] = Number(r.cnt || 0);
      return jsonResp({
        ok: true,
        service: 'bochka-dev-worker',
        group_bound: Boolean(cfg.target_group_id),
        paused: cfg.paused === '1',
        last_version_tag: cfg.last_version_tag || null,
        last_commit_sha: cfg.last_commit_sha || null,
        counts,
      });
    }

    if (request.method === 'POST' && url.pathname === '/webhook') {
      return handleWebhook(request, env);
    }

    if (url.pathname.startsWith('/api/')) {
      if (!requireMuseAuth(request, env)) {
        return jsonResp({ ok: false, error: 'Unauthorized' }, 401);
      }

      if (request.method === 'GET' && url.pathname === '/api/tasks') {
        const statusParam = String(url.searchParams.get('status') || 'queued').trim().toLowerCase();
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20)));
        let rows;
        if (statusParam === 'all') {
          rows = await env.DB.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?1').bind(limit).all();
        } else if (VALID_STATUSES.has(statusParam)) {
          rows = await env.DB.prepare('SELECT * FROM tasks WHERE status = ?1 ORDER BY id ASC LIMIT ?2').bind(statusParam, limit).all();
        } else {
          return jsonResp({ ok: false, error: `Invalid status: ${statusParam}` }, 400);
        }
        const tasks = await attachFilesToTasks(env, rows.results || []);
        return jsonResp({ ok: true, count: tasks.length, tasks });
      }

      const taskMatch = url.pathname.match(/^\/api\/tasks\/(\d+)(?:\/(claim|done|ask|fail))?$/);
      if (taskMatch) {
        const taskId = Number(taskMatch[1]);
        const action = taskMatch[2] || '';
        const task = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?1').bind(taskId).first();
        if (!task) return jsonResp({ ok: false, error: 'Task not found' }, 404);

        if (request.method === 'GET' && !action) {
          const [enriched] = await attachFilesToTasks(env, [task]);
          const logs = await env.DB.prepare('SELECT * FROM outbox_log WHERE task_id = ?1 ORDER BY id ASC').bind(taskId).all();
          return jsonResp({ ok: true, task: enriched, outbox: logs.results || [] });
        }

        const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};

        if (request.method === 'POST' && action === 'claim') {
          const agent = String(body.agent || 'Muse 24/7').trim().slice(0, 50);
          const ts = nowIso();
          const upd = await env.DB.prepare(
            "UPDATE tasks SET status = 'in_progress', claimed_by = ?1, claimed_at = ?2, updated_at = ?2 WHERE id = ?3 AND status = 'queued'"
          )
            .bind(agent, ts, taskId)
            .run();
          if (!upd.meta?.changes) {
            return jsonResp({ ok: false, error: `Task #${taskId} is not queued (status=${task.status})` }, 409);
          }
          if (body.notify) {
            await replyInChat(env, task.chat_id, `⚙️ Взял правку #${taskId} в работу (${agent})…`, {
              threadId: task.thread_id,
              replyToMessageId: task.message_id,
              taskId,
              sender: agent,
            });
          }
          return jsonResp({ ok: true, task_id: taskId, status: 'in_progress' });
        }

        if (request.method === 'POST' && action === 'done') {
          const summary = String(body.summary || 'Правка выполнена и задеплоена.').trim().slice(0, 2500);
          const commitSha = String(body.commit_sha || '').trim().slice(0, 40);
          const versionTag = String(body.version_tag || '').trim().slice(0, 40);
          const links = Array.isArray(body.links) ? body.links.map((x) => String(x).trim()).filter(Boolean).slice(0, 10) : [];
          const ts = nowIso();

          await env.DB.prepare(
            "UPDATE tasks SET status = 'done', completed_at = ?1, updated_at = ?1, summary = ?2, commit_sha = ?3, version_tag = ?4, result_links_json = ?5 WHERE id = ?6"
          )
            .bind(ts, summary, commitSha, versionTag, JSON.stringify(links), taskId)
            .run();

          if (commitSha) await setConfig(env, 'last_commit_sha', commitSha);
          if (versionTag) await setConfig(env, 'last_version_tag', versionTag);

          const lines = [`✅ Правка #${taskId} выкатана на прод!`];
          if (versionTag || commitSha) {
            lines.push(`🏷 Версия: ${[versionTag, commitSha].filter(Boolean).join(' · ')}`);
          }
          lines.push('', summary);
          if (links.length) {
            lines.push('', '🔗 Ссылки для проверки:');
            for (const ln of links) lines.push(ln);
          }
          const sent = await replyInChat(env, task.chat_id, lines.join('\n'), {
            threadId: task.thread_id,
            replyToMessageId: task.message_id,
            taskId,
            sender: String(body.agent || 'Muse Dev'),
          });
          return jsonResp({ ok: true, task_id: taskId, status: 'done', telegram_msg_id: sent.message_id });
        }

        if (request.method === 'POST' && action === 'ask') {
          const question = String(body.question || body.text || '').trim().slice(0, 2500);
          if (!question) return jsonResp({ ok: false, error: 'Missing question' }, 400);
          await env.DB.prepare("UPDATE tasks SET status = 'needs_info', updated_at = ?1 WHERE id = ?2").bind(nowIso(), taskId).run();
          const sent = await replyInChat(env, task.chat_id, `❓ Уточнение по правке #${taskId}:\n${question}`, {
            threadId: task.thread_id,
            replyToMessageId: task.message_id,
            taskId,
            sender: String(body.agent || 'Muse Dev'),
          });
          return jsonResp({ ok: true, task_id: taskId, status: 'needs_info', telegram_msg_id: sent.message_id });
        }

        if (request.method === 'POST' && action === 'fail') {
          const reason = String(body.reason || body.error || 'Проверка сборки не пройдена.').trim().slice(0, 2000);
          await env.DB.prepare("UPDATE tasks SET status = 'failed', error_reason = ?1, updated_at = ?2 WHERE id = ?3")
            .bind(reason, nowIso(), taskId)
            .run();
          const sent = await replyInChat(env, task.chat_id, `❌ Правка #${taskId} не выкатана (прод остался на рабочей версии):\n${reason}`, {
            threadId: task.thread_id,
            replyToMessageId: task.message_id,
            taskId,
            sender: String(body.agent || 'Muse Dev'),
          });
          return jsonResp({ ok: true, task_id: taskId, status: 'failed', telegram_msg_id: sent.message_id });
        }
      }

      if (request.method === 'GET' && url.pathname.startsWith('/api/file/')) {
        const fid = Number(url.pathname.slice('/api/file/'.length).trim());
        if (!Number.isInteger(fid) || fid <= 0) return jsonResp({ ok: false, error: 'Invalid file id' }, 400);
        const row = await env.DB.prepare('SELECT * FROM attachments WHERE id = ?1').bind(fid).first();
        if (!row) return jsonResp({ ok: false, error: 'Attachment not found' }, 404);
        if (url.searchParams.get('download') !== '1') return jsonResp({ ok: true, attachment: row });
        if (Number(row.file_size || 0) > MAX_BOT_API_BYTES) {
          return jsonResp({ ok: false, error: 'File exceeds 20 MB Telegram Bot API limit' }, 413);
        }
        const fInfo = await tgCall(env, 'getFile', { file_id: row.file_id });
        if (!fInfo.file_path || Number(fInfo.file_size || 0) > MAX_BOT_API_BYTES) {
          return jsonResp({ ok: false, error: 'File unavailable or exceeds 20 MB' }, 413);
        }
        const dl = await fetch(`https://api.telegram.org/file/bot${env.BOCHKA_DEV_BOT_TOKEN}/${String(fInfo.file_path).replace(/^\/+/, '')}`);
        if (!dl.ok) return jsonResp({ ok: false, error: 'Telegram file fetch failed' }, 502);
        return new Response(dl.body, {
          headers: {
            'Content-Type': row.mime_type || dl.headers.get('content-type') || 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${sanitizeFilename(row.file_name)}"`,
          },
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/post') {
        const cfg = await getConfigMap(env);
        if (!cfg.target_group_id) return jsonResp({ ok: false, error: 'No target_group_id bound yet (/bind)' }, 409);
        const body = await request.json().catch(() => ({}));
        const txt = String(body.text || '').trim();
        if (!txt) return jsonResp({ ok: false, error: 'Empty text' }, 400);
        const sent = await replyInChat(env, cfg.target_group_id, txt, {
          replyToMessageId: body.reply_to_message_id ? Number(body.reply_to_message_id) : null,
          taskId: body.task_id ? Number(body.task_id) : null,
          sender: String(body.sender || 'Muse Dev'),
        });
        return jsonResp({ ok: true, telegram_msg_id: sent.message_id });
      }

      if (request.method === 'POST' && url.pathname === '/api/post-photo') {
        const cfg = await getConfigMap(env);
        if (!cfg.target_group_id) return jsonResp({ ok: false, error: 'No target_group_id bound yet (/bind)' }, 409);
        const body = await request.json().catch(() => ({}));
        const photoUrl = String(body.photo_url || '').trim();
        if (!photoUrl) return jsonResp({ ok: false, error: 'Missing photo_url' }, 400);
        let parsedPhotoUrl = null;
        try {
          parsedPhotoUrl = new URL(photoUrl);
        } catch {
          return jsonResp({ ok: false, error: 'Invalid photo_url' }, 400);
        }
        if (parsedPhotoUrl.protocol !== 'https:' && parsedPhotoUrl.protocol !== 'http:') {
          return jsonResp({ ok: false, error: 'Invalid photo_url protocol' }, 400);
        }
        const captionFull = String(body.caption || '').trim();
        const caption = captionFull.slice(0, 1000);
        const captionRest = captionFull.slice(1000).trim();
        const photoPayload = { chat_id: String(cfg.target_group_id), photo: photoUrl };
        if (caption) photoPayload.caption = caption;
        if (body.reply_to_message_id) photoPayload.reply_to_message_id = Number(body.reply_to_message_id);
        const sent = await tgCall(env, 'sendPhoto', photoPayload);
        await env.DB.prepare(
          'INSERT INTO outbox_log (task_id, chat_id, sender_agent, text_body, telegram_msg_id, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
        )
          .bind(
            body.task_id ? Number(body.task_id) : null,
            String(cfg.target_group_id),
            String(body.sender || 'Muse Dev'),
            caption || '[photo]',
            Number(sent.message_id || 0),
            nowIso(sent.date)
          )
          .run();
        const resp = { ok: true, telegram_msg_id: sent.message_id };
        if (captionRest) {
          const follow = await replyInChat(env, cfg.target_group_id, captionRest, {
            replyToMessageId: body.reply_to_message_id ? Number(body.reply_to_message_id) : null,
            taskId: body.task_id ? Number(body.task_id) : null,
            sender: String(body.sender || 'Muse Dev'),
          });
          resp.caption_followup_msg_id = follow.message_id;
        }
        return jsonResp(resp);
      }

      if (request.method === 'POST' && url.pathname === '/api/setup-webhook') {
        if (!env.BOCHKA_DEV_BOT_TOKEN) {
          return jsonResp({ ok: false, error: 'Bot token not configured' }, 503);
        }
        if (!env.BOCHKA_DEV_WEBHOOK_SECRET) {
          return jsonResp({ ok: false, error: 'Webhook secret not configured' }, 503);
        }
        const hookUrl = new URL(request.url).origin + '/webhook';
        const res = await tgCall(env, 'setWebhook', {
          url: hookUrl,
          secret_token: env.BOCHKA_DEV_WEBHOOK_SECRET,
          allowed_updates: ['message'],
          drop_pending_updates: false,
        });
        return jsonResp({ ok: true, webhook_url: hookUrl, telegram_result: res === true });
      }

      return jsonResp({ ok: false, error: 'Unknown API route' }, 404);
    }

    return jsonResp({ ok: false, error: 'Not found' }, 404);
  },
};