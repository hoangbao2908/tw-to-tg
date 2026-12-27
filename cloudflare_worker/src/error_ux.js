import { ErrorCodes } from './retry.js';
import { computeNextCronTickMs, formatWaitAndLocalTime } from './time.js';

const PERMANENT_ERROR_CODES = new Set([
  ErrorCodes.FX_403_PROTECTED,
  ErrorCodes.FX_403_SUSPENDED,
  ErrorCodes.FX_404_NOT_FOUND,
  ErrorCodes.TG_403_BLOCKED,
  ErrorCodes.TG_404_CHAT_NOT_FOUND,
  ErrorCodes.TG_401_UNAUTHORIZED,
]);

export function isTransientErrorCode(code) {
  const c = String(code || '').trim();
  if (!c) return true;
  if (PERMANENT_ERROR_CODES.has(c)) return false;
  return true;
}

function resolveWaitTargetMs({ code, retryAfterSec, openUntil, nextPollAt, cronTickMinutes, nowMs }) {
  if (code === ErrorCodes.CIRCUIT_OPEN && openUntil) {
    const ms = Date.parse(openUntil);
    if (Number.isFinite(ms)) return ms;
  }
  if (retryAfterSec !== null && retryAfterSec !== undefined && Number(retryAfterSec) > 0) {
    return nowMs + Number(retryAfterSec) * 1000;
  }
  if (nextPollAt) {
    const ms = Date.parse(nextPollAt);
    if (Number.isFinite(ms) && ms > nowMs) return ms;
  }
  if (code === ErrorCodes.LOCK_BUSY) {
    return nowMs + 25 * 1000;
  }
  return computeNextCronTickMs(cronTickMinutes, nowMs);
}

export function describeError(
  errOrCode,
  {
    lang = 'en',
    tzSpec = 'UTC',
    retryAfterSec = null,
    openUntil = null,
    nextPollAt = null,
    cronTickMinutes = 5,
    verifiedViaAbout = false,
    rawMessage = '',
    nowMs = Date.now(),
  } = {}
) {
  const isObj = Boolean(errOrCode && typeof errOrCode === 'object');
  const code = String(
    (isObj ? errOrCode.errorCode : errOrCode) || 'UNKNOWN_ERROR'
  ).trim();
  const isAboutVerified = Boolean(verifiedViaAbout || (isObj && errOrCode.verifiedViaAbout));
  const effRetryAfter = retryAfterSec ?? (isObj && errOrCode.retryAfter != null ? errOrCode.retryAfter : null);
  const effOpenUntil = openUntil ?? (isObj ? errOrCode.openUntil : null);
  const msg = String(rawMessage || (isObj ? errOrCode.message : '') || '').trim();
  const isVi = lang === 'vi';
  const waitTargetMs = resolveWaitTargetMs({
    code,
    retryAfterSec: effRetryAfter,
    openUntil: effOpenUntil,
    nextPollAt,
    cronTickMinutes,
    nowMs,
  });
  const waitText = formatWaitAndLocalTime(waitTargetMs, tzSpec, lang, nowMs);

  const retryable = isTransientErrorCode(code);

  const build = (shortLabel, title, cause, advice) => ({
    code,
    retryable,
    shortLabel,
    title,
    cause,
    waitText,
    advice,
  });

  switch (code) {
    case ErrorCodes.FX_404_TRANSIENT:
      return isVi
        ? build(
            '⚠️ lỗi tạm FxTwitter (false-404)',
            'FxTwitter lỗi tạm thời (false-404)',
            isAboutVerified
              ? 'Query GraphQL của FxTwitter trả 404 giả (đã xác minh tài khoản vẫn tồn tại qua /about).'
              : 'Query GraphQL của FxTwitter/X đang trả 404 tạm thời.',
            `Thường tự hồi phục sau 2–5 phút. Bot sẽ tự thử lại sau ${waitText} hoặc bấm Thử lại ngay.`
          )
        : build(
            '⚠️ transient FxTwitter false-404',
            'Transient FxTwitter false-404',
            isAboutVerified
              ? 'FxTwitter GraphQL returned a false 404 (account verified active via /about).'
              : 'FxTwitter/X GraphQL returned a transient 404.',
            `Usually recovers within 2–5m. Auto-retry in ${waitText}, or tap Retry now.`
          );

    case ErrorCodes.FX_404_NOT_FOUND:
      return isVi
        ? build(
            '❌ không tìm thấy (404)',
            'Không tìm thấy tài khoản (404)',
            'Handle có thể bị gõ sai, đã đổi tên hoặc tài khoản đã bị xóa trên X.',
            'Kiểm tra lại username trên X. Nếu chắc chắn tài khoản còn hoạt động, bấm Thử lại sau vài phút.'
          )
        : build(
            '❌ not found (404)',
            'Account not found (404)',
            'Handle may be mistyped, renamed, or deleted on X.',
            'Double-check the handle on X. If the account is definitely active, tap Retry later.'
          );

    case ErrorCodes.FX_429_RATE_LIMIT:
      return isVi
        ? build(
            '⏳ giới hạn tốc độ (429)',
            'Giới hạn tốc độ upstream (429)',
            'FxTwitter hoặc X đang tạm giới hạn số lượng yêu cầu.',
            `Nên đợi ${waitText} trước khi thử lại.`
          )
        : build(
            '⏳ rate limited (429)',
            'Upstream rate limited (429)',
            'FxTwitter or X is temporarily rate-limiting requests.',
            `Please wait ${waitText} before retrying.`
          );

    case ErrorCodes.FX_403_TRANSIENT:
      return isVi
        ? build(
            '⚠️ bị tạm chặn (403)',
            'FxTwitter tạm chặn truy cập (403)',
            'Máy chủ upstream tạm từ chối yêu cầu (không phải do tài khoản bị khóa).',
            `Bot sẽ tự thử lại sau ${waitText} hoặc bấm Thử lại ngay.`
          )
        : build(
            '⚠️ transient 403',
            'Transient HTTP 403',
            'Upstream temporarily rejected the request (not an account block).',
            `Bot will auto-retry in ${waitText}, or tap Retry now.`
          );

    case ErrorCodes.FX_403_PROTECTED:
      return isVi
        ? build(
            '🔒 riêng tư (protected)',
            'Tài khoản đang ở chế độ riêng tư',
            'Tài khoản X này đã bật Protected/Private nên không thể đọc bài zero-auth.',
            'Bot tạm ngưng kéo; bấm Thử lại sau khi tài khoản mở công khai lại.'
          )
        : build(
            '🔒 protected',
            'Account is protected/private',
            'This X account is private so zero-auth scraping cannot read posts.',
            'Bot paused polling; tap Retry after the account becomes public again.'
          );

    case ErrorCodes.FX_403_SUSPENDED:
      return isVi
        ? build(
            '🚫 bị đình chỉ (suspended)',
            'Tài khoản đã bị đình chỉ',
            'X đã khóa/đình chỉ (suspended) tài khoản này.',
            'Bot tạm ngưng kéo; chỉ bấm Thử lại nếu tài khoản được mở khóa.'
          )
        : build(
            '🚫 suspended',
            'Account is suspended',
            'This X account is suspended.',
            'Bot paused polling; only retry if the account is reinstated.'
          );

    case ErrorCodes.FX_5XX:
      return isVi
        ? build(
            '⚠️ lỗi máy chủ FxTwitter (5xx)',
            'Máy chủ FxTwitter đang lỗi (5xx)',
            'Upstream FxTwitter đang gặp sự cố nội bộ tạm thời.',
            `Thường ổn lại sau 5–15 phút. Đợi ${waitText} hoặc bấm Thử lại ngay.`
          )
        : build(
            '⚠️ upstream error (5xx)',
            'FxTwitter server error (5xx)',
            'Upstream FxTwitter encountered a temporary internal error.',
            `Usually recovers within 5–15m. Wait ${waitText} or tap Retry now.`
          );

    case ErrorCodes.FX_TIMEOUT:
    case ErrorCodes.FX_NETWORK:
      return isVi
        ? build(
            '⚠️ lỗi mạng/timeout',
            code === ErrorCodes.FX_TIMEOUT ? 'Kết nối tới FxTwitter quá hạn' : 'Lỗi mạng tạm thời',
            'Kết nối tới máy chủ lấy dữ liệu bị chậm hoặc gián đoạn.',
            `Đợi ${waitText} để tự thử lại hoặc bấm Thử lại ngay.`
          )
        : build(
            '⚠️ timeout/network error',
            code === ErrorCodes.FX_TIMEOUT ? 'FxTwitter request timed out' : 'Temporary network error',
            'Connection to upstream provider was slow or interrupted.',
            `Wait ${waitText} for auto-retry, or tap Retry now.`
          );

    case ErrorCodes.FX_BAD_JSON:
    case ErrorCodes.FX_BAD_SCHEMA:
    case ErrorCodes.UPSTREAM_404_ENDPOINT:
      return isVi
        ? build(
            '⚠️ dữ liệu upstream lỗi định dạng',
            'Dữ liệu upstream không hợp lệ',
            'Phản hồi từ upstream sai định dạng JSON/schema hoặc endpoint đã thay đổi.',
            `Thử lại sau ${waitText} hoặc kiểm tra /providers.`
          )
        : build(
            '⚠️ malformed upstream response',
            'Invalid upstream response',
            'Upstream returned invalid JSON/schema or the endpoint changed.',
            `Retry in ${waitText} or check /providers.`
          );

    case ErrorCodes.CIRCUIT_OPEN:
      return isVi
        ? build(
            '🔴 Circuit Breaker đang mở',
            'Tất cả nguồn timeline đang tạm ngắt (CB mở)',
            'Bot tạm ngắt bảo vệ sau nhiều lỗi liên tiếp từ nguồn dữ liệu.',
            `Tự mở lại sau ${waitText}. Bấm Reset CB & Thử lại nếu muốn ép chạy ngay.`
          )
        : build(
            '🔴 circuit breaker open',
            'All timeline providers paused (CB open)',
            'Circuit breaker opened after repeated upstream failures.',
            `Auto-reopens in ${waitText}. Tap Reset CB & Retry to force now.`
          );

    case ErrorCodes.LOCK_BUSY:
      return isVi
        ? build(
            '⏳ đang bận lượt quét khác',
            'Đang có lượt quét/backfill khác chạy',
            'Hệ thống khóa chống chạy chồng chéo để tránh gửi trùng.',
            `Đợi ${waitText} rồi bấm Thử lại.`
          )
        : build(
            '⏳ lock busy',
            'Another poll/backfill is running',
            'Lock prevents overlapping runs and duplicate sends.',
            `Wait ${waitText} and tap Retry.`
          );

    case ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED:
      return isVi
        ? build(
            '⏱ chạm ngưỡng subrequest',
            'Chạm giới hạn subrequest Free Tier',
            'Đã dùng tối đa ngân sách request an toàn trong lượt chạy này.',
            `Phần còn lại sẽ tự tiếp tục sau ${waitText}.`
          )
        : build(
            '⏱ subrequest budget reached',
            'Reached subrequest safety budget',
            'Used the safe per-run subrequest cap for Cloudflare Workers Free Tier.',
            `Remaining work resumes in ${waitText}.`
          );

    case ErrorCodes.PROVIDER_ALL_FAILED:
      return isVi
        ? build(
            '⚠️ tất cả nguồn lỗi tạm',
            'Tất cả nguồn lấy dữ liệu đều lỗi tạm',
            'Cả nguồn chính lẫn nguồn dự phòng đều thất bại ở lượt này.',
            `Bot sẽ tự thử lại sau ${waitText}. Xem chi tiết bằng /providers.`
          )
        : build(
            '⚠️ all providers failed',
            'All providers failed temporarily',
            'Both primary and fallback providers failed this attempt.',
            `Auto-retry in ${waitText}. Run /providers for details.`
          );

    case ErrorCodes.TG_429:
      return isVi
        ? build(
            '⏳ Telegram giới hạn tốc độ (429)',
            'Telegram tạm giới hạn gửi tin (429)',
            'Bot gửi quá nhanh trong thời gian ngắn.',
            `Đợi ${waitText} rồi thử lại.`
          )
        : build(
            '⏳ Telegram rate limit (429)',
            'Telegram rate limited (429)',
            'Too many messages sent in a short window.',
            `Wait ${waitText} and retry.`
          );

    case ErrorCodes.TG_403_BLOCKED:
      return isVi
        ? build(
            '⛔ Telegram chặn gửi (403)',
            'Bot không có quyền gửi vào kênh/nhóm',
            'Bot bị kick hoặc thiếu quyền đăng bài ở kênh nhận.',
            'Cấp lại quyền cho bot rồi vào /route bấm Kích hoạt lại.'
          )
        : build(
            '⛔ Telegram blocked (403)',
            'Bot lacks permission to post',
            'Bot was kicked or lacks posting rights in the target chat.',
            'Restore bot permissions, then open /route to re-enable.'
          );

    default: {
      const compact = msg ? msg.replace(/https?:\/\/\S+/g, '').trim().slice(0, 120) : '';
      return isVi
        ? build(
            `❌ lỗi (${code})`,
            `Lỗi tạm thời (${code})`,
            compact || 'Đã xảy ra lỗi không xác định khi xử lý yêu cầu.',
            `Thử lại sau ${waitText} hoặc kiểm tra /logs.`
          )
        : build(
            `❌ error (${code})`,
            `Temporary error (${code})`,
            compact || 'An unexpected error occurred while processing the request.',
            `Retry in ${waitText} or check /logs.`
          );
    }
  }
}
