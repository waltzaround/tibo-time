import { sendDiscord, webhookUrl } from "./discord.ts";
import { sendSlack, slackWebhookUrl } from "./slack.ts";
import { analyzePost, isReset, isTentative, sourceTimezone } from "./analyze.ts";
import { errorCode, MonitorError } from "./http.ts";
import { loadPosts } from "./sources.ts";
import type { Alert, Env, Fetcher, Monitor, ResetAnalysis, ResetEvidence } from "./types.ts";

export function username(env: Env): string {
  const value = (env.X_USERNAME || "thsottiaux").toLowerCase();
  if (!/^[a-z0-9_]{1,15}$/.test(value)) throw new MonitorError("invalid_username");
  return value;
}

const HISTORY_MS = 48 * 60 * 60_000;

// Temporal proximity is deliberately not a quote/reply edge. Only stored
// model-classified reset assertions (not keyword-only matches) are evidence.
async function recentEvidence(db: D1Database, target: string, alert: Alert, now: number): Promise<ResetEvidence[]> {
  const published = Date.parse(alert.published_at);
  const result = await db.prepare(`SELECT post_id, text, published_at, analysis_json FROM alerts
    WHERE username=? AND post_id<>? AND published_at>=? AND published_at<=?
      AND analysis_model <> 'keyword rule'
      AND json_extract(analysis_json, '$.classification') IN ('announced','completed')
    ORDER BY published_at DESC, post_id DESC LIMIT 8`)
    .bind(target, alert.post_id, new Date(published-HISTORY_MS).toISOString(),
      new Date(Math.min(now, published+HISTORY_MS)).toISOString())
    .all<{post_id: string; text: string; published_at: string; analysis_json: string}>();
  return result.results.map(row => {
    const classified = JSON.parse(row.analysis_json) as ResetAnalysis;
    return {id: row.post_id, text: row.text.slice(0, 2000), publishedAt: row.published_at,
      classification: classified.classification as ResetEvidence["classification"],
      startsAt: classified.startsAt, endsAt: classified.endsAt};
  });
}

function evidenceKey(evidence: ResetEvidence[]): string {
  // IDs and classification/timing are stable, so unrelated polls do not
  // cause repeated model calls. Evidence is bounded and order deterministic.
  return JSON.stringify(evidence.map(({id, classification, startsAt, endsAt}) => [id,classification,startsAt,endsAt]));
}

async function reopenCandidates(db: D1Database, target: string, now: number): Promise<void> {
  const cutoff = new Date(now-HISTORY_MS).toISOString();
  await db.prepare("UPDATE alerts SET dismissed_at=?, held_at=NULL WHERE username=? AND held_at IS NOT NULL AND published_at<? AND sent_at IS NULL AND dismissed_at IS NULL").bind(now,target,cutoff).run();
  // Look for newly analyzed reset evidence, not every candidate on every poll.
  // The key also handles evidence recorded at the same poll timestamp.
  const held = await db.prepare(`SELECT a.* FROM alerts a WHERE a.username=? AND a.held_at IS NOT NULL
    AND a.sent_at IS NULL AND a.dismissed_at IS NULL AND a.published_at>=?
    AND EXISTS (SELECT 1 FROM alerts b WHERE b.username=a.username AND b.post_id<>a.post_id
      AND b.analyzed_at>=a.held_at AND b.analysis_model<>'keyword rule'
      AND b.published_at>=strftime('%Y-%m-%dT%H:%M:%fZ', a.published_at, '-48 hours')
      AND b.published_at<=strftime('%Y-%m-%dT%H:%M:%fZ', a.published_at, '+48 hours')
      AND json_extract(b.analysis_json,'$.classification') IN ('announced','completed'))
    ORDER BY a.held_at, a.published_at LIMIT 20`).bind(target,cutoff).all<Alert>();
  for (const alert of held.results) {
    const evidence = await recentEvidence(db,target,alert,now);
    if (alert.evidence_key === evidenceKey(evidence)) {
      await db.prepare("UPDATE alerts SET held_at=? WHERE username=? AND post_id=?").bind(now,target,alert.post_id).run();
    } else {
      // Reset only the cached classification, never either delivery receipt.
      await db.prepare("UPDATE alerts SET held_at=NULL, analysis_json=NULL, analysis_model=NULL, analyzed_at=NULL, attempts=0, next_attempt_at=0, last_error=NULL WHERE username=? AND post_id=?").bind(target,alert.post_id).run();
    }
  }
}

export async function poll(env: Env, fetcher: Fetcher = fetch, now = Date.now()) {
  const target = username(env);
  const db = env.DB;
  await db.prepare("INSERT OR IGNORE INTO monitors (username) VALUES (?)").bind(target).run();
  const owner = crypto.randomUUID();
  const lease = await db.prepare("UPDATE monitors SET lease_owner = ?, lease_until = ?, last_poll_at = ? WHERE username = ? AND lease_until <= ? RETURNING *")
    .bind(owner, now + 180_000, now, target, now).first<Monitor>();
  if (!lease) return { busy: true, initialized: false, queued: 0, sent: 0, dismissed: 0 };
  let queued = 0;
  let sent = 0;
  let dismissed = 0;
  let tentative = 0;
  let held = 0;
  let failure: unknown;
  try {
    if (!env.DISCORD_WEBHOOK_URL && !env.SLACK_WEBHOOK_URL) throw new MonitorError("missing_notification_webhook");
    if (env.DISCORD_WEBHOOK_URL) webhookUrl(env.DISCORD_WEBHOOK_URL);
    if (env.SLACK_WEBHOOK_URL) slackWebhookUrl(env.SLACK_WEBHOOK_URL);
    if (!env.OPENAI_API_KEY) throw new MonitorError("missing_openai_api_key");
    sourceTimezone(env);
    try {
      const source = await loadPosts(env, lease, now, fetcher);
      const posts = [...new Map(source.posts.map((p) => [p.id, p])).values()];
      let latest = BigInt(lease.latest_id);
      for (const post of posts) if (BigInt(post.id) > latest) latest = BigInt(post.id);
      const statements: D1PreparedStatement[] = [];
      if (lease.initialized_at !== null) {
        for (const post of posts) {
          if (BigInt(post.id) <= BigInt(lease.baseline_id) || Date.parse(post.publishedAt) < lease.initialized_at) continue;
          statements.push(db.prepare("INSERT OR IGNORE INTO alerts (username, post_id, text, url, published_at, queued_at, context_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .bind(target, post.id, post.text, post.url, post.publishedAt, now, JSON.stringify(post.context ?? [])));
        }
      }
      // D1 batches are atomic: never move the checkpoint before persisting alerts.
      statements.push(db.prepare("UPDATE monitors SET initialized_at = COALESCE(initialized_at, ?), baseline_id = CASE WHEN initialized_at IS NULL THEN ? ELSE baseline_id END, latest_id = ?, api_checked_until = ?, x_user_id = COALESCE(?, x_user_id) WHERE username = ? AND lease_owner = ?")
        .bind(now, latest.toString(), latest.toString(), source.checkedUntil ?? lease.api_checked_until, source.userId ?? null, target, owner));
      const results = await db.batch(statements);
      queued = results.slice(0, -1).reduce((sum, result) => sum + result.meta.changes, 0);
    } catch (error) { failure = error; }

    await reopenCandidates(db, target, now);
    // Persisted notifications can still be delivered while the source is down.
    const pending = await db.prepare("SELECT * FROM alerts WHERE username = ? AND sent_at IS NULL AND dismissed_at IS NULL AND held_at IS NULL AND next_attempt_at <= ? ORDER BY published_at, post_id LIMIT 5")
      .bind(target, now).all<Alert>();
    for (const alert of pending.results) {
      // Renew before each delivery; do not send if another poll acquired the lease.
      const renewed = await db.prepare("UPDATE monitors SET lease_until = ? WHERE username = ? AND lease_owner = ? RETURNING username")
        .bind(Date.now() + 180_000, target, owner).first();
      if (!renewed) throw new MonitorError("poll_lease_lost");
      try {
        const post = { id: alert.post_id, text: alert.text, url: alert.url, publishedAt: alert.published_at, context: JSON.parse(alert.context_json ?? "[]") };
        let analysis: ResetAnalysis;
        if (alert.analysis_json) {
          try { analysis = JSON.parse(alert.analysis_json); }
          catch { throw new MonitorError("invalid_cached_analysis"); }
        } else {
          const evidence = await recentEvidence(db,target,alert,now);
          analysis = await analyzePost(env, post, fetcher, evidence);
          await db.prepare("UPDATE alerts SET analysis_json = ?, analysis_model = ?, analyzed_at = ?, evidence_key = ? WHERE username = ? AND post_id = ?")
            .bind(JSON.stringify(analysis), analysis.model, now, evidenceKey(evidence), target, alert.post_id).run();
        }
        if (analysis.classification === "unclear") {
          await db.prepare("UPDATE alerts SET held_at=?, attempts=0, next_attempt_at=0, last_error=NULL WHERE username=? AND post_id=?").bind(now,target,alert.post_id).run();
          held++;
          continue;
        }
        if (!isReset(analysis) && !isTentative(analysis)) {
          await db.prepare("UPDATE alerts SET dismissed_at = ?, last_error = NULL WHERE username = ? AND post_id = ?").bind(now, target, alert.post_id).run();
          dismissed++;
          continue;
        }
        // Save each destination immediately. If one fails, its retry must not
        // resend to the destination that already accepted the alert.
        let deliveryFailure: unknown;
        const uncertain = isTentative(analysis);
        if (env.DISCORD_WEBHOOK_URL && !(uncertain ? alert.tentative_discord_message_id : alert.discord_message_id)) {
          try {
            const id = await sendDiscord(env.DISCORD_WEBHOOK_URL, target, post, fetcher, analysis, env.DISPLAY_TIMEZONE);
            await db.prepare(uncertain ? "UPDATE alerts SET tentative_discord_message_id = ? WHERE username = ? AND post_id = ?" : "UPDATE alerts SET discord_message_id = ? WHERE username = ? AND post_id = ?")
              .bind(id, target, alert.post_id).run();
          } catch (error) { deliveryFailure = error; }
        }
        if (env.SLACK_WEBHOOK_URL && (uncertain ? alert.tentative_slack_sent_at : alert.slack_sent_at) === null) {
          try {
            await sendSlack(env.SLACK_WEBHOOK_URL, target, post, fetcher, analysis, env.DISPLAY_TIMEZONE);
            await db.prepare(uncertain ? "UPDATE alerts SET tentative_slack_sent_at = ? WHERE username = ? AND post_id = ?" : "UPDATE alerts SET slack_sent_at = ? WHERE username = ? AND post_id = ?")
              .bind(now, target, alert.post_id).run();
          } catch (error) {
            deliveryFailure = deliveryFailure ? new MonitorError(errorCode(deliveryFailure), Math.max(
              deliveryFailure instanceof MonitorError ? deliveryFailure.retryAfterMs : 0,
              error instanceof MonitorError ? error.retryAfterMs : 0,
            )) : error;
          }
        }
        if (deliveryFailure) throw deliveryFailure;
        if (uncertain) {
          await db.prepare("UPDATE alerts SET tentative_sent_at=COALESCE(tentative_sent_at,?), held_at=?, attempts=0, next_attempt_at=0, last_error=NULL WHERE username=? AND post_id=?").bind(now,now,target,alert.post_id).run();
          if (alert.tentative_sent_at === null) tentative++;
          held++;
          continue;
        }
        await db.prepare("UPDATE alerts SET sent_at = ?, last_error = NULL WHERE username = ? AND post_id = ?")
          .bind(now, target, alert.post_id).run();
        sent++;
      } catch (error) {
        const backoff = Math.min(3_600_000, 300_000 * 2 ** Math.min(alert.attempts, 4));
        const delay = Math.max(backoff, error instanceof MonitorError ? error.retryAfterMs : 0);
        await db.prepare("UPDATE alerts SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE username = ? AND post_id = ?")
          .bind(now + delay, errorCode(error), target, alert.post_id).run();
        failure ??= error;
        break; // Avoid additional webhook calls during rate limits or outages.
      }
    }
    if (failure) throw failure;
    await db.prepare("UPDATE monitors SET last_success_at = ?, consecutive_failures = 0, last_error = NULL WHERE username = ? AND lease_owner = ?")
      .bind(now, target, owner).run();
    return { busy: false, initialized: lease.initialized_at === null, queued, sent, dismissed, tentative, held };
  } catch (error) {
    await db.prepare("UPDATE monitors SET consecutive_failures = consecutive_failures + 1, last_error = ? WHERE username = ? AND lease_owner = ?")
      .bind(errorCode(error), target, owner).run();
    throw error;
  } finally {
    await db.prepare("UPDATE monitors SET lease_until = 0, lease_owner = NULL WHERE username = ? AND lease_owner = ?").bind(target, owner).run();
  }
}

export async function status(env: Env, now = Date.now()) {
  const target = username(env);
  const state = await env.DB.prepare("SELECT username, initialized_at, last_poll_at, last_success_at, last_error, consecutive_failures FROM monitors WHERE username = ?").bind(target).first<Monitor>();
  const pending = await env.DB.prepare("SELECT COUNT(*) AS count, MAX(attempts) AS attempts FROM alerts WHERE username = ? AND sent_at IS NULL AND dismissed_at IS NULL AND held_at IS NULL").bind(target).first<{ count: number; attempts: number | null }>();
  const held = await env.DB.prepare("SELECT COUNT(*) AS count FROM alerts WHERE username=? AND held_at IS NOT NULL AND sent_at IS NULL AND dismissed_at IS NULL").bind(target).first<{count:number}>();
  const healthy = Boolean(state?.last_success_at && now - state.last_success_at < 20 * 60_000 && !state.consecutive_failures && !pending?.attempts);
  return { healthy, source: env.SOURCE, model: env.OPENAI_MODEL || "gpt-6-luna",
    destinations: { discord: Boolean(env.DISCORD_WEBHOOK_URL), slack: Boolean(env.SLACK_WEBHOOK_URL) },
    monitor: state, pendingPosts: pending?.count ?? 0, heldCandidates: held?.count ?? 0 };
}
