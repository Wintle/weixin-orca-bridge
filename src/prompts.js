import { MessageItemType } from "./constants.js";

const APPROVE_EMOJIS_OR_WORDS = new Set([
  "[ok]",
  "[强]",
  "[鼓掌]",
  "[玫瑰]",
  "[耶]",
  "👍",
  "👌",
  "✅",
  "🙌",
  "🎉",
  "ok",
  "y",
  "yes",
  "1",
  "同意",
  "允许",
  "通过",
  "批准",
  "确认",
  "行",
  "好",
]);

const REJECT_EMOJIS_OR_WORDS = new Set([
  "[弱]",
  "[叉]",
  "[no]",
  "👎",
  "❌",
  "🚫",
  "🙅",
  "n",
  "no",
  "0",
  "拒绝",
  "不同意",
  "取消",
  "算了",
  "不",
]);

function normalizeShortcutToken(text) {
  return String(text || "")
    .trim()
    .replace(/\uFE0F/g, "")
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/\u200D[\u2640\u2642\u26A7]\uFE0F?/gu, "")
    .replace(/[。！？，、.,!?]+$/g, "")
    .trim()
    .toLowerCase();
}

function extractRefMsgObject(msg) {
  for (const item of msg?.item_list || []) {
    if (item?.ref_msg && typeof item.ref_msg === "object") {
      return item.ref_msg;
    }
  }
  if (msg?.ref_msg && typeof msg.ref_msg === "object") {
    return msg.ref_msg;
  }
  return null;
}

function normalizeRefMsg(raw) {
  if (!raw || typeof raw !== "object") return null;
  const ids = [];
  const pushId = (v) => {
    if (v == null || v === "") return;
    const s = String(v).trim();
    if (s && s !== "0" && !ids.includes(s)) ids.push(s);
  };
  for (const key of ["svr_id", "message_id", "msg_id", "refer_msg_id", "ref_msg_id", "client_id"]) {
    pushId(raw[key]);
    if (raw.message_item && typeof raw.message_item === "object") {
      pushId(raw.message_item[key]);
    }
  }
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const itemText =
    typeof raw.message_item?.text_item?.text === "string"
      ? raw.message_item.text_item.text.trim()
      : typeof raw.text === "string"
        ? raw.text.trim()
        : "";
  const combinedText = itemText || title;
  return {
    raw,
    ids,
    title,
    text: itemText,
    combinedText,
  };
}

/**
 * Parse a bot name from a quoted message's header line, supporting:
 * - `> **⚡ Alpha**` / `> **🔧 OpsBot** · 新会话` / `> **OpsBot**`
 * - `【OpsBot】...`
 * - Prompt cards: `> 会话：\`【OpsBot】Home Chat\``
 */
export function parseQuotedBotHeader(quotedText) {
  const s = String(quotedText ?? "").trim();
  if (!s) return null;
  const lines = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;

  const first = lines[0];
  // Match `> **⚡ Alpha**` or `> **OpsBot** · 新会话` or `> **🚀 ResearchBot** · 临时回复`
  const badgeMatch = /^>\s*\*\*(?:[^\p{L}\p{N}\s]+\s+)?([^*·]+?)\*\*/u.exec(first);
  if (badgeMatch && badgeMatch[1].trim()) {
    return badgeMatch[1].trim();
  }
  // Match plain `【OpsBot】` or `**【OpsBot】**` or `🤖 **已切换至【OpsBot】**`
  const bracketMatch = /【([^】]{1,32})】/.exec(first);
  if (bracketMatch && bracketMatch[1].trim()) {
    return bracketMatch[1].trim();
  }
  // Match prompt card second line: `> 会话：\`【OpsBot】Home Chat\`` or `> 会话：\`🔧 OpsBot · Home Chat\``
  for (const line of lines.slice(0, 3)) {
    const sessBracket = /会话[：:]\s*`?【([^】]{1,32})】/.exec(line);
    if (sessBracket && sessBracket[1].trim()) {
      return sessBracket[1].trim();
    }
    const sessIcon = /会话[：:]\s*`?(?:[^\p{L}\p{N}\s]+\s+)?([^·`\s]{1,32})\s*·/u.exec(line);
    if (sessIcon && sessIcon[1].trim()) {
      return sessIcon[1].trim();
    }
  }
  return null;
}

/** Strip our own leading `> **⚡ Alpha**` badge line from quoted text so context passed to Bot is clean. */
export function stripQuotedBotHeader(quotedText) {
  const s = String(quotedText ?? "").trim();
  if (!s) return "";
  const lines = s.split(/\r?\n/);
  if (/^>\s*\*\*[^*]+\*\*/.test(lines[0].trim())) {
    return lines.slice(1).join("\n").trim();
  }
  if (/^【[^】]{1,32}】$/.test(lines[0].trim())) {
    return lines.slice(1).join("\n").trim();
  }
  return s;
}

/** Extract prompt short index (`#N`) when quoting an approval or question card. */
export function parseQuotedPromptIndex(quotedText) {
  const s = String(quotedText ?? "").trim();
  if (!s) return null;
  const m = /(?:需要审批确认|需要回答提问)\s*#(\d+)/.exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * Extract text, supported media items ([2,4,5]), other non-text items, and optional `refMsg`
 * (quoted reply metadata) from an iLink message.
 */
export function extractInboundItems(msg) {
  let text = "";
  let hasVoiceText = false;
  const mediaItems = [];
  const voiceItems = [];
  const otherItems = [];
  for (const item of msg?.item_list || []) {
    const t = Number(item?.type);
    if (t === MessageItemType.TEXT && item?.text_item?.text) {
      text += (text ? "\n" : "") + item.text_item.text;
    } else if (t === MessageItemType.VOICE) {
      voiceItems.push(item);
      const vt = String(
        item?.voice_item?.text ||
          item?.voice_item?.asr_text ||
          item?.voice_item?.transcript ||
          item?.text_item?.text ||
          "",
      ).trim();
      if (vt) {
        text += (text ? "\n" : "") + vt;
        hasVoiceText = true;
      } else if (!item?.voice_item?.media) {
        otherItems.push(item);
      }
    } else if ([MessageItemType.IMAGE, MessageItemType.FILE, MessageItemType.VIDEO].includes(t)) {
      mediaItems.push(item);
    } else if (item && item.type != null) {
      otherItems.push(item);
    }
  }
  const refMsg = normalizeRefMsg(extractRefMsgObject(msg));
  return { text, mediaItems, voiceItems, otherItems, refMsg, hasVoiceText };
}

/**
 * Normalize raw history items into latest pending prompts and resolved item IDs.
 * Keeps only highest revision per itemId so already-resolved items never re-trigger.
 */
export function extractPendingPrompts(historyItems = [], { sessionId = "", sessionLabel = "" } = {}) {
  const latestByItemId = new Map();
  for (const it of historyItems) {
    if (!it || !it.itemId || !it.body) continue;
    const prev = latestByItemId.get(it.itemId);
    const rev = Number(it.revision || 0);
    const prevRev = prev ? Number(prev.revision || 0) : -1;
    if (!prev || rev >= prevRev) {
      latestByItemId.set(it.itemId, it);
    }
  }

  const pending = [];
  const resolvedItemIds = new Set();

  for (const it of latestByItemId.values()) {
    const body = it.body;
    if (body.kind !== "approval" && body.kind !== "question") continue;
    const state = body.resolution?.state || "pending";
    if (state !== "pending") {
      resolvedItemIds.add(it.itemId);
      continue;
    }

    const revision = Number(it.revision || 1);
    const dedupeKey = `${sessionId}:${it.itemId}:${revision}`;
    const base = {
      kind: body.kind,
      itemId: it.itemId,
      revision,
      sessionId,
      sessionLabel: sessionLabel || sessionId,
      dedupeKey,
      observedAt: Number(it.observedAt || 0),
      sequence: Number(it.sequence || 0),
    };

    if (body.kind === "approval") {
      const detailCandidates = [
        body.description,
        body.detail,
        body.decisionReason,
        body.blockedPath ? `路径: ${body.blockedPath}` : "",
      ]
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter(Boolean);
      const uniqueDetails = [];
      for (const d of detailCandidates) {
        if (!uniqueDetails.includes(d)) uniqueDetails.push(d);
      }
      const options = (Array.isArray(body.options) ? body.options : []).map((o, idx) => ({
        num: idx + 1,
        id: o.id,
        label: o.label || o.id,
        description: o.description || "",
        intent: o.intent || null,
      }));
      pending.push({
        ...base,
        title: body.displayName || body.title || body.toolName || "操作审批",
        toolName: body.toolName || null,
        detail: uniqueDetails.join("\n"),
        options,
      });
    } else {
      const rawQuestions =
        Array.isArray(body.questions) && body.questions.length > 0
          ? body.questions
          : [
              {
                id: body.freeTextQuestionId ?? "q1",
                question: body.question || "",
                header: body.header || "",
                multiSelect: false,
                options: Array.isArray(body.options) ? body.options : [],
                freeTextQuestionId: body.freeTextQuestionId,
                freeTextInput: body.freeTextInput,
              },
            ];
      const questions = rawQuestions.map((q) => {
        const opts = (Array.isArray(q.options) ? q.options : []).map((o, idx) => ({
          num: idx + 1,
          id: o.id,
          label: o.label || o.id,
          description: o.description || "",
        }));
        return {
          id: q.id || q.freeTextQuestionId || "q1",
          header: q.header || "",
          question: q.question || "",
          multiSelect: Boolean(q.multiSelect),
          options: opts,
          freeTextQuestionId: q.freeTextQuestionId || null,
          hasFreeText: Boolean(q.freeTextQuestionId || q.freeTextInput || opts.length === 0),
        };
      });
      const isSingleQuestion = questions.length === 1;
      const allowFreeText = isSingleQuestion && questions[0].hasFreeText;
      pending.push({
        ...base,
        title: questions[0]?.question || "提问",
        questions,
        isSingleQuestion,
        allowFreeText,
        options: isSingleQuestion ? questions[0].options : [],
      });
    }
  }

  pending.sort((a, b) => a.sequence - b.sequence || a.observedAt - b.observedAt);
  return { pending, resolvedItemIds };
}

/**
 * Pick an option object from an approval prompt given mode ('allow'|'deny') and optional selector.
 */
export function pickApprovalOption(prompt, mode = "allow", selector = "") {
  const options = prompt?.options || [];
  if (!options.length) return null;
  const sel = String(selector ?? "").trim();

  if (sel) {
    if (/^\d+$/.test(sel)) {
      const idx = Number(sel);
      if (idx >= 1 && idx <= options.length) return options[idx - 1];
      return null;
    }
    const lower = sel.toLowerCase();
    return (
      options.find((o) => o.id === sel) ||
      options.find((o) => String(o.id).toLowerCase() === lower) ||
      options.find((o) => String(o.label).trim().toLowerCase() === lower) ||
      null
    );
  }

  if (mode === "allow") {
    return (
      options.find((o) => o.intent === "allow_once") ||
      options.find((o) => o.intent === "allow_always") ||
      options.find((o) => /^(allow|approve|accept|yes|允许|同意|批准|通过)/i.test(`${o.label} ${o.id}`)) ||
      options[0]
    );
  }

  if (mode === "deny") {
    const matched =
      options.find((o) => o.intent === "reject_once") ||
      options.find((o) => o.intent === "reject_always") ||
      options.find((o) => /^(deny|reject|decline|cancel|no|拒绝|不同意|取消)/i.test(`${o.label} ${o.id}`));
    if (matched) return matched;
    const nonAllow = [...options].reverse().find((o) => !String(o.intent || "").startsWith("allow_"));
    return nonAllow || null;
  }

  return null;
}

function matchSingleQuestion(q, rawVal) {
  const trimmed = String(rawVal ?? "").trim();
  if (!trimmed) {
    return { error: "empty_answer", hint: "回答不能为空，请提供选项序号或文本。" };
  }

  if (q.multiSelect && q.options.length > 0 && /^[\d,\s;，；]+$/.test(trimmed)) {
    const nums = trimmed
      .split(/[,\s;，；]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.length > 0 && nums.every((n) => Number.isInteger(n) && n >= 1 && n <= q.options.length)) {
      const uniq = [];
      const labels = [];
      for (const n of nums) {
        const opt = q.options[n - 1];
        if (!uniq.includes(opt.id)) {
          uniq.push(opt.id);
          labels.push(opt.label);
        }
      }
      return { answer: { questionId: q.id, optionIds: uniq }, summary: labels.join(", ") };
    }
  }

  if (/^\d+$/.test(trimmed) && q.options.length > 0) {
    const n = Number(trimmed);
    if (n >= 1 && n <= q.options.length) {
      const opt = q.options[n - 1];
      return { answer: { questionId: q.id, optionIds: [opt.id] }, summary: opt.label };
    }
  }

  const lower = trimmed.toLowerCase();
  const byOpt =
    q.options.find((o) => o.id === trimmed) ||
    q.options.find((o) => String(o.label).trim().toLowerCase() === lower) ||
    q.options.find((o) => String(o.id).toLowerCase() === lower);
  if (byOpt) {
    return { answer: { questionId: q.id, optionIds: [byOpt.id] }, summary: byOpt.label };
  }

  if (!q.multiSelect && q.options.length > 0) {
    const norm = normalizeShortcutToken(trimmed);
    if (APPROVE_EMOJIS_OR_WORDS.has(norm)) {
      const opt =
        q.options.find((o) => /\(recommended\)|（推荐）|推荐/i.test(String(o.label || ""))) || q.options[0];
      if (opt) {
        return { answer: { questionId: q.id, optionIds: [opt.id] }, summary: opt.label };
      }
    }
    if (REJECT_EMOJIS_OR_WORDS.has(norm)) {
      const opt =
        q.options.find((o) =>
          /拒绝|取消|不同意|暂不|跳过|否|\bno\b|cancel|reject|deny|skip/i.test(`${o.label} ${o.id}`),
        ) || (q.options.length === 2 ? q.options[1] : null);
      if (opt) {
        return { answer: { questionId: q.id, optionIds: [opt.id] }, summary: opt.label };
      }
    }
  }

  if (q.hasFreeText) {
    return {
      answer: { questionId: q.freeTextQuestionId || q.id, optionIds: [], other: trimmed },
      summary: trimmed,
    };
  }

  return {
    error: "invalid_option",
    hint: `选项无效，请回复序号 1~${q.options.length} 或完整选项文本，也可使用 /answer <序号>`,
  };
}

/**
 * Build `{ answers }` payload for `agentSession.respondToQuestion`.
 * Matches orcad `f2R` / `dmf` / `NB` semantics.
 */
export function buildQuestionResponsePayload(prompt, rawInput) {
  const input = String(rawInput ?? "").trim();
  if (!input) {
    return { error: "empty_answer", hint: "请提供回答序号或文本，例如 /answer 1 或 /answer 你的内容" };
  }
  const questions = prompt?.questions || [];
  if (!questions.length) {
    return { error: "no_questions", hint: "该提问没有可回答的题目。" };
  }
  if (questions.length === 1) {
    const r = matchSingleQuestion(questions[0], input);
    if (r.error) return r;
    return { answers: [r.answer], summary: r.summary };
  }

  let parts = [];
  if (/[;；\n|]/.test(input)) {
    parts = input
      .split(/[;；\n|]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (parts.length !== questions.length) {
    parts = input
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (parts.length !== questions.length) {
    const wsParts = input.split(/\s+/).filter(Boolean);
    if (wsParts.length === questions.length) parts = wsParts;
  }
  if (parts.length !== questions.length) {
    return {
      error: "multi_question_format",
      hint: `当前提问共 ${questions.length} 题，请用逗号分隔依次作答，例如：/answer 1,2`,
    };
  }

  const answers = [];
  const summaries = [];
  for (let i = 0; i < questions.length; i++) {
    const r = matchSingleQuestion(questions[i], parts[i]);
    if (r.error) {
      return {
        error: r.error,
        hint: `第 ${i + 1} 题${r.hint}`,
      };
    }
    answers.push(r.answer);
    summaries.push(r.summary);
  }
  return { answers, summary: summaries.join(" / ") };
}

/**
 * Map a WeChat shortcut reply (emoji / short word / option number) to a prompt response action.
 * Must only be invoked when `pendingPrompt` is non-null; returns null to pass through as normal chat.
 */
export function parsePromptShortcut(text, pendingPrompt) {
  if (!pendingPrompt) return null;
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const norm = normalizeShortcutToken(raw);

  if (pendingPrompt.kind === "approval") {
    if (APPROVE_EMOJIS_OR_WORDS.has(norm)) return { kind: "allow" };
    if (REJECT_EMOJIS_OR_WORDS.has(norm)) return { kind: "deny" };
    return null;
  }

  if (pendingPrompt.kind === "question") {
    const res = buildQuestionResponsePayload(pendingPrompt, raw);
    if (!res.error) {
      return { kind: "answer", input: raw, payload: res };
    }
    if (pendingPrompt.isSingleQuestion && pendingPrompt.options?.length > 0 && !pendingPrompt.allowFreeText) {
      return {
        kind: "guide",
        hint: `当前有待回答提问，请回复序号 1~${pendingPrompt.options.length} 或选项文本（也可回复 /answer <序号>）。`,
      };
    }
    if (!pendingPrompt.isSingleQuestion) {
      return {
        kind: "guide",
        hint: res.hint || `当前有多题待回答（共 ${pendingPrompt.questions.length} 题），请用逗号分隔序号后回复，如 /answer 1,2`,
      };
    }
    return null;
  }

  return null;
}

function escapeMdCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

/** Format a pending prompt into a clean mobile-friendly Markdown card for WeChat. */
export function formatPromptWechatMessage(prompt, shortIndex = 1) {
  const lines = [];
  const isApproval = prompt.kind === "approval";
  const icon = isApproval ? "🔔" : "❓";
  const headerTag = isApproval ? "需要审批确认" : "需要回答提问";
  const sessionText = prompt.sessionLabel || prompt.sessionId;
  lines.push(`### ${icon} ${headerTag} #${shortIndex}`);
  lines.push(`> 会话：\`${sessionText}\``);
  lines.push("");

  if (isApproval) {
    lines.push(`**操作**：${prompt.title}`);
    if (prompt.detail) {
      const detail = prompt.detail.length > 1200 ? prompt.detail.slice(0, 1200) + "…" : prompt.detail;
      lines.push("");
      lines.push("```text");
      lines.push(detail);
      lines.push("```");
    }
    if (prompt.options?.length) {
      lines.push("");
      lines.push("| 序号 | 选项 | 标识 |");
      lines.push("| --- | --- | --- |");
      for (const o of prompt.options) {
        lines.push(`| \`${o.num}\` | ${escapeMdCell(o.label)} | \`${escapeMdCell(o.id)}\` |`);
      }
    }
    lines.push("");
    lines.push("> 快捷放行：`👍` / `👌` / `同意` / `1` 批准 · `👎` / `拒绝` / `0` 拒绝");
    lines.push(`> 命令：\`/allow [编号]\` · \`/deny [编号]\`（多条可用 \`/allow #${shortIndex}\`）`);
    return lines.join("\n");
  }

  for (let qi = 0; qi < (prompt.questions || []).length; qi++) {
    const q = prompt.questions[qi];
    if (qi > 0) lines.push("");
    if (q.header && q.header.trim() !== String(q.question || "").trim()) {
      lines.push(`**[${q.header}]**`);
    }
    const qLabel = prompt.questions.length > 1 ? `**问题 ${qi + 1}**：${q.question}` : `**问题**：${q.question}`;
    lines.push(qLabel);
    if (q.options?.length) {
      lines.push("");
      const hasDesc = q.options.some((o) => o.description);
      if (hasDesc) {
        lines.push("| 序号 | 选项 | 说明 |");
        lines.push("| --- | --- | --- |");
        for (const o of q.options) {
          lines.push(`| \`${o.num}\` | ${escapeMdCell(o.label)} | ${escapeMdCell(o.description || o.id)} |`);
        }
      } else {
        lines.push("| 序号 | 选项 |");
        lines.push("| --- | --- |");
        for (const o of q.options) {
          lines.push(`| \`${o.num}\` | ${escapeMdCell(o.label)} |`);
        }
      }
    } else {
      lines.push("> （支持直接回复自由文本）");
    }
  }
  lines.push("");
  if (prompt.isSingleQuestion && prompt.options?.length) {
    lines.push(
      prompt.allowFreeText
        ? `> 快捷回复：\`👌\`/\`👍\` 选首项(推荐) · \`👎\` 选拒绝/取消 · 回序号 \`1~${prompt.options.length}\` / 自定义文本，或 \`/answer <内容>\``
        : `> 快捷回复：\`👌\`/\`👍\` 选首项(推荐) · \`👎\` 选拒绝/取消 · 回序号 \`1~${prompt.options.length}\` / 选项文本，或 \`/answer <序号>\``,
    );
  } else if (prompt.questions?.length > 1) {
    lines.push("> 请按题号用逗号分隔回答，例如：`/answer 1,2`");
  } else {
    lines.push("> 请直接回复文本，或 `/answer <你的回答>`");
  }
  return lines.join("\n");
}

/** Human-readable Chinese explanation when Orca refuses or throws on prompt resolution. */
export function formatPromptRefusal(refusalOrErr) {
  const code = refusalOrErr?.code || "";
  const msg = refusalOrErr?.message || String(refusalOrErr || "");
  if (code === "agent_session_item_revision_stale" || code === "agent_session_already_resolved") {
    return "该审批/提问已被桌面端提前处理或 revision 已过期，无需重复操作。";
  }
  if (code === "agent_session_operation_conflict") {
    return `操作冲突（${refusalOrErr?.reason || msg}），请刷新查看最新状态。`;
  }
  return msg || code || "unknown_refusal";
}
