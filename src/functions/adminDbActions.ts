import type { Request, Response } from '@google-cloud/functions-framework';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { db } from '../config/firebaseAdmin.js';
import { FirebaseAuthError, verifyOptionalFirebaseAuth } from '../middleware/verifyAuth.js';
import { COLLECTIONS } from '../types/firestore.types.js';

const AdminDbActionSchema = z.object({
  subAction: z.enum(['approve_coach', 'reject_coach', 'add_minutes', 'toggle_pro']),
  targetId: z.string().min(1),
  nextPro: z.boolean().optional(),
});

export async function adminDbActionsHandler(req: Request, res: Response): Promise<void> {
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

    if (verifiedUser) {
      const callerSnap = await db.collection(COLLECTIONS.USERS).doc(verifiedUser.uid).get();
      if (callerSnap.data()?.isAdmin !== true) {
        res.status(403).json({ error: 'Admin privileges required.' });
        return;
      }
    }

    const parsed = AdminDbActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid adminDbAction payload', details: parsed.error.flatten() });
      return;
    }

    const { subAction, targetId, nextPro } = parsed.data;
    const now = new Date();

    if (subAction === 'approve_coach') {
      await db.collection('coachApplications').doc(targetId).set(
        { status: 'approved', approvedAt: now.toISOString() },
        { merge: true }
      );
    } else if (subAction === 'reject_coach') {
      await db.collection('coachApplications').doc(targetId).set(
        { status: 'rejected', rejectedAt: now.toISOString() },
        { merge: true }
      );
    } else if (subAction === 'add_minutes') {
      await db.collection(COLLECTIONS.USERS).doc(targetId).set(
        { coachMinutesBalance: FieldValue.increment(5), updatedAt: now },
        { merge: true }
      );
    } else if (subAction === 'toggle_pro') {
      await db.collection(COLLECTIONS.USERS).doc(targetId).set(
        { isPro: Boolean(nextPro), updatedAt: now },
        { merge: true }
      );
    }

    res.status(200).json({ success: true, subAction, targetId });
  } catch (err: unknown) {
    console.error('[adminDbAction] Error:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Admin database action failed.' });
  }
}
