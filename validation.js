import { z } from 'zod';

export const regions = ['south_america', 'north_america', 'europe', 'asia'];
export const DEFAULT_NICK = 'fish-player';
export const nickError = 'Nome demasiado longo ou demasiado curto. O nome tem de ter 4 a 12 caracteres.';

export const nickSchema = z
  .string()
  .trim()
  .min(4, nickError)
  .max(12, nickError)
  .regex(/^[^<>#]+$/, nickError);

export const createAccount = z.object({
  nick: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    nickSchema.default(DEFAULT_NICK)
  ),
  region: z.enum(regions).default('south_america'),
});

const round = z.object({
  number: z.number().int().min(1).max(100),
  map: z.string().min(1),
  mapId: z.string().optional(),
  name: z.string().optional(),
});

export const tournament = z
  .object({
    type: z.enum(['normal', 'classic']),
    title: z.string().min(1).max(80),
    tournamentName: z.string().max(80).optional(),
    description: z.string().max(1000).optional(),
    additionalDescription: z.string().max(2000).optional(),
    bannerUrl: z.string().url().optional(),
    entryGems: z.number().int().min(0).default(0),
    maxPlayers: z.number().int().min(2).max(10000),
    teamSize: z.number().int().min(1).max(4).default(1),
    startsAt: z.string().datetime(),
    durationDays: z.number().int().min(1).max(365).optional(),
    prizes: z
      .record(z.string(), z.number().int().min(0))
      .refine((x) => Object.hasOwn(x, 'first'), 'first prize is required'),
    rounds: z.array(round).min(1).max(100),
    allowedEmotes: z.array(z.string()).default([]),
    blockedEmoteIDs: z.array(z.number().int()).default([]),
    season: z.number().int().default(0),
    seasonPart: z.number().int().default(0),
    privateCode: z.string().optional(),
    customProperties: z.record(z.any()).default({}),
  })
  .superRefine((x, ctx) => {
    if (x.type === 'classic') {
      const nums = new Set(x.rounds.map((r) => r.number));
      for (let n = 1; n <= 5; n++) {
        if (!nums.has(n)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rounds'],
            message: `round ${n} é obrigatório no torneio clássico`,
          });
        }
      }
    }
  });

export const room = z.object({
  region: z.enum(regions).default('south_america'),
  lobbyName: z.string().default('default'),
  pluginName: z.string().optional(),
  typeGame: z.string().default('NORMAL'),
  isPublic: z.boolean().default(true),
  maxPlayers: z.number().int().min(1).max(100),
  properties: z.record(z.any()).default({}),
});
