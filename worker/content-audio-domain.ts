// ─────────────────────────────────────────────────────────────────────────
// content_audio — Market Memory Voice generation queue
// ─────────────────────────────────────────────────────────────────────────
//
// Product role:
//   Supabase content_audio  = shared Voice scripts + generation status
//   Cloudflare Worker       = lookup pending rows, claim, later TTS → R2
//
// Phase 1: read-only list of script_ready rows with a usable script.
// Phase 2: atomic claim (script_ready → generating). No TTS / R2 / Cron.
// Phase 4: manual TTS for one row. Returns audio bytes. No R2 / DB write.
// Phase 5: one-row TTS → AUDIO_BUCKET → content_audio completed. No Cron.
// Phase 6: Cron drains pending via runVoiceAudioCron (lang filter from env).
// Phase 7: today playback — Supabase meta (completed) + R2 bytes via file URL.
//
// Rows that are ready for TTS:
//   status = 'script_ready'
//   script IS NOT NULL
//   script is not empty / whitespace-only (trim)
// ─────────────────────────────────────────────────────────────────────────

import {
  createSupabaseClient,
} from "./supabase";
import {
  AUDIO_STORAGE_PROVIDER,
  buildVoiceStorageKey,
  getVoiceAudio,
  mp3DurationSeconds,
  putVoiceAudio,
} from "./audio-r2";
import { createTTSProvider, ttsCharLimit } from "./tts";
import {
  matchesVoiceLangFilter,
  type VoiceLangFilter,
} from "./lib/voice-lang-filter";
import { marketDateYmdInTimeZone } from "./lib/market-date";

export type { VoiceLangFilter };

export const CONTENT_AUDIO_TABLE = "content_audio";
export const PENDING_AUDIO_STATUS = "script_ready";
/** Claim target. Requires `generating` on the live `content_audio_status` enum. */
export const GENERATING_AUDIO_STATUS = "generating";
export const COMPLETED_AUDIO_STATUS = "completed";
export const FAILED_AUDIO_STATUS = "failed";

/** Default product slice for "오늘의 보이스 브리핑" (mirrors content_briefs). */
export const DEFAULT_VOICE_LANG = "ko";
export const DEFAULT_VOICE_AUDIO_TYPE = "brief_30s";
export const DEFAULT_VOICE_CONTENT_TYPE = "daily-market-issues";

export type ContentAudioStatus =
  | "script_ready"
  | "generating"
  | "completed"
  | "cancelled"
  | "failed";

const CONTENT_AUDIO_SELECT =
  "id, target_type, target_id, content_type, audio_type, lang_code, title, script, duration_seconds, storage_provider, storage_key, status, market_date, model_info, metadata, created_at, updated_at";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ContentAudioRow = {
  id: string;
  target_type: string;
  target_id: string;
  content_type: string;
  audio_type: string;
  lang_code: string;
  title: string | null;
  script: string | null;
  duration_seconds: number | null;
  storage_provider: string | null;
  storage_key: string | null;
  status: string;
  market_date: string | null;
  model_info: unknown;
  metadata: unknown;
  created_at: string;
  updated_at: string;
};

export type PendingAudioResponse = {
  ok: true;
  count: number;
  items: ContentAudioRow[];
};

export type ClaimAudioResult =
  | { claimed: true; item: ContentAudioRow }
  | {
      claimed: false;
      reason: "not_found" | "already_claimed" | "none_pending";
      status: string | null;
      item: ContentAudioRow | null;
    };

export function hasUsableScript(row: ContentAudioRow): boolean {
  return typeof row.script === "string" && row.script.trim().length > 0;
}

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Map provider/DB errors to a safe message (also used when marking failed). */
export function publicQueryMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "query failed";
  if (message.includes("invalid input value for enum content_audio_status")) {
    return "Live content_audio_status enum does not include this value yet. Add 'generating' and 'completed' via ALTER TYPE — do not rewrite rows to 'generated'.";
  }
  return message;
}

export type ListPendingOptions = {
  /** Cron uses env-based filter; manual APIs omit this (all languages). */
  langFilter?: VoiceLangFilter;
  /**
   * Restrict to rows whose market_date matches this value (YYYY-MM-DD).
   * Rows with a null market_date are excluded when this is set.
   */
  marketDate?: string;
  /**
   * Inclusive YYYY-MM-DD bounds on market_date. Null market_date is excluded
   * when either bound is set. Compared as strings (dates are zero-padded).
   */
  marketDateFrom?: string;
  marketDateTo?: string;
};

/**
 * List Voice generation candidates. Read-only — never mutates rows.
 * Uses the service role client: this is a trusted Worker-side job, and
 * the local health probe currently reaches this project via service_role.
 */
export async function listPendingContentAudio(
  env: Env,
  options?: ListPendingOptions,
): Promise<ContentAudioRow[]> {
  const client = createSupabaseClient(env, { privileged: true });

  const { data, error } = await client
    .from(CONTENT_AUDIO_TABLE)
    .select(CONTENT_AUDIO_SELECT)
    .eq("status", PENDING_AUDIO_STATUS)
    .not("script", "is", null)
    .neq("script", "")
    .order("created_at", { ascending: true })
    .overrideTypes<ContentAudioRow[], { merge: false }>();

  if (error) {
    throw new Error(error.message);
  }

  let rows = (data ?? []).filter(hasUsableScript);
  if (options?.langFilter) {
    rows = rows.filter((row) =>
      matchesVoiceLangFilter(row.lang_code, options.langFilter!),
    );
  }
  if (options?.marketDate) {
    rows = rows.filter((row) => row.market_date?.slice(0, 10) === options.marketDate);
  }
  if (options?.marketDateFrom || options?.marketDateTo) {
    const from = options.marketDateFrom;
    const to = options.marketDateTo;
    rows = rows.filter((row) => {
      const date = row.market_date?.slice(0, 10);
      if (!date) return false;
      if (from && date < from) return false;
      if (to && date > to) return false;
      return true;
    });
  }
  return rows;
}

/**
 * Atomically claim one row for generation.
 *
 * Compare-and-swap:
 *   UPDATE … SET status = 'generating'
 *   WHERE id = $id AND status = 'script_ready'
 *   RETURNING *
 *
 * Concurrent callers racing on the same id: one gets the row, the rest
 * see 0 updated rows. Do not SELECT-then-UPDATE — that is not safe.
 */
export async function claimPendingContentAudio(
  env: Env,
  id: string,
): Promise<ClaimAudioResult> {
  const client = createSupabaseClient(env, { privileged: true });

  const { data, error } = await client
    .from(CONTENT_AUDIO_TABLE)
    .update({
      status: GENERATING_AUDIO_STATUS,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("status", PENDING_AUDIO_STATUS)
    .select(CONTENT_AUDIO_SELECT)
    .maybeSingle()
    .overrideTypes<ContentAudioRow, { merge: false }>();

  if (error) {
    throw new Error(error.message);
  }

  if (data) {
    return { claimed: true, item: data };
  }

  const existing = await getContentAudioById(env, id);
  if (!existing) {
    return {
      claimed: false,
      reason: "not_found",
      status: null,
      item: null,
    };
  }

  return {
    claimed: false,
    reason: "already_claimed",
    status: existing.status,
    item: existing,
  };
}

/**
 * Claim the oldest pending row. If a concurrent worker already took it,
 * try the next pending id instead of failing the whole call.
 */
export async function claimNextPendingContentAudio(
  env: Env,
  options?: ListPendingOptions,
): Promise<ClaimAudioResult> {
  const pending = await listPendingContentAudio(env, options);
  for (const row of pending) {
    const result = await claimPendingContentAudio(env, row.id);
    if (result.claimed) return result;
  }
  return {
    claimed: false,
    reason: "none_pending",
    status: null,
    item: null,
  };
}

export async function getContentAudioById(
  env: Env,
  id: string,
): Promise<ContentAudioRow | null> {
  const client = createSupabaseClient(env, { privileged: true });
  const { data, error } = await client
    .from(CONTENT_AUDIO_TABLE)
    .select(CONTENT_AUDIO_SELECT)
    .eq("id", id)
    .maybeSingle()
    .overrideTypes<ContentAudioRow, { merge: false }>();

  if (error) {
    throw new Error(error.message);
  }

  return data ?? null;
}

export type GetTodayContentAudioOptions = {
  /** YYYY-MM-DD. Default: Asia/Seoul calendar today. */
  marketDate?: string;
  lang?: string;
  audioType?: string;
  contentType?: string;
};

export type TodayContentAudioResult = {
  marketDate: string;
  lang: string;
  audioType: string;
  contentType: string;
  status: typeof COMPLETED_AUDIO_STATUS;
  item: ContentAudioRow | null;
};

/**
 * Fetch one completed Voice row ready to play (has storage_key).
 * Uses service_role. Bytes stay on R2 — callers use /api/audio/file/:id.
 */
export async function getTodayContentAudio(
  env: Env,
  options: GetTodayContentAudioOptions = {},
): Promise<TodayContentAudioResult> {
  const marketDate =
    options.marketDate?.trim() || marketDateYmdInTimeZone();
  const lang = options.lang?.trim() || DEFAULT_VOICE_LANG;
  const audioType =
    options.audioType?.trim() || DEFAULT_VOICE_AUDIO_TYPE;
  const contentType =
    options.contentType?.trim() || DEFAULT_VOICE_CONTENT_TYPE;

  const client = createSupabaseClient(env, { privileged: true });

  const { data, error } = await client
    .from(CONTENT_AUDIO_TABLE)
    .select(CONTENT_AUDIO_SELECT)
    .eq("market_date", marketDate)
    .eq("lang_code", lang)
    .eq("audio_type", audioType)
    .eq("content_type", contentType)
    .eq("status", COMPLETED_AUDIO_STATUS)
    .not("storage_key", "is", null)
    .neq("storage_key", "")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle()
    .overrideTypes<ContentAudioRow, { merge: false }>();

  if (error) {
    throw new Error(error.message);
  }

  return {
    marketDate,
    lang,
    audioType,
    contentType,
    status: COMPLETED_AUDIO_STATUS,
    item: data ?? null,
  };
}

export type GenerateAudioResult =
  | { ok: true; item: ContentAudioRow }
  | {
      ok: false;
      httpStatus: 400 | 404 | 409 | 502;
      body: Record<string, unknown>;
    };

/**
 * One-row Voice pipeline: claim if needed → TTS → R2 put → completed.
 * Failures after claim mark the row `failed` and keep existing metadata keys.
 */
export async function generateVoiceAudio(
  env: Env,
  id: string,
): Promise<GenerateAudioResult> {
  const prepared = await prepareRowForGenerate(env, id);
  if (!prepared.ok) return prepared;
  const row = prepared.item;

  if (!hasUsableScript(row) || !row.script) {
    await markContentAudioFailed(env, row.id, "script is empty");
    return {
      ok: false,
      httpStatus: 400,
      body: { ok: false, message: "script is empty" },
    };
  }
  if (row.script.length > ttsCharLimit()) {
    const message = `script exceeds TTS limit (${ttsCharLimit()} characters)`;
    await markContentAudioFailed(env, row.id, message);
    return { ok: false, httpStatus: 400, body: { ok: false, message } };
  }

  try {
    const tts = createTTSProvider(env);
    const audio = await tts.generate({
      text: row.script,
      language: row.lang_code,
    });
    if (audio.byteLength < 64) {
      throw new Error("TTS returned an empty audio payload");
    }

    const storageKey = buildVoiceStorageKey({
      audioType: row.audio_type,
      langCode: row.lang_code,
      id: row.id,
      marketDate: row.market_date,
      createdAt: row.created_at,
    });

    await putVoiceAudio(env, storageKey, audio);
    const stored = await getVoiceAudio(env, storageKey);
    if (!stored || stored.size !== audio.byteLength) {
      throw new Error("AUDIO_BUCKET put succeeded but get did not confirm the object");
    }

    const metadata = withoutVoiceError(asMetadataObject(row.metadata));
    const client = createSupabaseClient(env, { privileged: true });
    const { data, error } = await client
      .from(CONTENT_AUDIO_TABLE)
      .update({
        status: COMPLETED_AUDIO_STATUS,
        storage_provider: AUDIO_STORAGE_PROVIDER,
        storage_key: storageKey,
        duration_seconds: mp3DurationSeconds(audio),
        model_info: {
          provider: tts.provider,
          model: tts.model,
          voice: tts.voice,
        },
        metadata,
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("status", GENERATING_AUDIO_STATUS)
      .select(CONTENT_AUDIO_SELECT)
      .maybeSingle()
      .overrideTypes<ContentAudioRow, { merge: false }>();

    if (error) {
      throw new Error(error.message);
    }
    if (!data) {
      const current = await getContentAudioById(env, row.id);
      return {
        ok: false,
        httpStatus: 409,
        body: {
          ok: false,
          reason: "status_changed",
          status: current?.status ?? null,
          item: current,
        },
      };
    }

    return { ok: true, item: data };
  } catch (error) {
    const message = publicQueryMessage(error);
    await markContentAudioFailed(env, row.id, message);
    return {
      ok: false,
      httpStatus: 502,
      body: { ok: false, message },
    };
  }
}

async function prepareRowForGenerate(
  env: Env,
  id: string,
): Promise<GenerateAudioResult> {
  const existing = await getContentAudioById(env, id);
  if (!existing) {
    return {
      ok: false,
      httpStatus: 404,
      body: { ok: false, reason: "not_found" },
    };
  }

  if (existing.status === COMPLETED_AUDIO_STATUS) {
    return {
      ok: false,
      httpStatus: 409,
      body: {
        ok: false,
        reason: "already_completed",
        status: existing.status,
        item: existing,
      },
    };
  }

  if (existing.status === "cancelled") {
    return {
      ok: false,
      httpStatus: 409,
      body: {
        ok: false,
        reason: "cancelled",
        status: existing.status,
        item: existing,
      },
    };
  }

  if (existing.status === GENERATING_AUDIO_STATUS) {
    return { ok: true, item: existing };
  }

  if (existing.status === PENDING_AUDIO_STATUS) {
    const claimed = await claimPendingContentAudio(env, id);
    if (claimed.claimed) {
      return { ok: true, item: claimed.item };
    }
    if (claimed.status === GENERATING_AUDIO_STATUS && claimed.item) {
      return { ok: true, item: claimed.item };
    }
    return {
      ok: false,
      httpStatus: claimed.reason === "not_found" ? 404 : 409,
      body: {
        ok: false,
        claimed: false,
        reason: claimed.reason,
        status: claimed.status,
        item: claimed.item,
      },
    };
  }

  if (existing.status === FAILED_AUDIO_STATUS) {
    const reclaimed = await claimFromStatus(env, id, FAILED_AUDIO_STATUS);
    if (reclaimed) {
      return { ok: true, item: reclaimed };
    }
    const current = await getContentAudioById(env, id);
    if (current?.status === GENERATING_AUDIO_STATUS) {
      return { ok: true, item: current };
    }
    return {
      ok: false,
      httpStatus: 409,
      body: {
        ok: false,
        reason: "already_claimed",
        status: current?.status ?? existing.status,
        item: current,
      },
    };
  }

  return {
    ok: false,
    httpStatus: 409,
    body: {
      ok: false,
      reason: "already_claimed",
      status: existing.status,
      item: existing,
    },
  };
}

async function claimFromStatus(
  env: Env,
  id: string,
  fromStatus: string,
): Promise<ContentAudioRow | null> {
  const client = createSupabaseClient(env, { privileged: true });
  const { data, error } = await client
    .from(CONTENT_AUDIO_TABLE)
    .update({
      status: GENERATING_AUDIO_STATUS,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("status", fromStatus)
    .select(CONTENT_AUDIO_SELECT)
    .maybeSingle()
    .overrideTypes<ContentAudioRow, { merge: false }>();

  if (error) {
    throw new Error(error.message);
  }
  return data ?? null;
}

async function markContentAudioFailed(
  env: Env,
  id: string,
  message: string,
): Promise<void> {
  const existing = await getContentAudioById(env, id);
  if (!existing || existing.status !== GENERATING_AUDIO_STATUS) {
    return;
  }

  const metadata = asMetadataObject(existing.metadata);
  metadata.voice_error = {
    message: message.slice(0, 500),
    at: new Date().toISOString(),
  };

  const client = createSupabaseClient(env, { privileged: true });
  const { error } = await client
    .from(CONTENT_AUDIO_TABLE)
    .update({
      status: FAILED_AUDIO_STATUS,
      metadata,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("status", GENERATING_AUDIO_STATUS);

  if (error) {
    throw new Error(error.message);
  }
}

function asMetadataObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function withoutVoiceError(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...metadata };
  delete next.voice_error;
  return next;
}

