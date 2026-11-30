const crypto = require('crypto');
const { sql, readBody, send, guard, requireAuth, shinobiConfig, shinobiFetch, mapIntentStatus, detectNetwork, ensurePaymentTables, ensureAdminTables, getSettings, moneyRules, depositFloorFor, maintenanceBlocked } = require('../../_lib');

// Instant MoMo deposit (ShinobiPay direct push): create a payment intent,
// ShinobiPay pushes the approval prompt to the customer's phone. This
// handler NEVER credits the wallet — settlement happens through the
// shared settleAttempt in _lib.js, driven by the webhook first and by
// the deposit-status reconciler as the safety net.
// Amounts: the API speaks integer pesewas. The customer is charged the
// requested amount + 2.5% by ShinobiPay; the wallet is later credited
// exactly the requested amount.
// Nigerian network detection by prefix (MTN/Airtel/Glo/9mobile).
// The network strings are the best-guess ShinobiPay enum for Nigeria —
// the first live NGN intent is the proof they are accepted.
function detectNetworkNG(localPhone) {
  const p = String(localPhone || '').slice(0, 4);
  if (['0803', '0806', '0703', '0706', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916'].includes(p)) return 'MTN';
  if (['0802', '0808', '0701', '0708', '0812', '0902', '0904', '0907', '0912'].includes(p)) return 'AIRTEL';
  if (['0805', '0807', '0705', '0811', '0815', '0905', '0915'].includes(p)) return 'GLO';
  if (['0809', '0817', '0818', '0909', '0908'].includes(p)) return '9MOBILE';
  return null;
}

module.exports = guard(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
  const auth = requireAuth(req, res);
  if (!auth) return;
  const maint = await maintenanceBlocked(auth);
  if (maint) return send(res, 503, { error: 'maintenance_mode', detail: maint });
  if (!shinobiConfig().secretKey) return send(res, 503, { error: 'provider_not_configured' });
  await ensureAdminTables();
  const settings = await getSettings(['gateway_enabled', 'deposit_min_ghs', 'deposit_min_ngn']);
  if (settings.gateway_enabled === '0') return send(res, 503, { error: 'gateway_disabled', detail: 'Instant deposits are switched off right now. Please try again shortly.' });

  // Currency: GHS (MoMo, default) or NGN (Nigerian MoMo) — Prince,
  // 2026-11-30: ShinobiPay for BOTH currencies, no other gateway.
  // NGN support on ShinobiPay is UNPROVEN (no public docs; the API key
  // never leaves Vercel) — the first live NGN intent is the proof.
  // Amounts are integer minor units: pesewas (GHS) / kobo (NGN). The
  // attempt row keeps the raw deposit-currency amount in amount_ghs
  // (the established Flutterwave convention) with currency set, so
  // settleAttempt converts NGN to cedis at the fx rate on credit.
  const body = await readBody(req);
  const cur = String(body.currency || '').toUpperCase() === 'NGN' ? 'NGN' : 'GHS';
  const amount = Number(cur === 'NGN' ? (body.amount_ngn ?? body.amount_ghs) : body.amount_ghs);
  const rules = moneyRules(cur);
  const floor = depositFloorFor(auth, cur, settings);
  if (!(amount >= floor) || amount > rules.maxDeposit) return send(res, 400, { error: 'invalid_amount', detail: 'Enter an amount between ' + rules.symbol + floor.toLocaleString('en-GB') + ' and ' + rules.symbol + rules.maxDeposit.toLocaleString('en-GB') + '.' });
  const amountMinor = Math.round(amount * 100);
  if (Math.abs(amount * 100 - amountMinor) > 0.001) return send(res, 400, { error: 'invalid_amount', detail: cur === 'NGN' ? 'Amount must be in whole kobo.' : 'Amount must be in whole pesewas.' });

  const { phone, network } = body;
  // Normalise the phone to international form for the API, and keep
  // the local form for prefix-based network detection.
  const digits = String(phone || '').replace(/[\s+]/g, '');
  let local, intl;
  if (cur === 'NGN') {
    local = digits.startsWith('234') ? '0' + digits.slice(3) : digits;
    if (!/^0\d{10}$/.test(local)) return send(res, 400, { error: 'invalid_phone', detail: 'Enter a valid Nigerian phone number.' });
    intl = '234' + local.slice(1);
  } else {
    local = digits.startsWith('233') ? '0' + digits.slice(3) : digits;
    if (!/^0\d{9}$/.test(local)) return send(res, 400, { error: 'invalid_phone', detail: 'Enter a valid Ghana phone number.' });
    intl = '233' + local.slice(1);
  }

  let net = String(network || '').toUpperCase();
  if (cur === 'NGN') {
    if (!['MTN', 'AIRTEL', 'GLO', '9MOBILE'].includes(net)) net = detectNetworkNG(local) || '';
  } else {
    if (!['MTN', 'TELECEL', 'AIRTELTIGO'].includes(net)) net = detectNetwork(local) || '';
  }
  if (!net) return send(res, 400, { error: 'invalid_network', detail: 'Pick the network for that number.' });

  await ensurePaymentTables();
  // Anti-storm guard (Prince, 2026-11-09): ShinobiPay temp-blocks
  // numbers, and rapid retries keep the block alive — one number
  // racked up 46 blocked attempts in a day, and 49 attempts in 48h
  // died as payment_in_progress collisions. Refuse early, WITHOUT
  // poking the provider, when this number already has a prompt in
  // flight or was blocked within the last 30 minutes.
  const lastTry = await sql(
    `select status, fail_reason, created_at from payment_attempts
     where phone = $1 order by created_at desc limit 1`,
    [intl]
  );
  if (lastTry.length) {
    const ageMin = (Date.now() - new Date(lastTry[0].created_at).getTime()) / 60000;
    if ((lastTry[0].status === 'awaiting' || lastTry[0].status === 'created') && ageMin < 10) {
      return send(res, 409, { error: 'payment_in_progress', detail: 'A payment prompt is already waiting for this number — approve it on the phone, or wait a few minutes for it to expire before trying again.' });
    }
    if (lastTry[0].fail_reason === 'number_blocked' && ageMin < 30) {
      return send(res, 429, { error: 'number_blocked', detail: 'This phone number is temporarily blocked by the payment provider. Please wait about 30 minutes before trying again — repeated tries can extend the block.' });
    }
  }
  // One attempt row per try. Its reference is unique per merchant account
  // and its id doubles as the Idempotency-Key, so a retry of THIS call
  // can never create a second charge.
  const reference = 'dep_' + crypto.randomUUID().replace(/-/g, '');
  const attemptRows = await sql(
    `insert into payment_attempts (user_id, reference, amount_ghs, amount_minor, phone, network, currency, status)
     values ($1, $2, $3, $4, $5, $6, $7, 'created') returning id`,
    [auth.uid, reference, amountMinor / 100, amountMinor, intl, net, cur]
  );
  const attemptId = attemptRows[0].id;

  let created;
  try {
    created = await shinobiFetch('/payment_intents', {
      method: 'POST',
      idempotencyKey: attemptId,
      body: {
        amount: amountMinor,
        currency: cur,
        method: 'mobile_money',
        network: net,
        customer: { phone: intl },
        reference,
        description: 'Oddaroa wallet deposit'
      }
    });
  } catch (e) {
    // Network failure mid-create: the intent may or may not exist. Mark
    // the attempt unknown and tell the customer to wait — never blindly
    // create a second charge.
    await sql(`update payment_attempts set status = 'unknown' where id = $1`, [attemptId]);
    return send(res, 202, { reference, status: 'unknown', detail: 'We could not confirm the payment request. If a prompt arrives, approve it once — do not pay twice.' });
  }

  const d = created.data || {};
  if (created.status === 201 && d.id) {
    await sql(
      `update payment_attempts set intent_id = $2, client_secret = $3, status = $4 where id = $1`,
      [attemptId, d.id, d.client_secret || null, mapIntentStatus(d.status)]
    );
    const chargedTotal = typeof d.amount === 'number' ? d.amount / 100 : amountMinor / 100 * 1.025;
    return send(res, 201, {
      reference,
      status: mapIntentStatus(d.status),
      next_action: d.next_action || { type: 'await_prompt' },
      currency: cur,
      ...(cur === 'NGN'
        ? { charged_total_ngn: chargedTotal, credit_ngn: amountMinor / 100 }
        : { charged_total_ghs: chargedTotal, credit_ghs: amountMinor / 100 })
    });
  }

  // A prompt for this customer is already live: attach to that intent
  // instead of charging again.
  if (created.status === 429 && d.error && d.error.code === 'payment_in_progress' && d.intent_id) {
    await sql(
      `update payment_attempts set intent_id = $2, client_secret = $3, status = 'awaiting' where id = $1`,
      [attemptId, d.intent_id, d.client_secret || null]
    );
    return send(res, 200, { reference, status: 'awaiting', resumed: true, next_action: { type: 'await_prompt' }, currency: cur, ...(cur === 'NGN' ? { credit_ngn: amountMinor / 100 } : { credit_ghs: amountMinor / 100 }) });
  }

  const code = (d.error && d.error.code) || 'payment_failed';
  const message = (d.error && d.error.message) || 'The payment could not be started.';
  await sql(`update payment_attempts set status = 'failed', fail_reason = $2 where id = $1`, [attemptId, code]);
  return send(res, created.status >= 400 && created.status < 500 ? created.status : 402, { error: code, detail: message, reference });
});
