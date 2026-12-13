import type { Request, Response } from '@google-cloud/functions-framework';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { db } from '../config/firebaseAdmin.js';
import { FirebaseAuthError, verifyOptionalFirebaseAuth } from '../middleware/verifyAuth.js';
import { COLLECTIONS } from '../types/firestore.types.js';

const UserDbActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('sync_user_profile'),
    uid: z.string().min(1),
    mode: z.enum(['merge_existing', 'create_if_missing', 'upsert_google']).default('merge_existing'),
    profile: z.record(z.string(), z.unknown()),
  }),
  z.object({
    action: z.literal('update_preferred_currency'),
    uid: z.string().min(1),
    currency: z.string().min(2).max(6),
    countryCode: z.string().min(2).max(4),
  }),
]);

export async function userDbActionsHandler(req: Request, res: Response): Promise<void> {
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

    const parsed = UserDbActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid userDbAction payload', details: parsed.error.flatten() });
      return;
    }

    const payload = parsed.data;
    const targetUid = verifiedUser?.uid || payload.uid;
    if (verifiedUser && verifiedUser.uid !== payload.uid) {
      res.status(403).json({ error: 'Forbidden: UID mismatch.' });
      return;
    }

    if (payload.action === 'sync_user_profile') {
      const userRef = db.collection(COLLECTIONS.USERS).doc(targetUid);
      const existingSnap = await userRef.get();

      if (existingSnap.exists && payload.mode === 'create_if_missing') {
        const safeUpdates: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
        const allowedKeys = ['email', 'authProvider', 'alias', 'displayName', 'preferences', 'coachMinutesBalance'];
        for (const key of allowedKeys) {
          if (
            payload.profile[key] !== undefined &&
            (existingSnap.data()?.[key] === undefined || key === 'email' || key === 'authProvider')
          ) {
            safeUpdates[key] = payload.profile[key];
          }
        }
        await userRef.set(safeUpdates, { merge: true });
        res.status(200).json({ success: true, action: payload.action, data: { ...existingSnap.data(), ...safeUpdates } });
        return;
      }

      const sanitized = { ...payload.profile };
      delete sanitized.isPro;
      delete sanitized.tier;
      delete sanitized.isVerifiedCoach;
      delete sanitized.isAdmin;
      delete sanitized.unlockedDecks;
      delete sanitized.unlockedBlueprints;
      delete sanitized.payoutBalance;

      if (!existingSnap.exists) {
        sanitized.id = targetUid;
        sanitized.uid = targetUid;
        sanitized.isPro = false;
        sanitized.unlockedDecks = [];
        sanitized.unlockedBlueprints = [];
        sanitized.createdAt = FieldValue.serverTimestamp();
      }
      sanitized.updatedAt = FieldValue.serverTimestamp();

      await userRef.set(sanitized, { merge: true });
      res.status(200).json({ success: true, action: payload.action, data: sanitized });
      return;
    }

    if (payload.action === 'update_preferred_currency') {
      const now = new Date();
      await Promise.all([
        db.collection(COLLECTIONS.USERS).doc(targetUid).set(
          { preferredCurrency: payload.currency, updatedAt: now },
          { merge: true }
        ),
        db.collection(COLLECTIONS.COACHES).doc(targetUid).set(
          { currency: payload.currency, countryCode: payload.countryCode, updatedAt: now },
          { merge: true }
        ),
      ]);

      res.status(200).json({ success: true, action: payload.action });
    }
  } catch (err: unknown) {
    console.error('[userDbAction] Error:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'User database action failed.' });
  }
}
