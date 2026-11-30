const { sql, readBody, send, guard, requireAuth, ensureAdminTables, ensurePaymentTables, getSettings, currencyOfPhone, moneyRules, withdrawFloorFor, maintenanceBlocked } = require('../../_lib');

// Withdrawal request: the balance is held immediately. Withdrawals
// need the minimum + balance, plus the 6-DEPOSIT RULE (Prince,
// 2026-11-29): it only applies to a user who has deposited AND won
// and is now withdrawing — such a user needs 6 completed deposits
// before withdrawing winnings. Users who never won, users with 6+
// deposits, and admins/super admins are not gated. There is no
// verification fee and no NTT fee (all 3 stages were removed
// 2026-11-28). Admin rejection refunds the hold automatically.
module.exports = guard(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
  const auth = requireAuth(req, res);
  if (!auth) return;
  await ensureAdminTables();
  const maint = await maintenanceBlocked(auth);
  if (maint) return send(res, 503, { error: 'maintenance_mode', detail: maint });
  const settings = await getSettings(['payouts_frozen', 'withdraw_min_ghs', 'withdraw_min_ngn']);
  if (settings.payouts_frozen === '1') {
    return send(res, 403, { error: 'payouts_frozen', detail: 'Withdrawals are temporarily paused by the operator. Please check back shortly.' });
  }
  const body = await readBody(req);
  const { amount_ghs, method } = body;
  const amount = Number(amount_ghs);
  if (!(amount > 0)) return send(res, 400, { error: 'invalid_amount' });
  // Nigerian accounts are paid by bank transfer through Flutterwave
  // (Prince, 2026-11-07): the bank details ride on the transaction row
  // so the super admin's confirm can fire the transfer. Ghana accounts
  // keep paying out to MoMo exactly as before.
  await ensurePaymentTables();
  const urows = await sql('select phone, role from users where id = $1', [auth.uid]);
  const isNgn = urows.length && currencyOfPhone(urows[0].phone) === 'NGN';
  const isUsd = urows.length && currencyOfPhone(urows[0].phone) === 'USD';
  // Minimum withdrawal (Prince, 2026-11-25): GHS 2,000 / NGN 232,000
  // by default. The super admin can change both amounts in Platform
  // Control (withdraw_min_ghs / withdraw_min_ngn); the defaults above
  // apply until a value is saved.
  const wdRules = moneyRules(currencyOfPhone(urows.length ? urows[0].phone : ''));
  const wdMin = withdrawFloorFor(currencyOfPhone(urows.length ? urows[0].phone : ''), settings);
  if (amount < wdMin) return send(res, 400, { error: 'withdrawal_below_minimum', detail: 'Minimum withdrawal is ' + wdRules.symbol + wdMin.toLocaleString('en-GB') + '.' });
  let payoutMeta = null;
  let methodLabel = method ? String(method).slice(0, 40) : 'MTN MoMo';
  if (isNgn) {
    const bankCode = String(body.bank_code || '').trim();
    const bankName = String(body.bank_name || '').trim().slice(0, 80);
    const acctNum = String(body.account_number || '').replace(/\D/g, '');
    const acctName = String(body.account_name || '').trim().slice(0, 80);
    if (!bankCode || !bankName || acctNum.length !== 10 || !acctName) {
      return send(res, 400, { error: 'bank_details_required', detail: 'Pick your bank and enter the 10-digit account number so we can pay you.' });
    }
    payoutMeta = { currency: 'NGN', bank_code: bankCode, bank_name: bankName, account_number: acctNum, account_name: acctName };
    methodLabel = 'Bank transfer';
  }
  // USD accounts are paid by bank transfer too (Prince, 2026-11-30),
  // but the bank details are free text — there is no Flutterwave
  // bank-code lookup for US/UK/EU banks, so the super admin pays
  // these by hand on confirm (no auto-transfer, unlike NGN).
  if (isUsd) {
    const bankName = String(body.bank_name || '').trim().slice(0, 80);
    const acctNum = String(body.account_number || '').replace(/[^A-Za-z0-9]/g, '');
    const acctName = String(body.account_name || '').trim().slice(0, 80);
    if (!bankName || !acctNum || !acctName) {
      return send(res, 400, { error: 'bank_details_required', detail: 'Enter the bank name, account number and account holder name so we can pay you.' });
    }
    payoutMeta = { currency: 'USD', bank_name: bankName, account_number: acctNum, account_name: acctName };
    methodLabel = 'Bank transfer';
  }
  // Bonus money is stake-only (Prince, 2026-11-09): the withdrawable
  // ceiling is balance minus the bonus bucket.
  const urow = await sql('select balance_ghs, bonus_ghs from users where id = $1', [auth.uid]);
  const bonusHeld = urow.length ? Number(urow[0].bonus_ghs || 0) : 0;
  if (bonusHeld > 0) {
    const realBal = Math.round(((urow.length ? Number(urow[0].balance_ghs || 0) : 0) - bonusHeld) * 100) / 100;
    if (amount > realBal) {
      return send(res, 400, { error: 'bonus_not_withdrawable', detail: 'Bonus money can be staked but not withdrawn. Your withdrawable balance is ' + realBal.toFixed(2) + '.' });
    }
  }
  // 6-DEPOSIT RULE (Prince, 2026-11-29): only for a user who has
  // deposited AND won and is now withdrawing. The count is never
  // shown to the user (Prince, 2026-11-28).
  const role = urows.length ? String(urows[0].role || '') : '';
  if (role !== 'admin' && role !== 'super_admin') {
    const gate = await sql(
      `select completed_deposit_count($1) as deposits,
         (select count(*) from bets where user_id = $1 and status = 'won') as won_bets,
         (select count(*) from wallet_transactions where user_id = $1 and kind = 'game_win' and status = 'completed') as won_games`,
      [auth.uid]
    );
    const deposits = gate.length ? Number(gate[0].deposits || 0) : 0;
    const hasWon = gate.length && (Number(gate[0].won_bets || 0) + Number(gate[0].won_games || 0)) > 0;
    if (hasWon && deposits < 6) {
      return send(res, 403, { error: 'withdrawal_locked', reason: 'min_deposit' });
    }
  }
  const rows = await sql(
      `with bal as (
         update users set balance_ghs = balance_ghs - $2
         where id = $1 and balance_ghs >= $2
         returning id
       )
       insert into wallet_transactions (user_id, kind, method, amount_ghs, status, payout_meta)
       select $1, 'withdrawal', $3, -$2, 'pending', $4::jsonb from bal
       returning id, status, created_at`,
      [auth.uid, amount, methodLabel, payoutMeta ? JSON.stringify(payoutMeta) : null]
    );

  if (!rows.length) return send(res, 400, { error: 'insufficient_balance' });

  send(res, 201, { transaction: rows[0] });
});
