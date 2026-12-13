import type { Request, Response } from '@google-cloud/functions-framework';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { db } from '../config/firebaseAdmin.js';
import { FirebaseAuthError, verifyOptionalFirebaseAuth } from '../middleware/verifyAuth.js';
import { COLLECTIONS } from '../types/firestore.types.js';

const CoachDbActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('submit_coach_application'),
    application: z.object({
      fullName: z.string().min(1).max(200),
      coachDisplayName: z.string().min(1).max(120),
      email: z.string().email().max(200),
      country: z.string().min(1).max(120),
      languages: z.string().min(1).max(200),
      coachPerspective: z.string().min(1).max(100),
      sampleReplies: z
        .array(
          z.object({
            scenario: z.string(),
            applicantAdvice: z.string(),
          })
        )
        .max(10),
    }),
  }),
  z.object({
    action: z.literal('save_coach_onboarding'),
    uid: z.string().min(1),
    coachData: z.object({
      displayName: z.string().min(1).max(120),
      perspective: z.string().max(100),
      languages: z.array(z.string()).max(20),
      bio: z.string().max(3000),
      specialties: z.array(z.string()).max(20),
      isOnline: z.boolean().default(true),
    }),
    userUpdates: z.object({
      alias: z.string().min(1).max(120),
      preferredCurrency: z.string().min(2).max(6),
      upiId: z.string().max(120).optional(),
      panNumber: z.string().max(40).optional(),
      paypalEmail: z.string().max(200).optional(),
    }),
  }),
  z.object({
    action: z.literal('submit_photo_review'),
    reviewId: z.string().min(1),
    coachId: z.string().min(1),
    coachName: z.string().min(1).max(120),
    promptRewrite: z.string().max(4000),
    photosFeedback: z.array(z.record(z.string(), z.unknown())).max(10),
  }),
]);

export async function coachDbActionsHandler(req: Request, res: Response): Promise<void> {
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

    const parsed = CoachDbActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid coachDbAction payload', details: parsed.error.flatten() });
      return;
    }

    const payload = parsed.data;

    if (payload.action === 'submit_coach_application') {
      const docRef = await db.collection('coachApplications').add({
        ...payload.application,
        status: 'pending',
        createdAt: FieldValue.serverTimestamp(),
      });
      res.status(200).json({ success: true, action: payload.action, id: docRef.id });
      return;
    }

    if (payload.action === 'save_coach_onboarding') {
      const targetUid = verifiedUser?.uid || payload.uid;
      if (verifiedUser && verifiedUser.uid !== payload.uid) {
        res.status(403).json({ error: 'Forbidden: UID mismatch.' });
        return;
      }

      const userPatch: Record<string, unknown> = {
        alias: payload.userUpdates.alias,
        preferredCurrency: payload.userUpdates.preferredCurrency,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (payload.userUpdates.upiId !== undefined) userPatch.upiId = payload.userUpdates.upiId;
      if (payload.userUpdates.panNumber !== undefined) userPatch.panNumber = payload.userUpdates.panNumber;
      if (payload.userUpdates.paypalEmail !== undefined) userPatch.paypalEmail = payload.userUpdates.paypalEmail;

      await Promise.all([
        db.collection(COLLECTIONS.COACHES).doc(targetUid).set(
          {
            ...payload.coachData,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        ),
        db.collection(COLLECTIONS.USERS).doc(targetUid).set(userPatch, { merge: true }),
      ]);

      res.status(200).json({ success: true, action: payload.action });
      return;
    }

    if (payload.action === 'submit_photo_review') {
      const coachId = verifiedUser?.uid || payload.coachId;
      await db.collection('photoReviews').doc(payload.reviewId).set(
        {
          status: 'completed',
          coachId,
          coachName: payload.coachName,
          completedAt: FieldValue.serverTimestamp(),
          promptRewrite: payload.promptRewrite,
          photosFeedback: payload.photosFeedback,
        },
        { merge: true }
      );

      res.status(200).json({ success: true, action: payload.action });
    }
  } catch (err: unknown) {
    console.error('[coachDbAction] Error:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Coach database action failed.' });
  }
}
