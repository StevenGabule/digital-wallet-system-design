/** Split 09 §5.3 — inbox + preferences. No idempotency keys: nothing here moves money. */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { AppError, ValidationError } from '@app/core';
import { query } from '@app/db';
import { loadPreferences } from './notifier.ts';

const invalid = (code: string, message: string): AppError =>
  new AppError({ code, httpStatus: 400, message });

export function notificationRoutes(): FastifyPluginAsync {
  return async (fastify) => {
    fastify.get('/v1/notifications', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const q = request.query as { cursor?: string; limit?: string; unreadOnly?: string };
      const limit = q.limit === undefined ? 25 : Number(q.limit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw invalid('invalid_filter', 'limit must be between 1 and 100');
      }
      let cursorCreatedAt: Date | null = null;
      let cursorEventId: string | null = null;
      if (q.cursor !== undefined) {
        try {
          const [iso, id] = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8')) as [string, string];
          cursorCreatedAt = new Date(iso);
          cursorEventId = id;
          if (Number.isNaN(cursorCreatedAt.getTime())) throw new Error('bad date');
        } catch {
          throw invalid('invalid_cursor', 'the cursor is not valid');
        }
      }
      const { rows } = await query<{
        event_id: string; kind: string; title: string; body: string;
        data: Record<string, string>; created_at: Date; read_at: Date | null;
      }>(
        `SELECT event_id, kind, title, body, data, created_at, read_at
           FROM notifications
          WHERE user_id = $1 AND channel = 'in_app'
            AND ($2::boolean IS NOT TRUE OR read_at IS NULL)
            AND ($3::timestamptz IS NULL OR (created_at, event_id::text) < ($3, $4))
          ORDER BY created_at DESC, event_id DESC
          LIMIT $5`,
        [p.userId, q.unreadOnly === 'true', cursorCreatedAt, cursorEventId, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      // §5.3: the exact count above 99 is not worth an unbounded scan.
      const { rows: unread } = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM (
           SELECT 1 FROM notifications
            WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL LIMIT 100) c`,
        [p.userId],
      );
      return {
        items: page.map((r) => ({
          eventId: r.event_id,
          kind: r.kind,
          title: r.title,
          body: r.body,
          data: r.data,
          createdAt: r.created_at.toISOString(),
          readAt: r.read_at?.toISOString() ?? null,
        })),
        nextCursor:
          rows.length > limit && last !== undefined
            ? Buffer.from(JSON.stringify([last.created_at.toISOString(), last.event_id])).toString('base64url')
            : null,
        unreadCount: Math.min(Number(unread[0]?.n ?? 0), 99),
      };
    });

    fastify.post('/v1/notifications/read', { preHandler: requireScopes('wallet:write') }, async (request) => {
      const p = requireAuth(request);
      const body = (request.body ?? {}) as { upToCreatedAt?: string };
      if (typeof body.upToCreatedAt !== 'string' || Number.isNaN(Date.parse(body.upToCreatedAt))) {
        throw invalid('invalid_timestamp', 'upToCreatedAt must be ISO 8601');
      }
      const { rowCount } = await query(
        `UPDATE notifications SET read_at = now()
          WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL AND created_at <= $2`,
        [p.userId, body.upToCreatedAt],
      );
      return { markedRead: rowCount ?? 0 };
    });

    fastify.get('/v1/notifications/preferences', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const prefs = await loadPreferences(p.userId);
      return {
        pushEnabled: prefs.pushEnabled,
        smsEnabled: prefs.smsEnabled,
        emailEnabled: prefs.emailEnabled,
        quietHours:
          prefs.quietHoursStart !== null && prefs.quietHoursEnd !== null
            ? { start: prefs.quietHoursStart, end: prefs.quietHoursEnd }
            : null,
        timezone: prefs.timezone,
      };
    });

    fastify.put('/v1/notifications/preferences', { preHandler: requireScopes('wallet:write') }, async (request) => {
      const p = requireAuth(request);
      const body = request.body as {
        pushEnabled?: boolean; smsEnabled?: boolean; emailEnabled?: boolean;
        quietHours?: { start?: number; end?: number } | null; timezone?: string;
      };
      if (typeof body !== 'object' || body === null) throw new ValidationError('a JSON body is required');
      const known = new Set(['pushEnabled', 'smsEnabled', 'emailEnabled', 'quietHours', 'timezone']);
      for (const key of Object.keys(body)) {
        if (!known.has(key)) throw invalid('invalid_preferences', `unknown field: ${key}`);
      }
      const qh = body.quietHours ?? null;
      if (qh !== null) {
        const { start, end } = qh;
        if (
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          (start as number) < 0 || (start as number) > 23 || (end as number) < 0 || (end as number) > 23
        ) {
          throw invalid('invalid_preferences', 'quiet hours must be whole hours 0–23, both supplied');
        }
      }
      const timezone = body.timezone ?? 'UTC';
      if (!Intl.supportedValuesOf('timeZone').includes(timezone)) {
        throw invalid('invalid_timezone', 'not a valid IANA time zone');
      }
      await query(
        `INSERT INTO notification_preferences
           (user_id, push_enabled, sms_enabled, email_enabled, quiet_hours_start, quiet_hours_end, timezone, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (user_id) DO UPDATE SET
           push_enabled = EXCLUDED.push_enabled, sms_enabled = EXCLUDED.sms_enabled,
           email_enabled = EXCLUDED.email_enabled, quiet_hours_start = EXCLUDED.quiet_hours_start,
           quiet_hours_end = EXCLUDED.quiet_hours_end, timezone = EXCLUDED.timezone, updated_at = now()`,
        [
          p.userId,
          body.pushEnabled ?? true,
          body.smsEnabled ?? false,
          body.emailEnabled ?? true,
          qh?.start ?? null,
          qh?.end ?? null,
          timezone,
        ],
      );
      const prefs = await loadPreferences(p.userId);
      return {
        pushEnabled: prefs.pushEnabled,
        smsEnabled: prefs.smsEnabled,
        emailEnabled: prefs.emailEnabled,
        quietHours:
          prefs.quietHoursStart !== null && prefs.quietHoursEnd !== null
            ? { start: prefs.quietHoursStart, end: prefs.quietHoursEnd }
            : null,
        timezone: prefs.timezone,
      };
    });
  };
}
