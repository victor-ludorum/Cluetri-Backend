import crypto from 'node:crypto';
import type { Request, Response } from '@google-cloud/functions-framework';
import type { Transaction } from 'firebase-admin/firestore';
import Razorpay from 'razorpay';
import { z } from 'zod';
import { db } from '../config/firebaseAdmin.js';
import { getSkuDefinition, getTierFromCountry, type StoreTier } from '../config/storeCatalog.js';
import { FirebaseAuthError, verifyOptionalFirebaseAuth } from '../middleware/verifyAuth.js';
import { COLLECTIONS } from '../types/firestore.types.js';

const DEFAULT_RAZORPAY_KEY_ID = 'rzp_live_SdGqefaadkNWyo';

function getRazorpayCredentials(): { keyId: string; keySecret: string } {
  const keyId = (process.env.RAZORPAY_KEY_ID || DEFAULT_RAZORPAY_KEY_ID).trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keySecret) {
    throw new Error('RAZORPAY_KEY_SECRET is not configured on the backend.');
  }
  return { keyId, keySecret };
}

function getRazorpayClient(): { client: Razorpay; keyId: string; keySecret: string } {
  const { keyId, keySecret } = getRazorpayCredentials();
  const client = new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
  return { client, keyId, keySecret };
}

function getSubunitMultiplier(currency: string): number {
  const normalized = currency.toUpperCase().trim();
  switch (normalized) {
    case 'KWD':
    case 'OMR':
    case 'BHD':
      return 1000;
    case 'JPY':
      return 1;
    default:
      return 100;
  }
}

const BLUEPRINT_PRODUCT_IDS = new Set([
  'cluetri_bp_pack_texting',
  'cluetri_bp_pack_approach',
  'cluetri_bp_pack_date',
  'cluetri_bp_pack_profile',
  'cluetri_bp_pack_mindset',
  'cluetri_bp_bundle_all',
]);

const DECK_PRODUCT_IDS = new Set([
  'deck_01_texting_icfu_a3',
  'deck_02_irl_oae_date_mastery',
]);

const CONSUMABLE_WALLET_IDS = new Set([
  'cluetri_wallet_starter',
  'cluetri_wallet_popular',
  'cluetri_wallet_pro',
]);

const SUBSCRIPTION_DAYS: Record<string, number> = {
  cluetri_pro_monthly: 30,
  cluetri_pro_quarterly: 90,
  cluetri_pro_yearly: 365,
};

const FALLBACK_AMOUNTS: Record<string, { INR: number; USD: number }> = {
  cluetri_wallet_starter: { INR: 99, USD: 2.99 },
  cluetri_wallet_popular: { INR: 199, USD: 5.99 },
  cluetri_wallet_pro: { INR: 499, USD: 14.99 },
  cluetri_single_scan: { INR: 49, USD: 1.99 },
  cluetri_photo_roast_async: { INR: 149, USD: 4.99 },
  deck_01_texting_icfu_a3: { INR: 149, USD: 6.99 },
  deck_02_irl_oae_date_mastery: { INR: 149, USD: 6.99 },
  cluetri_bp_pack_texting: { INR: 149, USD: 4.99 },
  cluetri_bp_pack_approach: { INR: 149, USD: 4.99 },
  cluetri_bp_pack_date: { INR: 149, USD: 4.99 },
  cluetri_bp_pack_profile: { INR: 149, USD: 4.99 },
  cluetri_bp_pack_mindset: { INR: 149, USD: 4.99 },
  cluetri_bp_bundle_all: { INR: 499, USD: 14.99 },
  cluetri_pro_monthly: { INR: 399, USD: 12.99 },
  cluetri_pro_quarterly: { INR: 899, USD: 29.99 },
  cluetri_pro_yearly: { INR: 2499, USD: 59.99 },
};

function resolveOrderAmount(
  productId: string,
  requestedCurrency: string,
  requestedAmount?: number
): { amount: number; currency: string } {
  const currency = requestedCurrency.toUpperCase().trim() || 'INR';
  if (typeof requestedAmount === 'number' && Number.isFinite(requestedAmount) && requestedAmount > 0) {
    return { amount: Number(requestedAmount.toFixed(2)), currency };
  }

  const skuDef = getSkuDefinition(productId);
  if (skuDef) {
    if (currency === 'INR') {
      return { amount: skuDef.pricing.TIER_3.amount, currency: 'INR' };
    }
    return { amount: skuDef.pricing.TIER_1.amount, currency: 'USD' };
  }

  const fallback = FALLBACK_AMOUNTS[productId];
  if (fallback) {
    return currency === 'INR'
      ? { amount: fallback.INR, currency: 'INR' }
      : { amount: fallback.USD, currency: 'USD' };
  }

  throw new Error(`Unknown productId '${productId}' and no valid amount supplied.`);
}

async function applyProductEntitlementsTransaction(params: {
  userId: string;
  productId: string;
  paymentId: string;
  orderId: string;
  amount: number;
  currency: string;
  countryCode?: string;
  activeSessionId?: string | null;
  recommendedByCoachId?: string | null;
}): Promise<{
  alreadyProcessed: boolean;
  minutesDeposited: number;
  bonusApplied: boolean;
}> {
  const {
    userId,
    productId,
    paymentId,
    orderId,
    amount,
    currency,
    countryCode,
    activeSessionId,
    recommendedByCoachId,
  } = params;

  const purchaseTier: StoreTier = getTierFromCountry(countryCode || (currency === 'INR' ? 'IN' : 'US'));
  const now = new Date();

  const txResult = await db.runTransaction(async (t: Transaction) => {
    const walletTxnRef = db
      .collection(COLLECTIONS.WALLETS)
      .doc(userId)
      .collection('transactions')
      .doc(paymentId);

    const existingTxn = await t.get(walletTxnRef);
    if (existingTxn.exists) {
      return { alreadyProcessed: true, minutesDeposited: 0, bonusApplied: false };
    }

    const walletRef = db.collection(COLLECTIONS.WALLETS).doc(userId);
    const userRef = db.collection(COLLECTIONS.USERS).doc(userId);
    const [walletDoc, userDoc] = await Promise.all([t.get(walletRef), t.get(userRef)]);

    const walletData = walletDoc.exists ? walletDoc.data() : null;
    const firstTopUpBonusUsed = walletData?.firstTopUpBonusUsed === true;

    let creditedSeconds = 0;
    let creditedUnits = 0;
    let bonusApplied = false;

    if (CONSUMABLE_WALLET_IDS.has(productId)) {
      bonusApplied = !firstTopUpBonusUsed;
      if (productId === 'cluetri_wallet_starter') {
        creditedSeconds = bonusApplied ? 420 : 300;
        creditedUnits = bonusApplied ? 14000 : 10000;
      } else if (productId === 'cluetri_wallet_popular') {
        creditedSeconds = bonusApplied ? 900 : 720;
        creditedUnits = bonusApplied ? 28000 : 20000;
      } else if (productId === 'cluetri_wallet_pro') {
        creditedSeconds = bonusApplied ? 2280 : 1800;
        creditedUnits = bonusApplied ? 70000 : 50000;
      }

      const walletPayload: Record<string, unknown> = {
        id: userId,
        userId,
        paidSecondsRemaining: (walletData?.paidSecondsRemaining || 0) + creditedSeconds,
        balancePaise: (walletData?.balancePaise || 0) + creditedUnits,
        firstTopUpBonusUsed: true,
        lastPurchaseTier: purchaseTier,
        updatedAt: now,
      };

      if (productId === 'cluetri_wallet_pro') {
        walletPayload.photoAuditTokens = (walletData?.photoAuditTokens || 0) + 1;
        walletPayload.photoRoastTokens = (walletData?.photoRoastTokens || 0) + 1;
      }

      t.set(walletRef, walletPayload, { merge: true });

      if (activeSessionId && recommendedByCoachId) {
        const coachRef = db.collection(COLLECTIONS.COACHES).doc(recommendedByCoachId);
        const coachDoc = await t.get(coachRef);
        const currentWithdrawable = coachDoc.exists ? (coachDoc.data()?.withdrawablePaise || 0) : 0;
        t.set(
          coachRef,
          { withdrawablePaise: currentWithdrawable + 3500, updatedAt: now },
          { merge: true }
        );
      }
    } else if (productId === 'cluetri_single_scan') {
      t.set(
        walletRef,
        {
          id: userId,
          userId,
          scanTokens: (walletData?.scanTokens || 0) + 1,
          singleScanUnlockTokens: (walletData?.singleScanUnlockTokens || 0) + 1,
          lastPurchaseTier: purchaseTier,
          updatedAt: now,
        },
        { merge: true }
      );
    } else if (productId === 'cluetri_photo_roast_async') {
      const photoAuditRef = db.collection(COLLECTIONS.PHOTO_AUDITS).doc();
      t.set(photoAuditRef, {
        id: photoAuditRef.id,
        userId,
        status: 'PENDING',
        transactionId: paymentId,
        coachFeePaise: 6500,
        coachId: recommendedByCoachId || null,
        paidAt: now,
        createdAt: now,
        updatedAt: now,
      });

      t.set(
        walletRef,
        {
          id: userId,
          userId,
          photoAuditTokens: (walletData?.photoAuditTokens || 0) + 1,
          photoRoastTokens: (walletData?.photoRoastTokens || 0) + 1,
          lastPurchaseTier: purchaseTier,
          updatedAt: now,
        },
        { merge: true }
      );
    } else if (DECK_PRODUCT_IDS.has(productId)) {
      const existingUnlocked = Array.isArray(userDoc.data()?.unlockedDecks)
        ? [...(userDoc.data()?.unlockedDecks as string[])]
        : [];
      if (!existingUnlocked.includes(productId)) {
        existingUnlocked.push(productId);
      }
      t.set(userRef, { unlockedDecks: existingUnlocked, updatedAt: now }, { merge: true });
    } else if (BLUEPRINT_PRODUCT_IDS.has(productId)) {
      const existingBlueprints = Array.isArray(userDoc.data()?.unlockedBlueprints)
        ? [...(userDoc.data()?.unlockedBlueprints as string[])]
        : [];
      if (!existingBlueprints.includes(productId)) {
        existingBlueprints.push(productId);
      }
      t.set(userRef, { unlockedBlueprints: existingBlueprints, updatedAt: now }, { merge: true });
    } else if (productId in SUBSCRIPTION_DAYS) {
      const days = SUBSCRIPTION_DAYS[productId] || 30;
      const proExpiresAt = new Date(now.getTime() + days * 24 * 3600 * 1000);
      t.set(
        userRef,
        {
          isPro: true,
          tier: 'PRO',
          proExpiresAt,
          proSubscribedAt: now,
          updatedAt: now,
        },
        { merge: true }
      );
    }

    t.set(walletTxnRef, {
      id: paymentId,
      transactionId: paymentId,
      orderId,
      provider: 'razorpay_desktop',
      userId,
      productId,
      amount,
      currency,
      creditedSeconds,
      bonusApplied,
      purchaseTier,
      createdAt: now,
    });

    if (orderId) {
      const orderRef = db.collection('razorpay_orders').doc(orderId);
      t.set(
        orderRef,
        {
          status: 'paid',
          paymentId,
          paidAt: now,
          updatedAt: now,
        },
        { merge: true }
      );
    }

    return {
      alreadyProcessed: false,
      minutesDeposited: Math.round(creditedSeconds / 60),
      bonusApplied,
    };
  });

  return txResult;
}

const CreateOrderSchema = z.object({
  productId: z.string().min(1),
  currency: z.string().default('INR'),
  amount: z.number().positive().optional(),
  userId: z.string().min(1).optional(),
  activeSessionId: z.string().optional(),
  recommendedByCoachId: z.string().optional(),
});

/**
 * POST /createRazorpayOrder
 * Desktop Web checkout order creator using Razorpay Orders API
 */
export async function createRazorpayOrderHandler(req: Request, res: Response): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
    return;
  }

  try {
    let verifiedUser;
    try {
      verifiedUser = await verifyOptionalFirebaseAuth(req);
    } catch (authErr) {
      if (authErr instanceof FirebaseAuthError) {
        res.status(authErr.statusCode).json({ error: authErr.message });
        return;
      }
      throw authErr;
    }

    const parsed = CreateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
      return;
    }

    const { productId, currency, amount: requestedAmount, userId: bodyUserId, activeSessionId, recommendedByCoachId } =
      parsed.data;
    const userId = verifiedUser?.uid || bodyUserId || 'guest_desktop_user';

    const resolved = resolveOrderAmount(productId, currency, requestedAmount);
    const multiplier = getSubunitMultiplier(resolved.currency);
    const amountInSubunits = Math.max(100, Math.round(resolved.amount * multiplier));

    const { client, keyId } = getRazorpayClient();
    const order = await client.orders.create({
      amount: amountInSubunits,
      currency: resolved.currency,
      receipt: `cluetri_${userId.slice(0, 8)}_${Date.now()}`,
      notes: {
        userId,
        productId,
        source: 'cluetri_desktop_web',
        ...(activeSessionId ? { activeSessionId } : {}),
        ...(recommendedByCoachId ? { recommendedByCoachId } : {}),
      },
    });

    await db.collection('razorpay_orders').doc(order.id).set({
      orderId: order.id,
      userId,
      productId,
      amount: resolved.amount,
      amountInSubunits,
      currency: order.currency,
      status: 'created',
      source: 'cluetri_desktop_web',
      createdAt: new Date(),
    });

    res.status(200).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
      productId,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to create Razorpay order.';
    console.error('[createRazorpayOrder] Error:', err);
    res.status(500).json({ error: message });
  }
}

const VerifyPaymentSchema = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
  productId: z.string().min(1),
  userId: z.string().min(1).optional(),
  amount: z.number().nonnegative().optional(),
  currency: z.string().optional(),
  activeSessionId: z.string().optional(),
  recommendedByCoachId: z.string().optional(),
});

/**
 * POST /verifyRazorpayPayment
 * Verifies Razorpay HMAC-SHA256 signature and grants Cluetri entitlements idempotently
 */
export async function verifyRazorpayPaymentHandler(req: Request, res: Response): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
    return;
  }

  try {
    let verifiedUser;
    try {
      verifiedUser = await verifyOptionalFirebaseAuth(req);
    } catch (authErr) {
      if (authErr instanceof FirebaseAuthError) {
        res.status(authErr.statusCode).json({ error: authErr.message });
        return;
      }
      throw authErr;
    }

    const parsed = VerifyPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid verification payload', details: parsed.error.flatten() });
      return;
    }

    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      productId,
      userId: bodyUserId,
      amount: bodyAmount,
      currency: bodyCurrency,
      activeSessionId,
      recommendedByCoachId,
    } = parsed.data;

    const { keySecret } = getRazorpayCredentials();
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      res.status(400).json({ error: 'Invalid Razorpay payment signature.' });
      return;
    }

    const userId = verifiedUser?.uid || bodyUserId || 'guest_desktop_user';
    const orderSnap = await db.collection('razorpay_orders').doc(razorpay_order_id).get();
    const orderData = orderSnap.exists ? orderSnap.data() : undefined;

    const finalAmount = typeof bodyAmount === 'number' ? bodyAmount : Number(orderData?.amount || 0);
    const finalCurrency = bodyCurrency || String(orderData?.currency || 'INR');

    const result = await applyProductEntitlementsTransaction({
      userId,
      productId,
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      amount: finalAmount,
      currency: finalCurrency,
      activeSessionId: activeSessionId || null,
      recommendedByCoachId: recommendedByCoachId || null,
    });

    res.status(200).json({
      success: true,
      alreadyProcessed: result.alreadyProcessed,
      productId,
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      minutesDeposited: result.minutesDeposited,
      bonusApplied: result.bonusApplied,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to verify Razorpay payment.';
    console.error('[verifyRazorpayPayment] Error:', err);
    res.status(500).json({ error: message });
  }
}

/**
 * POST /razorpayWebhook
 * Server-to-server Razorpay webhook fallback for payment.captured events
 */
export async function razorpayWebhookHandler(req: Request, res: Response): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
    return;
  }

  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();
  const signature = req.headers['x-razorpay-signature'] as string | undefined;
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

  if (webhookSecret && signature && rawBody) {
    const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    if (expected !== signature) {
      res.status(400).json({ error: 'Invalid webhook signature.' });
      return;
    }
  }

  try {
    const event = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as {
      event?: string;
      payload?: {
        payment?: {
          entity?: {
            id?: string;
            order_id?: string;
            amount?: number;
            currency?: string;
            notes?: Record<string, string>;
          };
        };
      };
    };

    if (event?.event === 'payment.captured') {
      const entity = event.payload?.payment?.entity;
      const notes = entity?.notes || {};
      const userId = notes.userId;
      const productId = notes.productId;
      const paymentId = entity?.id;

      if (userId && productId && paymentId) {
        const currency = (entity?.currency || 'INR').toUpperCase();
        const multiplier = getSubunitMultiplier(currency);
        const amount = Number(((entity?.amount || 0) / multiplier).toFixed(2));
        await applyProductEntitlementsTransaction({
          userId,
          productId,
          paymentId,
          orderId: entity?.order_id || '',
          amount,
          currency,
          activeSessionId: notes.activeSessionId || null,
          recommendedByCoachId: notes.recommendedByCoachId || null,
        });
      }
    }

    res.status(200).json({ received: true });
  } catch (err: unknown) {
    console.error('[razorpayWebhook] Error:', err);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
}
