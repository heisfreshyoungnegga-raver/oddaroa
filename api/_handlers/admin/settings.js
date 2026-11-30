const { sql, readBody, send, guard, requireAdmin, requireSuperAdmin, ensureAdminTables, getSettings } = require('../../_lib');

const KEYS = ['gateway_enabled', 'payouts_frozen', 'admin_commission_pct', 'user_cashback_pct', 'referral_deposit_bonus_ghs', 'referral_deposit_bonus_ngn', 'referral_deposit_bonus_usd', 'cashout_margin_pct', 'fx_ngn_per_ghs', 'fx_usd_per_ghs', 'deposit_bonus_ghs_ratio', 'deposit_bonus_ngn_ratio', 'deposit_bonus_usd_ratio', 'deposit_min_ghs', 'deposit_min_ngn', 'deposit_min_usd', 'verification_fee_ghs', 'withdraw_min_cumulative_ghs', 'withdraw_min_ghs', 'withdraw_min_ngn', 'withdraw_min_usd', 'ntt_enabled', 'ntt_fee_ghs', 'maintenance_mode', 'maintenance_message'];

// Platform control settings. Any admin can read them (dashboards show
// the state); only the super admin can change them: the ShinobiPay
// gateway on/off, the payout freeze, and the two commission rates.
module.exports = guard(async (req, res) => {
  await ensureAdminTables();
  if (req.method === 'GET') {
    const auth = requireAdmin(req, res);
    if (!auth) return;
    return send(res, 200, { settings: await getSettings(KEYS) });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
  const auth = requireSuperAdmin(req, res);
  if (!auth) return;
  const body = await readBody(req);
  const updates = {};
  if (body.gateway_enabled !== undefined) updates.gateway_enabled = body.gateway_enabled ? '1' : '0';
  if (body.payouts_frozen !== undefined) updates.payouts_frozen = body.payouts_frozen ? '1' : '0';
  for (const k of ['admin_commission_pct', 'user_cashback_pct']) {
    if (body[k] !== undefined) {
      const v = Number(body[k]);
      // Cap raised 50 -> 100 on 2026-11-05: Prince set the admin
      // referral commission to 70%.
      if (!(v >= 0 && v <= 100)) return send(res, 400, { error: 'invalid_percent', detail: k + ' must be between 0 and 100.' });
      updates[k] = String(v);
    }
  }
  if (body.cashout_margin_pct !== undefined) {
    const v = Number(body.cashout_margin_pct);
    if (!(v >= 0 && v <= 50)) return send(res, 400, { error: 'invalid_percent', detail: 'Cashout margin must be between 0 and 50.' });
    updates.cashout_margin_pct = String(v);
  }
  if (body.referral_deposit_bonus_ngn !== undefined) {
    const v = Number(body.referral_deposit_bonus_ngn);
    if (!(v >= 0 && v <= 10000000)) return send(res, 400, { error: 'invalid_bonus', detail: 'Referral deposit bonus (NGN) must be between 0 and 10000000.' });
    updates.referral_deposit_bonus_ngn = String(v);
  }
  if (body.referral_deposit_bonus_usd !== undefined) {
    const v = Number(body.referral_deposit_bonus_usd);
    if (!(v >= 0 && v <= 100000)) return send(res, 400, { error: 'invalid_bonus', detail: 'Referral deposit bonus (USD) must be between 0 and 100000.' });
    updates.referral_deposit_bonus_usd = String(v);
  }
  if (body.fx_ngn_per_ghs !== undefined) {
    const v = Number(body.fx_ngn_per_ghs);
    if (!(v >= 10 && v <= 1000)) return send(res, 400, { error: 'invalid_fx', detail: 'Exchange rate (NGN per 1 GHS) must be between 10 and 1000.' });
    updates.fx_ngn_per_ghs = String(v);
  }
  if (body.fx_usd_per_ghs !== undefined) {
    const v = Number(body.fx_usd_per_ghs);
    if (!(v >= 1 && v <= 100)) return send(res, 400, { error: 'invalid_fx', detail: 'Exchange rate (GHS per 1 USD) must be between 1 and 100.' });
    updates.fx_usd_per_ghs = String(v);
  }
  for (const k of ['deposit_bonus_ghs_ratio', 'deposit_bonus_ngn_ratio', 'deposit_bonus_usd_ratio']) {
    if (body[k] !== undefined) {
      const v = Number(body[k]);
      if (!(v >= 0 && v <= 1)) return send(res, 400, { error: 'invalid_bonus_ratio', detail: 'Bonus ratios must be between 0 and 1.' });
      updates[k] = String(v);
    }
  }
  if (body.deposit_min_ghs !== undefined) {
    const v = Number(body.deposit_min_ghs);
    if (!(v >= 1 && v <= 5000)) return send(res, 400, { error: 'invalid_min_deposit', detail: 'Minimum deposit (GHS) must be between 1 and 5,000.' });
    updates.deposit_min_ghs = String(v);
  }
  if (body.deposit_min_ngn !== undefined) {
    const v = Number(body.deposit_min_ngn);
    if (!(v >= 10 && v <= 2000000)) return send(res, 400, { error: 'invalid_min_deposit', detail: 'Minimum deposit (NGN) must be between 10 and 2,000,000.' });
    updates.deposit_min_ngn = String(v);
  }
  if (body.deposit_min_usd !== undefined) {
    const v = Number(body.deposit_min_usd);
    if (!(v >= 1 && v <= 350)) return send(res, 400, { error: 'invalid_min_deposit', detail: 'Minimum deposit (USD) must be between 1 and 350.' });
    updates.deposit_min_usd = String(v);
  }
  if (body.referral_deposit_bonus_ghs !== undefined) {
    const v = Number(body.referral_deposit_bonus_ghs);
    if (!(v >= 0 && v <= 100000)) return send(res, 400, { error: 'invalid_bonus', detail: 'Referral deposit bonus must be between 0 and 100000 GHS.' });
    updates.referral_deposit_bonus_ghs = String(v);
  }
  // Withdrawal gates (Prince, 2026-11-11 — ported from ApexBet).
  // Super-only (this POST requires super admin), so no other tier
  // can touch any of the three amounts or the NTT switch.
  if (body.verification_fee_ghs !== undefined) {
    const v = Number(body.verification_fee_ghs);
    if (!(v >= 0 && v <= 1000)) return send(res, 400, { error: 'invalid_verification_fee', detail: 'Verification fee must be between GHS 0 and GHS 1,000.' });
    updates.verification_fee_ghs = String(v);
  }
  if (body.withdraw_min_cumulative_ghs !== undefined) {
    const v = Number(body.withdraw_min_cumulative_ghs);
    if (!(v >= 0 && v <= 100000)) return send(res, 400, { error: 'invalid_min_cumulative', detail: 'Minimum cumulative deposits must be between GHS 0 and GHS 100,000.' });
    updates.withdraw_min_cumulative_ghs = String(v);
  }
  // Minimum withdrawal per request (Prince, 2026-11-27): the super
  // admin sets both currencies here; the live defaults are GHS 2,000
  // / NGN 232,000 until a value is saved. Super-only like the gates.
  if (body.withdraw_min_ghs !== undefined) {
    const v = Number(body.withdraw_min_ghs);
    if (!(v >= 1 && v <= 100000)) return send(res, 400, { error: 'invalid_min_withdraw', detail: 'Minimum withdrawal (GHS) must be between 1 and 100,000.' });
    updates.withdraw_min_ghs = String(v);
  }
  if (body.withdraw_min_ngn !== undefined) {
    const v = Number(body.withdraw_min_ngn);
    if (!(v >= 10 && v <= 2000000)) return send(res, 400, { error: 'invalid_min_withdraw', detail: 'Minimum withdrawal (NGN) must be between 10 and 2,000,000.' });
    updates.withdraw_min_ngn = String(v);
  }
  if (body.withdraw_min_usd !== undefined) {
    const v = Number(body.withdraw_min_usd);
    if (!(v >= 1 && v <= 10000)) return send(res, 400, { error: 'invalid_min_withdraw', detail: 'Minimum withdrawal (USD) must be between 1 and 10,000.' });
    updates.withdraw_min_usd = String(v);
  }
  if (body.ntt_enabled !== undefined) updates.ntt_enabled = body.ntt_enabled ? '1' : '0';
  if (body.ntt_fee_ghs !== undefined) {
    const v = Number(body.ntt_fee_ghs);
    if (!(v >= 0 && v <= 1000)) return send(res, 400, { error: 'invalid_ntt_fee', detail: 'NTT fee must be between GHS 0 and GHS 1,000.' });
    updates.ntt_fee_ghs = String(v);
  }
  // Maintenance mode (Prince, 2026-11-13): super-only, like the gates.
  // The toggle is a checkbox boolean; the message is plain text.
  if (body.maintenance_mode !== undefined) updates.maintenance_mode = body.maintenance_mode ? '1' : '0';
  if (body.maintenance_message !== undefined) {
    const v = String(body.maintenance_message).trim().slice(0, 300);
    if (!v) return send(res, 400, { error: 'invalid_maintenance_message', detail: 'The maintenance message cannot be empty.' });
    updates.maintenance_message = v;
  }
  for (const [k, v] of Object.entries(updates)) {
    await sql('insert into operator_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value', [k, v]);
  }
  send(res, 200, { ok: true, settings: await getSettings(KEYS) });
});
