import express from 'express';
import { requireAuth, type AuthRequest } from '../../src/middleware/auth.ts';
import type { UserPreferencesRecord, UserRepository } from '../interfaces/repositories.js';

const DEFAULT_PREFS: Omit<UserPreferencesRecord, 'updatedAt'> = {
  theme: 'dark',
  compactMode: false,
  reduceMotion: false,
  notifyOnComplete: true,
  autoExpandTechnicalDetails: false,
};

function sanitizePreferences(raw: unknown): Omit<UserPreferencesRecord, 'updatedAt'> {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const theme: UserPreferencesRecord['theme'] =
    obj.theme === 'dark' || obj.theme === 'system' || obj.theme === 'high-contrast'
      ? obj.theme
      : 'dark';
  return {
    theme,
    compactMode: typeof obj.compactMode === 'boolean' ? obj.compactMode : false,
    reduceMotion: typeof obj.reduceMotion === 'boolean' ? obj.reduceMotion : false,
    notifyOnComplete: typeof obj.notifyOnComplete === 'boolean' ? obj.notifyOnComplete : true,
    autoExpandTechnicalDetails:
      typeof obj.autoExpandTechnicalDetails === 'boolean'
        ? obj.autoExpandTechnicalDetails
        : false,
  };
}

export function createUsersRouter(userRepo: UserRepository | null): express.Router {
  const router = express.Router();

  router.get('/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!userRepo) {
        res.status(503).json({ error: 'Database user repository is not configured.' });
        return;
      }
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const displayName = typeof req.user!.name === 'string' ? req.user!.name : null;
      const user = await userRepo.upsertUser({ uid, email, displayName });
      const prefs = (await userRepo.getPreferencesByUid(uid)) ?? {
        ...DEFAULT_PREFS,
        updatedAt: user.updatedAt,
      };
      res.json({ user, preferences: prefs });
    } catch (error) {
      console.error('Failed to load user profile:', error);
      const message = error instanceof Error ? error.message : 'Failed to load user profile.';
      res.status(500).json({ error: message });
    }
  });

  router.get('/preferences', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!userRepo) {
        res.status(503).json({ error: 'Database user repository is not configured.' });
        return;
      }
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      await userRepo.upsertUser({ uid, email });
      const prefs = (await userRepo.getPreferencesByUid(uid)) ?? {
        ...DEFAULT_PREFS,
        updatedAt: new Date().toISOString(),
      };
      res.json({ preferences: prefs });
    } catch (error) {
      console.error('Failed to load preferences:', error);
      const message = error instanceof Error ? error.message : 'Failed to load preferences.';
      res.status(500).json({ error: message });
    }
  });

  router.put('/preferences', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!userRepo) {
        res.status(503).json({ error: 'Database user repository is not configured.' });
        return;
      }
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const clean = sanitizePreferences(req.body);
      const saved = await userRepo.savePreferencesByUid(uid, email, clean);
      res.json({ preferences: saved });
    } catch (error) {
      console.error('Failed to save preferences:', error);
      const message = error instanceof Error ? error.message : 'Failed to save preferences.';
      res.status(500).json({ error: message });
    }
  });

  return router;
}
